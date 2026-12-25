/**
 * Agent 会话记录的对话投影(ADR 0031,issue #333)。
 *
 * 记录表里一行是一条 Pi 会话条目原样的 JSON(`GET /api/agent-sessions/<id>/records`),而中栏
 * 要的是一条条对话:人说的话、agent 回的话、它调了哪个工具。条目类型与内容形状是 Pi 的,
 * 认不出来的一律跳过——后端多落一种条目不该让页面崩,也不该在对话流里摊出一段 JSON。
 *
 * 工具结果不进对话流:人要知道的是「它在读哪个文件」,整段输出属于过程,不属于对话。
 * 系统消息(issue #334 起的 custom 条目)另成一档:它不进模型上下文,但人要看得见。
 * 提问轮次的选择卡片(issue #359)同理自成一档。
 */
import {
  parseQuestionRound,
  roundAnswersFrom,
  type QuestionRound,
} from "./session-question-round.ts";
import { splitAttachments, type SessionAttachment } from "./agent-session-files.ts";
import { localDay } from "./time.ts";

/** 记录表里的一行。`entry` 的形状由 Pi 定,这里只按需要往里看。 */
export type AgentSessionRecord = {
  seq: number;
  type: string;
  at: string;
  entry: unknown;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    totalTokens: number;
  };
};

/**
 * 系统消息的 custom 条目类型(ADR 0031,issue #334):人点停止、被排空中止、静默判死与模型
 * 切换都落这一种,不进模型上下文。字面量与 `src/reviewer/session-worker.ts` 那一份相同。
 */
export const SYSTEM_MESSAGE_ENTRY = "multireviewer_system_message";

/** 基点更新那一条 `custom_message` 的类型(issue #356),与服务端同值。 */
export const AGENT_SESSION_BASELINE_UPDATE_CUSTOM_TYPE = "multireviewer-session-baseline-update";

/**
 * 一次会话子代理派单那条 `custom` 条目的类型(issue #358),与服务端同值。子会话的过程只在
 * 子进程那一侧读得到,跑完当场落成这一条;面板的嵌套卡片从它重画。
 */
export const AGENT_SESSION_SUBAGENT_ENTRY = "multireviewer-session-subagent";

/** 一次派单里一个子代理跑的那一趟。字段与 `src/reviewer/session-subagent.ts` 那一份同形。 */
export type SubagentRun = {
  task: string;
  status: "running" | "done" | "failed";
  steps: number;
  calls: { name: string; args: unknown; error?: string }[];
  conclusion: string;
};

/**
 * 子代理卡头上显示的那一句任务。派单的提示常常先交代一遍工作目录怎么铺的
 * (「在会话根目录 /tmp/… 下,」),真正要做的事写在「任务:」后面——卡头一行只装得下一句,
 * 铺装那一段挤掉的正是人要读的那半句。
 *
 * 有「任务:」就取它之后的部分;没有就去掉开头那句「在…下,」。两样都没有时原样显示,
 * 裁剪不成立时给全文比给半句好。全文照旧挂在卡头的 `title` 上。
 */
export function subagentTaskLabel(task: string): string {
  const marker = /任务[:：]\s*/.exec(task);
  const rest =
    marker === null
      ? task.replace(/^在[^。]{0,120}?下[,,]\s*/, "")
      : task.slice(marker.index + marker[0].length);
  const trimmed = rest.trim();
  return trimmed === "" ? task : trimmed;
}

/** 提问轮次那一条 `custom` 的类型(CONTEXT.md 提问轮次,issue #359),与服务端同值。 */
export const AGENT_SESSION_QUESTION_ROUND_CUSTOM_TYPE = "multireviewer-session-question-round";

/** 对话流里的一项。 */
export type ConversationItem =
  /**
   * 人的一条消息。`images` 是这条消息带的图片 id(issue #336),按它取缩略图;`files` 是带的
   * 文本附件,附件那一段文字已经从 `text` 里切走(见 `agent-session-files.ts`)。都没带即空数组。
   *
   * 它恰是前面某张提问卡片的答案时带 `answering`:那一轮的题与所答各项,对话流据它画
   * 「题 → 答」,不把合成出来的那段纯文本原样摊开。
   */
  | {
      kind: "user";
      seq: number;
      at: string;
      text: string;
      images: string[];
      files: SessionAttachment[];
      answering?: { round: QuestionRound; answers: string[][] };
    }
  | { kind: "assistant"; seq: number; at: string; text: string }
  | { kind: "system"; seq: number; at: string; text: string }
  /**
   * 一次工具调用。`step` 是人读的「动词 + 对象」(读取 a.ts、git log …),`error` 是这次调用
   * 失败时结果的第一行——结果全文仍不进对话流,人只需要知道它没成。
   */
  | { kind: "tool"; seq: number; at: string; id: string; name: string; step: ToolStep; error?: string }
  /**
   * 一次会话子代理派单(issue #358)。一次调用可以并行派几趟,因此是数组:面板把它们并排
   * 成几张嵌套卡片。
   */
  | { kind: "subagent"; seq: number; at: string; runs: SubagentRun[] }
  /**
   * agent 抛出的一轮提问(CONTEXT.md 提问轮次,issue #359)。三态由它后面那条用户消息定:
   * 还没有即可答(两格都缺席),是这一轮的答案即已答(`answers`),是别的话即过期(`expired`)。
   */
  | {
      kind: "round";
      seq: number;
      at: string;
      round: QuestionRound;
      answers?: string[][];
      expired?: true;
    };

/** 一条消息的正文:Pi 的 content 既可以是裸字符串,也可以是分块数组。 */
function textOf(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .filter((part: unknown) => (part as { type?: unknown } | null)?.type === "text")
    .map((part: unknown) => String((part as { text?: unknown }).text ?? ""))
    .join("")
    .trim();
}

/**
 * 这条消息带的图片 id(issue #336)。记录里的图片块只存文件引用(`image-ref`),base64 不落库
 * ——面板按 id 去 `GET /agent-sessions/<id>/images/<图片 id>` 取文件。
 */
function imageIdsOf(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  return content
    .filter((part: unknown) => (part as { type?: unknown } | null)?.type === "image-ref")
    .map((part: unknown) => String((part as { imageId?: unknown }).imageId ?? ""))
    .filter((imageId) => imageId !== "");
}

/** 工具调用的类别:图标与组头计数按它分。会话注册的工具见 `src/reviewer/session-worker.ts`。 */
export type ToolKind =
  | "read"
  | "grep"
  | "find"
  | "ls"
  | "git"
  | "findings"
  | "knowledge"
  | "subagent"
  | "tracker"
  | "submit"
  | "round"
  | "other";

/** 一次工具调用的人读形式:`label` 是动词,`target` 是它作用的对象(路径、模式、git 参数)。 */
export type ToolStep = { kind: ToolKind; label: string; target: string };

const str = (value: unknown): string => (typeof value === "string" ? value : "");

/** 一张票说成 `#7`。号读不出来时只留 `#`——参数是模型写的,认不出的那一格不猜。 */
const trackerTicket = (id: unknown): string => `#${typeof id === "number" ? id : ""}`;

/** `tracker_read` / `tracker_update_body` / `tracker_close` 共用的那一对 `kind` + `id`。 */
function trackerTarget(a: Record<string, unknown>): string {
  const id = typeof a.id === "number" ? String(a.id) : "";
  return str(a.kind) === "spec" ? `spec ${id}` : trackerTicket(a.id);
}

/** 新开的票挂在哪条 spec 下。spec 号读不出来时不加这一段。 */
const trackerSpecPrefix = (spec: unknown): string =>
  typeof spec === "number" ? `spec ${spec} · ` : "";

/**
 * 把工具名与参数翻成「动词 + 对象」。参数形状由各工具的 schema 定:只读四件套是 Pi 内建
 * (`path` / `pattern` / `glob` / `offset` / `limit`),git 是 `args` 数组,知识与 tracker
 * 那两组按条目名或 spec / 票号。正文一行摊不下也没必要摊:写下什么在产品页与右栏那一份
 * 「本会话写的 spec 与票」里读得到。认不出的工具退回 `name` 加参数摘要。
 */
export function describeTool(name: string, args: unknown): ToolStep {
  const a = (args ?? {}) as Record<string, unknown>;
  switch (name) {
    case "read": {
      const offset = typeof a.offset === "number" ? a.offset : undefined;
      const limit = typeof a.limit === "number" ? a.limit : undefined;
      const range =
        offset === undefined && limit === undefined
          ? ""
          : ` L${offset ?? 1}${limit === undefined ? "-" : `-${(offset ?? 1) + limit - 1}`}`;
      return { kind: "read", label: "读取", target: `${str(a.path)}${range}` };
    }
    case "grep": {
      const where = [str(a.path), str(a.glob)].filter((part) => part !== "").join(" ");
      return { kind: "grep", label: "搜索", target: where === "" ? str(a.pattern) : `${str(a.pattern)} 于 ${where}` };
    }
    case "find": {
      const path = str(a.path);
      return { kind: "find", label: "查找文件", target: path === "" ? str(a.pattern) : `${str(a.pattern)} 于 ${path}` };
    }
    case "ls":
      return { kind: "ls", label: "列目录", target: str(a.path) || "." };
    case "git":
      return { kind: "git", label: "git", target: Array.isArray(a.args) ? a.args.map(String).join(" ") : "" };
    case "query_findings":
      return { kind: "findings", label: "查历史 Finding", target: str(a.repo) };
    case "query_knowledge":
      return {
        kind: "knowledge",
        label: "查产品知识",
        target: Array.isArray(a.repos) ? a.repos.map(String).join("、") : "",
      };
    // 产品知识的两件写工具(issue #360)。写下的那一条在产品页上读得到,这一行只说写了哪一条
    // ——术语与决策有名字,仓库关系没有,那一档只报改写的是哪一条。
    case "write_knowledge": {
      const name = str(a.name);
      const entryId = typeof a.entryId === "number" ? `条目 ${a.entryId}` : "";
      return {
        kind: "knowledge",
        label: "写产品知识",
        target: name !== "" ? name : entryId,
      };
    }
    case "withdraw_knowledge":
      return {
        kind: "knowledge",
        label: "撤回产品知识",
        target: typeof a.entryId === "number" ? `条目 ${a.entryId}` : "",
      };
    case "subagent": {
      // 派单可以是一句 `task`,也可以是 `tasks[]` 几句一起派(issue #358)。过程与结论在
      // 紧跟着的那张嵌套卡片上,这一行只说派了什么。
      const tasks = Array.isArray(a.tasks)
        ? a.tasks.map((task: unknown) => str((task as { task?: unknown } | null)?.task))
        : [str(a.task)];
      return {
        kind: "subagent",
        label: "派子代理",
        // 与嵌套卡头同一份裁法:工具行只有一行宽,铺装那半句会把真正的任务挤出视野。
        target: tasks
          .filter((task) => task !== "")
          .map(subagentTaskLabel)
          .join("、"),
      };
    }
    case "ask_question_round":
      // 题目本身紧跟着以卡片出现在对话流里,这一行只报「问了几题」(issue #359)。
      return {
        kind: "round",
        label: "提问",
        target: Array.isArray(a.questions) ? `${a.questions.length} 题` : "",
      };
    case "complete_survey":
      // 产品梳理宣告共识那一下(issue #365)。产出是一路写下的条目,这一行只说这一场谈完了。
      return { kind: "submit", label: "记下谈完了", target: "" };
    // 产品 tracker 的九件(issue #361)。对象是这一次动的那一条:新写的还没有号,列的是标题;
    // 读、改正文与开关按 `kind` + `id` 指一条;评论与两条边按票号。
    case "tracker_create_spec":
      return { kind: "tracker", label: "写 spec", target: str(a.title) };
    case "tracker_create_ticket":
      return {
        kind: "tracker",
        label: "开票",
        target: trackerSpecPrefix(a.spec) + str(a.title),
      };
    case "tracker_list":
      return { kind: "tracker", label: "看 tracker", target: "" };
    case "tracker_read":
      return { kind: "tracker", label: "读", target: trackerTarget(a) };
    case "tracker_update_body":
      return { kind: "tracker", label: "改写正文", target: trackerTarget(a) };
    case "tracker_close":
      return { kind: "tracker", label: "关", target: trackerTarget(a) };
    case "tracker_comment":
      return { kind: "tracker", label: "评论", target: trackerTicket(a.ticket) };
    case "tracker_block":
      return {
        kind: "tracker",
        label: "记下阻塞",
        target: `${trackerTicket(a.ticket)} 等 ${trackerTicket(a.blockedBy)}`,
      };
    case "tracker_unblock":
      return {
        kind: "tracker",
        label: "解除阻塞",
        target: `${trackerTicket(a.ticket)} 不再等 ${trackerTicket(a.blockedBy)}`,
      };
    default:
      return { kind: "other", label: name, target: toolSummary(args) };
  }
}

/**
 * 一组工具调用的组头:按动词计数,次数多的在前——「读取 5 个文件、git 3 次、列目录 2 个目录」。
 * 读取与列目录按对象去重,是因为同一个文件读两遍在人眼里仍是一个文件。超过三类只列前
 * 三类,余下折成「等 N 步」,组头一行放得下。
 */
export function summarizeTools(steps: readonly ToolStep[]): string {
  const rows = new Map<ToolKind, { label: string; targets: Set<string>; calls: number }>();
  for (const step of steps) {
    const row = rows.get(step.kind) ?? { label: step.label, targets: new Set<string>(), calls: 0 };
    row.targets.add(step.target);
    row.calls += 1;
    rows.set(step.kind, row);
  }
  // 次数多的排前面:一组几十步里人先要知道的是它主要在干什么,不是它第一步干了什么。
  const entries = [...rows.entries()].sort(([, a], [, b]) => b.calls - a.calls);
  const shown = entries.slice(0, 3).map(([kind, row]) => {
    if (kind === "read") return `${row.label} ${row.targets.size} 个文件`;
    if (kind === "ls") return `${row.label} ${row.targets.size} 个目录`;
    return `${row.label} ${row.calls} 次`;
  });
  const rest = entries.slice(3).reduce((sum, [, row]) => sum + row.calls, 0);
  return rest === 0 ? shown.join("、") : `${shown.join("、")}等 ${rest} 步`;
}

/**
 * 工具调用的参数摘要。一行放得下才有用:超出就截断,完整参数在会话记录里可查。
 */
export function toolSummary(args: unknown): string {
  if (args === undefined || args === null) return "";
  const text =
    typeof args === "string"
      ? args
      : Object.entries(args as Record<string, unknown>)
          .map(([key, value]) => `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`)
          .join(" ");
  return text.length <= 120 ? text : `${text.slice(0, 120)}…`;
}

/** 系统消息那一条的正文。不是这一种 custom 条目、或者没有正文,都回空串。 */
function systemText(entry: unknown): string {
  const row = entry as { customType?: unknown; data?: { text?: unknown } } | null;
  if (row?.customType !== SYSTEM_MESSAGE_ENTRY) return "";
  return typeof row.data?.text === "string" ? row.data.text.trim() : "";
}

/** 对话流渲染用的一项:连续的工具调用折成一组,其余原样(会话页的工具调用组)。 */
export type ConversationGroup =
  | Exclude<ConversationItem, { kind: "tool" }>
  | { kind: "tools"; seq: number; at: string; calls: Extract<ConversationItem, { kind: "tool" }>[] };

/** 对话流里的一次工具调用。 */
export type ToolCallItem = Extract<ConversationItem, { kind: "tool" }>;

/**
 * 把连续的 `tool` 条目折成一组。一个回合几十次读文件逐行摊开会把对话冲散;一组一行,展开
 * 才看明细。组的 `seq` 与 `at` 取第一次调用的。
 */
export function groupConversation(items: readonly ConversationItem[]): ConversationGroup[] {
  const groups: ConversationGroup[] = [];
  for (const item of items) {
    const last = groups.at(-1);
    if (item.kind !== "tool") {
      groups.push(item);
    } else if (last?.kind === "tools") {
      last.calls.push(item);
    } else {
      groups.push({ kind: "tools", seq: item.seq, at: item.at, calls: [item] });
    }
  }
  return groups;
}

/**
 * 每一组前面要不要插一行日期:与上一组不在同一个本地日的那几处给「年-月-日」,其余 undefined。
 * 首组不给——它前面没有东西可隔,日期在会话头部已经写着。消息上只有「时:分:秒」,隔天续谈的
 * 会话不插这一行,时刻读着像倒退。每次由整段对话流现算,「加载更早」前插之后不会多出一行。
 */
export function dayBreaks(groups: readonly ConversationGroup[]): (string | undefined)[] {
  return groups.map((group, index) => {
    const previous = groups[index - 1];
    if (previous === undefined) return undefined;
    const day = localDay(group.at);
    return day === localDay(previous.at) ? undefined : day;
  });
}

/** 一次失败的模型请求要给人看的那句:取原因里第一行有字的。 */
function failureText(errorMessage: unknown): string {
  const reason = str(errorMessage)
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "");
  return `这一步失败:${reason ?? "未记录原因"}`;
}

/**
 * 中止类系统消息(人点停止、发版排空、静默判死)的共同字样,文案在服务端 `agent-session.ts` 与
 * `session-worker.ts`。它们已经说清这一轮为什么停,停下之前那次失败不再另说一句。
 */
const ABORTED_MARK = "中止";

/**
 * 把记录投影成对话。`turnOpen` 为真即最后一个回合还没跑完:末尾那次失败可能正排着自动重试,
 * 等回合结束才说。
 */
export function conversation(
  records: readonly AgentSessionRecord[],
  { turnOpen = false }: { turnOpen?: boolean } = {},
): ConversationItem[] {
  const items: ConversationItem[] = [];
  /**
   * 这一回合里还没有下文的那次失败,`index` 是它该插在对话流的哪一格。后面又有 assistant 条目
   * (重试成功、或被人中止)即作废;等到下一条用户消息或记录末尾还在,这一回合就是以它收尾的。
   */
  let failure: { index: number; seq: number; at: string; text: string } | undefined;
  const settleFailure = (): void => {
    if (failure === undefined) return;
    const { index, seq, at, text } = failure;
    items.splice(index, 0, { kind: "system", seq, at, text });
    failure = undefined;
  };
  for (const record of records) {
    if (record.type === "custom") {
      // 子代理卡片、提问卡片与系统消息灰底一行(spec #329)共用 custom 这一档,按 customType
      // 分。认不出 customType 的一律跳过:后端多落一种 custom 条目不该在对话流里摊出一段
      // JSON,退役了的那些(#337 的产出卡片)因此在旧会话里自然消失,旧会话照样读得下去。
      const entry = record.entry as { customType?: unknown; data?: unknown } | null;
      // 会话子代理派单那一条(issue #358):跑过的那几趟原样带出来,面板并排成嵌套卡片。
      // 认不出形状的一律跳过,与别的 custom 条目同律。
      if (entry?.customType === AGENT_SESSION_SUBAGENT_ENTRY) {
        const runs = (entry.data as { runs?: unknown } | undefined)?.runs;
        if (Array.isArray(runs) && runs.length > 0) {
          items.push({
            kind: "subagent",
            seq: record.seq,
            at: record.at,
            runs: runs as SubagentRun[],
          });
        }
        continue;
      }
      if (entry?.customType === AGENT_SESSION_QUESTION_ROUND_CUSTOM_TYPE) {
        const round = parseQuestionRound(entry.data);
        if (round !== undefined) {
          items.push({ kind: "round", seq: record.seq, at: record.at, round });
        }
        continue;
      }
      const text = systemText(record.entry);
      if (text.includes(ABORTED_MARK)) failure = undefined;
      if (text !== "") items.push({ kind: "system", seq: record.seq, at: record.at, text });
      continue;
    }
    if (record.type === "custom_message") {
      // 基点更新按系统消息那一档渲染(issue #356):它说的是会话读的代码换了,不是谁说的一句话。
      // 摆「仓库 旧 sha → 新 sha」,取 details 而不是那句给模型读的正文。
      const baseline = record.entry as {
        customType?: unknown;
        details?: { repo?: unknown; branch?: unknown; from?: unknown; to?: unknown };
      } | null;
      const details = baseline?.details;
      if (
        baseline?.customType === AGENT_SESSION_BASELINE_UPDATE_CUSTOM_TYPE &&
        typeof details?.repo === "string" &&
        typeof details.from === "string" &&
        typeof details.to === "string"
      ) {
        const branch = typeof details.branch === "string" ? `(${details.branch})` : "";
        items.push({
          kind: "system",
          seq: record.seq,
          at: record.at,
          text: `基点更新 ${details.repo}${branch} ${details.from.slice(0, 7)} → ${details.to.slice(0, 7)}`,
        });
        continue;
      }
      // 别的 `custom_message`(退役了的定稿那一句)不进对话流:旧会话照样打得开,少一行而已。
      continue;
    }
    if (record.type !== "message") continue;
    const message = (record.entry as { message?: { role?: unknown; content?: unknown } } | null)
      ?.message;
    if (message === undefined || message === null) continue;
    const at = record.at;
    if (message.role === "toolResult") {
      // 结果不进对话流,只把失败记到它对应的那次调用上(按 toolCallId 配对)。
      const result = message as { toolCallId?: unknown; isError?: unknown; content?: unknown };
      if (result.isError !== true) continue;
      for (let index = items.length - 1; index >= 0; index -= 1) {
        const call = items[index]!;
        if (call.kind !== "tool" || call.id !== result.toolCallId) continue;
        call.error = textOf(result.content).split("\n")[0] ?? "";
        break;
      }
      continue;
    }
    if (message.role === "user") {
      settleFailure();
      // 附件那一段是服务端拼在正文后面的,这里按标记切走:气泡里只画文件卡。
      const { text, files } = splitAttachments(textOf(message.content));
      const images = imageIdsOf(message.content);
      if (text !== "" || images.length > 0 || files.length > 0) {
        items.push({ kind: "user", seq: record.seq, at, text, images, files });
      }
      continue;
    }
    if (message.role !== "assistant") continue;
    const text = textOf(message.content);
    if (text !== "") items.push({ kind: "assistant", seq: record.seq, at, text });
    const content = Array.isArray(message.content) ? message.content : [];
    for (const part of content) {
      const call = part as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown };
      if (call.type !== "toolCall") continue;
      const name = String(call.name ?? "");
      items.push({
        kind: "tool",
        seq: record.seq,
        at,
        id: String(call.id ?? ""),
        name,
        step: describeTool(name, call.arguments),
      });
    }
    // 失败的那次请求正文多半是空的,不投这一句,人分不清 agent 是失败了还是做完了。
    const { stopReason, errorMessage } = message as { stopReason?: unknown; errorMessage?: unknown };
    failure =
      stopReason === "error"
        ? { index: items.length, seq: record.seq, at, text: failureText(errorMessage) }
        : undefined;
  }
  if (!turnOpen) settleFailure();
  settleRounds(items);
  return items;
}

/**
 * 给每张提问卡片定三态(issue #359):它后面第一条用户消息是这一轮的答案即已答,是别的话即
 * 过期,没有下一条用户消息即还可答。
 *
 * 判据只有「下一条用户消息」这一件事,与卡片自身无关:人接着说了别的,这一轮就已经被那句话
 * 顶掉了——答案再提交上去,agent 读到的是一段过时的裁决。
 */
function settleRounds(items: ConversationItem[]): void {
  for (const [index, item] of items.entries()) {
    if (item.kind !== "round") continue;
    const next = items
      .slice(index + 1)
      .find((one): one is Extract<ConversationItem, { kind: "user" }> => one.kind === "user");
    if (next === undefined) continue;
    const answers = roundAnswersFrom(next.text, item.round);
    if (answers !== undefined) {
      item.answers = answers;
      next.answering = { round: item.round, answers };
      continue;
    }
    item.expired = true;
    // 卡片过期了,答案却可能照样交了上去(执行中排队的消息先投、把卡片顶掉,issue #406 之前
    // 的会话里有):那条消息仍是这一轮的答案,气泡照样画成「题 → 答」,卡片不因此复活。
    for (const later of items.slice(index + 1)) {
      if (later.kind !== "user" || later.answering !== undefined) continue;
      const late = roundAnswersFrom(later.text, item.round);
      if (late === undefined) continue;
      later.answering = { round: item.round, answers: late };
      break;
    }
  }
}
