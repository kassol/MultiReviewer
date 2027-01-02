/**
 * 接口回了 202 的消息不丢:服务或会话子进程在它交给模型之前被强杀,正文、图片与附件都还在,而且只跑
 * 一遍。两个引擎各跑一遍,走真进程——要验的正是「内存里的那一份没了」。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CREDENTIAL_MASTER_KEY_ENV } from "../src/panel/credential-crypto.ts";
import { disposeAgentSessions } from "../src/webhook/agent-session.ts";
import {
  bodyOf,
  engine,
  idle,
  MESSAGE,
  NEVER,
  POLL_ATTEMPTS,
  POLL_MS,
  queueOf,
  records,
  requestsAtLeast,
  send,
  startSessionHarness,
  stop,
  test,
} from "./support/agent-session.ts";
import { openStore } from "../src/review/store/index.ts";
import { testCleanups, withTestDb } from "./support/git-fixture.ts";
import { spawnMain } from "./support/main-process.ts";
import type { StubTurn } from "./support/model-stub.ts";
import { PANEL_CREDENTIAL_MASTER_KEY } from "./support/panel-harness.ts";

const OK = { input: 10, output: 2 };
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

type Harness = Awaited<ReturnType<typeof startSessionHarness>>;

/** 在 harness 那个库上起一个真的服务进程。`kill` 强杀它,会话子进程跟着退出。 */
async function startMain({ h, deskbox }: Harness) {
  const dir = mkdtempSync(join(tmpdir(), "multireviewer-session-crash-"));
  testCleanups().push(() => rmSync(dir, { recursive: true, force: true }));
  const main = spawnMain(dir, {
    ...process.env,
    MULTIREVIEWER_DATABASE_URL: h.db.url,
    MULTIREVIEWER_DATA_DIR: h.db.dataDir,
    MULTIREVIEWER_CACHE_DIR: join(dir, "worktrees"),
    MULTIREVIEWER_BASE_URL: "http://localhost:3000",
    MULTIREVIEWER_PORT: "0",
    MULTIREVIEWER_GITEA_URL: h.gitea.url,
    MULTIREVIEWER_GITEA_TOKEN: "bot-pat",
    [CREDENTIAL_MASTER_KEY_ENV]: PANEL_CREDENTIAL_MASTER_KEY,
    GITHUB_TOKEN: "",
    ...(deskbox === undefined
      ? {}
      : {
          MULTIREVIEWER_L3_USERS: "member",
          MULTIREVIEWER_DESKBOX_URL: deskbox.config.deskboxUrl,
          MULTIREVIEWER_DESKBOX_TOKEN: deskbox.config.deskboxToken,
          MULTIREVIEWER_DESKBOX_TARGET: deskbox.config.deskboxTarget,
        }),
  });
  testCleanups().push(() => void main.child.kill("SIGKILL"));
  const at = { ...h, serverUrl: `http://127.0.0.1:${await main.listening}` };
  return {
    at,
    kill: async () => {
      const exited = once(main.child, "exit");
      main.child.kill("SIGKILL");
      await exited;
    },
  };
}

async function upload(h: Harness["h"], cookie: string, sessionId: number) {
  const post = async (path: string, type: string, body: Buffer) => {
    const response = await fetch(`${h.serverUrl}/api/agent-sessions/${sessionId}/${path}`, {
      method: "POST",
      headers: { cookie, "content-type": type },
      body: new Uint8Array(body),
    });
    assert.equal(response.status, 201, await response.clone().text());
    return await response.json();
  };
  const { image } = (await post("images", "image/png", PNG)) as { image: { imageId: string } };
  const { file } = (await post("files?name=note.md", "text/plain", Buffer.from("附件里的那句话"))) as {
    file: { fileId: string };
  };
  return { images: [image.imageId], files: [file.fileId] };
}

const answers = (count: number): StubTurn[] =>
  Array.from({ length: count }, (_, at) => ({ text: `第 ${at + 1} 次回答`, usage: OK }));

/** 这句话在会话记录里作为用户消息出现了几次。 */
async function said(h: Harness["h"], cookie: string, sessionId: number, text: string): Promise<number> {
  return (await records(h, cookie, sessionId)).filter(
    ({ entry }) => entry.message?.role === "user" && JSON.stringify(entry.message.content).includes(text),
  ).length;
}

async function until(what: string, ready: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    if (await ready()) return;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  assert.fail(`等了 30 秒,${what}`);
}

test("回了 202 服务就被强杀:重启后接着投,图片与附件都在,只跑一遍", async () => {
  const harness = await startSessionHarness(answers(3), { input: ["text", "image"] });
  const { h, cookie, sessionId, requests, close } = harness;
  try {
    const attached = await upload(h, cookie, sessionId);
    const first = await startMain(harness);
    const body = JSON.stringify({ clientMessageId: "c1", text: MESSAGE, ...attached });
    const post = (at: Harness["h"]) =>
      fetch(`${at.serverUrl}/api/agent-sessions/${sessionId}/messages`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body,
      });
    assert.equal((await post(first.at)).status, 202);
    await first.kill();
    assert.equal(requests.length, 0);

    const second = await startMain(harness);
    if (engine() === "pi") {
      // 这个引擎不自己开跑:那一条在排队里看得见,跟着下一条消息一起投。
      assert.match((await queueOf(second.at, cookie, sessionId))[0]!.text, new RegExp(MESSAGE));
      assert.equal((await send(second.at, cookie, sessionId, "c2", "第二句")).status, 202);
    }
    await requestsAtLeast(requests, 1);
    const last = requests[0]!.messages.findLast((message) => message.role === "user")!;
    assert.match(last.content, new RegExp(MESSAGE));
    assert.match(last.content, /附件里的那句话/);
    assert.equal(last.images?.length, 1);

    // 面板重发同一条:回第一次的受理结果,不再跑。
    assert.equal((await post(second.at)).status, 202);
    // 上面已经发过的那一遍,这一次同样是重发。
    assert.equal((await send(second.at, cookie, sessionId, "c2", "第二句")).status, 202);
    await until("第二句没落库", async () => (await said(second.at, cookie, sessionId, "第二句")) === 1);
    await idle(second.at, cookie, sessionId);
    assert.deepEqual(await queueOf(second.at, cookie, sessionId), []);
    assert.equal(await said(second.at, cookie, sessionId, MESSAGE), 1);
    await second.kill();
  } finally {
    await close();
  }
});

test("跑着的时候排了一条,服务被强杀:重启后它还在,只投一次", async () => {
  const harness = await startSessionHarness([
    { text: "没机会说完", usage: OK, release: NEVER },
    ...answers(4),
  ]);
  const { cookie, sessionId, requests, close } = harness;
  try {
    const first = await startMain(harness);
    assert.equal((await send(first.at, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await requestsAtLeast(requests, 1);
    await until("第一条没落库", async () => (await said(first.at, cookie, sessionId, MESSAGE)) === 1);
    assert.equal((await send(first.at, cookie, sessionId, "c2", "排着的一句")).status, 202);
    await first.kill();

    const second = await startMain(harness);
    assert.equal((await send(second.at, cookie, sessionId, "c3", "重启之后说的")).status, 202);
    await until("重启之后说的那句没落库", async () => (await said(second.at, cookie, sessionId, "重启之后说的")) === 1);
    await idle(second.at, cookie, sessionId);
    for (const text of [MESSAGE, "排着的一句"]) {
      assert.equal(await said(second.at, cookie, sessionId, text), 1, text);
    }
    assert.match(bodyOf(requests.at(-1)!), /排着的一句[^]*重启之后说的/);
    assert.deepEqual(await queueOf(second.at, cookie, sessionId), []);
    await second.kill();
  } finally {
    await close();
  }
});

/** 这个测试进程底下的会话子进程。 */
function sessionWorkers(): number[] {
  return execFileSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8" })
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((words) => Number(words[1]) === process.pid && words.join(" ").includes("session-worker"))
    .map((words) => Number(words[0]));
}

test("回了 202 会话子进程就被强杀:消息留在排队里看得见,下一条消息带上它,只跑一遍", async () => {
  const { h, cookie, sessionId, requests, close } = await startSessionHarness(answers(3));
  try {
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await until("子进程没起来", async () => sessionWorkers().length > 0);
    for (const worker of sessionWorkers()) process.kill(worker, "SIGKILL");
    await until("没回到空闲", async () => (await queueOf(h, cookie, sessionId)).length === 1);
    assert.equal((await queueOf(h, cookie, sessionId))[0]!.text, MESSAGE);
    assert.equal(requests.length, 0);

    assert.equal((await send(h, cookie, sessionId, "c2", "第二句")).status, 202);
    await until("第二句没落库", async () => (await said(h, cookie, sessionId, "第二句")) === 1);
    await idle(h, cookie, sessionId);
    assert.equal(await said(h, cookie, sessionId, MESSAGE), 1);
    assert.match(bodyOf(requests.at(-1)!), new RegExp(`${MESSAGE}[^]*第二句`));
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("写工具已经写下、结果还没落库时服务被强杀:重启后不再写一遍", async () => {
  const create = { name: "tracker_create_spec", args: { title: "报销单可以撤回", body: "正文" } };
  const harness = await startSessionHarness([{ text: "写下", toolCall: create, usage: OK }, ...answers(3)]);
  const { h, cookie, sessionId, productId, requests, close } = harness;
  try {
    // 工具结果落库那一笔停在半路。
    await withTestDb(h.db.url, async (sql) => {
      await sql(`CREATE FUNCTION hold_result() RETURNS trigger LANGUAGE plpgsql AS
        'BEGIN IF NEW.entry->''message''->>''role'' = ''toolResult'' THEN PERFORM pg_sleep(60); END IF; RETURN NEW; END'`);
      await sql(`CREATE TRIGGER hold_result BEFORE INSERT ON agent_session_entry
        FOR EACH ROW EXECUTE FUNCTION hold_result()`);
    });
    const held = "FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'PgSleep'";
    const first = await startMain(harness);
    assert.equal((await send(first.at, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await until("工具结果那一笔没停住", async () =>
      (await withTestDb(h.db.url, (sql) => sql(`SELECT 1 ${held}`))).length === 1,
    );
    const store = openStore(h.db.url);
    assert.equal((await store.listProductSpecs(productId)).length, 1);
    await first.kill();
    await withTestDb(h.db.url, async (sql) => {
      await sql(`SELECT pg_terminate_backend(pid) ${held}`);
      await sql("DROP TRIGGER hold_result ON agent_session_entry");
    });

    const second = await startMain(harness);
    assert.equal((await send(second.at, cookie, sessionId, "c2", "第二句")).status, 202);
    await until("第二句没落库", async () => (await said(second.at, cookie, sessionId, "第二句")) === 1);
    await idle(second.at, cookie, sessionId);
    assert.equal((await store.listProductSpecs(productId)).length, 1);
    assert.equal(await said(second.at, cookie, sessionId, MESSAGE), 1);
    // 结果没留下,模型看得到那次调用断在半路,由它去查写没写成。
    const dangling = JSON.stringify(requests.at(-1)!.messages);
    assert.match(dangling, engine() === "pi" ? /No result provided/ : /interrupted and may have partially run/);
    await second.kill();
  } finally {
    await close();
  }
});

test("跑着的时候排了一条,会话子进程被强杀:它留在排队里看得见,只投一次", async () => {
  const { h, cookie, sessionId, requests, close } = await startSessionHarness([
    { text: "没机会说完", usage: OK, release: NEVER },
    ...answers(4),
  ]);
  try {
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await requestsAtLeast(requests, 1);
    await until("第一条没落库", async () => (await said(h, cookie, sessionId, MESSAGE)) === 1);
    assert.equal((await send(h, cookie, sessionId, "c2", "排着的一句")).status, 202);
    for (const worker of sessionWorkers()) process.kill(worker, "SIGKILL");
    await idle(h, cookie, sessionId);
    assert.deepEqual(await queueOf(h, cookie, sessionId), [{ mode: "followUp", text: "排着的一句" }]);

    assert.equal((await send(h, cookie, sessionId, "c3", "第三句")).status, 202);
    await until("第三句没落库", async () => (await said(h, cookie, sessionId, "第三句")) === 1);
    await idle(h, cookie, sessionId);
    for (const text of [MESSAGE, "排着的一句"]) {
      assert.equal(await said(h, cookie, sessionId, text), 1, text);
    }
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

/** 停住会话子进程,做一件事,再强杀它:它来不及处理这期间收到的指令。 */
async function whileFrozen(act: () => Promise<Response>): Promise<Response> {
  const workers = sessionWorkers();
  for (const worker of workers) process.kill(worker, "SIGSTOP");
  const acting = act();
  // 旧写法此刻就回了;要等确认的写法等到子进程没了才回。
  await Promise.race([acting, new Promise((resolve) => setTimeout(resolve, 1000))]);
  // 有的写法自己就把它收掉了。
  for (const worker of sessionWorkers().filter((pid) => workers.includes(pid))) process.kill(worker, "SIGKILL");
  return acting;
}

for (const when of ["跑着的时候", "第一笔还没落库"] as const) {
  for (const action of ["清空", "停止"] as const) {
    test(`${when}${action}回了 200,子进程没来得及处理就没了:重启后不把它跑起来`, async () => {
      // 重启之后的请求都答:留着不该投的消息,它就会跟着投出去。
      const harness = await startSessionHarness([
        ...(when === "跑着的时候" ? [{ text: "没机会说完", usage: OK, release: NEVER }] : []),
        ...answers(4),
      ]);
      const { h, cookie, sessionId, requests, close } = harness;
      try {
        assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
        if (when === "跑着的时候") await requestsAtLeast(requests, 1);
        else await until("子进程没起来", async () => sessionWorkers().length > 0);
        assert.equal((await send(h, cookie, sessionId, "c2", "不要的一句")).status, 202);
        if (when === "跑着的时候") {
          const store = openStore(h.db.url);
          await until("排着的那条没进日志", async () =>
            (await store.loadAgentSessionLog(sessionId)).some((row) => row.data.includes("不要的一句")),
          );
        }
        const url = `${h.serverUrl}/api/agent-sessions/${sessionId}`;
        const response = await whileFrozen(() =>
          action === "清空"
            ? fetch(`${url}/queue`, { method: "DELETE", headers: { cookie } })
            : fetch(`${url}/stop`, { method: "POST", headers: { cookie } }),
        );
        assert.equal(response.status, 200);
        const texts = ((await response.json()) as { queue: { text: string }[] }).queue.map(({ text }) => text);
        assert.equal(texts.includes("不要的一句"), action === "停止");
        await idle(h, cookie, sessionId);
        await disposeAgentSessions();
        const before = requests.length;

        const main = await startMain(harness);
        await new Promise((resolve) => setTimeout(resolve, 5000));
        for (const request of requests.slice(before)) assert.ok(!bodyOf(request).includes("不要的一句"));
        if (action === "停止") {
          assert.equal(requests.length, before);
          // 停止不丢排队的:下一条消息带上它们。
          assert.equal((await send(main.at, cookie, sessionId, "c3", "接着来")).status, 202);
          await until("排着的没投", async () => (await said(main.at, cookie, sessionId, "不要的一句")) === 1);
          assert.equal(await said(main.at, cookie, sessionId, MESSAGE), 1);
        }
        await main.kill();
      } finally {
        await disposeAgentSessions();
        await close();
      }
    }, ["agent-loop"]);
  }
}

test("停止之后服务被强杀:重启后不自己接着跑,排着的等下一条消息", async () => {
  const harness = await startSessionHarness([{ text: "没机会说完", usage: OK, release: NEVER }, ...answers(4)]);
  const { cookie, sessionId, requests, close } = harness;
  try {
    const first = await startMain(harness);
    assert.equal((await send(first.at, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await requestsAtLeast(requests, 1);
    assert.equal((await send(first.at, cookie, sessionId, "c2", "排着的一句")).status, 202);
    await stop(first.at, cookie, sessionId);
    await first.kill();

    const second = await startMain(harness);
    await new Promise((resolve) => setTimeout(resolve, 4000));
    assert.equal(requests.length, 1);
    assert.deepEqual((await queueOf(second.at, cookie, sessionId)).map(({ text }) => text), ["排着的一句"]);
    await second.kill();
  } finally {
    await close();
  }
});

test("两条消息同时把会话叫起来:先前留着的先投", async () => {
  const { h, cookie, sessionId, close } = await startSessionHarness(answers(6));
  try {
    const store = openStore(h.db.url);
    await store.putAgentSessionPendingMessages(sessionId, [{ mode: "followUp", text: "先前留着的" }]);
    const waiting = "SELECT 1 FROM pg_locks WHERE NOT granted AND relation = 'agent_session_message'::regclass";
    const sending = await withTestDb(h.db.url, async (sql) => {
      await sql("BEGIN");
      await sql("LOCK TABLE agent_session_message IN SHARE ROW EXCLUSIVE MODE");
      const both = ["甲", "乙"].map((text) => send(h, cookie, sessionId, text, text));
      await until("两笔受理没在等锁", async () => (await sql(waiting)).length === 2);
      await sql("COMMIT");
      return { both };
    });
    for (const response of await Promise.all(sending.both)) assert.equal(response.status, 202);
    const said = async () =>
      (await records(h, cookie, sessionId)).flatMap(({ entry }) => {
        const text = JSON.stringify(entry.message?.content);
        return entry.message?.role === "user" ? ["先前留着的", "甲", "乙"].filter((one) => text.includes(one)) : [];
      });
    await until("三条没都落库", async () => (await said()).length === 3);
    assert.equal((await said())[0], "先前留着的");
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("写工具等人的那句话落了库才写:没落库就强杀,重启重跑也只写一份", async () => {
  const create = {
    text: "写下",
    toolCall: { name: "tracker_create_spec", args: { title: "报销单可以撤回", body: "正文" } },
    usage: OK,
  };
  const harness = await startSessionHarness([create, create, ...answers(5)]);
  const { h, cookie, sessionId, productId, requests, close } = harness;
  try {
    await withTestDb(h.db.url, async (sql) => {
      await sql(`CREATE FUNCTION hold_user() RETURNS trigger LANGUAGE plpgsql AS
        'BEGIN IF NEW.entry->''message''->>''role'' = ''user'' THEN PERFORM pg_sleep(60); END IF; RETURN NEW; END'`);
      await sql(`CREATE TRIGGER hold_user BEFORE INSERT ON agent_session_entry
        FOR EACH ROW EXECUTE FUNCTION hold_user()`);
    });
    const held = "FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'PgSleep'";
    const store = openStore(h.db.url);
    const first = await startMain(harness);
    assert.equal((await send(first.at, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await requestsAtLeast(requests, 1);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    assert.equal((await store.listProductSpecs(productId)).length, 0);
    await first.kill();
    await withTestDb(h.db.url, async (sql) => {
      await sql(`SELECT pg_terminate_backend(pid) ${held}`);
      await sql("DROP TRIGGER hold_user ON agent_session_entry");
    });

    const second = await startMain(harness);
    assert.equal((await send(second.at, cookie, sessionId, "c2", "第二句")).status, 202);
    await until("第二句没落库", async () => (await said(second.at, cookie, sessionId, "第二句")) === 1);
    await idle(second.at, cookie, sessionId);
    assert.equal((await store.listProductSpecs(productId)).length, 1);
    await second.kill();
  } finally {
    await close();
  }
}, ["pi"]);

test("提问的答案回了 202 服务就被强杀:重启后它仍排在先前留着的前面", async () => {
  const { promise: asked, resolve: ask } = Promise.withResolvers<void>();
  const round = {
    name: "ask_question_round",
    args: {
      questions: [
        {
          title: "撤回时限",
          body: "多久之内可以撤回",
          options: [
            { text: "当天", recommended: true },
            { text: "当月", recommended: false },
          ],
          multiple: false,
        },
      ],
    },
  };
  const harness = await startSessionHarness([{ text: "先问", toolCall: round, usage: OK, release: asked }, ...answers(6)]);
  const { cookie, sessionId, requests, close } = harness;
  try {
    const first = await startMain(harness);
    assert.equal((await send(first.at, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await requestsAtLeast(requests, 1);
    assert.equal((await send(first.at, cookie, sessionId, "c2", "排着的一句")).status, 202);
    ask();
    await until("没抛出提问", async () =>
      (await records(first.at, cookie, sessionId)).some(({ type, entry }) => type === "custom" && JSON.stringify(entry).includes("撤回时限")),
    );
    await idle(first.at, cookie, sessionId);
    const seq = (await records(first.at, cookie, sessionId)).find(
      ({ type, entry }) => type === "custom" && JSON.stringify(entry).includes("撤回时限"),
    )!.seq;
    await first.kill();

    const second = await startMain(harness);
    assert.equal((await send(second.at, cookie, sessionId, "c3", "答案是当天", undefined, undefined, seq)).status, 202);
    await second.kill();

    const third = await startMain(harness);
    assert.equal((await send(third.at, cookie, sessionId, "c4", "后来的一句")).status, 202);
    await until("后来的一句没落库", async () => (await said(third.at, cookie, sessionId, "后来的一句")) === 1);
    await idle(third.at, cookie, sessionId);
    assert.match(bodyOf(requests.at(-1)!), new RegExp(`${MESSAGE}[^]*答案是当天[^]*排着的一句[^]*后来的一句`));
    await third.kill();
  } finally {
    await close();
  }
}, ["pi"]);

test("刚受理就停止,接着服务被强杀:重启后它不再跑,对话里看得到人说过它", async () => {
  const harness = await startSessionHarness(answers(4));
  const { cookie, sessionId, requests, close } = harness;
  try {
    const first = await startMain(harness);
    assert.equal((await send(first.at, cookie, sessionId, "c1", "不该跑的一句")).status, 202);
    await stop(first.at, cookie, sessionId);
    await first.kill();
    const before = requests.length;

    const second = await startMain(harness);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    assert.equal(requests.length, before);
    assert.deepEqual(await queueOf(second.at, cookie, sessionId), []);
    assert.equal(await said(second.at, cookie, sessionId, "不该跑的一句"), 1);
    assert.equal((await send(second.at, cookie, sessionId, "c2", "第二句")).status, 202);
    await until("第二句没落库", async () => (await said(second.at, cookie, sessionId, "第二句")) === 1);
    await idle(second.at, cookie, sessionId);
    // 只跑第二句那一次。
    assert.equal(requests.length, before + 1);
    await second.kill();
  } finally {
    await close();
  }
});
