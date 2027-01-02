/**
 * agent-loop 引擎特有的那几件事:进程没了之后照提交日志接着跑、用完删日志与沙箱、切回 Pi 引擎与
 * 旧版本服务跑过之后不留旧账。两个引擎都有的行为在另外几个 `agent-session-*` 文件里各跑一遍。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CREDENTIAL_MASTER_KEY_ENV } from "../src/panel/credential-crypto.ts";
import { openStore } from "../src/review/store/index.ts";
import { disposeAgentSessions } from "../src/webhook/agent-session.ts";
import { testCleanups } from "./support/git-fixture.ts";
import { spawnMain } from "./support/main-process.ts";
import type { StubTurn } from "./support/model-stub.ts";
import { GITEA_REPO, PANEL_CREDENTIAL_MASTER_KEY } from "./support/panel-harness.ts";
import {
  bodyOf,
  engine,
  idle,
  MESSAGE,
  messageRoles,
  NEVER,
  POLL_ATTEMPTS,
  POLL_MS,
  type Record,
  records,
  requestsAtLeast,
  send,
  startSessionHarness,
  test as bothEngines,
} from "./support/agent-session.ts";

/** 只在 agent-loop 引擎上跑的用例。 */
function test(name: string, run: () => Promise<void>): void {
  bothEngines(name, async () => {
    if (engine() === "agent-loop") await run();
  });
}

const OK = { input: 10, output: 2 };
const READ = { name: "read", args: { path: `${GITEA_REPO.owner}/${GITEA_REPO.repo}/src/answer.ts` } };

async function until(what: string, ready: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    if (await ready()) return;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  assert.fail(`等了 30 秒,${what}`);
}

/** 这个测试进程底下的会话子进程。 */
function sessionWorkers(parent: number): number[] {
  return execFileSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8" })
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((words) => Number(words[1]) === parent && words.join(" ").includes("session-worker-l3"))
    .map((words) => Number(words[0]));
}

test("子进程被强杀:发下一条消息时照日志接着跑,跑完的工具不重跑,没答完的那一轮答完", async () => {
  const turns: StubTurn[] = [
    { text: "先读", toolCall: READ, usage: OK },
    { text: "没机会说完", usage: OK, release: NEVER },
    { text: "接着答完", usage: OK },
    { text: "第二句的回答", usage: OK },
  ];
  const { h, cookie, sessionId, requests, close } = await startSessionHarness(turns);
  try {
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await requestsAtLeast(requests, 2);
    const [worker] = sessionWorkers(process.pid);
    process.kill(worker!, "SIGKILL");
    await idle(h, cookie, sessionId);

    assert.equal((await send(h, cookie, sessionId, "c2", "第二句")).status, 202);
    await requestsAtLeast(requests, 4);
    await idle(h, cookie, sessionId);
    const roles = messageRoles(await records(h, cookie, sessionId)).filter((role) => role !== "system");
    assert.deepEqual(roles, ["user", "assistant", "toolResult", "assistant", "user", "assistant"]);
    // 中断的那次请求原样重发:工具结果在里面,第二句还没进来。
    assert.match(bodyOf(requests[2]!), /export const answer/);
    assert.ok(!bodyOf(requests[2]!).includes("第二句"));
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("空闲回收:日志与沙箱都删掉,会话记录照旧", async () => {
  const { h, cookie, sessionId, deskbox, requests, close } = await startSessionHarness(
    [{ text: "先读", toolCall: READ, usage: OK }, { text: "答完", usage: OK }],
    { idleReclaimMs: 300 },
  );
  try {
    const store = openStore(h.db.url);
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await requestsAtLeast(requests, 2);
    assert.equal(deskbox!.boxes().length, 1);
    assert.deepEqual(await store.listLoggedAgentSessions(), [sessionId]);
    await until("日志还在", async () => (await store.listLoggedAgentSessions()).length === 0);
    assert.deepEqual(deskbox!.boxes(), []);
    assert.equal(messageRoles(await records(h, cookie, sessionId)).at(-1), "assistant");
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("旧版本服务接着写过会话记录:日志作废,从记录重建", async () => {
  const { h, cookie, sessionId, requests, close } = await startSessionHarness([
    { text: "没机会说完", usage: OK, release: NEVER },
    { text: "重建之后", usage: OK },
  ]);
  try {
    const store = openStore(h.db.url);
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await requestsAtLeast(requests, 1);
    await disposeAgentSessions();
    assert.deepEqual(await store.listLoggedAgentSessions(), [sessionId]);

    const last = (await records(h, cookie, sessionId)).at(-1)!.entry as unknown as { id: string };
    await store.appendAgentSessionEntry(sessionId, {
      type: "message",
      at: "2027-01-02T00:00:00.000Z",
      entry: {
        type: "message",
        id: "from-pi",
        parentId: last.id,
        timestamp: "2027-01-02T00:00:00.000Z",
        message: { role: "user", content: "旧版本里说的一句", timestamp: 1 },
      },
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 },
    });

    assert.equal((await send(h, cookie, sessionId, "c2", "接着说")).status, 202);
    await requestsAtLeast(requests, 2);
    await idle(h, cookie, sessionId);
    assert.match(bodyOf(requests[1]!), new RegExp(`${MESSAGE}[^]*旧版本里说的一句[^]*接着说`));
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("同一段日志被两个进程写:后写的那个失败,记录不交错", async () => {
  const { h, sessionId, close } = await startSessionHarness([]);
  try {
    const store = openStore(h.db.url);
    const entry = (id: string) => ({
      type: "custom",
      at: "2027-01-02T00:00:00.000Z",
      entry: { id, type: "custom" },
      usage: { inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 1 },
    });
    await store.appendAgentSessionLog(sessionId, [{ seq: 1, data: "一" }], [entry("a"), entry("b")]);
    await assert.rejects(async () => {
      await store.appendAgentSessionLog(sessionId, [{ seq: 1, data: "又一个一" }], [entry("c")]);
    });
    await assert.rejects(async () => {
      await store.appendAgentSessionLog(sessionId, [{ seq: 3, data: "跳过了二" }], [entry("d")]);
    });
    const landed = await store.listAgentSessionEntries(sessionId);
    assert.deepEqual(
      landed.map((row) => [row.seq, (row.entry as { parentId: string | null }).parentId]),
      [[1, null], [2, "a"]],
    );
    assert.equal((await store.getAgentSession(sessionId))!.usage.totalTokens, 2);
    assert.deepEqual(await store.loadAgentSessionLog(sessionId), [{ seq: 1, data: "一" }]);
  } finally {
    await close();
  }
});

/** 内核挑一个空闲端口再还回去。 */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

test("真进程:SIGTERM 停在半路,重启后不用人发消息就答完,排着的那条也投出去;切回 Pi 之后清掉日志", async () => {
  const { h, cookie, sessionId, deskbox, requests, close } = await startSessionHarness([
    { text: "没机会说完", usage: OK, release: NEVER },
    { text: "重启之后答完", usage: OK },
    { text: "排着的那条的回答", usage: OK },
  ]);
  const dir = mkdtempSync(join(tmpdir(), "multireviewer-session-resume-"));
  testCleanups().push(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStore(h.db.url);
  const start = async (users: string) => {
    const port = await freePort();
    const main = spawnMain(dir, {
      ...process.env,
      MULTIREVIEWER_DATABASE_URL: h.db.url,
      MULTIREVIEWER_DATA_DIR: h.db.dataDir,
      MULTIREVIEWER_CACHE_DIR: join(dir, "worktrees"),
      MULTIREVIEWER_BASE_URL: `http://localhost:${port}`,
      MULTIREVIEWER_PORT: String(port),
      MULTIREVIEWER_GITEA_URL: h.gitea.url,
      MULTIREVIEWER_GITEA_TOKEN: "bot-pat",
      MULTIREVIEWER_L3_USERS: users,
      MULTIREVIEWER_DESKBOX_URL: deskbox!.config.deskboxUrl,
      MULTIREVIEWER_DESKBOX_TOKEN: deskbox!.config.deskboxToken,
      MULTIREVIEWER_DESKBOX_TARGET: deskbox!.config.deskboxTarget,
      [CREDENTIAL_MASTER_KEY_ENV]: PANEL_CREDENTIAL_MASTER_KEY,
      GITHUB_TOKEN: "",
    });
    testCleanups().push(() => void main.child.kill("SIGKILL"));
    await main.listening;
    return main;
  };
  const terminate = async (main: Awaited<ReturnType<typeof start>>) => {
    const exited = new Promise<number | null>((resolve) => main.child.once("exit", resolve));
    main.child.kill("SIGTERM");
    assert.equal(await exited, 0, main.output());
  };
  try {
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await requestsAtLeast(requests, 1);
    assert.equal((await send(h, cookie, sessionId, "c2", "排着的一句")).status, 202);
    await until("排队那条没进日志", async () =>
      (await store.loadAgentSessionLog(sessionId)).some((row) => row.data.includes("排着的一句")),
    );
    await disposeAgentSessions();

    const second = await start("someone, member");
    await requestsAtLeast(requests, 3);
    const landed = async () =>
      messageRoles((await store.listAgentSessionEntries(sessionId)) as unknown as Record[]).filter(
        (role) => role !== "system",
      );
    await until("没答完", async () => (await landed()).length === 4);
    assert.deepEqual(await landed(), ["user", "assistant", "user", "assistant"]);
    assert.match(bodyOf(requests[2]!), /重启之后答完[^]*排着的一句/);
    await terminate(second);
    assert.deepEqual(await store.listLoggedAgentSessions(), []);

    // 名单里没有这个人了:留下的日志清掉,会话不动。
    await store.appendAgentSessionLog(sessionId, [{ seq: 1, data: "旧账" }], []);
    const third = await start("");
    await until("切回 Pi 之后日志还在", async () => (await store.listLoggedAgentSessions()).length === 0);
    assert.equal(requests.length, 3);
    await terminate(third);
  } finally {
    await disposeAgentSessions();
    await close();
  }
});
