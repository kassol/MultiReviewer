/**
 * agent-loop 的条目与会话记录之间的转换。
 *
 * 会话记录仍是 Pi 的 `SessionEntry`(ADR 0031):面板、用量统计与 Pi 引擎读的都是它。两个方向都在
 * 这里,因此一个会话可以在两个引擎之间来回换。
 */
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { type Entry, QUESTION_ASKED, RUN_FAILED, type RunFailed, type SubagentDetails } from "agent-loop";

import { type AgentSessionImageRef, isImageRef } from "./session-images.ts";
import {
  AGENT_SESSION_QUESTION_ROUND_CUSTOM_TYPE,
  AGENT_SESSION_SUBAGENT_ENTRY,
  STOPPED_BY_PERSON,
  stepFailureText,
  SYSTEM_MESSAGE_ENTRY,
} from "./session-protocol.ts";
import { ASK_QUESTION_ROUND_TOOL, normalizeQuestionRound, type QuestionRound } from "./session-question-tool.ts";
import { SUBAGENT_TOOL, type SessionSubagentRun } from "./session-subagent.ts";

/** 一条还没接上前一条的会话记录。`parentId` 在落库的事务里给。 */
export type NewSessionEntry = { type: string; id: string; timestamp: string; [field: string]: unknown };

type Message = NonNullable<Entry["model"]>[number];
type ToolResult = Extract<Message, { role: "toolResult" }>;
type ImagePart = { type: "image"; data: string; mimeType: string };

/** 两边的消息角色与条目种类。 */
const KINDS: Readonly<Record<string, string>> = {
  system: "pi.system",
  user: "pi.user",
  assistant: "pi.assistant",
  toolResult: "pi.tool-result",
};

// pi-durable 与 Pi 给摘要套的是同一段话;Pi 存摘要本身,pi-durable 存套好的消息。
const SUMMARY_PREFIX =
  "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const SUMMARY_SUFFIX = "\n</summary>";

/** 图片在循环里始终是文件引用,发请求那一刻才换成 base64(`imageRefOf`)。 */
export function imagePart(ref: AgentSessionImageRef): ImagePart {
  return { type: "image", data: JSON.stringify(ref), mimeType: ref.mimeType };
}

export function imageRefOf(part: { data: string }): AgentSessionImageRef {
  return JSON.parse(part.data) as AgentSessionImageRef;
}

/** agent-loop 的一条条目写成会话记录。一条可以变成两条:派单的结果之后跟一张子代理卡片。 */
export function toSessionEntries(entry: Entry, now: number): NewSessionEntry[] {
  const base = { id: entry.id, timestamp: new Date(now).toISOString() };
  if (entry.kind === RUN_FAILED) {
    const { reason, detail } = entry.data as RunFailed;
    const text = reason === "aborted" ? STOPPED_BY_PERSON : stepFailureText(detail ?? reason);
    return [{ ...base, type: "custom", customType: SYSTEM_MESSAGE_ENTRY, data: { text } }];
  }
  if (entry.kind === QUESTION_ASKED) {
    const data = normalizeQuestionRound(entry.data as unknown as QuestionRound);
    return [{ ...base, type: "custom", customType: AGENT_SESSION_QUESTION_ROUND_CUSTOM_TYPE, data }];
  }
  const message = entry.model?.[0];
  if (message === undefined) return [];
  if (entry.head !== undefined) {
    return [
      {
        ...base,
        type: "compaction",
        summary: textOf(message).slice(SUMMARY_PREFIX.length, -SUMMARY_SUFFIX.length),
        firstKeptEntryId: entry.head,
        tokensBefore: 0,
        ...(entry.usage === undefined ? {} : { usage: entry.usage }),
      },
    ];
  }
  const entries: NewSessionEntry[] = [
    { ...base, type: "message", message: withImages(message, imageRefOf) },
  ];
  if (message.role === "toolResult" && message.toolName === SUBAGENT_TOOL && message.details !== undefined) {
    entries.push({
      ...base,
      id: `${entry.id}-runs`,
      type: "custom",
      customType: AGENT_SESSION_SUBAGENT_ENTRY,
      data: { runs: [subagentRun(message)] },
    });
  }
  return entries;
}

function subagentRun(result: ToolResult): SessionSubagentRun {
  const { task, calls } = result.details as SubagentDetails;
  return {
    task,
    status: result.isError ? "failed" : "done",
    steps: calls.length,
    calls,
    conclusion: textOf(result),
  };
}

/**
 * 会话记录读成 agent-loop 的历史。与 Pi 重建时同一条规则:从最后一条顺着 `parentId` 往上走,断在
 * 哪里就从哪里开始。不进模型上下文的那几种(系统消息、卡片、模型切换)不带。
 */
export function toHistory(stored: readonly unknown[]): Entry[] {
  const branch = branchOf(stored as readonly SessionEntry[]);
  const history: Entry[] = [];
  /** 每条记录 → 它自己或它之后第一条进了历史的。压缩点可能指着一条不进历史的记录。 */
  const keptFrom = new Map<string, number>();
  for (const entry of branch) {
    keptFrom.set(entry.id, history.length);
    if (entry.type === "message") {
      const { message } = entry;
      const kind = KINDS[message.role];
      if (kind === undefined) continue;
      history.push(...repliedQuestions(history.at(-1), message.role));
      history.push({
        id: entry.id,
        kind,
        model: [withImages(message as Message, (part) => (isImageRef(part) ? imagePart(part) : part))],
      });
    } else if (entry.type === "custom_message") {
      history.push({
        id: entry.id,
        kind: KINDS["user"]!,
        model: [{ role: "user", content: entry.content, timestamp: Date.parse(entry.timestamp) }],
      });
    } else if (entry.type === "compaction") {
      const content = SUMMARY_PREFIX + entry.summary + SUMMARY_SUFFIX;
      const first = history[keptFrom.get(entry.firstKeptEntryId) ?? history.length];
      history.push({
        id: entry.id,
        kind: "pi.compaction",
        model: [
          {
            role: "user",
            content: [{ type: "text", text: content }],
            timestamp: Date.parse(entry.timestamp),
          },
        ],
        head: first?.id ?? entry.id,
      });
    }
  }
  return history;
}

/**
 * 抛出一轮提问之后会话就停在那里等人,工具结果要等人答了才有。等的时候被回收过的会话因此缺这一条,
 * 补上:不补的话模型看到的是「没有结果」,会把题再问一遍。
 */
function repliedQuestions(last: Entry | undefined, next: string): Entry[] {
  const asked = last?.model?.[0];
  if (next === "toolResult" || asked?.role !== "assistant") return [];
  return asked.content.flatMap((part) => {
    if (part.type !== "toolCall" || part.name !== ASK_QUESTION_ROUND_TOOL) return [];
    const result: ToolResult = {
      role: "toolResult",
      toolCallId: part.id,
      toolName: part.name,
      content: [{ type: "text", text: "The person has replied. The next message is the reply." }],
      isError: false,
      timestamp: asked.timestamp,
    };
    return [{ id: `${last!.id}-${part.id}`, kind: KINDS["toolResult"]!, model: [result] }];
  });
}

function branchOf(entries: readonly SessionEntry[]): SessionEntry[] {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const branch: SessionEntry[] = [];
  let cursor = entries.at(-1);
  while (cursor !== undefined) {
    branch.unshift(cursor);
    cursor = cursor.parentId === null ? undefined : byId.get(cursor.parentId);
  }
  return branch;
}

/** 换掉用户消息里的图片块,别的原样。 */
function withImages(message: Message, replace: (part: never) => unknown): Message {
  if (message.role !== "user" || typeof message.content === "string") return message;
  const content = message.content.map((part) =>
    part.type === "text" ? part : replace(part as never),
  );
  return { ...message, content } as Message;
}

function textOf(message: { content: string | readonly { type: string }[] }): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .flatMap((part) => (part.type === "text" ? [(part as { text?: string }).text ?? ""] : []))
    .join("");
}
