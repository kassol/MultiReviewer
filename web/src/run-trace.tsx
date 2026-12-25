import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";

import { ChevronDownIcon, ChevronRightIcon, CrossCircledIcon } from "@radix-ui/react-icons";
import { Badge, Callout, Skeleton } from "@radix-ui/themes";

import { CommitChip } from "@/components/commit-chip";
import { EmptyState } from "@/components/empty-state";
import { StatusBadge, type StatusTone } from "@/components/status-badge";
import { num, reason as reasonOf, str } from "@/lib/payload";
import { roundChanges, type RoundChange } from "@/lib/round-changes";
import {
  batchDuration,
  batchProgress,
  type BatchProgress,
  type BatchRow,
  GROUP_SEP,
  groupKey,
  groupReviewerEvents,
  isBatchEvent,
} from "@/lib/run-trace-groups";
import { stageDetailQuery, stageIdOf } from "@/lib/stage-queries";
import { localSecond } from "@/lib/time";

import type { StageDetail } from "../../src/contracts/stages.ts";

import { apiUrl, fetchJson } from "./api.ts";
import { type RunItem } from "./runs.tsx";

/**
 * 审查轨迹里的一条事件(CONTEXT.md 审查轨迹)。`kind` 是开放的字符串:后端加一种事件
 * 不该让面板崩,认不出来的那条按原样摊出 payload。
 */
export type TraceEvent = {
  seq: number;
  /** 事件属于哪一轮。面板是按轮次取的,这一格只在契约里留个位置,渲染不读它。 */
  runId: number;
  at: string;
  scope: "run" | "reviewer";
  /** `scope` 为 `reviewer` 时是模型标识,与 `RunItem.models[].model` 同一个值。 */
  reviewer?: string;
  kind: string;
  payload: Record<string, unknown>;
};

/** `GET …/trace` 的全量事件,按 `seq` 升序。审查轨迹与知识轨迹同一个形状。 */
/**
 * 一份轨迹或会话记录的查询缓存。`hasMore` 只有分页端点给(会话记录,spec #329 的 US 12):
 * 这一页之前还有没有更早的条目。两条审查轨迹不分页,那一格缺席。
 */
type TraceList<E> = { events: E[]; hasMore?: boolean };

function traceKey(runId: number): [string, number] {
  return ["run-trace", runId];
}

/**
 * 同一个 seq 只留一条并保持升序:断线重连会把重叠的那几条再回放一遍,而 SSE 的到达
 * 顺序不是契约的一部分。
 */
function appendEvent<E extends { seq: number }>(
  prev: TraceList<E> | undefined,
  event: E,
): TraceList<E> {
  const events = prev?.events ?? [];
  // `...prev` 不能丢:`hasMore` 说的是这一页之前还有没有更早的条目,追加一条新的不改变它。
  if (events.some((known) => known.seq === event.seq)) return { ...prev, events };
  const at = events.findIndex((known) => known.seq > event.seq);
  return at === -1
    ? { ...prev, events: [...events, event] }
    : { ...prev, events: [...events.slice(0, at), event, ...events.slice(at)] };
}

function record(payload: Record<string, unknown>, key: string): Record<string, unknown> | null {
  const value = payload[key];
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** `history_auto_disposed` 的一组 Finding id。只数条数,坏形状按空组算。 */
function ids(payload: Record<string, unknown>, key: string): number[] {
  const value = payload[key];
  return Array.isArray(value) ? value.filter((item): item is number => typeof item === "number") : [];
}

function strings(payload: Record<string, unknown>, key: string): string[] {
  const value = payload[key];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function nums(payload: Record<string, unknown>, key: string): number[] {
  const value = payload[key];
  return Array.isArray(value) ? value.filter((item): item is number => typeof item === "number") : [];
}

/** `finding_merged` 的一个成员:哪个 Reviewer、报在哪一行、标题是什么。 */
type MergedMember = { reviewer: string; line: number | null; title: string };

function members(payload: Record<string, unknown>): MergedMember[] {
  const value = payload["members"];
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return [];
    const item = raw as Record<string, unknown>;
    const reviewer = str(item, "reviewer");
    if (reviewer === null) return [];
    return [{ reviewer, line: num(item, "line"), title: str(item, "title") ?? "" }];
  });
}

/**
 * 判据的呈现。短判据(同一行、指纹仍在、相距几行)是一枚胶囊;合并 agent 那一档是一整句
 * 理由,装进胶囊会折成两三行的圆角色块,改成独占一行的正文,读起来就是一句话。
 */
function Criteria({ payload, text }: { payload: Record<string, unknown>; text: string }) {
  if (str(record(payload, "criteria") ?? {}, "kind") === "agent") {
    return <span className="basis-full text-sm break-words text-text-secondary">{text}</span>;
  }
  return (
    <Badge color="gray" variant="soft" radius="full">
      {text}
    </Badge>
  );
}

/**
 * 合并判据(ADR 0022):`agent` 档是合并 agent 给的那句理由,合并由它判时就是这一档。
 * 另两档是回退到算法合并时的判据(ADR 0015):行号相同是硬证据,其余按行距加标题
 * 相似度。相似度是 0–1 的 Jaccard,按百分比读——阈值 0.05 在界面上就是 5%。
 */
function criteriaText(payload: Record<string, unknown>): string | null {
  const criteria = record(payload, "criteria");
  if (criteria === null) return null;
  const kind = str(criteria, "kind");
  if (kind === "agent") return str(criteria, "reason") ?? "合并 agent 判定";
  if (kind === "same_line") return "同一行";
  // 跨轮次收口的三档判据(issue #240、#243):折叠凭指纹,延续凭标题相似或复核结论给的位置。
  if (kind === "fingerprint") return "指纹仍在";
  // 指纹命中了历史、合并 agent 没把这一条与那条历史归为同一个问题(ADR 0030,issue #307)。
  // 这里不摆理由:组自己的合并理由说的是组内那几条为什么是一回事,它没解释过这一次不折叠。
  if (kind === "agent_differs") return "合并 agent 未将它与那条历史归为同一问题";
  if (kind === "content") return "内容相近";
  if (kind === "verdict") return "复核结论给的位置";
  if (kind !== "distance") return kind;
  const distance = num(criteria, "distance");
  const similarity = num(criteria, "similarity");
  const parts = [
    distance === null ? null : `相距 ${distance} 行`,
    similarity === null ? null : `相似度 ${Math.round(similarity * 100)}%`,
  ].filter((part): part is string => part !== null);
  return parts.length === 0 ? "行距与相似度" : parts.join(" · ");
}

function pretty(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

/** 一行摘要用的紧凑 JSON,过长时截断——完整参数在展开里给。 */
function summarize(value: unknown, limit = 160): string {
  let text: string;
  try {
    text = typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
  } catch {
    text = String(value);
  }
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

export function EventTime({ at }: { at: string }) {
  return (
    <span className="w-[4.5rem] shrink-0 pt-px font-mono text-xs tabular-nums text-text-secondary">
      {localSecond(at)}
    </span>
  );
}

/** Pi 归一后的停止原因(issue #407)。认不出的按原值显示。 */
const STOP_REASON_LABEL: Record<string, string> = {
  stop: "正常结束",
  toolUse: "调用工具",
  length: "输出达上限",
  error: "出错",
  aborted: "被中止",
};

/** 这两档是常态,不挂徽章;其余几档正是来查这一页的理由。 */
const ROUTINE_STOP = new Set(["stop", "toolUse"]);

/**
 * 一个回合的内容构成读成一句话(issue #407)。思考只有块数与字数——正文不入库
 * (ADR 0017)。一块内容都没有时回「没有内容」:那正是线上那几批停住的样子。
 */
// 只在没说话的回合上用:那时文本块必然是空的,不列(issue #430,旧事件里数进去过)。
function contentSummary(content: Record<string, unknown> | null): string | null {
  if (content === null) return null;
  const thinking = num(content, "thinking") ?? 0;
  const toolCalls = num(content, "toolCalls") ?? 0;
  const thinkingChars = num(content, "thinkingChars") ?? 0;
  const parts = [
    thinking === 0 ? null : `思考 ${thinking} 段 ${thinkingChars} 字`,
    toolCalls === 0 ? null : `调用工具 ${toolCalls} 次`,
  ].filter((part): part is string => part !== null);
  return parts.length === 0 ? "没有内容" : parts.join(" · ");
}

/**
 * 一个模型回合(issue #407)。说了话的回合与这一票之前一样把整条文本摊开;一个字都没说的
 * 回合同样占一行,写明它以什么原因结束、产出了什么——会话在哪个回合无声停下,此前只能靠
 * 「最后一个事件是什么」反推。停止原因不是正常结束或调用工具时挂一枚徽章。
 */
function AssistantTurn({ payload }: { payload: Record<string, unknown> }) {
  const text = str(payload, "text");
  const stopReason = str(payload, "stopReason");
  const error = str(payload, "error");
  const summary = contentSummary(record(payload, "content"));
  const said = text !== null && text.trim() !== "";
  const badge =
    stopReason === null || ROUTINE_STOP.has(stopReason)
      ? null
      : (STOP_REASON_LABEL[stopReason] ?? stopReason);

  return (
    <div className="flex min-w-0 flex-col gap-1">
      {said ? (
        // 整条文本摊开,不截断:这就是「它当时在想什么」的唯一记录。
        <p className="min-w-0 text-base leading-relaxed break-words whitespace-pre-wrap text-text-secondary">
          {text.trim()}
        </p>
      ) : (
        <span className="flex flex-wrap items-baseline gap-x-2 text-base text-text-secondary">
          <span>本回合没有说话</span>
          {summary === null ? null : <span className="text-sm">{summary}</span>}
        </span>
      )}
      {badge === null ? null : (
        <span className="flex flex-wrap items-center gap-1.5">
          <Badge color="amber" variant="soft" radius="full">{badge}</Badge>
          {error === null ? null : (
            <span className="min-w-0 text-sm break-words text-danger">{error}</span>
          )}
        </span>
      )}
    </div>
  );
}

/** 一次自动重试落定时的两种结局(issue #409)。`waiting` 是它刚排上、正在等。 */
const RETRY_OUTCOME_LABEL: Record<string, string> = {
  succeeded: "重试成功",
  gave_up: "重试放弃",
};

/** 一次压缩是谁触发的(issue #409)。 */
const COMPACTION_REASON_LABEL: Record<string, string> = {
  manual: "手动",
  threshold: "到阈值",
  overflow: "上下文溢出",
};

/**
 * Pi 的自动重试(issue #409)。排上与落定各一行:瞬时的模型服务错误被重试吞掉之后此前
 * 不留痕,排障时分不出「模型自己停了」与「错误重试之后才停」。
 */
function ModelRetry({ payload }: { payload: Record<string, unknown> }) {
  const outcome = str(payload, "outcome");
  const attempt = num(payload, "attempt");
  const delayMs = num(payload, "delayMs");
  const maxAttempts = num(payload, "maxAttempts");
  const error = str(payload, "error");
  const settled = outcome !== null && outcome !== "waiting";

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="flex flex-wrap items-center gap-1.5">
        <Badge color={outcome === "gave_up" ? "red" : "amber"} variant="soft" radius="full">
          {settled ? (RETRY_OUTCOME_LABEL[outcome] ?? outcome) : "自动重试"}
        </Badge>
        <span className="text-base text-text">
          第 <span className="font-mono tabular-nums">{attempt ?? "?"}</span>
          {maxAttempts === null ? null : (
            <>
              /<span className="font-mono tabular-nums">{maxAttempts}</span>
            </>
          )}{" "}
          次
        </span>
        {settled || delayMs === null ? null : (
          <span className="text-sm text-text-secondary">
            等 <span className="font-mono tabular-nums">{delayMs}</span>ms 再发
          </span>
        )}
      </span>
      {error === null ? null : (
        <p className="min-w-0 text-sm break-words text-text-secondary">{error}</p>
      )}
    </div>
  );
}

/**
 * Pi 的一次上下文压缩(issue #409)。压缩改变会话走向,轨迹里此前看不到它发生过。
 * 压缩后的 token 数带「约」:Pi 给的是估算值,压缩前的那个是精确数(issue #417)。
 */
function ContextCompacted({ payload }: { payload: Record<string, unknown> }) {
  const reason = str(payload, "reason");
  const before = num(payload, "tokensBefore");
  const after = num(payload, "tokensAfter");
  const error = str(payload, "error");

  return (
    <span className="flex flex-wrap items-baseline gap-x-2 text-base text-text">
      <span className={error === null ? undefined : "text-warning"}>
        {error === null ? "上下文已压缩" : "上下文压缩没成"}
      </span>
      {reason === null ? null : (
        <span className="text-sm text-text-secondary">
          {COMPACTION_REASON_LABEL[reason] ?? reason}
        </span>
      )}
      {before === null && after === null ? null : (
        <span className="text-sm text-text-secondary">
          <span className="font-mono tabular-nums">{before?.toLocaleString("zh-CN") ?? "?"}</span> →{" "}
          {after === null ? null : "约 "}
          <span className="font-mono tabular-nums">{after?.toLocaleString("zh-CN") ?? "?"}</span> tokens
        </span>
      )}
      {error === null ? null : (
        <span className="min-w-0 text-sm break-words text-text-secondary">{error}</span>
      )}
    </span>
  );
}

/**
 * 两条轨迹共用的那几档会话事件(issue #407、#409):它们来自同一个转换
 * (`reviewer/trace-events.ts`),呈现因此只有这一份。
 */
export const SESSION_EVENT_KINDS = new Set(["assistant_message", "model_retry", "context_compacted"]);

export function SessionEvent({
  kind,
  payload,
}: {
  kind: string;
  payload: Record<string, unknown>;
}) {
  if (kind === "model_retry") return <ModelRetry payload={payload} />;
  if (kind === "context_compacted") return <ContextCompacted payload={payload} />;
  return <AssistantTurn payload={payload} />;
}

/** 认不出的事件按原样摊开:轨迹的用途是追溯,藏起来等于把一条真实事件抹掉。 */
export function UnknownEvent({ event }: { event: { kind: string; payload: Record<string, unknown> } }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="font-mono text-base text-text">{event.kind}</span>
      <pre className="rounded-lg bg-fill px-2.5 py-1.5 font-mono text-xs break-all whitespace-pre-wrap text-text-secondary">
        {pretty(event.payload)}
      </pre>
    </div>
  );
}

/**
 * 批次行的文件列表(issue #246)。默认只给个数:大批次把整批文件平铺会把里程碑撑成一屏,
 * 而多数时候读者只想知道这一批有多大。折叠交互与「取证过程(N 条)」同一套。
 */
function BatchFiles({ files }: { files: readonly string[] }) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  if (files.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-controls={listId}
        className="flex items-center gap-1 self-start text-left text-xs text-text-secondary pointer-coarse:min-h-11 hover:text-text focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
      >
        {open ? <ChevronDownIcon aria-hidden /> : <ChevronRightIcon aria-hidden />}
        <span className="font-mono tabular-nums">{files.length}</span> 个文件
      </button>
      {open ? (
        <span
          id={listId}
          className="flex flex-wrap gap-x-2 gap-y-0.5 font-mono text-xs break-all text-text-secondary"
        >
          {files.map((file) => <span key={file}>{file}</span>)}
        </span>
      ) : null}
    </div>
  );
}

/** 展开后的一批:序号、耗时、续跑与失败。续跑的第二次起止并在同一行。 */
function BatchLine({ row, total, live }: { row: BatchRow; total: number; live: boolean }) {
  return (
    <li className="flex items-start gap-2 border-t border-overlay-line py-2 pr-3 pl-9">
      <EventTime at={row.at} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-base text-text">
          <span>
            第 <span className="font-mono tabular-nums">{row.index}</span>/
            <span className="font-mono tabular-nums">{total}</span> 批
          </span>
          {row.durationMs === null ? (
            <span className="text-sm text-text-secondary">
              {row.finished ? "耗时未记录" : live ? "进行中" : "没有跑完"}
            </span>
          ) : (
            <span className="text-sm text-text-secondary">
              {row.resumed ? "续跑耗时" : "耗时"}{" "}
              <span className="font-mono tabular-nums">{batchDuration(row.durationMs)}</span>
            </span>
          )}
          {row.resumed ? <Badge color="gray" variant="soft" radius="full">续跑</Badge> : null}
          {row.failedReviewers.length === 0 ? null : <StatusBadge tone="error">失败</StatusBadge>}
          <BatchFiles files={row.files} />
        </div>
        {row.failedReviewers.length === 0 ? null : (
          <span className="min-w-0 text-sm break-words text-danger">
            {row.failedReviewers.join("、")} 没跑成
          </span>
        )}
        {row.resumed && row.models.length > 0 ? (
          <span className="min-w-0 text-sm break-words text-text-secondary">
            续跑只跑 {row.models.join("、")}
          </span>
        ) : null}
      </div>
    </li>
  );
}

/**
 * 全部批次的起止并成的一段,默认折叠:大轮次有上百批,起止逐条平铺会把第一个 Reviewer
 * 块推到几十屏之外。开合只由人动,运行中标题跟着事件更新,不自己展开收起。
 */
function BatchMilestones({ batches, live }: { batches: BatchProgress; live: boolean }) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  return (
    <li className="border-t border-overlay-line first:border-t-0">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-controls={listId}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-base text-text pointer-coarse:min-h-11 hover:bg-sunken focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
      >
        {open ? (
          <ChevronDownIcon className="size-4 shrink-0 text-text-faint" aria-hidden />
        ) : (
          <ChevronRightIcon className="size-4 shrink-0 text-text-faint" aria-hidden />
        )}
        <span>
          <span className="font-mono tabular-nums">{batches.total}</span> 批 · 完成{" "}
          <span className="font-mono tabular-nums">{batches.completed}</span>
          {batches.failed === 0 ? null : (
            <span className="text-danger">
              {" "}
              · 失败 <span className="font-mono tabular-nums">{batches.failed}</span>
            </span>
          )}
        </span>
      </button>
      {open ? (
        <ul id={listId} className="flex flex-col">
          {batches.rows.map((row) => (
            <BatchLine key={row.index} row={row} total={batches.total} live={live} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

const CHANGE_TONE: Record<RoundChange["tone"], string> = {
  plain: "text-text",
  muted: "text-text-secondary",
  success: "text-success",
  warning: "text-warning",
};

/**
 * 这一轮对阶段做了什么。只复核那一轮不新报,不写这几个数就看不出它修掉了多少。
 *
 * 只读阶段页已经取回的那份详情,自己不发请求:侧滑总开在阶段页上,数字因此与背后时间线
 * 那一行永远是同一份。详情还没到、或一个数都没有时不占位置。
 */
function RoundChanges({ run }: { run: RunItem }) {
  const { data } = useQuery({
    ...stageDetailQuery<StageDetail>(
      stageIdOf(
        run.rangeReviewId === null
          ? { kind: "pull-request", owner: run.owner, repo: run.repo, pullNumber: run.pullNumber }
          : { kind: "range-review", rangeReviewId: run.rangeReviewId },
      ),
    ),
    enabled: false,
  });
  const entry = data?.groups.flatMap((group) => group.runs).find((item) => item.runId === run.id);
  const changes = entry === undefined ? [] : roundChanges(entry);
  if (changes.length === 0) return null;
  return (
    <section aria-label="本轮变化" className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-base">
      {changes.map((change) => (
        <span key={change.label} className={CHANGE_TONE[change.tone]}>
          {change.label} <span className="font-mono font-bold tabular-nums">{change.value}</span>
        </span>
      ))}
    </section>
  );
}

/** 轮次级的一条编排里程碑。 */
function RunMilestone({ event }: { event: TraceEvent }) {
  const payload = event.payload;
  const body = (): React.ReactNode => {
    switch (event.kind) {
      case "worktree_ready": {
        const base = str(payload, "baseSha");
        const head = str(payload, "headSha");
        return (
          <span className="flex flex-wrap items-center gap-1.5">
            <span className="text-base text-text">工作副本就绪</span>
            {base === null ? null : <CommitChip sha={base} />}
            {base === null || head === null ? null : <span aria-hidden>→</span>}
            {head === null ? null : <CommitChip sha={head} />}
          </span>
        );
      }
      case "finding_merged": {
        const file = str(payload, "file");
        const line = num(payload, "line");
        const criteria = criteriaText(payload);
        const list = members(payload);
        return (
          <div className="flex min-w-0 flex-col gap-1">
            <span className="flex flex-wrap items-center gap-1.5">
              <span className="text-base text-text">
                合并 <span className="font-mono tabular-nums">{list.length}</span> 条 Finding
              </span>
              {file === null ? null : (
                <span className="font-mono text-xs break-all text-text-secondary">
                  {file}
                  {line === null ? "" : `:${line}`}
                </span>
              )}
              {/* 判据的 agent 那一档带的是一整句理由(criteriaText),Radix 的 Badge 默认
                  `white-space: nowrap` 加 `flex-shrink: 0`,窄屏上它按整句撑开,被里程碑
                  那张卡的 `overflow-hidden` 直接裁掉。放开折行并允许收缩(issue #379)。 */}
              {criteria === null ? null : (
                <Criteria payload={payload} text={criteria} />
              )}
            </span>
            {list.length === 0 ? null : (
              <ul className="flex flex-col gap-0.5">
                {list.map((member, index) => (
                  <li key={`${member.reviewer}-${index}`} className="flex flex-wrap items-baseline gap-1.5 text-sm">
                    <span className="font-mono break-all text-text-secondary">{member.reviewer}</span>
                    {member.line === null ? null : (
                      <span className="font-mono tabular-nums text-text-secondary">第 {member.line} 行</span>
                    )}
                    <span className="min-w-0 break-words text-text-secondary">{member.title}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        );
      }
      case "merge_agent_finished": {
        const groups = num(payload, "groups");
        const usage = record(payload, "usage");
        const input = usage === null ? null : num(usage, "inputTokens");
        const output = usage === null ? null : num(usage, "outputTokens");
        return (
          <span className="flex flex-wrap items-baseline gap-x-2 text-base text-text">
            <span>
              合并 agent 完成 · 分成 <span className="font-mono tabular-nums">{groups ?? 0}</span> 组
            </span>
            {input === null && output === null ? null : (
              <span className="text-sm text-text-secondary">
                用量 输入 <span className="font-mono tabular-nums">{(input ?? 0).toLocaleString("zh-CN")}</span> · 输出{" "}
                <span className="font-mono tabular-nums">{(output ?? 0).toLocaleString("zh-CN")}</span> tokens
              </span>
            )}
          </span>
        );
      }
      case "merge_fallback":
        return (
          <span className="flex flex-wrap items-baseline gap-x-2 text-base text-text">
            <span className="text-warning">本轮合并退回算法档</span>
            <span className="min-w-0 text-sm break-words text-text-secondary">
              {reasonOf(payload, "reason")}
            </span>
          </span>
        );
      // 某一组的综合说明没写或写空了,那一组的正文退回原文最完整的一段(issue #279)。
      // 组下标从 0 起,读的人按「第几组」数,因此显示加一。
      case "synthesis_fallback": {
        const group = num(payload, "group");
        return (
          <span className="flex flex-wrap items-baseline gap-x-2 text-base text-text">
            <span className="text-warning">
              第 <span className="font-mono tabular-nums">{group === null ? "?" : group + 1}</span>{" "}
              组没有综合说明，正文取原文最完整的一段
            </span>
            <span className="min-w-0 text-sm break-words text-text-secondary">
              {reasonOf(payload, "reason")}
            </span>
          </span>
        );
      }
      // 同根因组的提议被丢掉那一条(ADR 0030,issue #308):组不落库,轨迹是它唯一的
      // 去处。合并组编号按 agent 报出的次序,与 `synthesis_fallback` 同样从 0 起,读的人
      // 按「第几组」数,因此显示加一。
      case "root_cause_group_rejected": {
        const groups = nums(payload, "groups");
        return (
          <span className="flex flex-wrap items-baseline gap-x-2 text-base text-text">
            <span className="text-warning">
              同根因组提议被丢弃：{reasonOf(payload, "reason")}
            </span>
            <span className="min-w-0 text-sm break-words text-text-secondary">
              {groups.length === 0
                ? "没有可读的合并组编号"
                : `合并组 ${groups.map((group) => group + 1).join(" / ")}`}
            </span>
          </span>
        );
      }
      // 两种丢弃共用一套呈现,只有那句话不同(issue #306):被丢掉的 Finding 在 PR 上一点
      // 痕迹都没有,轨迹这一条是人唯一看得到它的地方,拦下它的是哪一道也得在这里读得出。
      case "finding_discarded":
      case "finding_out_of_batch": {
        const file = str(payload, "file");
        const line = num(payload, "line");
        const title = str(payload, "title");
        const list = strings(payload, "reviewers");
        const batch = num(payload, "batch");
        return (
          <div className="flex min-w-0 flex-col gap-1">
            <span className="flex flex-wrap items-center gap-1.5">
              <span className="text-base text-text">
                {event.kind === "finding_discarded"
                  ? "锚不进本次改动，已丢弃"
                  : `报在第 ${batch ?? "?"} 批之外的文件上，已丢弃`}
              </span>
              {file === null ? null : (
                <span className="font-mono text-xs break-all text-text-secondary">
                  {file}
                  {line === null ? "" : `:${line}`}
                </span>
              )}
              {list.length === 0 ? null : (
                <Badge color="gray" variant="soft" radius="full">{list.join(" / ")}</Badge>
              )}
            </span>
            {title === null || title === "" ? null : (
              <span className="min-w-0 break-words text-sm text-text-secondary">{title}</span>
            )}
          </div>
        );
      }
      // 跨轮次的折叠与延续(issue #240、#243):判据是指纹算出来的还是合并 agent 判的,
      // 追查一次误判时要在这里分得清,agent 那一档带它给的那句理由。指纹命中了历史却
      // 没折叠的那一档同形(issue #307):判据里带的是那条历史的 id 与 agent 的理由。
      case "finding_folded":
      case "finding_not_folded":
      case "finding_continued": {
        const file = str(payload, "file");
        const line = num(payload, "line");
        const title = str(payload, "title");
        const criteria = criteriaText(payload);
        // 交接结果(ADR 0025):旧评论没关上的那次延续,轨迹不声称交接完成。
        const handoffPending =
          event.kind === "finding_continued" && str(payload, "handoff") === "pending";
        return (
          <div className="flex min-w-0 flex-col gap-1">
            <span className="flex flex-wrap items-center gap-1.5">
              <span className="text-base text-text">
                {event.kind === "finding_folded"
                  ? "折叠到历史评论"
                  : event.kind === "finding_not_folded"
                    ? "同一处的新问题"
                    : "延续自历史 Finding"}
              </span>
              {handoffPending ? (
                <Badge color="amber" variant="soft" radius="full">交接未完成</Badge>
              ) : null}
              {file === null ? null : (
                <span className="font-mono text-xs break-all text-text-secondary">
                  {file}
                  {line === null ? "" : `:${line}`}
                </span>
              )}
              {criteria === null ? null : (
                <Criteria payload={payload} text={criteria} />
              )}
            </span>
            {title === null || title === "" ? null : (
              <span className="min-w-0 break-words text-sm text-text-secondary">{title}</span>
            )}
          </div>
        );
      }
      // 低于本轮最低报告等级、合并前被挡掉的那些(issue #271)。逐条不列:挡掉的是模型
      // 报了却不该发的,读者要的是「这一轮按什么阈值挡掉了几条」。
      case "findings_filtered": {
        const discarded = num(payload, "discarded");
        const threshold = str(payload, "minReportSeverity");
        return (
          <span className="flex flex-wrap items-baseline gap-x-2 text-base text-text">
            <span>
              低于最低报告等级，已丢弃{" "}
              <span className="font-mono tabular-nums">{discarded ?? 0}</span> 条
            </span>
            {threshold === null ? null : (
              <Badge color="gray" variant="soft" radius="full">{threshold} 及以上</Badge>
            )}
          </span>
        );
      }
      // 所在文件已回退或已删除,开跑就自动处置掉的那些未处置历史(issue #272)。逐条不列:
      // 读者要的是「这一轮开跑关掉了几条、为什么关」,条目本身在 Finding 列表里还看得到。
      case "history_auto_disposed": {
        const reverted = ids(payload, "reverted").length;
        const deleted = ids(payload, "deleted").length;
        return (
          <span className="flex flex-wrap items-baseline gap-x-2 text-base text-text">
            <span>
              开跑时自动处置{" "}
              <span className="font-mono tabular-nums">{reverted + deleted}</span> 条历史
            </span>
            {reverted === 0 ? null : (
              <Badge color="gray" variant="soft" radius="full">
                文件已回退 {reverted} 条
              </Badge>
            )}
            {deleted === 0 ? null : (
              <Badge color="gray" variant="soft" radius="full">
                文件已删除 {deleted} 条
              </Badge>
            )}
          </span>
        );
      }
      case "review_posted": {
        const count = num(payload, "findingCount");
        return (
          <span className="text-base text-text">
            评论已发{count === null ? "" : ` · `}
            {count === null ? null : (
              <>
                <span className="font-mono tabular-nums">{count}</span> 条 Finding
              </>
            )}
          </span>
        );
      }
      // 只复核那一轮零新报(issue #242):Forge 上没有这一轮的痕迹,轨迹里要有。
      case "review_skipped":
        return (
          <span className="text-base text-text-secondary">
            {str(payload, "reason") ?? "本轮未发 review"}
          </span>
        );
      // 服务排空停在批次边界(issue #249):这一轮没有结束事件,轨迹里只有这一条说得出
      // 它停在第几批、为什么没收尾。
      case "run_aborted": {
        const batch = num(payload, "batch");
        const total = num(payload, "total");
        return (
          <span className="text-base text-warning">
            本轮因服务排空停在第 <span className="font-mono tabular-nums">{batch ?? "?"}</span>/
            <span className="font-mono tabular-nums">{total ?? "?"}</span> 批，等下一次启动续跑
          </span>
        );
      }
      // 这一轮没有正常收尾(issue #256):`reason` 与轮次投影上的失败原因是同一句,改判的
      // 中断轮次没有 `run_finished`,轨迹里只有这一条说得出它为什么停了。
      // issue #432 之前落下的原因可能是空串或只有空白:与评审记录那一档(服务端
      // `UNRECORDED_RUN_FAILURE`)同一口径回落成「未记录原因」(issue #444)。
      case "run_failed":
        return (
          <span className="text-base text-danger">
            本轮失败：{reasonOf(payload, "reason")}
          </span>
        );
      case "run_finished":
        return <span className="text-base font-semibold text-text">本轮结束</span>;
      default:
        return <UnknownEvent event={event} />;
    }
  };

  return (
    <li className="flex items-start gap-2 border-t border-overlay-line px-3 py-2 first:border-t-0">
      <EventTime at={event.at} />
      <div className="min-w-0 flex-1">{body()}</div>
    </li>
  );
}

/**
 * 一次调用派出的子会话事件(CONTEXT.md 取证,issue #227)。形状与外层同一套,因此这里
 * 复用同一批渲染:它说过的话与它调过的每一个工具,原样嵌在派出它的那一次调用下面。
 */
function nestedEvents(payload: Record<string, unknown>): Record<string, unknown>[] {
  const value = payload["nested"];
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is Record<string, unknown> =>
      typeof item === "object" && item !== null && !Array.isArray(item),
  );
}

/** 嵌套进来的一条子会话事件。只有说话与工具调用两档,认不出的按原样摊开。 */
function NestedEvent({ event }: { event: Record<string, unknown> }) {
  const kind = str(event, "kind");
  if (kind !== null && SESSION_EVENT_KINDS.has(kind)) {
    // 子会话说的话比外层小一号,嵌套层级靠它分得出。
    return (
      <div className="min-w-0 [&_p]:text-sm">
        <SessionEvent kind={kind} payload={event} />
      </div>
    );
  }
  if (kind === "tool_call") return <ToolCall event={{ payload: event }} />;
  return <UnknownEvent event={{ kind: kind ?? "(未命名事件)", payload: event }} />;
}

/** 一次工具调用:一行摘要,参数全文按需展开。返回内容只记长度,不入轨迹。 */
export function ToolCall({ event }: { event: { payload: Record<string, unknown> } }) {
  const [open, setOpen] = useState(false);
  // 取证过程默认折叠:一次审查里它比外层事件多得多,展开是「我要核这条证据链」时的动作。
  const [nestedOpen, setNestedOpen] = useState(false);
  const argsId = useId();
  const nestedId = useId();
  const payload = event.payload;
  const nested = nestedEvents(payload);
  const tool = str(payload, "tool") ?? "(未命名工具)";
  const args = payload["args"];
  const duration = num(payload, "durationMs");
  const resultLength = num(payload, "resultLength");
  const isError = payload["isError"] === true;
  const error = str(payload, "error");

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className={`font-mono text-base ${isError ? "text-danger" : "text-text"}`}>{tool}</span>
        {args === undefined ? null : (
          <button
            type="button"
            onClick={() => setOpen(!open)}
            aria-expanded={open}
            aria-controls={argsId}
            className="min-w-0 flex-1 truncate text-left font-mono text-xs text-text-secondary underline decoration-dotted underline-offset-4 pointer-coarse:min-h-11 hover:text-text focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
          >
            {summarize(args)}
          </button>
        )}
        <span className="shrink-0 font-mono text-xs tabular-nums text-text-secondary">
          {duration === null ? null : `${duration}ms`}
          {duration !== null && resultLength !== null ? " · " : null}
          {resultLength === null ? null : `返回 ${resultLength} 字符`}
        </span>
      </div>
      {isError ? (
        <p className="rounded-lg bg-danger-tint px-2.5 py-1.5 text-sm break-words text-danger">
          工具调用被拒绝或发生错误{error === null ? "" : `：${error}`}
        </p>
      ) : null}
      {open && args !== undefined ? (
        <pre id={argsId} className="rounded-lg bg-fill px-2.5 py-1.5 font-mono text-xs break-all whitespace-pre-wrap text-text-secondary">
          {pretty(args)}
        </pre>
      ) : null}
      {nested.length === 0 ? null : (
        <div className="flex min-w-0 flex-col gap-1">
          <button
            type="button"
            onClick={() => setNestedOpen(!nestedOpen)}
            aria-expanded={nestedOpen}
            aria-controls={nestedId}
            className="flex items-center gap-1 self-start text-left text-xs text-text-secondary pointer-coarse:min-h-11 hover:text-text focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
          >
            {nestedOpen ? <ChevronDownIcon aria-hidden /> : <ChevronRightIcon aria-hidden />}
            取证过程（{nested.length} 条）
          </button>
          {nestedOpen ? (
            <ul id={nestedId} className="min-w-0 border-l border-overlay-line pl-3">
              {nested.map((child, index) => (
                // 子会话事件没有自己的序号:它们随派出它的那次调用一起落库,顺序即索引。
                <li key={index} className="border-t border-overlay-line py-1.5 first:border-t-0">
                  <NestedEvent event={child} />
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      )}
    </div>
  );
}

/**
 * 一个 Reviewer 这一批的收尾(issue #408)。它排在该模型该批那一组的末尾——事件按 seq
 * 排,这一条是这一批最后落库的。
 *
 * 两处标警示色:复核结论给出得比应给的少,以及末回合的停止原因不是正常收工。这两样正是
 * 「模型在某几批上无声结束、整批历史漏成没复核」的形状,不标出来就得逐条读事件去数。
 */
function BatchFinished({ payload }: { payload: Record<string, unknown> }) {
  const exitCode = num(payload, "exitCode");
  const stopReason = str(payload, "stopReason");
  const given = num(payload, "verdictsGiven") ?? 0;
  const expected = num(payload, "verdictsExpected") ?? 0;
  const turns = num(payload, "turns");
  const usage = record(payload, "usage");
  const total = usage === null ? null : num(usage, "totalTokens");
  const durationMs = num(payload, "durationMs");
  // 续问过一次(issue #431):复核结论给出少于应给,Reviewer 在同一会话里追问过一句。
  const nudge = record(payload, "verdictNudge");
  const nudgeLine =
    nudge === null
      ? null
      : `已续问一次：续前缺 ${num(nudge, "missingBefore") ?? "?"} 条复核结论，续后缺 ${num(nudge, "missingAfter") ?? "?"} 条`;

  if (payload["failed"] === true) {
    return (
      <Callout.Root role="alert" color="red" size="1">
        <Callout.Icon><CrossCircledIcon aria-hidden /></Callout.Icon>
        <Callout.Text>
          本批运行失败：{reasonOf(payload, "failure")}
          {exitCode === null ? null : `（退出码 ${exitCode}）`}
          {/* 倒下之前给出的结论一律丢掉(issue #420),这一批的历史在阶段时间线上记成
              「批次没跑成」;这里的条数是运行事实。两处对不上不说清会被当成算错。 */}
          {given === 0 ? null : (
            // 另起一行:失败原文以什么标点收尾说不准,接在后面会拼出「。。」。
            <span className="block">
              已给出的 {given} 条复核结论不作数，这一批的历史按没复核记。
            </span>
          )}
          {nudgeLine === null ? null : <span className="block">{nudgeLine}。</span>}
        </Callout.Text>
      </Callout.Root>
    );
  }

  // Pi 的停止原因里只有 `stop` 是说完了自然收尾,其余几档(length / toolUse / error /
  // aborted / pending / deferred)都是半路停下。取不到时不标——那只是没记下来。
  const abnormal = stopReason !== null && stopReason !== "stop";
  return (
    <span className="flex flex-wrap items-baseline gap-x-2 text-base text-text">
      <span>
        本批完成 · 报出 <span className="font-mono tabular-nums">{num(payload, "findings") ?? 0}</span> 条
      </span>
      {expected === 0 ? null : (
        <span className={given < expected ? "text-warning" : undefined}>
          复核结论 <span className="font-mono tabular-nums">{given}</span>/
          <span className="font-mono tabular-nums">{expected}</span>
        </span>
      )}
      {nudgeLine === null ? null : (
        <span className={given < expected ? "text-warning" : "text-sm text-text-secondary"}>
          {nudgeLine}
        </span>
      )}
      {stopReason === null ? null : (
        <span className={abnormal ? "text-warning" : "text-sm text-text-secondary"}>
          停止原因：{STOP_REASON_LABEL[stopReason] ?? stopReason}
        </span>
      )}
      <span className="text-sm text-text-secondary">
        {turns === null ? null : (
          <>
            <span className="font-mono tabular-nums">{turns}</span> 回合 ·{" "}
          </>
        )}
        <span className="font-mono tabular-nums">{num(payload, "toolCalls") ?? 0}</span> 次工具
        {total === null ? null : (
          <>
            {" · "}
            <span className="font-mono tabular-nums">{total.toLocaleString("zh-CN")}</span> tokens
          </>
        )}
        {durationMs === null ? null : (
          <>
            {" · "}
            <span className="font-mono tabular-nums">{Math.round(durationMs / 1000)}</span> 秒
          </>
        )}
      </span>
    </span>
  );
}

/** Reviewer 级的一条事件。 */
function ReviewerEvent({ event }: { event: TraceEvent }) {
  const payload = event.payload;
  const body = (): React.ReactNode => {
    switch (event.kind) {
      case "assistant_message":
      case "model_retry":
      case "context_compacted":
        return <SessionEvent kind={event.kind} payload={payload} />;
      case "tool_call":
        return <ToolCall event={event} />;
      case "reviewer_failed": {
        const exitCode = num(payload, "exitCode");
        return (
          <Callout.Root role="alert" color="red" size="1">
            <Callout.Icon><CrossCircledIcon aria-hidden /></Callout.Icon>
            <Callout.Text>
              Reviewer 运行失败：{reasonOf(payload, "failure")}
              {exitCode === null ? null : `（退出码 ${exitCode}）`}
            </Callout.Text>
          </Callout.Root>
        );
      }
      case "reviewer_batch_finished":
        return <BatchFinished payload={payload} />;
      case "reviewer_finished": {
        const findings = num(payload, "findings");
        const rejected = num(payload, "rejectedToolCalls");
        const usage = record(payload, "usage");
        const input = usage === null ? null : num(usage, "inputTokens");
        const output = usage === null ? null : num(usage, "outputTokens");
        return (
          <span className="flex flex-wrap items-baseline gap-x-2 text-base text-text">
            <span>
              完成 · 报出 <span className="font-mono tabular-nums">{findings ?? 0}</span> 条 Finding
            </span>
            {rejected === null || rejected === 0 ? null : (
              <span className="text-warning">
                契约校验拒绝 <span className="font-mono tabular-nums">{rejected}</span> 次
              </span>
            )}
            {input === null && output === null ? null : (
              <span className="text-sm text-text-secondary">
                用量 输入 <span className="font-mono tabular-nums">{(input ?? 0).toLocaleString("zh-CN")}</span> · 输出{" "}
                <span className="font-mono tabular-nums">{(output ?? 0).toLocaleString("zh-CN")}</span> tokens
              </span>
            )}
          </span>
        );
      }
      default:
        return <UnknownEvent event={event} />;
    }
  };

  return (
    <li className="flex items-start gap-2 border-t border-overlay-line px-3 py-2">
      <EventTime at={event.at} />
      <div className="min-w-0 flex-1">{body()}</div>
    </li>
  );
}

/**
 * 这个模型出现过的批次序号,升序,不带序号的那一组排最后。旧轨迹的事件没有 `batch`,
 * 只有那一组;新轨迹里模型级的收尾事件(`reviewer_finished` / `reviewer_failed`)也不带
 * `batch`,它们是全部批次合并之后才记的,所以那一组是收尾,排在各批之后。一条事件都
 * 没有的模型也给一组,否则它的分组块会整个消失。
 */
function batchesOf(byGroup: ReadonlyMap<string, unknown>, reviewer: string): (number | null)[] {
  const prefix = `${reviewer}${GROUP_SEP}`;
  const batches = [...byGroup.keys()]
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length))
    .map((rest) => (rest === "" ? null : Number(rest)));
  return batches.length === 0
    ? [null]
    : batches.sort((a, b) => (a ?? Infinity) - (b ?? Infinity));
}

/** 一个轨迹块的三档状态(issue #246)。键就是 `StatusBadge` 的色档。 */
const SECTION_STATUS = { running: "进行中", success: "完成", error: "失败" } as const;

type SectionStatus = keyof typeof SECTION_STATUS & StatusTone;

/**
 * 一个轨迹块该显示哪一档(issue #246)。只从已有事件推,不改后端事件形状:该批的轮次级
 * 「批次结束」已到、或该 Reviewer 的收尾事件已到即「完成」,失败事件或轮次投影里的
 * `failure` 即「失败」,其余且本轮还在跑才是「进行中」。本轮已结束却仍推不出结果的按
 * 「完成」——不设第四档,一个读者读不出下一步动作的状态等于没有状态。
 */
function sectionStatus(input: {
  batch: number | null;
  events: readonly TraceEvent[];
  failure: string | null;
  /** 轮次级「批次结束」已到的那几批。 */
  finishedBatches: ReadonlySet<number>;
  live: boolean;
}): SectionStatus {
  if (
    input.failure !== null ||
    input.events.some(
      (event) =>
        event.kind === "reviewer_failed" ||
        (event.kind === "reviewer_batch_finished" && event.payload["failed"] === true),
    )
  ) {
    return "error";
  }
  // 收尾组没有批次序号,它的完成信号是模型级的那条收尾事件。
  const done =
    input.batch === null
      ? input.events.some((event) => event.kind === "reviewer_finished")
      : input.finishedBatches.has(input.batch);
  return done || !input.live ? "success" : "running";
}

/**
 * 收尾块标题的摘要(issue #259):那一组只装模型级的那条结束事件,它既不是文本也不是工具
 * 调用,写「N 段文本 · N 次工具」只会恒为 0。完成时写报出的条数、两种被拒次数(为 0 的
 * 省略)与 token 总量,失败时写失败原因的第一行(截断);结束事件还没到就什么都不写,
 * 标题只剩状态徽章。失败原因优先取轨迹里那条事件,没有时退回轮次投影上的那句。
 */
function ClosingSummary({
  events,
  failure,
}: {
  events: readonly TraceEvent[];
  failure: string | null;
}) {
  const failed = events.find((event) => event.kind === "reviewer_failed");
  const reason = failed === undefined ? failure : (str(failed.payload, "failure") ?? failure);
  if (reason !== null) {
    const line = reason.split("\n")[0] ?? "";
    return line === "" ? null : (
      <span className="min-w-0 break-words">{summarize(line, 80)}</span>
    );
  }
  const finished = events.find((event) => event.kind === "reviewer_finished");
  if (finished === undefined) return null;
  const payload = finished.payload;
  const findings = num(payload, "findings");
  const rejected = num(payload, "rejectedToolCalls");
  const anchorRejections = num(payload, "anchorRejections");
  const usage = record(payload, "usage");
  const total = usage === null ? null : num(usage, "totalTokens");
  const items = [
    <>
      报出 <span className="font-mono tabular-nums">{findings ?? 0}</span> 条
    </>,
    rejected === null || rejected === 0 ? null : (
      <>
        契约拒绝 <span className="font-mono tabular-nums">{rejected}</span> 次
      </>
    ),
    anchorRejections === null || anchorRejections === 0 ? null : (
      <>
        锚定被拒 <span className="font-mono tabular-nums">{anchorRejections}</span> 次
      </>
    ),
    total === null ? null : (
      <>
        <span className="font-mono tabular-nums">{total.toLocaleString("zh-CN")}</span> tokens
      </>
    ),
  ].filter((item): item is React.ReactElement => item !== null);
  return (
    <span className="shrink-0">
      {items.map((item, index) => (
        <span key={index}>
          {index === 0 ? null : " · "}
          {item}
        </span>
      ))}
    </span>
  );
}

/**
 * 一个模型某一批的轨迹块(issue #232)。默认折叠:一轮里几个模型各自刷几十条事件,
 * 全摊开等于让人先滚过别人的过程才看到要查的那一个。失败的那个默认展开——它是来这一页
 * 的理由。
 */
function ReviewerTrace({
  reviewer,
  batch,
  batchTotal,
  closing,
  events,
  failure,
  status,
  open,
  onToggle,
}: {
  reviewer: string;
  /** 这一组属于第几批(从 1 起);`null` 即事件不带批次序号:旧轨迹,或新轨迹的收尾组。 */
  batch: number | null;
  /** 这一组是分批之外的收尾组(模型级的完成/失败事件),标题标「收尾」。 */
  closing: boolean;
  /** 本轮一共几批;`null` 即轨迹里没有批次事件,标题只写第几批。 */
  batchTotal: number | null;
  events: readonly TraceEvent[];
  /** 这一轮这个模型的失败文本;`null` 即没失败。取自轮次投影,不等轨迹里那条。 */
  failure: string | null;
  /** 这一块的三档状态(issue #246)。 */
  status: SectionStatus;
  open: boolean;
  onToggle: () => void;
}) {
  const toolCalls = events.filter((event) => event.kind === "tool_call").length;
  // 空回合也落事件(issue #407),「段文本」只数说了话的那些。
  const messages = events.filter(
    (event) => event.kind === "assistant_message" && (str(event.payload, "text") ?? "").trim() !== "",
  ).length;
  // 这一批漏给了复核结论(issue #408):分组默认折着,不挂在标题上就得逐批展开才看得见。
  const batchEnd = events.find((event) => event.kind === "reviewer_batch_finished");
  // 失败的那一批不算漏复核(issue #412):它没跑成,组标题已经标「失败」。
  const missedVerdicts =
    batchEnd === undefined || batchEnd.payload["failed"] === true
      ? 0
      : (num(batchEnd.payload, "verdictsExpected") ?? 0) - (num(batchEnd.payload, "verdictsGiven") ?? 0);
  return (
    <section className="overflow-hidden rounded-lg border border-overlay-line bg-surface shadow-control">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex min-h-11 w-full items-center gap-2 px-3 py-2.5 text-left hover:bg-sunken focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
      >
        {open ? (
          <ChevronDownIcon className="size-4 shrink-0 text-text-faint" aria-hidden />
        ) : (
          <ChevronRightIcon className="size-4 shrink-0 text-text-faint" aria-hidden />
        )}
        <span className="flex min-w-0 flex-1 flex-col gap-1 sm:flex-row sm:items-center sm:gap-2">
          <span
            className={`min-w-0 flex-1 break-all font-mono text-base ${failure === null ? "text-text" : "text-danger"}`}
          >
            {reviewer}
          </span>
          <span className="flex flex-wrap items-center gap-2 text-sm text-text-secondary">
            {closing ? <span className="shrink-0">收尾</span> : null}
            {batch === null ? null : (
              <span className="shrink-0">
                第 <span className="font-mono tabular-nums">{batch}</span>
                {batchTotal === null ? null : (
                  <>
                    /<span className="font-mono tabular-nums">{batchTotal}</span>
                  </>
                )}{" "}
                批
              </span>
            )}
            <StatusBadge tone={status}>{SECTION_STATUS[status]}</StatusBadge>
            {closing ? (
              <ClosingSummary events={events} failure={failure} />
            ) : (
              <span className="shrink-0">
                <span className="font-mono tabular-nums">{messages}</span> 段文本 ·{" "}
                <span className="font-mono tabular-nums">{toolCalls}</span> 次工具
              </span>
            )}
            {missedVerdicts > 0 ? (
              <StatusBadge tone="warning">漏复核 {missedVerdicts} 条</StatusBadge>
            ) : null}
          </span>
        </span>
      </button>

      {open ? (
        <div className="border-t border-overlay-line">
          {events.length === 0 ? (
            <p className="px-3 py-2.5 text-base text-text-secondary">
              该 Reviewer 尚未产生事件。
            </p>
          ) : (
            <ul className="flex flex-col">
              {events.map((event) => <ReviewerEvent key={event.seq} event={event} />)}
            </ul>
          )}
        </div>
      ) : null}
    </section>
  );
}

const STREAM_LABEL = {
  idle: "未连接实时轨迹",
  connecting: "正在连接实时轨迹…",
  open: "实时接收中",
  retry: "连接中断，正在重连…",
  ended: "本轮轨迹已结束",
} as const;

export type StreamState = keyof typeof STREAM_LABEL;

/**
 * 一条轨迹的读取:历史一次取全,再把 SSE 的增量追加进同一份查询缓存——两条来源写同一个
 * 数组,页面就不必区分「这条是取回来的还是推过来的」。审查轨迹与知识轨迹共用它
 * (issue #214),差别只有取哪个端点、还在不在跑,以及结束时该刷新哪几份投影。
 */
export function useTrace<E extends { seq: number }>(options: {
  queryKey: readonly unknown[];
  /** 全量端点。 */
  path: string;
  /** 流的端点。省略即全量端点加 `/stream`(两条轨迹都是这么排的)。 */
  streamPath?: string;
  /** 全量端点把列表放在哪一格。省略即 `events`;Agent 会话的记录在 `records`(issue #333)。 */
  field?: string;
  /** 这条轨迹还可能有新事件吗。false 即只读历史,不连流。 */
  live: boolean;
  /** 收到结束信号时要刷新的那几份查询。 */
  invalidateOnEnd?: readonly (readonly unknown[])[];
  /**
   * 不带 `seq` 的瞬时帧(issue #334):不落库、重连不回放,因此不能进那份按 seq 排的数组。
   * 给了这个回调就把它交出去,调用方自己决定怎么渲染(Agent 会话的流式 delta 用它);
   * 不给就丢掉。
   */
  onTransient?: (frame: { kind: string; payload: unknown }) => void;
}): {
  events: E[];
  /** 这一页之前还有没有更早的条目(分页端点才有,spec #329 的 US 12)。 */
  hasMore: boolean;
  query: ReturnType<typeof useQuery<TraceList<E>>>;
  stream: StreamState;
} {
  const { queryKey, path, live } = options;
  const field = options.field ?? "events";
  const streamPath = options.streamPath ?? `${path}/stream`;
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey,
    queryFn: async () => {
      const payload = await fetchJson<Record<string, unknown>>(path);
      return {
        events: (payload[field] as E[] | undefined) ?? [],
        hasMore: payload["hasMore"] === true,
      };
    },
    // 事件只增不改,取回来的那一段永远不会变。不设这一条的话,窗口重新聚焦会用一份
    // 旧快照把 SSE 追加进来的增量整片盖掉。
    staleTime: Number.POSITIVE_INFINITY,
  });
  const [stream, setStream] = useState<StreamState>("idle");
  const loaded = query.isSuccess;
  // 要刷新的那几份查询每次渲染都是新数组,放进依赖会让连接每渲染一次就重来一遍。
  const invalidate = useRef(options.invalidateOnEnd);
  invalidate.current = options.invalidateOnEnd;
  // 瞬时帧的回调同理:每渲染一个新函数,放进依赖等于每渲染一次重连一次。
  const transient = useRef(options.onTransient);
  transient.current = options.onTransient;

  useEffect(() => {
    if (!live || !loaded) return;
    const known = queryClient.getQueryData<TraceList<E>>(queryKey)?.events ?? [];
    /*
     * 原生 `EventSource` 不能给首个请求设 `Last-Event-ID`,用 `?after=` 表达同样的
     * 语义:从这个 seq 之后开始。之后浏览器自动重连时会自己带上 `Last-Event-ID`,
     * 断线那几秒的事件因此不会丢。
     */
    const source = new EventSource(apiUrl(`${streamPath}?after=${known.at(-1)?.seq ?? 0}`));
    // 握手成功前只说「正在连接」:`open` 才是服务端真的把头发过来了。
    setStream("connecting");
    source.addEventListener("open", () => setStream("open"));
    source.addEventListener("trace", (event) => {
      const raw = (event as MessageEvent<string>).data;
      let parsed: E;
      try {
        parsed = JSON.parse(raw) as E;
      } catch {
        return;
      }
      // 不带 seq 的是瞬时帧:它进不了这份按 seq 排的数组,交给调用方当临时内容渲染。
      if (typeof (parsed as { seq?: unknown }).seq !== "number") {
        transient.current?.(parsed as unknown as { kind: string; payload: unknown });
        return;
      }
      queryClient.setQueryData<TraceList<E>>(queryKey, (prev) => appendEvent(prev, parsed));
    });
    source.addEventListener("end", () => {
      source.close();
      setStream("ended");
      for (const projection of invalidate.current ?? []) {
        void queryClient.invalidateQueries({ queryKey: projection });
      }
    });
    source.onerror = () => {
      // 浏览器自己按 `Last-Event-ID` 重连,这里只反映连接状态;彻底关闭才算断开。
      setStream(source.readyState === EventSource.CLOSED ? "idle" : "retry");
    };
    return () => source.close();
    // `queryKey` 按内容比:调用方每次渲染给的是一个新数组,按引用比会让连接每渲染
    // 一次就重来一遍。
  }, [live, loaded, streamPath, queryClient, JSON.stringify(queryKey)]);

  return {
    events: query.data?.events ?? [],
    hasMore: query.data?.hasMore ?? false,
    query,
    stream,
  };
}

/** 实时状态那一行。轨迹还在跑时才出现。 */
export function StreamStatus({ stream }: { stream: StreamState }) {
  return (
    <p className="flex items-center gap-1.5 px-1 text-sm text-text-secondary" aria-live="polite">
      <span
        className={`size-1.5 shrink-0 rounded-full ${
          stream === "open" ? "bg-primary" : stream === "retry" ? "bg-warning-icon" : "bg-text-faint"
        }`}
        aria-hidden
      />
      {STREAM_LABEL[stream]}
    </p>
  );
}

/**
 * Review Run 详情的审查轨迹视图(CONTEXT.md 审查轨迹,issue #171)。
 *
 * 历史由 `GET /runs/{id}/trace` 一次取全,进行中的那一轮再接 SSE 把增量追加到同一份
 * 查询缓存里——两条来源写同一个数组,页面就不必区分「这条是取回来的还是推过来的」。
 */
export function RunTrace({ run }: { run: RunItem }) {
  /*
   * 结束信号只说轨迹到头了。这一轮的结论、Finding 与耗时在轮次与阶段投影里,让读它们的
   * 几份查询各刷新一次,面板头部与列表跟着从「运行中」变过来——否则要等下一次 10 秒轮询
   * 才对得上。
   */
  const live = run.finishedAt === null && !run.failed;
  const { events, query: trace, stream } = useTrace<TraceEvent>({
    queryKey: traceKey(run.id),
    path: `/runs/${run.id}/trace`,
    live,
    invalidateOnEnd: [["stages"], ["stage-detail"], ["stage-summary"], ["run"]],
  });
  // 人手动开合过的分组记在这里,其余按默认规则。
  const [toggled, setToggled] = useState<Record<string, boolean>>({});

  const milestones = events.filter((event) => event.scope === "run");
  const byGroup = groupReviewerEvents(events);
  // 批次起止并成一段,排在头一条批次事件的位置上;其余里程碑照旧逐条平铺,次序不变。
  const batches = batchProgress(events);
  const batchesAt = milestones.findIndex(isBatchEvent);
  const milestoneItems = milestones.filter((event, index) => index === batchesAt || !isBatchEvent(event));
  // 参与本轮的 Reviewer 按轮次投影的顺序排;轨迹里出现而投影里没有的接在后面——
  // 那说明两处对不上,藏起来等于把它的事件从面板上抹掉。
  const names = [...new Set([...byGroup.keys()].map((key) => key.split(GROUP_SEP)[0]!))];
  const reviewers = [
    ...run.models.map((entry) => ({ name: entry.model, failure: entry.failure })),
    ...names
      .filter((name) => !run.models.some((entry) => entry.model === name))
      .map((name) => ({ name, failure: null })),
  ];
  // 本轮一共几批:轮次级的批次事件自己带,取不到就不写分母。
  const batchTotal = milestones.reduce<number | null>(
    (total, event) => num(event.payload, "total") ?? total,
    null,
  );
  // 轮次级「批次结束」已到的那几批:一个批次块的完成信号就是它(issue #246)。
  //
  // 判据是「出现过」,不是「出现几次」(issue #416、#423):续跑重新进入的批次会再发一对
  // 轮次级起止,同一个批次序号因此可能来两条结束事件。集合天然去重;换成计数式实现
  // (比如数到几条才算完)会把这几批判错。
  const finishedBatches = new Set(
    milestones.flatMap((event) => {
      if (event.kind !== "batch_finished") return [];
      const index = num(event.payload, "index");
      return index === null ? [] : [index];
    }),
  );
  const sections = reviewers.flatMap((reviewer) => {
    const batches = batchesOf(byGroup, reviewer.name);
    return batches.map((batch) => {
      const key = groupKey(reviewer.name, batch);
      // 模型级失败记在收尾事件里,徽章只挂收尾那一组;逐批都挂会把没失败的批也标成失败。
      const failure = batch === null ? reviewer.failure : null;
      return {
        key,
        reviewer: reviewer.name,
        batch,
        // 有分批时不带序号的那一组是收尾;只有一组时它就是整条轨迹,不另标。
        closing: batch === null && batches.length > 1,
        failure,
        status: sectionStatus({
          batch,
          events: byGroup.get(key) ?? [],
          failure,
          finishedBatches,
          live,
        }),
      };
    });
  });
  const isOpen = (section: { key: string; failure: string | null }): boolean =>
    toggled[section.key] ?? (section.failure !== null || sections.length === 1);

  return (
    <div className="flex flex-col gap-3">
      <RoundChanges run={run} />

      {trace.isError ? (
        <Callout.Root role="alert" color="red" size="1">
          <Callout.Icon><CrossCircledIcon aria-hidden /></Callout.Icon>
          <Callout.Text>{(trace.error as Error).message}</Callout.Text>
        </Callout.Root>
      ) : null}

      {live ? <StreamStatus stream={stream} /> : null}

      {trace.isPending ? (
        // 占满一屏:轨迹多半比一屏长,占位短了,排在它后面的动作会先露出来再被顶走。
        <div className="flex min-h-dvh flex-col gap-2" role="status" aria-live="polite">
          <span className="sr-only">正在加载本轮审查轨迹</span>
          {[0, 1, 2].map((slot) => <Skeleton key={slot} className="h-12" />)}
        </div>
      ) : null}

      {milestones.length === 0 ? null : (
        <section className="overflow-hidden rounded-lg border border-overlay-line bg-surface shadow-control">
          <h3 className="border-b border-overlay-line px-3 py-2.5 text-2xl font-bold">
            本轮里程碑
            <span className="ml-2 font-mono text-base font-normal tabular-nums text-text-secondary">
              {milestoneItems.length}
            </span>
          </h3>
          <ul className="flex flex-col">
            {milestoneItems.map((event) =>
              batches !== null && isBatchEvent(event) ? (
                <BatchMilestones key="batches" batches={batches} live={live} />
              ) : (
                <RunMilestone key={event.seq} event={event} />
              ),
            )}
          </ul>
        </section>
      )}

      {/* 轨迹到齐之前不画 Reviewer 块:那时只有轮次投影给的空壳,里程碑一到整片往下跳。 */}
      {trace.isPending ? null : sections.map((section) => (
        <ReviewerTrace
          key={section.key}
          reviewer={section.reviewer}
          batch={section.batch}
          batchTotal={batchTotal}
          closing={section.closing}
          events={byGroup.get(section.key) ?? []}
          failure={section.failure}
          status={section.status}
          open={isOpen(section)}
          onToggle={() =>
            setToggled((prev) => ({ ...prev, [section.key]: !isOpen(section) }))
          }
        />
      ))}

      {trace.data !== undefined && events.length === 0 && sections.length === 0 ? (
        <EmptyState
          title="本轮无审查轨迹"
          description="该 Review Run 早于审查轨迹功能启用。"
          className="py-2"
        />
      ) : null}
    </div>
  );
}
