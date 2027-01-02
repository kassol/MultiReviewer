/**
 * agent-loop 的条目与会话记录(Pi 的 `SessionEntry`)互相转换。写出去的记录要 Pi 读得懂,读回来的
 * 历史要与 Pi 重建出来的上下文一致:一个会话因此可以在两个引擎之间来回换。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { type Entry, QUESTION_ASKED, RUN_FAILED } from "agent-loop";

import { toHistory, toSessionEntries } from "../src/reviewer/session-entries.ts";

const USAGE = {
  input: 1,
  output: 2,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 3,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const SUMMARY =
  "The conversation history before this point was compacted into the following summary:\n\n<summary>\n谈过撤回\n</summary>";

const user = (id: string, text: string): Entry => ({
  id,
  kind: "pi.user",
  model: [{ role: "user", content: [{ type: "text", text }], timestamp: 1 }],
});

function assistant(id: string, text: string, toolCall?: { id: string; name: string }): Entry {
  return {
    id,
    kind: "pi.assistant",
    model: [
      {
        role: "assistant",
        content: [
          { type: "text", text },
          ...(toolCall === undefined ? [] : [{ type: "toolCall" as const, ...toolCall, arguments: {} }]),
        ],
        api: "openai-completions",
        provider: "gw",
        model: "m",
        usage: USAGE,
        stopReason: toolCall === undefined ? "stop" : "toolUse",
        timestamp: 2,
      },
    ],
  };
}

/** 落库那一步做的事:一条接一条。 */
function stored(entries: readonly Entry[]): { id: string; parentId: string | null; type: string }[] {
  let parentId: string | null = null;
  return entries
    .flatMap((entry) => toSessionEntries(entry, 1_000))
    .map((entry) => {
      const row = { ...entry, parentId };
      parentId = entry.id;
      return row;
    });
}

/** Pi 从这段记录重建出来的上下文。 */
function piContext(rows: readonly unknown[]): { role: string; text: string }[] {
  const manager = SessionManager.inMemory(
    "/tmp",
    undefined,
    rows as Parameters<typeof SessionManager.inMemory>[2],
  );
  return manager.buildSessionContext().messages.map((message) => ({
    role: message.role,
    text: JSON.stringify("summary" in message ? message.summary : (message as { content: unknown }).content),
  }));
}

test("压缩过的一段:Pi 读得出同一份上下文,读回 agent-loop 也还是那几条", () => {
  const entries: Entry[] = [
    user("u1", "最早的一句"),
    assistant("a1", "最早的回答"),
    user("u2", "留下的一句"),
    assistant("a2", "留下的回答"),
    {
      id: "c1",
      kind: "pi.compaction",
      model: [{ role: "user", content: [{ type: "text", text: SUMMARY }], timestamp: 1_000 }],
      head: "u2",
      usage: USAGE,
    },
    user("u3", "压缩之后的一句"),
  ];
  const rows = stored(entries);
  const context = piContext(rows);
  assert.deepEqual(
    context.map((message) => message.role),
    ["compactionSummary", "user", "assistant", "user"],
  );
  assert.equal(context[0]!.text, '"谈过撤回"');
  assert.match(context[1]!.text, /留下的一句/);

  const history = toHistory(rows);
  assert.deepEqual(
    history.map(({ id, head }) => ({ id, head })),
    entries.map(({ id, head }) => ({ id, head })),
  );
  assert.deepEqual(history.map((entry) => entry.model), entries.map((entry) => entry.model));
});

test("压缩点指着一条不进上下文的记录:取它后面第一条", () => {
  const rows = [
    { type: "message", id: "u1", parentId: null, timestamp: "2027-01-01T00:00:00.000Z", message: user("u1", "早的").model![0] },
    { type: "custom", id: "x", parentId: "u1", timestamp: "2027-01-01T00:00:00.000Z", customType: "卡片" },
    { type: "message", id: "u2", parentId: "x", timestamp: "2027-01-01T00:00:00.000Z", message: user("u2", "留下的").model![0] },
    { type: "compaction", id: "c", parentId: "u2", timestamp: "2027-01-01T00:00:00.000Z", summary: "谈过", firstKeptEntryId: "x", tokensBefore: 9 },
  ];
  assert.equal(toHistory(rows).at(-1)!.head, "u2");
  // 指着的那条已经不在:摘要之前一条不留,与 Pi 同一条规则。
  rows[3]!.firstKeptEntryId = "没有这条";
  assert.equal(toHistory(rows).at(-1)!.head, "c");
});

test("图片在两边都只是文件引用", () => {
  const ref = { type: "image-ref", imageId: "i", path: "/data/i.png", mimeType: "image/png" };
  const row = {
    type: "message",
    id: "u",
    parentId: null,
    timestamp: "2027-01-01T00:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text: "看图" }, ref], timestamp: 1 },
  };
  const history = toHistory([row]);
  const [message] = toSessionEntries(history[0]!, 1_000);
  assert.deepEqual((message as unknown as typeof row).message.content, [{ type: "text", text: "看图" }, ref]);
});

test("停止、失败、提问与子代理各写成面板认得的那一种", () => {
  const failed = (data: { reason: string; detail?: string }) =>
    toSessionEntries({ id: "f", kind: RUN_FAILED, data }, 0)[0]!["data"];
  assert.match(JSON.stringify(failed({ reason: "aborted" })), /人点了停止/);
  assert.deepEqual(failed({ reason: "model_error", detail: "503 上游\n详情" }), { text: "这一步失败:503 上游" });

  const question = { title: " 取哪天 ", body: "", options: [{ text: " ", recommended: false }], multiple: false };
  const [round] = toSessionEntries({ id: "q", kind: QUESTION_ASKED, data: { questions: [question] } }, 0);
  assert.deepEqual(round!["data"], { questions: [{ title: "取哪天", body: "", options: [], multiple: false }] });

  const rows = toSessionEntries(
    {
      id: "r",
      kind: "pi.tool-result",
      model: [
        {
          role: "toolResult",
          toolCallId: "t",
          toolName: "subagent",
          content: [{ type: "text", text: "结论" }],
          details: { task: "看看", calls: [{ name: "read", args: {} }] },
          usage: USAGE,
          isError: false,
          timestamp: 1,
        },
      ],
    },
    0,
  );
  assert.deepEqual(rows.map((row) => row.type), ["message", "custom"]);
  assert.deepEqual(rows[1]!["data"], {
    runs: [{ task: "看看", status: "done", steps: 1, calls: [{ name: "read", args: {} }], conclusion: "结论" }],
  });
});

test("等人答题时被回收过:补上那次调用的结果,模型不会把题再问一遍", () => {
  const rows = stored([
    user("u1", "开始"),
    assistant("a1", "问你一件事", { id: "t1", name: "ask_question_round" }),
  ]);
  rows.push(...stored([user("u2", "答案")]).map((row) => ({ ...row, parentId: "a1" })));
  const roles = toHistory(rows).map((entry) => entry.model![0]!.role);
  assert.deepEqual(roles, ["user", "assistant", "toolResult", "user"]);
});
