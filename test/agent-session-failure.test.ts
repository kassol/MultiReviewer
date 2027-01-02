/**
 * 一步以错误收尾时会话记录里留下的那一句「这一步失败:<原因首行>」。真子进程加本机假模型
 * 服务,只从外部看:记录表里有没有这一条、排在哪、模型请求里有没有它。
 *
 * 由服务端写而不由面板推断:「等重试时插话、随后重试成功」与「真失败后人又发一条」在记录里
 * 的次序完全相同(错误 → 用户消息 → 回复),只有子进程知道那次失败还会不会重试。
 */
import assert from "node:assert/strict";

import { openStore } from "../src/review/store/index.ts";
import { stepFailureText } from "../src/reviewer/session-protocol.ts";
import { disposeAgentSessions } from "../src/webhook/agent-session.ts";
import {
  bodyOf,
  idle,
  MESSAGE,
  records,
  requestsAtLeast,
  send,
  startSessionHarness,
  stop,
  type Record,
  test,
  engine,
} from "./support/agent-session.ts";
import { withTestDb } from "./support/git-fixture.ts";
import type { StubTurn } from "./support/model-stub.ts";
import { HARNESS_SPEC } from "./support/panel-harness.ts";

const NONE = { input: 0, output: 0 };
const OK = { input: 10, output: 2 };
/** 可重试的失败。 */
const unavailable: StubTurn = { status: 503, text: "service temporarily unavailable", usage: NONE };
/** 不可重试的失败:额度字样两层都不重试。 */
const refused: StubTurn = { status: 400, text: "insufficient_quota", usage: NONE };
/**
 * 连着四次 503:前三次的退避共 3.5 秒,第四次之后的退避是 4 秒。用例在第四次请求到达之后动手,
 * 动作因此落在这段等待里,不必跑赢机器负载。
 */
const WAITING: readonly StubTurn[] = [unavailable, unavailable, unavailable, unavailable];

/** 记录读成一串好比对的短句:系统消息取正文,消息取角色,失败的助手消息另标。 */
function outline(landed: readonly Record[]): string[] {
  return landed.flatMap((record) => {
    const entry = record.entry as {
      data?: { text?: string };
      message?: { role: string; stopReason?: string };
    };
    if (record.type === "custom") return [entry.data?.text ?? ""];
    const role = entry.message?.role;
    if (role === undefined || role === "system") return [];
    return [entry.message?.stopReason === "error" ? "error" : role];
  });
}

const failures = (landed: readonly Record[]): string[] =>
  outline(landed).filter((line) => line.startsWith("这一步失败"));

test("失败那一句只取原因第一行有字的,没有原因即写未记录", () => {
  assert.equal(stepFailureText("\n  503 upstream\nrequest id: x"), "这一步失败:503 upstream");
  assert.equal(stepFailureText(" \n"), "这一步失败:未记录原因");
});

test("不可重试的错误:写一条;之后照常开跑,重建后它还在,且不进模型请求", async () => {
  const { h, cookie, sessionId, requests, close } = await startSessionHarness([
    refused,
    { text: "这次答上了", usage: OK },
    { text: "重建之后的回答", usage: OK },
  ]);
  try {
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await idle(h, cookie, sessionId);
    const [line, ...more] = failures(await records(h, cookie, sessionId));
    assert.deepEqual(more, []);
    assert.match(line!, /^这一步失败:.*insufficient_quota/);

    assert.equal((await send(h, cookie, sessionId, "c2", "再来")).status, 202);
    await idle(h, cookie, sessionId);
    // 收掉子进程:下一条消息从记录重建。
    await disposeAgentSessions();
    assert.equal((await send(h, cookie, sessionId, "c3", "接着说")).status, 202);
    await requestsAtLeast(requests, 3);
    await idle(h, cookie, sessionId);

    assert.deepEqual(outline(await records(h, cookie, sessionId)), [
      "user",
      "error",
      line,
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    assert.equal(requests.length, 3);
    assert.match(bodyOf(requests[2]!), /这次答上了/);
    for (const request of requests) {
      assert.ok(!bodyOf(request).includes("这一步失败"), "失败那一句进了模型请求");
    }
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("供应商的报错里带着模型密钥:库里一处都没有", async () => {
  const key = `secret-${HARNESS_SPEC.provider}`;
  const { h, cookie, sessionId, close } = await startSessionHarness([
    { ...refused, text: `insufficient_quota for ${key}` },
  ]);
  try {
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await idle(h, cookie, sessionId);
    assert.match(failures(await records(h, cookie, sessionId))[0]!, /insufficient_quota/);
    await withTestDb(h.db.url, async (sql) => {
      const rows = await sql(
        "SELECT entry::text AS held FROM agent_session_entry UNION ALL SELECT data FROM agent_session_log",
      );
      assert.deepEqual(rows.filter((row) => String(row["held"]).includes(key)), []);
    });
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

for (const apiKey of ["user", "text", "0"]) {
  test(`占位密钥「${apiKey}」恰好是记录里的字:记录不改坏,重建后模型看得到先前的话`, async () => {
    const { h, cookie, sessionId, requests, close } = await startSessionHarness(
      [{ text: "答一", usage: OK }, refused, { text: "答二", usage: OK }],
      { apiKey },
    );
    try {
      for (const [at, text] of [MESSAGE, "第二句", "第三句"].entries()) {
        assert.equal((await send(h, cookie, sessionId, `c${at}`, text)).status, 202);
        await requestsAtLeast(requests, at + 1);
        await idle(h, cookie, sessionId);
        await disposeAgentSessions();
      }
      const landed = outline(await records(h, cookie, sessionId)).filter((line) => !line.startsWith("这一步"));
      assert.deepEqual(landed, ["user", "assistant", "user", "error", "user", "assistant"]);
      assert.match(bodyOf(requests[2]!), new RegExp(`${MESSAGE}[^]*答一[^]*第二句[^]*第三句`));
    } finally {
      await disposeAgentSessions();
      await close();
    }
  });
}

test("不可重试的错误之后队列里还有一条:失败写在那一条前面,只写一条", async () => {
  let go = (): void => {};
  const release = new Promise<void>((resolve) => {
    go = resolve;
  });
  const { h, cookie, sessionId, requests, close } = await startSessionHarness([
    { ...refused, release },
    { text: "排队那条的回答", usage: OK },
  ]);
  try {
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await requestsAtLeast(requests, 1);
    assert.equal((await send(h, cookie, sessionId, "c2", "排队的一句", "followUp")).status, 202);
    go();
    await requestsAtLeast(requests, 2);
    await idle(h, cookie, sessionId);
    const landed = await records(h, cookie, sessionId);
    assert.deepEqual(outline(landed), ["user", "error", failures(landed)[0], "user", "assistant"]);
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("重试等待中插话:随后重试成功不写", async () => {
  const { h, cookie, sessionId, requests, close } = await startSessionHarness([
    ...WAITING,
    { text: "重试之后答上了", usage: OK },
    ...(engine() === "pi" ? [] : [{ text: "插话的回答", usage: OK }]),
  ]);
  try {
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await requestsAtLeast(requests, 4);
    assert.equal((await send(h, cookie, sessionId, "c2", "插一句", "steer")).status, 202);
    await requestsAtLeast(requests, engine() === "pi" ? 5 : 6);
    await idle(h, cookie, sessionId);
    // 次序就是单看记录分不出来的那一种:错误 → 用户消息 → 成功。
    assert.deepEqual(outline(await records(h, cookie, sessionId)), [
      "user",
      "error",
      "error",
      "error",
      "error",
      // agent-loop 让重试先答完,再单独答插话的那一句。
      ...(engine() === "pi" ? [] : ["assistant"]),
      "user",
      "assistant",
    ]);
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("重试等待中插话:最终仍失败只写一条,排在最后", async () => {
  const { h, cookie, sessionId, requests, close } = await startSessionHarness([
    ...WAITING,
    refused,
    ...(engine() === "pi" ? [] : [{ text: "插话的回答", usage: OK }]),
  ]);
  try {
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await requestsAtLeast(requests, 4);
    assert.equal((await send(h, cookie, sessionId, "c2", "插一句", "steer")).status, 202);
    await requestsAtLeast(requests, engine() === "pi" ? 5 : 6);
    await idle(h, cookie, sessionId);
    const landed = await records(h, cookie, sessionId);
    assert.equal(failures(landed).length, 1);
    const failure = failures(landed)[0];
    // agent-loop 让重试先有结果,失败写在插话前面,插话随后照样有回答。
    assert.deepEqual(
      outline(landed).slice(engine() === "pi" ? -3 : -4),
      engine() === "pi" ? ["user", "error", failure] : ["error", failure, "user", "assistant"],
    );
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("重试用尽:写一条", async () => {
  // 十二次退避真等要六分钟:只在这个子进程里把半秒以上的定时器压到 5 毫秒。判死的静默闸在
  // 主进程,不受影响。
  // agent-loop 醒来会再看一眼钟,因此压掉的那一截同时拨到 Date.now 上。
  const clock = engine() === "pi" ? "" : "skew+=ms;";
  const shorten = `const real=globalThis.setTimeout,now=Date.now;let skew=0;Date.now=()=>now()+skew;globalThis.setTimeout=(run,ms,...rest)=>ms>=400&&ms<=60000?real((...args)=>{${clock}run(...args)},5,...rest):real(run,ms,...rest);`;
  const before = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `${before ?? ""} --import=data:text/javascript,${encodeURIComponent(shorten)}`;
  const { h, cookie, sessionId, requests, close } = await startSessionHarness(
    Array.from({ length: 13 }, () => unavailable),
  );
  try {
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await requestsAtLeast(requests, 13);
    await idle(h, cookie, sessionId);
    assert.equal(requests.length, 13);
    const landed = await records(h, cookie, sessionId);
    assert.equal(failures(landed).length, 1);
    assert.match(outline(landed).at(-1)!, /^这一步失败:.*service temporarily unavailable/);
  } finally {
    if (before === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = before;
    await disposeAgentSessions();
    await close();
  }
});

test("上下文溢出:压缩之后接着跑成的不写", async () => {
  const long = `很长的一篇 ${"报销单撤回的细节。".repeat(9000)}`;
  const { h, cookie, sessionId, requests, close } = await startSessionHarness(
    [
      { text: long, usage: OK },
      { status: 400, text: "prompt is too long: 213462 tokens > 200000 maximum", usage: NONE },
      { text: "压缩摘要", usage: OK },
      { text: "压缩之后答上了", usage: OK },
    ],
    { fields: { contextWindow: 1_000_000 } },
  );
  try {
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await idle(h, cookie, sessionId);
    assert.equal((await send(h, cookie, sessionId, "c2", "接着说")).status, 202);
    await requestsAtLeast(requests, 4);
    await idle(h, cookie, sessionId);
    const landed = await records(h, cookie, sessionId);
    assert.ok(landed.some((record) => record.type === "compaction"));
    assert.deepEqual(outline(landed), ["user", "assistant", "user", "error", "assistant"]);
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

for (const [name, act, pattern] of [
  ["人点停止", stop, /^人点了停止/],
  ["发版排空", () => disposeAgentSessions(), /^服务在发版排空/],
] as const) {
  test(`重试等待中${name}:只有它自己那一条,不另写失败`, async () => {
    const { h, cookie, sessionId, requests, close } = await startSessionHarness(WAITING);
    try {
      assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
      await requestsAtLeast(requests, 4);
      await act(h, cookie, sessionId);
      await idle(h, cookie, sessionId);
      const landed = (await openStore(h.db.url).listAgentSessionEntries(
        sessionId,
      )) as unknown as Record[];
      const system = outline(landed.filter((record) => record.type === "custom"));
      // agent-loop 在排空时不中止:停在此刻,重启之后接着重试,因此没有东西要记。
      const expected = name === "发版排空" && engine() === "agent-loop" ? 0 : 1;
      assert.equal(system.length, expected, JSON.stringify(system));
      if (expected === 1) assert.match(system[0]!, pattern);
    } finally {
      await disposeAgentSessions();
      await close();
    }
  });
}
