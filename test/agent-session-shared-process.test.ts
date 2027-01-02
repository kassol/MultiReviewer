/**
 * 几个 agent-loop 会话共用一个子进程:互不串密钥、目录、附件与工具,一个出错、停止或关闭不碰别人,
 * 进程没了全部照日志续上,都空闲了进程退出。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test as nodeTest } from "node:test";

import { DESKBOX_TOKEN_ENV } from "../src/reviewer/env.ts";
import { SessionHosts } from "../src/reviewer/session-host.ts";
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
  startTestDeskbox,
  stop,
  systemMessageMatching,
  test as onEngines,
} from "./support/agent-session.ts";
import { makeRepo, testCleanups, withTestDb } from "./support/git-fixture.ts";
import { type StubRequest, type StubTurn, startModelStub } from "./support/model-stub.ts";
import { openSeat } from "./support/session-seat.ts";

const OK = { input: 10, output: 2 };
const WORKER = new URL("../src/reviewer/session-worker-l3.ts", import.meta.url).pathname;

function test(name: string, run: () => Promise<void>): void {
  onEngines(name, async () => {
    assert.equal(engine(), "agent-loop");
    await run();
  }, ["agent-loop"]);
}

function sessionWorkers(): number[] {
  return execFileSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8" })
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((words) => Number(words[1]) === process.pid && words.join(" ").includes("session-worker"))
    .map((words) => Number(words[0]));
}

async function until(what: string, ready: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    if (await ready()) return;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  assert.fail(`等了 30 秒,${what}`);
}

/** 说这句话的那个会话发来的请求。 */
const from = (text: string) => (request: StubRequest) => bodyOf(request).includes(text);

/** 每个会话一句话,模型先不答,`later` 是之后按会话认领的回答。 */
const held = (texts: readonly string[], later: readonly string[] = []): StubTurn[] => [
  ...texts.map((text) => ({ text: "没机会说完", usage: OK, release: NEVER, match: from(text) })),
  ...texts.flatMap((text) => later.map((answer) => ({ text: `${answer}${text}`, usage: OK, match: from(text) }))),
];

type Harness = Awaited<ReturnType<typeof startSessionHarness>>;

/** 人说过的话与模型答完的话,按落库的顺序。 */
async function spoken({ h, cookie }: Harness, sessionId: number): Promise<string[]> {
  return (await records(h, cookie, sessionId)).flatMap(({ entry }) => {
    const { role = "", content = "" } = entry.message ?? {};
    if (role !== "user" && role !== "assistant") return [];
    if (typeof content === "string") return [content];
    return (content as { type: string; text?: string }[]).flatMap((part) => part.text ?? []);
  });
}

// 失败的用例不留子进程:它们会让这个测试进程退不出去。
afterEach(() => {
  for (const worker of sessionWorkers()) process.kill(worker, "SIGKILL");
});

/* ─────────────── 子进程那一侧 ─────────────── */

async function seats(perProcess: number) {
  const deskbox = await startTestDeskbox();
  const hosts = new SessionHosts(
    WORKER,
    { [DESKBOX_TOKEN_ENV]: deskbox.config.deskboxToken },
    perProcess,
  );
  let next = 0;
  const repoOf = (name: string, text: string) => {
    const made = makeRepo({ base: { "a.txt": "base\n" }, head: { "a.txt": `${text}\n` } });
    testCleanups().push(() => made.cleanup());
    deskbox.addRepo(name, made.dir);
    const [owner, repo] = name.split("/");
    return { owner: owner!, repo: repo!, sha: made.headSha };
  };
  const at = () => ({
    url: deskbox.config.deskboxUrl,
    target: deskbox.config.deskboxTarget,
    root: deskbox.root(++next),
  });
  return { hosts, repoOf, at };
}

nodeTest("两个会话各用各的密钥、仓库、附件与工具;密钥不在进程环境里", async () => {
  const { hosts, repoOf, at } = await seats(2);
  const dir = mkdtempSync(join(tmpdir(), "multireviewer-shared-"));
  testCleanups().push(() => rmSync(dir, { recursive: true, force: true }));
  const sides = await Promise.all(
    (["甲", "乙"] as const).map(async (who, index) => {
      const repo = repoOf(`acme/${index === 0 ? "first" : "second"}`, `${who}的代码`);
      const path = join(dir, `${who}.txt`);
      writeFileSync(path, `${who}的附件\n`.repeat(6000));
      const file = {
        type: "file-ref" as const, fileId: `file-${index}`, name: `${who}.txt`, path,
        bytes: readFileSync(path).byteLength, lines: 6000,
      };
      const reads = [`${repo.owner}/${repo.repo}/a.txt`, `attachments/file-${index}.txt`, `attachments/file-${1 - index}.txt`];
      const model = await startModelStub([
        { toolCalls: reads.map((one) => ({ name: "read", args: { path: one } })), usage: OK },
        { text: `${who}答完`, usage: OK },
      ]);
      const seat = await openSeat(hosts, {
        name: who, baseUrl: model.baseUrl, apiKey: `key-of-session-${index}`, deskbox: at(),
        repos: [repo], files: [file], purpose: index === 0 ? "product-survey" : "requirement-breakdown",
      });
      return { who, model, seat };
    }),
  );
  assert.equal(sides[0]!.seat.child.pid, sides[1]!.seat.child.pid);
  const environment = readFileSync(`/proc/${sides[0]!.seat.child.pid}/environ`, "utf8");
  assert.doesNotMatch(environment, /key-of-session|MODEL_API_KEY/);

  for (const { who, seat } of sides) seat.say(`${who}的问题`);
  await Promise.all(sides.map(({ seat }) => seat.idle()));
  for (const [index, { who, model }] of sides.entries()) {
    const other = sides[1 - index]!.who;
    assert.equal(model.requests.length, 2);
    for (const request of model.requests) {
      assert.equal(request.authorization, `Bearer key-of-session-${index}`);
      assert.ok(!bodyOf(request).includes(`${other}的`), `${who}看到了${other}的内容`);
    }
    const [code, own, foreign] = model.requests[1]!.messages.filter(({ role }) => role === "tool");
    assert.match(code!.content, new RegExp(`${who}的代码`));
    assert.match(own!.content, new RegExp(`${who}的附件`));
    assert.doesNotMatch(foreign!.content, /的附件/);
  }
  const tools = sides.map(({ model }) => model.requests[0]!.tools);
  assert.ok(tools[0]!.includes("complete_survey") && !tools[0]!.includes("tracker_create_spec"));
  assert.ok(!tools[1]!.includes("complete_survey") && tools[1]!.includes("tracker_create_spec"));
  await Promise.all(sides.map(({ seat }) => seat.close()));
});

nodeTest("一个会话里没接住的错误只带走它自己", async () => {
  // 请求打到 /boom 的那个会话,在之后的定时器里抛错。
  const preload = `const real = fetch; globalThis.fetch = (...args) => {
    if (String(args[0]?.url ?? args[0]).includes("/boom")) setTimeout(() => { throw new Error("boom with key-of-bad"); }, 5);
    return real(...args); };`;
  const before = process.env["NODE_OPTIONS"];
  process.env["NODE_OPTIONS"] = `--import=data:text/javascript,${encodeURIComponent(preload)}`;
  const { hosts, at } = await seats(4);
  const model = await startModelStub([
    { text: "没机会说完", usage: OK, release: NEVER, match: from("坏的") },
    { text: "没机会说完", usage: OK, release: NEVER, match: from("停掉的") },
    { text: "好的答完", usage: OK, match: from("好的") },
  ]);
  const open = (name: string, baseUrl = model.baseUrl) =>
    openSeat(hosts, { name, baseUrl, apiKey: `key-of-${name}`, deskbox: at(), repos: [] });
  try {
    const good = await open("good");
    const bad = await open("bad", `${model.baseUrl}/boom`);
    const stopped = await open("stopped");
    assert.equal(bad.child.pid, good.child.pid);
    stopped.say("停掉的");
    bad.say("坏的");
    assert.deepEqual(await bad.gone, { code: 1, signal: null });
    stopped.stop();
    await stopped.idle();
    good.say("好的");
    await good.idle();
    assert.match(JSON.stringify(good.stored.entries), /好的答完/);
    await Promise.all([good.close(), stopped.close()]);
    await until("进程还在", () => sessionWorkers().length === 0);
  } finally {
    if (before === undefined) delete process.env["NODE_OPTIONS"];
    else process.env["NODE_OPTIONS"] = before;
  }
});

nodeTest("进程卡住时扔掉一个会话:整个进程强杀,别的会话知道进程没了,照日志接着跑", async () => {
  const { hosts, at } = await seats(4);
  const model = await startModelStub([
    { text: "没机会说完", usage: OK, release: NEVER },
    { text: "接着答完", usage: OK },
  ]);
  const open = (name: string, stored?: Parameters<typeof openSeat>[1]["stored"]) =>
    openSeat(hosts, {
      name, baseUrl: model.baseUrl, apiKey: "key", deskbox: at(), repos: [],
      ...(stored === undefined ? {} : { stored }),
    });
  const stuck = await open("stuck");
  const other = await open("other");
  other.say("另一个会话的问题");
  await until("没发请求", () => model.requests.length === 1);
  process.kill(stuck.child.pid!, "SIGSTOP");
  stuck.child.kill("SIGKILL");
  assert.deepEqual(await other.gone, { code: null, signal: "SIGKILL" });
  assert.equal(other.child.lostWithHost, true);
  const again = await open("other", other.stored);
  await again.idle();
  assert.match(JSON.stringify(again.stored.entries), /接着答完/);
  assert.equal(again.stored.entries.filter(({ message }) => message?.role === "user").length, 1);
  await again.close();
});

/* ─────────────── 连同主进程 ─────────────── */

test("共用的进程被强杀:全部会话自动续上,在跑的、排着的、刚受理的都只投一遍", async () => {
  const texts = ["第一个会话", "第二个会话", "第三个会话"];
  const harness = await startSessionHarness(held(texts, ["一答", "二答", "三答"]), {
    extraSessions: 2,
    sessionsPerProcess: 4,
  });
  const { h, cookie, sessionId, extraSessionIds, requests, close } = harness;
  const ids = [sessionId, ...extraSessionIds];
  try {
    for (const [index, id] of ids.entries()) {
      assert.equal((await send(h, cookie, id, `a${index}`, texts[index]!)).status, 202);
    }
    await requestsAtLeast(requests, 3);
    const [worker, ...more] = sessionWorkers();
    assert.deepEqual(more, []);
    for (const [index, id] of ids.entries()) {
      assert.equal((await send(h, cookie, id, `b${index}`, `排着的${texts[index]}`)).status, 202);
    }
    // 停住它:再受理的这几条已经回了 202,进不了日志。
    process.kill(worker!, "SIGSTOP");
    for (const [index, id] of ids.entries()) {
      assert.equal((await send(h, cookie, id, `c${index}`, `刚受理的${texts[index]}`)).status, 202);
    }
    process.kill(worker!, "SIGKILL");

    for (const [index, id] of ids.entries()) {
      const text = texts[index]!;
      await until(`${text}没续完`, async () => (await spoken(harness, id)).includes(`三答${text}`));
      await idle(h, cookie, id);
      assert.deepEqual(await spoken(harness, id), [
        text, `一答${text}`, `排着的${text}`, `二答${text}`, `刚受理的${text}`, `三答${text}`,
      ]);
      assert.deepEqual(await queueOf(h, cookie, id), []);
    }
    assert.equal(requests.length, 12);
    assert.equal(sessionWorkers().length, 1);
    await withTestDb(h.db.url, async (sql) => {
      assert.deepEqual(await sql("SELECT 1 FROM agent_session_pending_message"), []);
    });
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("接着跑的那一次进程又没了:停下来等人,不一直重来", async () => {
  const texts = ["第一个会话", "第二个会话"];
  const harness = await startSessionHarness([...held(texts), ...held(texts, ["答"])], {
    extraSessions: 1,
    sessionsPerProcess: 4,
  });
  const { h, cookie, sessionId, extraSessionIds, requests, close } = harness;
  const ids = [sessionId, ...extraSessionIds];
  try {
    for (const [index, id] of ids.entries()) await send(h, cookie, id, `a${index}`, texts[index]!);
    await requestsAtLeast(requests, 2);
    process.kill(sessionWorkers()[0]!, "SIGKILL");
    await requestsAtLeast(requests, 4);
    process.kill(sessionWorkers()[0]!, "SIGKILL");
    for (const id of ids) {
      await systemMessageMatching(h, cookie, id, /没做完的下次发消息时接着做/);
      await idle(h, cookie, id);
    }
    assert.deepEqual(sessionWorkers(), []);
    assert.equal(requests.length, 4);
    assert.equal((await send(h, cookie, sessionId, "b", "第一个会话还在吗")).status, 202);
    await until("没接着答", async () => (await spoken(harness, sessionId)).includes(`答${texts[0]}`));
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("一个会话写不进库、一个被停止、一个被删:同进程的另一个照常答完", async () => {
  const texts = ["写不进的", "停掉的", "删掉的"];
  const release = Promise.withResolvers<void>();
  const harness = await startSessionHarness(
    [...held(texts), { text: "照常答完", usage: OK, release: release.promise, match: from("照常的") }],
    { extraSessions: 3, sessionsPerProcess: 4 },
  );
  const { h, cookie, sessionId, extraSessionIds, requests, close } = harness;
  const ids = [sessionId, ...extraSessionIds];
  try {
    for (const [index, text] of [...texts, "照常的"].entries()) {
      assert.equal((await send(h, cookie, ids[index]!, `a${index}`, text)).status, 202);
    }
    await requestsAtLeast(requests, 4);
    const before = sessionWorkers();
    assert.equal(before.length, 1);
    await withTestDb(h.db.url, async (sql) => {
      await sql("CREATE FUNCTION refuse() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'db blip'; END $$ LANGUAGE plpgsql");
      await sql(`CREATE TRIGGER refuse BEFORE INSERT ON agent_session_log FOR EACH ROW WHEN (NEW.session_id = ${ids[0]}) EXECUTE FUNCTION refuse()`);
    });
    assert.equal((await send(h, cookie, ids[0]!, "b", "写不进的第二句")).status, 202);
    await stop(h, cookie, ids[1]!);
    const deleted = await fetch(`${h.serverUrl}/api/agent-sessions/${ids[2]}`, { method: "DELETE", headers: { cookie } });
    assert.equal(deleted.status, 204);
    await systemMessageMatching(h, cookie, ids[0]!, /没做完的下次发消息时接着做/);
    await idle(h, cookie, ids[1]!);
    assert.deepEqual((await queueOf(h, cookie, ids[0]!)).map(({ text }) => text), ["写不进的第二句"]);

    release.resolve();
    await idle(h, cookie, ids[3]!);
    assert.deepEqual(await spoken(harness, ids[3]!), ["照常的", "照常答完"]);
    assert.deepEqual(sessionWorkers(), before);
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("停止没等到子进程确认:只收掉那一个会话,它停住不再跑,同进程的另一个照常答完", async () => {
  const release = Promise.withResolvers<void>();
  const harness = await startSessionHarness(
    [...held(["停掉的"]), { text: "照常答完", usage: OK, release: release.promise, match: from("照常的") }],
    { extraSessions: 1, sessionsPerProcess: 4 },
  );
  const { h, cookie, sessionId, extraSessionIds, requests, close } = harness;
  const other = extraSessionIds[0]!;
  try {
    await send(h, cookie, sessionId, "a", "停掉的");
    await send(h, cookie, other, "b", "照常的");
    await requestsAtLeast(requests, 2);
    const before = sessionWorkers();
    // 停止那一笔日志写不进去:子进程扔掉这个会话,主进程照库里的状态停。
    await withTestDb(h.db.url, async (sql) => {
      await sql("CREATE FUNCTION refuse() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'db blip'; END $$ LANGUAGE plpgsql");
      await sql(`CREATE TRIGGER refuse BEFORE INSERT ON agent_session_log FOR EACH ROW WHEN (NEW.session_id = ${sessionId}) EXECUTE FUNCTION refuse()`);
    });
    await stop(h, cookie, sessionId);
    await systemMessageMatching(h, cookie, sessionId, /人点了停止/);
    await idle(h, cookie, sessionId);
    release.resolve();
    await idle(h, cookie, other);
    assert.deepEqual(await spoken(harness, other), ["照常的", "照常答完"]);
    assert.deepEqual(await spoken(harness, sessionId), ["停掉的"]);
    assert.deepEqual(sessionWorkers(), before);
    assert.equal(requests.length, 2);
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("共用的进程没了、正要自动接着跑时点停止或清空:停掉的不再跑,清掉的不再投,别的照常续上", async () => {
  const texts = ["停掉的", "清空的", "照常的"];
  const harness = await startSessionHarness(
    [...held(texts), ...["清空的", "照常的"].map((text) => ({ text: `答${text}`, usage: OK, match: from(text) }))],
    { extraSessions: 2, sessionsPerProcess: 4 },
  );
  const { h, cookie, sessionId, extraSessionIds, requests, close } = harness;
  const [stopped, cleared, other] = [sessionId, ...extraSessionIds] as [number, number, number];
  try {
    for (const [index, id] of [stopped, cleared, other].entries()) {
      await send(h, cookie, id, `a${index}`, texts[index]!);
    }
    await requestsAtLeast(requests, 3);
    for (const id of [stopped, cleared]) await send(h, cookie, id, `b${id}`, "排着的一句");
    // 收尾那条系统消息写不进去:这两个会话停在「正要接着跑」。
    await withTestDb(h.db.url, async (sql) => {
      await sql("CREATE FUNCTION refuse() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'db blip'; END $$ LANGUAGE plpgsql");
      await sql(`CREATE TRIGGER refuse BEFORE INSERT ON agent_session_entry FOR EACH ROW WHEN (NEW.session_id <> ${other}) EXECUTE FUNCTION refuse()`);
    });
    process.kill(sessionWorkers()[0]!, "SIGKILL");
    await until("照常的没续完", async () => (await spoken(harness, other)).includes("答照常的"));
    const stopping = stop(h, cookie, stopped);
    const clearing = fetch(`${h.serverUrl}/api/agent-sessions/${cleared}/queue`, { method: "DELETE", headers: { cookie } });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await withTestDb(h.db.url, (sql) => sql("DROP TRIGGER refuse ON agent_session_entry"));
    await stopping;
    assert.equal((await clearing).status, 200);

    await until("清空的没续完", async () => (await spoken(harness, cleared)).includes("答清空的"));
    await idle(h, cookie, cleared);
    await idle(h, cookie, stopped);
    assert.deepEqual(await spoken(harness, cleared), ["清空的", "答清空的"]);
    assert.deepEqual(await spoken(harness, stopped), ["停掉的"]);
    assert.deepEqual((await queueOf(h, cookie, stopped)).map(({ text }) => text), ["排着的一句"]);
    assert.equal(requests.length, 5);
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("会话都空闲回收之后进程退出,下一条消息再起一个,从记录重建", async () => {
  const harness = await startSessionHarness(
    [1, 2, 3].map((at) => ({ text: `第 ${at} 答`, usage: OK })),
    { extraSessions: 1, sessionsPerProcess: 4, idleReclaimMs: 300 },
  );
  const { h, cookie, sessionId, extraSessionIds, requests, deskbox, close } = harness;
  try {
    await send(h, cookie, sessionId, "a", MESSAGE);
    await send(h, cookie, extraSessionIds[0]!, "b", MESSAGE);
    await requestsAtLeast(requests, 2);
    await until("进程还在", () => sessionWorkers().length === 0);
    assert.deepEqual(deskbox!.boxes(), []);
    await send(h, cookie, sessionId, "c", "第二句");
    await requestsAtLeast(requests, 3);
    await idle(h, cookie, sessionId);
    assert.match(bodyOf(requests[2]!), new RegExp(`${MESSAGE}[^]*第二句`));
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

nodeTest("没接住的错误里带着模型密钥:日志里没有", () => {
  const script = `
    import { SessionHosts } from ${JSON.stringify(new URL("../src/reviewer/session-host.ts", import.meta.url).href)};
    const hosts = new SessionHosts(${JSON.stringify(WORKER)}, {}, 4);
    const seat = hosts.seat();
    seat.on("exit", () => process.exit(0));
    const baseUrl = "http://127.0.0.1:9/boom";
    seat.on("message", (m) => {
      if (m.kind === "log") seat.send({ kind: "log-stored", id: m.id });
      if (m.kind === "ready") seat.send({ kind: "prompt", id: "1", seq: 1, text: "问", mode: "followUp" });
    });
    seat.send({ kind: "open", request: { sessionRoot: "", productName: "", purpose: "", repos: [], productKnowledge: [],
      runtimeModel: { provider: "stub", id: "m", name: "m", api: "openai-completions", baseUrl, input: ["text"], reasoning: false, contextWindow: 100000, maxTokens: 1000, sources: {} },
      agentLoop: { log: [], sandbox: { url: "http://127.0.0.1:9", key: "k", target: "t", files: [] }, apiKey: "a-very-secret", agentDir: process.argv[1] } } });`;
  const preload = `const real = fetch; globalThis.fetch = (...args) => {
    const url = String(args[0]?.url ?? args[0]);
    if (url.includes("/boom")) setTimeout(() => { const e = new Error("boom"); e.headers = JSON.stringify(args[1]?.headers instanceof Headers ? [...args[1].headers] : args[1]?.headers ?? [...(args[0].headers ?? [])]); throw e; }, 5);
    return real(...args); };`;
  const dir = mkdtempSync(join(tmpdir(), "multireviewer-shared-log-"));
  testCleanups().push(() => rmSync(dir, { recursive: true, force: true }));
  const output = execFileSync("sh", ["-c", '"$0" --input-type=module -e "$1" "$2" 2>&1', process.execPath, script, dir], {
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(preload)}` },
  });
  assert.match(output, /没接住的错误[^]*Bearer \[REDACTED\]/);
  assert.doesNotMatch(output, /very-secret/);
});
