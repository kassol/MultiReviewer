/**
 * Agent 会话子进程的判死、换模型与惰性重建(issue #335、#356):同样只看外部事实——判死与
 * 模型切换在记录表里留了哪条系统消息、记录缺一条时重建按截断续得下去、压缩条目落没落库、
 * 删会话与更新基点有没有把子进程收掉、起不来那一次留下什么。静默闸的时钟由用例注入
 * (issue #399),不真等满门槛。空闲回收与名额那一组在 `agent-session-reclaim.test.ts`。
 */
import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import pg from "pg";

import type { ReviewerUsage } from "../src/review/finding.ts";
import { openStore } from "../src/review/store/index.ts";
import {
  agentSessionStatus,
  disposeAgentSessions,
  killChild,
  reclaimAgentSession,
} from "../src/webhook/agent-session.ts";
import { withTestDb } from "./support/git-fixture.ts";
import { GITEA_REPO, HARNESS_SPEC } from "./support/panel-harness.ts";
import { putGlobalSettings } from "./support/store-seed.ts";
import { type StubTurn } from "./support/model-stub.ts";
import { pngBytes } from "./support/png.ts";
import {
  bodyOf,
  droppedFromContext,
  idle,
  MESSAGE,
  messagesAtLeast,
  NEVER,
  POLL_ATTEMPTS,
  POLL_MS,
  queueOf,
  records,
  requestsAtLeast,
  send,
  startSessionHarness,
  systemMessageMatching,
  test,
  engine,
} from "./support/agent-session.ts";

test("执行中连续静默即判死:记一条系统消息,下次发消息重建续上", async () => {
  const turns: StubTurn[] = [
    // 这一次挂着不回:静默闸合上。
    { text: "这一次不回", usage: { input: 10, output: 2 }, release: NEVER },
    { text: "重建之后的回答", usage: { input: 11, output: 2 } },
  ];
  // 闸的时钟由这一条用例按(issue #399)。子进程每回一条 IPC 都重排闸,拿到的这一份因此
  // 始终是此刻排着的那一个:备工作树、建 Pi 会话那一段里的重排一次都不漏。按真实时间验
  // 要取一个明显宽于子进程准备时间的门槛(线上是 5 分钟),而判据只是「闸响了会怎样」。
  let fire: (() => void) | undefined;
  const { h, cookie, sessionId, requests, close } = await startSessionHarness(turns, {
    silenceTimer: (onSilence) => {
      fire = onSilence;
      return () => {
        if (fire === onSilence) fire = undefined;
      };
    },
  });
  try {
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    // 模型请求已经发出去,而这一次响应永远不来:此刻起子进程一条回传都没有。
    await requestsAtLeast(requests, 1);
    assert.ok(fire !== undefined, "执行中没排上静默闸");
    fire();

    await systemMessageMatching(h, cookie, sessionId, /执行中静默超时/);
    // 判死即登记表摘掉:会话回到空闲,人发得出下一条。
    await idle(h, cookie, sessionId);

    assert.equal((await send(h, cookie, sessionId, "c2", "接着说")).status, 202);
    await requestsAtLeast(requests, 2);
    await idle(h, cookie, sessionId);

    const second = bodyOf(requests[1]!);
    // 续上了:判死之前人说的那句还在上下文里。
    assert.match(second, new RegExp(MESSAGE));
    assert.match(second, /接着说/);
    // 系统消息不进模型上下文(ADR 0031)。
    assert.ok(!second.includes("静默超时"), "判死那条系统消息进了模型上下文");
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("辅助模型变了:落一条系统消息、用新模型重建,上下文照旧续上", async () => {
  const turns: StubTurn[] = [
    { text: "第一轮", usage: { input: 10, output: 2 } },
    { text: "换了模型之后的回答", usage: { input: 11, output: 2 } },
  ];
  const second = "another-model";
  const { h, cookie, sessionId, requests, close } = await startSessionHarness(turns, {
    models: [HARNESS_SPEC.model, second],
  });
  try {
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await messagesAtLeast(h.db.url, sessionId, 2);
    await idle(h, cookie, sessionId);
    // 子进程还活着:这一刻把生效的辅助模型换成同一个服务上的另一个模型。
    const store = openStore(h.db.url);
    assert.equal(
      await putGlobalSettings(store, {
        auxiliaryModelJson: JSON.stringify({ provider: HARNESS_SPEC.provider, model: second }),
      }),
      true,
    );

    assert.equal((await send(h, cookie, sessionId, "c2", "接着说")).status, 202);
    await messagesAtLeast(h.db.url, sessionId, 4);
    await idle(h, cookie, sessionId);

    // 换模型那条系统消息在记录里,两头的模型都写明。
    await systemMessageMatching(h, cookie, sessionId, /辅助模型从 .+ 换成 .+/);
    const landed = await records(h, cookie, sessionId);
    const switched = landed.filter(
      (record) => record.type === "custom" && JSON.stringify(record.entry).includes("辅助模型从"),
    );
    assert.equal(switched.length, 1);
    assert.match(JSON.stringify(switched[0]!.entry), new RegExp(second));

    // 第二次请求打的是新模型,上下文仍是同一段。
    assert.equal(requests.length, 2);
    assert.equal(requests[0]!.model, HARNESS_SPEC.model);
    assert.equal(requests[1]!.model, second);
    assert.match(bodyOf(requests[1]!), new RegExp(MESSAGE));
    assert.match(bodyOf(requests[1]!), /第一轮/);
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("同型号运行规格变化:空闲后重建一次,相同规格继续复用", async () => {
  const { h, cookie, sessionId, requests, close } = await startSessionHarness([
    { text: "第一轮", usage: { input: 10, output: 2 } },
    { text: "规格更新后", usage: { input: 11, output: 2 } },
    { text: "同规格继续", usage: { input: 12, output: 2 } },
  ]);
  try {
    assert.equal((await send(h, cookie, sessionId, "spec-1", MESSAGE)).status, 202);
    await messagesAtLeast(h.db.url, sessionId, 2);
    await idle(h, cookie, sessionId);
    const store = openStore(h.db.url);
    const service = (await store.getModelService(HARNESS_SPEC.provider))!;
    assert.equal((await store.replaceModelSpecOverrides(
      HARNESS_SPEC.provider, HARNESS_SPEC.model, service.version, service.targetFingerprint!,
      { contextWindow: 200000, maxTokens: 32000, input: ["text", "image"], reasoning: true,
        thinkingLevelMap: { off: "off", high: "high" }, compat: { supportsStrictMode: false } },
      new Date().toISOString(),
    )).status, "updated");
    const image = await fetch(`${h.serverUrl}/api/agent-sessions/${sessionId}/images`, {
      method: "POST",
      headers: { cookie, "content-type": "image/png" },
      body: pngBytes(2, 2),
    });
    assert.equal(image.status, 201);
    const { image: { imageId } } = await image.json() as { image: { imageId: string } };
    assert.equal((await send(h, cookie, sessionId, "spec-2", "继续", "followUp", [imageId])).status, 202);
    await messagesAtLeast(h.db.url, sessionId, 4);
    await idle(h, cookie, sessionId);
    assert.equal((await send(h, cookie, sessionId, "spec-3", "再继续")).status, 202);
    await messagesAtLeast(h.db.url, sessionId, 6);
    await idle(h, cookie, sessionId);
    const landed = await records(h, cookie, sessionId);
    const changes = landed.filter((row) => row.type === "custom" && JSON.stringify(row.entry).includes("运行规格已更新"));
    assert.equal(changes.length, 1);
    assert.ok(!JSON.stringify(changes).includes("contextWindow"), "内部指纹不应显示给用户");
    assert.equal(requests.length, 3);
    assert.match(bodyOf(requests[1]!), new RegExp(MESSAGE));
    assert.match(bodyOf(requests[1]!), /第一轮/);
    assert.ok(requests[1]!.messages.some((message) => (message.images?.length ?? 0) > 0),
      "新规格支持的图片必须进入模型请求,旧子进程会丢掉图片");
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

/** Pi 1.4.0 落下的一段会话条目(版本 3),原样抄自那一版的产出。系统提示里还没有 `model` 那一段。 */
const PI_1_4_ENTRIES = [
  { type: "model_change", id: "d42fb7a8", parentId: null, timestamp: "2026-12-22T04:14:07.934Z", provider: "gw", modelId: "m" },
  { type: "thinking_level_change", id: "26ab42b9", parentId: "d42fb7a8", timestamp: "2026-12-22T04:14:07.934Z", thinkingLevel: "off" },
  {
    type: "message",
    id: "58a41547",
    parentId: "26ab42b9",
    timestamp: "2026-12-22T04:14:07.956Z",
    message: {
      role: "system",
      content: "",
      sections: { preamble: "OLD-PREAMBLE", cwd: "<cwd>\n/tmp/old-root\n</cwd>" },
      timestamp: 1797912847956,
      toolsAdded: [{ name: "bg_old_tool", description: "旧版注册过、新版没有的工具", parameters: { type: "object", properties: {} } }],
    },
  },
  {
    type: "message",
    id: "92320d20",
    parentId: "58a41547",
    timestamp: "2026-12-22T04:14:07.956Z",
    message: { role: "user", content: [{ type: "text", text: "旧版里问的那句" }], timestamp: 1797912847955 },
  },
  {
    type: "message",
    id: "e4cb948e",
    parentId: "92320d20",
    timestamp: "2026-12-22T04:14:08.350Z",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "旧版里答的那句" }],
      api: "openai-completions",
      provider: "gw",
      model: "m",
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: 1797912847960,
    },
  },
];

test("升级前落下的会话条目照常重建:历史全在上下文里,系统提示与工具面换成当前这一份", async () => {
  const { h, cookie, sessionId, requests, close } = await startSessionHarness([
    { text: "接着答", usage: { input: 11, output: 2 } },
  ]);
  try {
    const store = openStore(h.db.url);
    for (const entry of PI_1_4_ENTRIES) {
      await store.appendAgentSessionEntry(sessionId, {
        type: entry.type,
        at: entry.timestamp,
        entry,
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 },
      });
    }
    assert.equal(await droppedFromContext(h, cookie, sessionId), 0);
    assert.equal((await send(h, cookie, sessionId, "c1", "接着说")).status, 202);
    await requestsAtLeast(requests, 1);
    await idle(h, cookie, sessionId);

    const request = requests[0]!;
    assert.deepEqual(request.messages.map((message) => message.role), ["system", "user", "assistant", "user"]);
    assert.match(request.messages[1]!.content, /旧版里问的那句/);
    assert.match(request.messages[2]!.content, /旧版里答的那句/);
    assert.ok(!request.messages[0]!.content.includes("OLD-PREAMBLE"));
    assert.match(request.messages[0]!.content, /You are a senior engineer in a continuing conversation/);
    assert.ok(request.tools.includes("subagent"));
    assert.ok(!request.tools.includes("bg_old_tool"));
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("记录缺了中间一条:重建按截断续得下去,会话上报得出前几条不在上下文", async () => {
  const turns: StubTurn[] = [
    { text: "第一轮", usage: { input: 10, output: 2 } },
    { text: "缺损之后的回答", usage: { input: 11, output: 2 } },
  ];
  const { h, cookie, sessionId, requests, close } = await startSessionHarness(turns);
  try {
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await messagesAtLeast(h.db.url, sessionId, 2);
    await idle(h, cookie, sessionId);
    // 回收:登记表摘掉,下一条消息从记录重建。
    await disposeAgentSessions();

    // 人为删掉中间那一条,模拟记录缺损:人说的那句,agent-loop 引擎是它后面的系统提示——人说的
    // 那句在那边是第一条。
    const landed = await records(h, cookie, sessionId);
    const role = engine() === "pi" ? "user" : "system";
    const removed = landed.find((record) => record.entry.message?.role === role)!;
    await withTestDb(h.db.url, async (sql) => {
      await sql(
        "DELETE FROM agent_session_entry WHERE session_id = $1 AND seq = $2",
        sessionId,
        removed.seq,
      );
    });

    // 末条顺 parentId 上行一步就指空,它之前的那几条因此不在上下文里。
    const dropped = removed.seq - 1;
    assert.equal(await droppedFromContext(h, cookie, sessionId), dropped);

    // 不拒绝续谈:照 Pi 的截断重建,新的一轮照样跑得完。
    assert.equal((await send(h, cookie, sessionId, "c2", "接着说")).status, 202);
    await requestsAtLeast(requests, 2);
    await idle(h, cookie, sessionId);
    const second = bodyOf(requests[1]!);
    assert.match(second, /接着说/);
    assert.ok(!second.includes(MESSAGE), "被截掉的那条还是进了上下文");
    // 缺损不会自己补回来:重建之后读接口仍报同一个数。
    assert.equal(await droppedFromContext(h, cookie, sessionId), dropped);
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("自动 compaction 开着:压缩条目落库,重建后用量连续", async () => {
  // 估出来的上下文要超过 Pi 默认的 keepRecentTokens(20000),压缩才真的切一刀:按 chars/4
  // 估,这一段回复就是八万多字符。声明的上下文窗口小,用量一报就过了触发线。
  const long = `压缩前的长篇回复 ${"报销单撤回的细节。".repeat(9000)}`;
  const summary = "压缩摘要:先前讨论了报销单撤回的范围与边界";
  const turns: StubTurn[] = [
    { text: long, usage: { input: 6000, output: 20 } },
    { text: summary, usage: { input: 100, output: 30 } },
    { text: "压缩之后的回答", usage: { input: 12, output: 3 } },
    { text: "重建之后的回答", usage: { input: 12, output: 3 } },
  ];
  const { h, cookie, sessionId, requests, close } = await startSessionHarness(turns, {
    fields: { contextWindow: 20_000 },
  });
  try {
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    // 第二次请求就是压缩那一次:由引擎自己发起。Pi 在答完时压,agent-loop 在下一次请求之前压。
    if (engine() === "agent-loop") {
      await idle(h, cookie, sessionId);
      assert.equal((await send(h, cookie, sessionId, "c0", "往下说")).status, 202);
      await requestsAtLeast(requests, 3);
    }
    await requestsAtLeast(requests, 2);
    await idle(h, cookie, sessionId);

    const landed = await records(h, cookie, sessionId);
    const compaction = landed.filter((record) => record.type === "compaction");
    assert.equal(compaction.length, 1, "压缩条目没落库");
    assert.match(JSON.stringify(compaction[0]!.entry), new RegExp(summary));
    // 压缩那次调用的用量挂在条目自己身上,照样累加到会话上(ADR 0031)。
    assert.equal(compaction[0]!.usage.totalTokens, 130);

    // 回收之后重建:压缩条目也喂回去,摘要因此在新一轮的上下文里。
    await disposeAgentSessions();
    assert.equal((await send(h, cookie, sessionId, "c2", "接着说")).status, 202);
    const before = engine() === "pi" ? 2 : 3;
    await requestsAtLeast(requests, before + 1);
    await idle(h, cookie, sessionId);
    assert.match(bodyOf(requests[before]!), new RegExp(summary));

    // 用量连续:每一次响应的用量一项不少,重建没让它从压缩点重新起算。
    const read = await fetch(`${h.serverUrl}/api/agent-sessions/${sessionId}`, {
      headers: { cookie },
    });
    const { session } = (await read.json()) as { session: { usage: ReviewerUsage } };
    assert.deepEqual(session.usage, {
      inputTokens: 6000 + 100 + 12 * (before - 1),
      outputTokens: 20 + 30 + 3 * (before - 1),
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 6150 + 15 * (before - 1),
    });
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("删会话与删产品都把常驻子进程收掉:登记表里不再有它", async () => {
  // 两个会话各挂在一次模型调用上:删的时候它们都还在跑。
  const slow: StubTurn = { text: "慢慢回", usage: { input: 10, output: 2 }, delayMs: 60_000 };
  const { h, cookie, sessionId, extraSessionIds, productId, requests, close } =
    await startSessionHarness([slow, slow], { extraSessions: 1 });
  const second = extraSessionIds[0]!;
  try {
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    assert.equal((await send(h, cookie, second, "c2", MESSAGE)).status, 202);
    await requestsAtLeast(requests, 2);
    assert.equal(agentSessionStatus(sessionId), "running");
    assert.equal(agentSessionStatus(second), "running");

    // 删会话:库里那一行与子进程一起没了。只删行会留下一个挂着工作树、还在计时的子进程。
    const removed = await fetch(`${h.serverUrl}/api/agent-sessions/${sessionId}`, {
      method: "DELETE",
      headers: { cookie },
    });
    assert.equal(removed.status, 204, await removed.text());
    assert.equal(agentSessionStatus(sessionId), "idle");

    // 删产品级联:它下面那个还在跑的会话同样被收掉。
    assert.equal((await h.api("DELETE", `/products/${productId}`)).status, 200);
    assert.equal(agentSessionStatus(second), "idle");
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("子进程起不来:记录里留一条系统消息说明原因", async () => {
  // 备会话根要经 Forge 取仓库。注册仓库那一步先放过去,发消息那一下才失败。
  let failing = false;
  const { h, cookie, sessionId, close } = await startSessionHarness(
    [{ text: "用不到", usage: { input: 1, output: 1 } }],
    {
      wrapForge: (forge) => ({
        ...forge,
        getRepository: async (ref) => {
          if (failing) throw new Error("仓库取不回来");
          return forge.getRepository(ref);
        },
      }),
    },
  );
  try {
    failing = true;
    // 受理即 202:失败原因回不到这一次响应里,只能从记录里看到。
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
      const landed = await records(h, cookie, sessionId);
      const system = landed.filter((record) => record.type === "custom");
      if (system.length > 0) {
        assert.match(JSON.stringify(system[0]!.entry), /会话子进程启动失败:仓库取不回来/);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    assert.fail("等了 30 秒,记录里还没有那条系统消息");
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("多个仓库里一个备不出来:已建出的工作树照样收掉,记录里留一条启动失败", async () => {
  // 各仓库并行准备:坏的那个当场失败,好的那个还在检出。一齐等到全部落定再判成败——提前抛出
  // 的话,之后才建出来的那棵工作树没人收,缓存副本上会留一条悬着的 worktree 登记。
  const broken = { repoId: 909, owner: "acme", repo: "broken" };
  const { h, cookie, sessionId, close } = await startSessionHarness(
    [{ text: "用不到", usage: { input: 1, output: 1 } }],
    {
      extraRepo: broken,
      wrapForge: (forge) => ({
        ...forge,
        getRepository: async (ref) => {
          if (ref.repo === broken.repo) throw new Error("这个仓库取不回来");
          return forge.getRepository(ref);
        },
      }),
    },
  );
  try {
    // 会话读的是产品仓库与创建者分配的交集:两个都分给他,会话才挂两个仓库。
    await openStore(h.db.url).setPanelUserAssignment("member", [GITEA_REPO.id, broken.repoId]);
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await systemMessageMatching(h, cookie, sessionId, /会话子进程启动失败:这个仓库取不回来/);
    await idle(h, cookie, sessionId);

    // 好的那个仓库的缓存副本上,这次会话的那棵工作树放掉了(放掉是异步的,轮询等它)。
    const clone = join(h.cacheDir, GITEA_REPO.owner, GITEA_REPO.repo);
    for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
      const listed = execFileSync("git", ["-C", clone, "worktree", "list", "--porcelain"], {
        encoding: "utf8",
      });
      if (!listed.includes("multireviewer-session-root-")) return;
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    assert.fail("等了 30 秒,会话的工作树还挂在缓存副本上");
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("更新基点回收活着的子进程:下一条消息重建,系统提示带新短 sha,那条基点更新进了上下文", async () => {
  const turns: StubTurn[] = [
    { text: "第一轮", usage: { input: 10, output: 2 } },
    { text: "按新代码说", usage: { input: 12, output: 3 } },
  ];
  const { h, cookie, sessionId, requests, close } = await startSessionHarness(turns);
  try {
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await messagesAtLeast(h.db.url, sessionId, 2);
    await idle(h, cookie, sessionId);
    const before = await records(h, cookie, sessionId);
    const moved = h.repo.commitToBranch("main", { "src/answer.ts": "export const answer = 3;\n" });

    // 子进程此刻空闲地活着;更新基点把它收掉。
    const updated = await fetch(
      `${h.serverUrl}/api/agent-sessions/${sessionId}/baselines/acme/widgets/update`,
      { method: "POST", headers: { cookie } },
    );
    const text = await updated.text();
    assert.equal(updated.status, 200, text);
    assert.equal((JSON.parse(text) as { to: string }).to, moved);
    const after = await records(h, cookie, sessionId);
    assert.equal(after.length, before.length + 1);
    assert.equal(after.at(-1)!.type, "custom_message");

    assert.equal((await send(h, cookie, sessionId, "c2", "再补一句")).status, 202);
    await requestsAtLeast(requests, 2);
    await idle(h, cookie, sessionId);

    // 活着的子进程会沿用旧系统提示;新短 sha 出现在提示里,说明这一次是重建。
    const system = requests[1]!.messages.filter((message) => message.role === "system");
    assert.match(system[0]!.content, new RegExp(`^- acme/widgets ${moved.slice(0, 7)}$`, "m"));
    assert.match(bodyOf(requests[1]!), new RegExp(`${h.repo.baseSha.slice(0, 7)}.*${moved.slice(0, 7)}`));
    // 历史照样续上。
    assert.match(bodyOf(requests[1]!), /第一轮/);
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("spawn 同步失败的子进程再强杀不会连整个进程组一起杀", async () => {
  // cwd 不存在:fork 同步失败,`pid` 为空、句柄里 pid 是 0。直接 `kill("SIGKILL")` 会成 `kill(0)`,
  // 把这个测试进程与 `node --test` 的整组一起杀掉——这条用例失败的样子就是测试进程凭空消失。
  const child = fork(process.execPath, ["-e", "0"], { cwd: join(tmpdir(), "multireviewer-no-such-dir"), stdio: "ignore" });
  const failed = new Promise<Error>((resolve) => child.once("error", resolve));
  assert.equal(child.pid, undefined);
  killChild(child);
  assert.match((await failed).message, /ENOENT/);
});

/* ─────────────── 提问轮次(CONTEXT.md 提问轮次,issue #359) ─────────────── */


/**
 * 冷启动期间备仓库那一步挂住的会话(评审复核):子进程已经 fork、Pi 会话还没建好。留存的排队
 * 消息此前已经从库里取出即删,连同触发启动的这一条攒在待发指令里——这时收拢或起不来,它们
 * 都得落回库里,下次发消息时一并投出去。
 *
 * 闸在注册仓库的后台工作副本备好之后才合上:那一步同样经 Forge 读仓库。
 */
async function coldBootHarness(): Promise<{
  started: Awaited<ReturnType<typeof startSessionHarness>>;
  /** 发消息之后等到备仓库那一步撞上闸:这时 `startRun` 已经跑过。 */
  reached: Promise<void>;
  release: () => void;
  fail: (error: Error) => void;
}> {
  let gated = false;
  let hit = (): void => {};
  const reached = new Promise<void>((resolve) => {
    hit = resolve;
  });
  let release = (): void => {};
  let fail = (_error: Error): void => {};
  const gate = new Promise<void>((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  const started = await startSessionHarness([{ text: "用不到", usage: { input: 1, output: 1 } }], {
    wrapForge: (forge) => ({
      ...forge,
      getRepository: async (ref) => {
        if (gated) {
          hit();
          await gate;
        }
        return forge.getRepository(ref);
      },
    }),
  });
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    const rows = (await (await started.h.api("GET", "/repos")).json()) as {
      repoId: number;
      worktree: { state: string };
    }[];
    if (rows.find((row) => row.repoId === GITEA_REPO.id)?.worktree.state === "ready") break;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  gated = true;
  return { started, reached, release, fail };
}

/** 上一次收拢时落库的那一条,带一张图:重建补投的必须还是带着图的那一条。 */
const RETAINED = "上一次留存的那一句";
const RETAINED_IMAGES = JSON.stringify([
  { type: "image-ref", imageId: "img-1", path: "/nowhere/img-1.png", mimeType: "image/png" },
]);
const DURING_BOOT = "启动期间排进来的那一句";

/** 落库的排队消息,图片解开比:那一列是 jsonb,读回来键序会重排。 */
async function pendingOf(
  store: ReturnType<typeof openStore>,
  sessionId: number,
): Promise<{ mode: string; text: string; images?: unknown }[]> {
  return (await store.listAgentSessionPendingMessages(sessionId)).map((message) =>
    message.images === undefined ? message : { ...message, images: JSON.parse(message.images) },
  );
}

test("冷启动时排空:留存的、触发启动的与启动期间排进来的消息按顺序落库,各只一行", async () => {
  const { started, reached, release } = await coldBootHarness();
  const { h, cookie, sessionId, close } = started;
  try {
    const store = openStore(h.db.url);
    await store.putAgentSessionPendingMessages(sessionId, [
      { mode: "followUp", text: RETAINED, images: RETAINED_IMAGES },
    ]);
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await reached;
    assert.equal((await send(h, cookie, sessionId, "c2", DURING_BOOT, "steer")).status, 202);

    // 排空把 `disposed` 与落库的取值都做在第一个 `await` 之前:放闸之后 boot 撞上收拢自己收场。
    const disposing = disposeAgentSessions();
    release();
    await disposing;

    assert.deepEqual(await pendingOf(store, sessionId), [
      { mode: "followUp", text: RETAINED, images: JSON.parse(RETAINED_IMAGES) },
      { mode: "followUp", text: MESSAGE },
      { mode: "steer", text: DURING_BOOT },
    ]);
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("冷启动时人清过队列:清掉的不落库,开跑那一条与清空之后的照样落库", async () => {
  const { started, reached, release } = await coldBootHarness();
  const { h, cookie, sessionId, close } = started;
  try {
    const store = openStore(h.db.url);
    await store.putAgentSessionPendingMessages(sessionId, [{ mode: "followUp", text: RETAINED }]);
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await reached;
    assert.equal((await send(h, cookie, sessionId, "c2", DURING_BOOT)).status, 202);
    const cleared = await fetch(`${h.serverUrl}/api/agent-sessions/${sessionId}/queue`, {
      method: "DELETE",
      headers: { cookie },
    });
    assert.ok(cleared.ok, await cleared.text());
    assert.equal((await send(h, cookie, sessionId, "c3", "清空之后那一句")).status, 202);

    const disposing = disposeAgentSessions();
    release();
    await disposing;

    // 子进程侧第一条直接开跑,清空只清它后面排着的:触发启动的与启动期间那一条被清掉了。
    assert.deepEqual(await store.listAgentSessionPendingMessages(sessionId), [
      { mode: "followUp", text: RETAINED },
      { mode: "followUp", text: "清空之后那一句" },
    ]);
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("冷启动时子进程起不来:留存的与这一轮的消息落回库里,记录里留一条启动失败", async () => {
  const { started, reached, fail } = await coldBootHarness();
  const { h, cookie, sessionId, close } = started;
  try {
    const store = openStore(h.db.url);
    await store.putAgentSessionPendingMessages(sessionId, [
      { mode: "followUp", text: RETAINED, images: RETAINED_IMAGES },
    ]);
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    await reached;
    assert.equal((await send(h, cookie, sessionId, "c2", DURING_BOOT)).status, 202);
    fail(new Error("仓库取不回来"));

    await systemMessageMatching(h, cookie, sessionId, /会话子进程启动失败:仓库取不回来/);
    const expected = [
      { mode: "followUp", text: RETAINED, images: JSON.parse(RETAINED_IMAGES) },
      { mode: "followUp", text: MESSAGE },
      { mode: "followUp", text: DURING_BOOT },
    ];
    for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
      if ((await store.listAgentSessionPendingMessages(sessionId)).length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    assert.deepEqual(await pendingOf(store, sessionId), expected);
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

/**
 * 冷启动时登记与开跑之间那一段(评审复核):`startRun` 之前还要收拢旧子进程、从库里取留存,
 * 这段时间里到的消息只该进镜像,由开跑那一刻排在留存与触发那一条之后发出。
 *
 * 闸是库里会话那一行上的行锁:取留存那一步先 `FOR UPDATE` 锁它,测试先拿着 `FOR NO KEY
 * UPDATE` 就把它挂住;受理消息那一步插的是外键引用(`FOR KEY SHARE`),不与这把锁冲突。
 */
async function holdPendingTake(
  databaseUrl: string,
  sessionId: number,
): Promise<() => Promise<void>> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  await client.query("BEGIN");
  await client.query("SELECT 1 FROM agent_session WHERE id = $1 FOR NO KEY UPDATE", [sessionId]);
  return async () => {
    await client.query("COMMIT");
    await client.end();
  };
}

/** 记录里用户消息各是哪一句(按这三句认)。 */
function userTexts(landed: readonly Awaited<ReturnType<typeof records>>[number][]): string[] {
  return landed
    .filter((record) => record.type === "message" && record.entry.message?.role === "user")
    .map((record) => {
      const content = JSON.stringify(record.entry.message!.content);
      return [RETAINED, MESSAGE, DURING_BOOT].find((text) => content.includes(text)) ?? content;
    });
}

test("冷启动开跑之前排进来的消息只投一次,排在留存与触发那一条之后", async () => {
  const { h, cookie, sessionId, close } = await startSessionHarness([
    { text: "第一轮", usage: { input: 1, output: 1 } },
    { text: "第二轮", usage: { input: 1, output: 1 } },
    { text: "第三轮", usage: { input: 1, output: 1 } },
  ]);
  try {
    const store = openStore(h.db.url);
    await store.putAgentSessionPendingMessages(sessionId, [{ mode: "followUp", text: RETAINED }]);
    const release = await holdPendingTake(h.db.url, sessionId);
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    assert.equal((await send(h, cookie, sessionId, "c2", DURING_BOOT)).status, 202);
    await release();

    await messagesAtLeast(h.db.url, sessionId, 6);
    await idle(h, cookie, sessionId);
    assert.deepEqual(userTexts(await records(h, cookie, sessionId)), [
      RETAINED,
      MESSAGE,
      DURING_BOOT,
    ]);
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("冷启动开跑之前排进来的消息:子进程还在准备时排队列表里就看得到它", async () => {
  const { started, reached, release } = await coldBootHarness();
  const { h, cookie, sessionId, close } = started;
  try {
    const open = await holdPendingTake(h.db.url, sessionId);
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    assert.equal((await send(h, cookie, sessionId, "c2", DURING_BOOT)).status, 202);
    await open();
    await reached;
    assert.deepEqual(await queueOf(h, cookie, sessionId), [{ mode: "followUp", text: DURING_BOOT }]);
  } finally {
    release();
    await disposeAgentSessions();
    await close();
  }
});

test("冷启动开跑之前排空:留存的、触发启动的与这段里排进来的按顺序落库,子进程不再起", async () => {
  const { h, cookie, sessionId, close } = await startSessionHarness([
    { text: "用不到", usage: { input: 1, output: 1 } },
  ]);
  try {
    const store = openStore(h.db.url);
    await store.putAgentSessionPendingMessages(sessionId, [
      { mode: "followUp", text: RETAINED, images: RETAINED_IMAGES },
    ]);
    const release = await holdPendingTake(h.db.url, sessionId);
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    assert.equal((await send(h, cookie, sessionId, "c2", DURING_BOOT)).status, 202);

    const disposing = disposeAgentSessions();
    await release();
    await disposing;

    assert.deepEqual(await pendingOf(store, sessionId), [
      { mode: "followUp", text: RETAINED, images: JSON.parse(RETAINED_IMAGES) },
      { mode: "followUp", text: MESSAGE },
      { mode: "followUp", text: DURING_BOOT },
    ]);
    assert.equal(agentSessionStatus(sessionId), "idle");
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("冷启动开跑之前删会话:启动链收场时不把排队消息落回库里", async () => {
  const { h, cookie, sessionId, close } = await startSessionHarness([
    { text: "用不到", usage: { input: 1, output: 1 } },
  ]);
  try {
    const store = openStore(h.db.url);
    await store.putAgentSessionPendingMessages(sessionId, [{ mode: "followUp", text: RETAINED }]);
    const release = await holdPendingTake(h.db.url, sessionId);
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    // 删会话那一路在删行之前收拢(issue #463):这之后启动链落回去的每一行都会撞上删行。
    await reclaimAgentSession(sessionId);
    await release();

    // 留存被取走即启动链已过了取留存那一步,收场只差几个微任务;修之前它随即落回两行。
    for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
      if ((await store.listAgentSessionPendingMessages(sessionId)).length === 0) break;
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(await store.listAgentSessionPendingMessages(sessionId), []);
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("冷启动取留存失败:这一条照样开跑,留存留在库里", async () => {
  const { h, cookie, sessionId, requests, close } = await startSessionHarness([
    { text: "第一轮", usage: { input: 1, output: 1 } },
  ]);
  const admin = new pg.Client({ connectionString: h.db.url });
  await admin.connect();
  try {
    const store = openStore(h.db.url);
    await store.putAgentSessionPendingMessages(sessionId, [{ mode: "followUp", text: RETAINED }]);
    const release = await holdPendingTake(h.db.url, sessionId);
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    // 取留存那一笔事务读表时表不在:抛错、回滚。
    await admin.query("ALTER TABLE agent_session_pending_message RENAME TO pending_away");
    await release();

    await requestsAtLeast(requests, 1);
    await idle(h, cookie, sessionId);
    await admin.query("ALTER TABLE pending_away RENAME TO agent_session_pending_message");
    assert.deepEqual(userTexts(await records(h, cookie, sessionId)), [MESSAGE]);
    assert.deepEqual(await store.listAgentSessionPendingMessages(sessionId), [
      { mode: "followUp", text: RETAINED },
    ]);
  } finally {
    await admin.query("ALTER TABLE IF EXISTS pending_away RENAME TO agent_session_pending_message");
    await admin.end();
    await disposeAgentSessions();
    await close();
  }
});

test("冷启动开跑之前清空队列:留存的与启动期间排进来的都不投,触发那一条照跑", async () => {
  const { h, cookie, sessionId, close } = await startSessionHarness([
    { text: "第一轮", usage: { input: 1, output: 1 } },
    { text: "第二轮", usage: { input: 1, output: 1 } },
  ]);
  try {
    const store = openStore(h.db.url);
    await store.putAgentSessionPendingMessages(sessionId, [{ mode: "followUp", text: RETAINED }]);
    const release = await holdPendingTake(h.db.url, sessionId);
    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE)).status, 202);
    assert.equal((await send(h, cookie, sessionId, "c2", DURING_BOOT)).status, 202);
    const cleared = await fetch(`${h.serverUrl}/api/agent-sessions/${sessionId}/queue`, {
      method: "DELETE",
      headers: { cookie },
    });
    assert.ok(cleared.ok, await cleared.text());
    await release();

    await messagesAtLeast(h.db.url, sessionId, 2);
    await idle(h, cookie, sessionId);
    assert.deepEqual(userTexts(await records(h, cookie, sessionId)), [MESSAGE]);
    assert.deepEqual(await store.listAgentSessionPendingMessages(sessionId), []);
  } finally {
    await disposeAgentSessions();
    await close();
  }
});
