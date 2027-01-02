/**
 * agent-loop 引擎特有的那几件事:进程没了之后照提交日志接着跑、用完删日志与沙箱、切回 Pi 引擎与
 * 旧版本服务跑过之后不留旧账。两个引擎都有的行为在另外几个 `agent-session-*` 文件里各跑一遍。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CREDENTIAL_MASTER_KEY_ENV } from "../src/panel/credential-crypto.ts";
import { openStore } from "../src/review/store/index.ts";
import { disposeAgentSessions } from "../src/webhook/agent-session.ts";
import { testCleanups, withTestDb } from "./support/git-fixture.ts";
import { spawnMain } from "./support/main-process.ts";
import type { StubTurn } from "./support/model-stub.ts";
import { GITEA_REPO, PANEL_CREDENTIAL_MASTER_KEY } from "./support/panel-harness.ts";
import {
  bodyOf,
  idle,
  MESSAGE,
  messageRoles,
  NEVER,
  queueOf,
  POLL_ATTEMPTS,
  POLL_MS,
  type Record,
  records,
  requestsAtLeast,
  send,
  startSessionHarness,
  stop,
  systemMessageMatching,
  test as onEngines,
} from "./support/agent-session.ts";

/** 只在 agent-loop 引擎上跑的用例。 */
function test(name: string, run: () => Promise<void>): void {
  onEngines(name, run, ["agent-loop"]);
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
    .filter((words) => Number(words[1]) === parent && words.join(" ").includes("session-worker"))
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

test("子代理跑到一半子进程被强杀:接着跑的是同一个子代理,读过的不重读,结论与用量都回到对话", async () => {
  const turns: StubTurn[] = [
    { toolCall: { name: "subagent", args: { task: "answer.ts 写的是什么" } }, usage: OK },
    { text: "子代理先读", toolCall: READ, usage: OK },
    { text: "没机会说完", usage: OK, release: NEVER },
    { text: "子代理的结论", usage: OK },
    { text: "答完", usage: OK },
    { text: "第二句的回答", usage: OK },
  ];
  const { h, cookie, sessionId, requests, close } = await startSessionHarness(turns);
  try {
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await requestsAtLeast(requests, 3);
    for (const worker of sessionWorkers(process.pid)) process.kill(worker, "SIGKILL");
    await systemMessageMatching(h, cookie, sessionId, /意外退出/);

    assert.equal((await send(h, cookie, sessionId, "c2", "第二句")).status, 202);
    await requestsAtLeast(requests, 6);
    await idle(h, cookie, sessionId);
    // 中断的是子代理的那次请求,原样重发:它读到的内容还在。
    assert.equal(bodyOf(requests[3]!), bodyOf(requests[2]!));
    assert.match(bodyOf(requests[3]!), /export const answer/);
    assert.equal(requests[4]!.messages.findLast((one) => one.role === "tool")?.content, "子代理的结论");
    const landed = await records(h, cookie, sessionId);
    const cards = landed.filter(
      (one) => (one.entry as { customType?: string }).customType === "multireviewer-session-subagent",
    );
    assert.equal(cards.length, 1);
    assert.match(JSON.stringify(cards[0]!.entry), /"status":"done".*子代理的结论/);
    // 答完的五次请求各计一次。
    assert.equal(landed.reduce((sum, one) => sum + one.usage.totalTokens, 0), 5 * 12);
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
    assert.deepEqual(await store.listUnfinishedAgentSessions(), [sessionId]);
    await until("日志还在", async () => (await store.listUnfinishedAgentSessions()).length === 0);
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
    assert.deepEqual(await store.listUnfinishedAgentSessions(), [sessionId]);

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

/** 这几张表上的写全部报错,到 `restore` 为止:数据库一时写不进去。 */
async function refuseWrites(url: string, when: "INSERT" | "DELETE", tables: readonly string[]) {
  await withTestDb(url, async (sql) => {
    await sql("CREATE FUNCTION refuse() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'db blip'; END $$ LANGUAGE plpgsql");
    for (const table of tables) {
      await sql(`CREATE TRIGGER refuse BEFORE ${when} ON ${table} FOR EACH ROW EXECUTE FUNCTION refuse()`);
    }
  });
  return {
    restore: () =>
      withTestDb(url, async (sql) => {
        for (const table of tables) await sql(`DROP TRIGGER refuse ON ${table}`);
      }),
  };
}

/** 人说过的话,按落库的顺序。 */
function said(landed: readonly Record[]): string[] {
  return landed
    .filter((record) => record.entry.message?.role === "user")
    .map(({ entry }) => entry.message!.content)
    .map((content) => (typeof content === "string" ? content : JSON.stringify(content)));
}

test("一时写不进日志与记录:已经回了 202 的消息留在排队里,记录里说明原因,下次开跑时只投一遍", async () => {
  const { h, cookie, sessionId, requests, close } = await startSessionHarness([
    { text: "没机会说完", usage: OK, release: NEVER },
    { text: "答一", usage: OK },
    { text: "答二", usage: OK },
    { text: "答三", usage: OK },
  ]);
  try {
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await requestsAtLeast(requests, 1);
    const blip = await refuseWrites(h.db.url, "INSERT", [
      "agent_session_log",
      "agent_session_entry",
    ]);
    assert.equal((await send(h, cookie, sessionId, "c2", "不能丢的一句")).status, 202);
    await until("子进程还在", () => sessionWorkers(process.pid).length === 0);
    await blip.restore();
    await systemMessageMatching(h, cookie, sessionId, /意外退出/);
    assert.deepEqual(await queueOf(h, cookie, sessionId), [{ mode: "followUp", text: "不能丢的一句" }]);

    assert.equal((await send(h, cookie, sessionId, "c3", "第三句")).status, 202);
    await requestsAtLeast(requests, 4);
    await idle(h, cookie, sessionId);
    assert.deepEqual(said(await records(h, cookie, sessionId)), [MESSAGE, "不能丢的一句", "第三句"]);
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

onEngines("受理一条消息的写库途中子进程没了:这条留在排队里,下次开跑时投递", async () => {
  const { h, cookie, sessionId, requests, close } = await startSessionHarness([
    { text: "没机会说完", usage: OK, release: NEVER },
    ...["答一", "答二", "答三"].map((text) => ({ text, usage: OK })),
  ]);
  try {
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await requestsAtLeast(requests, 1);
    // 受理那一笔卡在表锁上,等子进程没了再放行。
    const sending = await withTestDb(h.db.url, async (sql) => {
      await sql("BEGIN");
      await sql("LOCK TABLE agent_session_message IN SHARE ROW EXCLUSIVE MODE");
      const sent = send(h, cookie, sessionId, "c2", "不能丢的一句");
      await until("受理那一笔没在等锁", async () => {
        const waiting = await sql("SELECT 1 FROM pg_locks WHERE NOT granted AND relation = 'agent_session_message'::regclass");
        return waiting.length > 0;
      });
      for (const worker of sessionWorkers(process.pid)) process.kill(worker, "SIGKILL");
      await idle(h, cookie, sessionId);
      await sql("COMMIT");
      return { sent };
    });
    assert.equal((await sending.sent).status, 202);
    await until("这条不在排队里", async () =>
      (await queueOf(h, cookie, sessionId)).some((one) => one.text === "不能丢的一句"),
    );
    assert.equal((await send(h, cookie, sessionId, "c3", "第三句")).status, 202);
    await until("第三句没答", async () => JSON.stringify(said(await records(h, cookie, sessionId))).includes("第三句"));
    await idle(h, cookie, sessionId);
    assert.match(JSON.stringify(said(await records(h, cookie, sessionId))), /不能丢的一句.*第三句/);
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("子进程没了、收尾还没写成时又受理一条:先说的排在前面", async () => {
  const { h, cookie, sessionId, requests, close } = await startSessionHarness([
    { text: "没机会说完", usage: OK, release: NEVER },
  ]);
  try {
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await requestsAtLeast(requests, 1);
    // 停住子进程:先说的这一条交出去了,进不了日志。
    const [worker] = sessionWorkers(process.pid);
    process.kill(worker!, "SIGSTOP");
    assert.equal((await send(h, cookie, sessionId, "c2", "先说的")).status, 202);
    const sending = await withTestDb(h.db.url, async (sql) => {
      await sql("BEGIN");
      await sql("LOCK TABLE agent_session_message IN SHARE ROW EXCLUSIVE MODE");
      const sent = send(h, cookie, sessionId, "c3", "后说的");
      await until("受理那一笔没在等锁", async () => {
        const waiting = await sql("SELECT 1 FROM pg_locks WHERE NOT granted AND relation = 'agent_session_message'::regclass");
        return waiting.length > 0;
      });
      const blip = await refuseWrites(h.db.url, "INSERT", ["agent_session_pending_message"]);
      process.kill(worker!, "SIGKILL");
      await until("子进程还在", () => sessionWorkers(process.pid).length === 0);
      // 第一次收尾写不进去,一秒之后才再试。读会话会等它收完,这里因此只等一小会儿。
      await new Promise((resolve) => setTimeout(resolve, 300));
      await blip.restore();
      await sql("COMMIT");
      return { sent };
    });
    assert.equal((await sending.sent).status, 202);
    await until("两条没都在排队里", async () => (await queueOf(h, cookie, sessionId)).length === 2);
    assert.deepEqual((await queueOf(h, cookie, sessionId)).map((one) => one.text), ["先说的", "后说的"]);
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("排空收前一个会话时,后一个的子进程自己没了:它排着的消息只留一份", async () => {
  const { h, cookie, sessionId, extraSessionIds, requests, close } = await startSessionHarness(
    [1, 2].map(() => ({ text: "没机会说完", usage: OK, release: NEVER })),
    { extraSessions: 1 },
  );
  const later = extraSessionIds[0]!;
  try {
    assert.equal((await send(h, cookie, sessionId, "a1", MESSAGE)).status, 202);
    await requestsAtLeast(requests, 1);
    const [first] = sessionWorkers(process.pid);
    assert.equal((await send(h, cookie, later, "b1", MESSAGE)).status, 202);
    await requestsAtLeast(requests, 2);
    const second = sessionWorkers(process.pid).find((worker) => worker !== first)!;
    // 前一个停住,排空要等满宽限期;后一个手上有一条没进日志的消息。
    process.kill(first!, "SIGSTOP");
    process.kill(second, "SIGSTOP");
    assert.equal((await send(h, cookie, later, "b2", "只该有一份")).status, 202);
    const disposed = disposeAgentSessions();
    process.kill(second, "SIGKILL");
    await disposed;
    assert.deepEqual(await queueOf(h, cookie, later), [{ mode: "followUp", text: "只该有一份" }]);
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("照日志接着开的时候写不进库:日志不丢,先前排着的与刚发的都只投一遍", async () => {
  const { h, cookie, sessionId, requests, close } = await startSessionHarness([
    { text: "没机会说完", usage: OK, release: NEVER },
    { text: "答一", usage: OK },
    { text: "答二", usage: OK },
    { text: "答三", usage: OK },
    { text: "答四", usage: OK },
  ]);
  try {
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await requestsAtLeast(requests, 1);
    assert.equal((await send(h, cookie, sessionId, "c2", "排着的一句")).status, 202);
    await until("没排上", async () => (await queueOf(h, cookie, sessionId)).length === 1);
    for (const worker of sessionWorkers(process.pid)) process.kill(worker, "SIGKILL");
    await systemMessageMatching(h, cookie, sessionId, /意外退出/);

    const blip = await refuseWrites(h.db.url, "INSERT", ["agent_session_log"]);
    assert.equal((await send(h, cookie, sessionId, "c3", "第三句")).status, 202);
    await systemMessageMatching(h, cookie, sessionId, /启动失败/);
    await blip.restore();
    assert.deepEqual(
      (await queueOf(h, cookie, sessionId)).map((one) => one.text),
      ["排着的一句", "第三句"],
    );

    assert.equal((await send(h, cookie, sessionId, "c4", "第四句")).status, 202);
    await until("第四句没答", async () => said(await records(h, cookie, sessionId)).includes("第四句"));
    await idle(h, cookie, sessionId);
    assert.deepEqual(said(await records(h, cookie, sessionId)), [MESSAGE, "排着的一句", "第三句", "第四句"]);
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("收会话时日志没删掉:排队的消息只投一遍", async () => {
  const { h, cookie, sessionId, requests, close } = await startSessionHarness([
    { text: "没机会说完", usage: OK, release: NEVER },
    { text: "答一", usage: OK },
    { text: "答二", usage: OK },
    { text: "多出来的", usage: OK },
  ]);
  try {
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await requestsAtLeast(requests, 1);
    assert.equal((await send(h, cookie, sessionId, "c2", "排着的一句")).status, 202);
    await until("没排上", async () => (await queueOf(h, cookie, sessionId)).length === 1);
    await stop(h, cookie, sessionId);
    await idle(h, cookie, sessionId);
    const blip = await refuseWrites(h.db.url, "DELETE", ["agent_session_log"]);
    await disposeAgentSessions();
    await blip.restore();
    assert.deepEqual(await queueOf(h, cookie, sessionId), [{ mode: "followUp", text: "排着的一句" }]);

    assert.equal((await send(h, cookie, sessionId, "c3", "第三句")).status, 202);
    await until("第三句没答完", async () =>
      said(await records(h, cookie, sessionId)).includes("第三句"),
    );
    await idle(h, cookie, sessionId);
    assert.deepEqual(said(await records(h, cookie, sessionId)), [MESSAGE, "排着的一句", "第三句"]);
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("子进程被强杀:排队的消息看得见、清得掉,清掉的不再投", async () => {
  const { h, cookie, sessionId, requests, close } = await startSessionHarness([
    { text: "没机会说完", usage: OK, release: NEVER },
    { text: "答一", usage: OK },
    { text: "答二", usage: OK },
  ]);
  try {
    const store = openStore(h.db.url);
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await requestsAtLeast(requests, 1);
    assert.equal((await send(h, cookie, sessionId, "c2", "要清掉的一句")).status, 202);
    await until("排队那条没进日志", async () =>
      (await store.loadAgentSessionLog(sessionId)).some((row) => row.data.includes("要清掉的一句")),
    );
    for (const worker of sessionWorkers(process.pid)) process.kill(worker, "SIGKILL");
    await idle(h, cookie, sessionId);
    await systemMessageMatching(h, cookie, sessionId, /意外退出/);
    assert.deepEqual(await queueOf(h, cookie, sessionId), [{ mode: "followUp", text: "要清掉的一句" }]);

    const cleared = await fetch(`${h.serverUrl}/api/agent-sessions/${sessionId}/queue`, {
      method: "DELETE",
      headers: { cookie },
    });
    assert.deepEqual(await cleared.json(), { queue: [] });
    assert.equal((await send(h, cookie, sessionId, "c3", "第三句")).status, 202);
    await requestsAtLeast(requests, 3);
    await idle(h, cookie, sessionId);
    assert.deepEqual(said(await records(h, cookie, sessionId)), [MESSAGE, "第三句"]);
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("子进程被强杀之后删会话:沙箱也删掉", async () => {
  const { h, cookie, sessionId, deskbox, requests, close } = await startSessionHarness([
    { text: "先读", toolCall: READ, usage: OK },
    { text: "没机会说完", usage: OK, release: NEVER },
  ]);
  try {
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await requestsAtLeast(requests, 2);
    for (const worker of sessionWorkers(process.pid)) process.kill(worker, "SIGKILL");
    await idle(h, cookie, sessionId);
    assert.equal(deskbox!.boxes().length, 1);
    const deleted = await fetch(`${h.serverUrl}/api/agent-sessions/${sessionId}`, {
      method: "DELETE",
      headers: { cookie },
    });
    assert.equal(deleted.status, 204);
    await until("沙箱还在", () => deskbox!.boxes().length === 0);
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("工具结果里有半个 emoji:照样落库,会话接着答", async () => {
  const path = `${GITEA_REPO.owner}/${GITEA_REPO.repo}`;
  const { h, cookie, sessionId, requests, close } = await startSessionHarness([
    { text: "搜", toolCall: { name: "grep", args: { pattern: "needle", path } }, usage: OK },
    { text: "答完", usage: OK },
  ]);
  try {
    // grep 在第 500 个 UTF-16 单元处截断,正好切开这个 emoji。
    const start = `${path}/src/emoji.ts:1:`;
    writeFileSync(
      join(h.repo.dir, "src/emoji.ts"),
      `${"a".repeat(499 - start.length)}😀 needle ${"b".repeat(50)}\n`,
    );
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", h.repo.dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
        encoding: "utf8",
      }).trim();
    git("add", ".");
    git("commit", "-qm", "emoji");
    await openStore(h.db.url).setAgentSessionBaselines(sessionId, [
      { ...GITEA_REPO, sha: git("rev-parse", "HEAD"), branch: "main", kind: "branch" },
    ]);
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await requestsAtLeast(requests, 2);
    await idle(h, cookie, sessionId);
    const landed = await records(h, cookie, sessionId);
    assert.equal(messageRoles(landed).at(-1), "assistant");
    assert.match(JSON.stringify(landed), /a\ufffd… \[cut\]/);
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("旧版本服务只更新过基点:日志同样作废", async () => {
  const { h, sessionId, close } = await startSessionHarness([]);
  try {
    const store = openStore(h.db.url);
    const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 };
    const at = "2027-01-02T00:00:00.000Z";
    await store.appendAgentSessionLog(sessionId, [{ seq: 1, data: "一" }], []);
    // 主进程自己落的系统消息不算数:日志照样有效。
    await store.appendAgentSessionEntry(sessionId, { type: "custom", at, entry: { id: "a" }, usage });
    assert.equal((await store.loadAgentSessionLog(sessionId)).length, 1);
    await store.appendAgentSessionEntry(sessionId, { type: "custom_message", at, entry: { id: "b" }, usage });
    assert.deepEqual(await store.loadAgentSessionLog(sessionId), []);
  } finally {
    await close();
  }
});

test("真进程:SIGTERM 停在半路,重启后不用人发消息就答完,排着的那条也投出去;切回 Pi 之后清掉日志、接着聊,再切回来也接得上;每进程会话数前后不同不碍事", async () => {
  const { h, cookie, sessionId, deskbox, requests, close } = await startSessionHarness([
    { text: "没机会说完", usage: OK, release: NEVER },
    { text: "重启之后答完", usage: OK },
    { text: "排着的那条的回答", usage: OK },
    { text: "Pi 的回答", usage: OK },
    { text: "切回来之后的回答", usage: OK },
  ], { sessionsPerProcess: 4 });
  const dir = mkdtempSync(join(tmpdir(), "multireviewer-session-resume-"));
  testCleanups().push(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStore(h.db.url);
  const start = async (users: string, sessionsPerProcess = "") => {
    const main = spawnMain(dir, {
      ...process.env,
      MULTIREVIEWER_DATABASE_URL: h.db.url,
      MULTIREVIEWER_DATA_DIR: h.db.dataDir,
      MULTIREVIEWER_CACHE_DIR: join(dir, "worktrees"),
      MULTIREVIEWER_BASE_URL: "http://localhost:3000",
      MULTIREVIEWER_PORT: "0",
      MULTIREVIEWER_GITEA_URL: h.gitea.url,
      MULTIREVIEWER_GITEA_TOKEN: "bot-pat",
      MULTIREVIEWER_L3_USERS: users,
      MULTIREVIEWER_L3_SESSIONS_PER_PROCESS: sessionsPerProcess,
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
  /** 在这个进程上说一句,等它答完。`count` 是到那时假模型服务收到过的请求数。 */
  const ask = async (main: Awaited<ReturnType<typeof start>>, id: string, text: string, count: number) => {
    const at = { ...h, serverUrl: `http://127.0.0.1:${await main.listening}` };
    assert.equal((await send(at, cookie, sessionId, id, text)).status, 202);
    await requestsAtLeast(requests, count);
    await idle(at, cookie, sessionId);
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
    assert.deepEqual(await store.listUnfinishedAgentSessions(), []);

    // 名单里没有这个人了:留下的日志清掉,会话不动。
    await store.appendAgentSessionLog(sessionId, [{ seq: 1, data: "旧账" }], []);
    const third = await start("");
    await until("切回 Pi 之后日志还在", async () => (await store.listUnfinishedAgentSessions()).length === 0);
    assert.equal(requests.length, 3);
    await ask(third, "c3", "在 Pi 上说的", 4);
    assert.deepEqual(deskbox!.boxes(), []);
    await terminate(third);

    const fourth = await start("member", "4");
    await ask(fourth, "c4", "切回来说的", 5);
    assert.deepEqual(await store.listUnfinishedAgentSessions(), [sessionId]);
    assert.match(
      bodyOf(requests[4]!),
      new RegExp(`${MESSAGE}[^]*重启之后答完[^]*排着的一句[^]*在 Pi 上说的[^]*Pi 的回答[^]*切回来说的`),
    );
    await terminate(fourth);
  } finally {
    await disposeAgentSessions();
    await close();
  }
});
