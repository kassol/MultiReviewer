/*
 * 审查轨迹的两种归并:Reviewer 事件按模型 × 批分组,轮次级的批次起止并成一批一行。
 * 大轮次有上万条事件、上百对批次起止,逐条平铺会把失败与合并这类要看的里程碑冲到
 * 几十屏之外。
 */
import { num } from "./payload.ts";

/** 归并要读的那几格。`TraceEvent` 天然满足它;不从页面组件引类型,用例因此不碰 JSX。 */
type GroupableEvent = {
  at: string;
  scope: "run" | "reviewer";
  reviewer?: string;
  kind: string;
  payload: Record<string, unknown>;
};

/** 一个模型 × 批的分组键。模型标识里不会有这个分隔符。 */
export const GROUP_SEP = "\0";

export function groupKey(reviewer: string, batch: number | null): string {
  return `${reviewer}${GROUP_SEP}${batch ?? ""}`;
}

/**
 * Reviewer 事件按模型 × 批分组,组内保持原次序(issue #232):批次受限并行之后同一个模型
 * 几批的事件在轨迹里交错到达,混在一块读不出哪条属于哪一批。旧轨迹的事件没有 `batch`,
 * 归到「无批次」那一组,标题只写模型名,与批次并行之前的呈现一致。
 */
export function groupReviewerEvents<E extends GroupableEvent>(events: readonly E[]): Map<string, E[]> {
  const byGroup = new Map<string, E[]>();
  for (const event of events) {
    if (event.scope !== "reviewer" || event.reviewer === undefined) continue;
    const key = groupKey(event.reviewer, num(event.payload, "batch"));
    const group = byGroup.get(key);
    if (group === undefined) byGroup.set(key, [event]);
    else group.push(event);
  }
  return byGroup;
}

/** 一批在里程碑里的那一行。 */
export type BatchRow = {
  index: number;
  /** 最近一次开始的时刻;轨迹里只有结束那一条时是结束的时刻。 */
  at: string;
  /** 最近一次起止的耗时;起止缺一条就算不出,为 null。续跑的不含停机与停机前那一段。 */
  durationMs: number | null;
  finished: boolean;
  /** 续跑重新进入过(issue #416)。 */
  resumed: boolean;
  /** 续跑那一次实际跑的模型。 */
  models: string[];
  /** 这一批没跑成的模型。 */
  failedReviewers: string[];
  files: string[];
};

export type BatchProgress = {
  rows: BatchRow[];
  /** 本轮一共几批;事件不带总数时按出现过的批次数。 */
  total: number;
  /** 跑完且没有模型失败的批数。与 `failed` 不重叠,两者相加就是有结果的批数。 */
  completed: number;
  failed: number;
};

/** 这条事件归进批次那一段吗。读不出序号的对不上是哪一批,留在外面照旧平铺。 */
export function isBatchEvent(event: GroupableEvent): boolean {
  return (
    event.scope === "run" &&
    (event.kind === "batch_started" || event.kind === "batch_finished") &&
    num(event.payload, "index") !== null
  );
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/**
 * 批次起止并成一批一行,按批次序号排。没有批次事件时回 null。
 *
 * 续跑重新进入的批次会再来一对起止,并进同一行,时刻与耗时取最近那一对:停机前那一段
 * 没有结束事件,连着算会把停机时间也数成这一批的耗时。模型失败同样以最后一次为准——
 * 续跑补跑成功的不再算失败。没有逐批收尾事件的旧轨迹读不出失败,`failed` 就是 0。
 */
export function batchProgress(events: readonly GroupableEvent[]): BatchProgress | null {
  const byIndex = new Map<number, BatchRow & { startedAt: string | null }>();
  const failures = new Map<number, Map<string, boolean>>();
  let total = 0;
  for (const event of events) {
    if (event.kind === "reviewer_batch_finished" && event.reviewer !== undefined) {
      const batch = num(event.payload, "batch");
      if (batch === null) continue;
      const byReviewer = failures.get(batch) ?? new Map<string, boolean>();
      byReviewer.set(event.reviewer, event.payload["failed"] === true);
      failures.set(batch, byReviewer);
      continue;
    }
    if (!isBatchEvent(event)) continue;
    const index = num(event.payload, "index")!;
    total = Math.max(total, num(event.payload, "total") ?? 0);
    const row = byIndex.get(index) ?? {
      index,
      at: event.at,
      startedAt: null,
      durationMs: null,
      finished: false,
      resumed: false,
      models: [],
      failedReviewers: [],
      files: [],
    };
    byIndex.set(index, row);
    const files = strings(event.payload["files"]);
    if (files.length > 0) row.files = files;
    if (event.payload["resumed"] === true) {
      row.resumed = true;
      row.models = strings(event.payload["models"]);
    }
    if (event.kind === "batch_started") {
      row.at = event.at;
      row.startedAt = event.at;
      row.durationMs = null;
      row.finished = false;
    } else {
      row.finished = true;
      const elapsed = row.startedAt === null ? Number.NaN : Date.parse(event.at) - Date.parse(row.startedAt);
      row.durationMs = Number.isNaN(elapsed) ? null : elapsed;
    }
  }
  if (byIndex.size === 0) return null;
  const rows = [...byIndex.values()]
    .sort((a, b) => a.index - b.index)
    .map(({ startedAt: _startedAt, ...row }) => ({
      ...row,
      failedReviewers: [...(failures.get(row.index) ?? [])]
        .filter(([, failed]) => failed)
        .map(([reviewer]) => reviewer),
    }));
  return {
    rows,
    total: Math.max(total, rows.length),
    completed: rows.filter((row) => row.finished && row.failedReviewers.length === 0).length,
    failed: rows.filter((row) => row.failedReviewers.length > 0).length,
  };
}

/** 批次耗时,写法与侧滑头部那一轮的耗时一致。 */
export function batchDuration(durationMs: number): string {
  const seconds = Math.round(durationMs / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  if (hours > 0) return `${hours}h${minutes % 60}m`;
  return minutes > 0 ? `${minutes}m${seconds % 60}s` : `${seconds}s`;
}
