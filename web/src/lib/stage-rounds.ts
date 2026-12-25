/**
 * 阶段汇总的轮次筛选(issue #369):每天一轮地跑下去,列表只会变长,而看的人昨天已经
 * 看过一遍。「首次报出在第 N 轮或之后」就是「这几天新出的」,选项、编号与判据收在一处,
 * 筛出来的那批与 Finding 卡上写的「第 N 轮首次报出」永远是同一个口径。
 */
import type { StageRunGroup, StageTimelineEntry } from "../../../src/contracts/stages.ts";
import { localDay } from "./time.ts";

/** 时间线上一轮里这个筛选用到的那几格,与 `StageTimelineEntry` 逐字同名。 */
export type StageRound = {
  runId: number;
  startedAt: string;
  /** 本轮新报出,写进选项文案的「新增 M」。 */
  reported: number;
};

/** runId → 这个阶段自己数的第几轮:一条 Finding「第几轮首次报出」比一个库 id 有意义。 */
export function roundNumbers(entries: readonly { runId: number }[]): Map<number, number> {
  return new Map(entries.map((entry, index) => [entry.runId, index + 1]));
}

/**
 * 轮次筛选的选项,新到旧——要找的是最近那几轮,它们排在最前面。本轮一条没新报的那一轮
 * 照样列出来:少一行会让人以为那一天没跑。
 */
export function roundFilterOptions(
  entries: readonly StageRound[],
): { value: string; label: string }[] {
  return entries
    .map((entry, index) => ({
      value: String(index + 1),
      label: `第 ${index + 1} 轮 · ${localDay(entry.startedAt)} · 新增 ${entry.reported}`,
    }))
    .reverse();
}

/**
 * 这条 Finding 的首次报出是否落在选中的那一轮或之后。判据取首次报出那一轮,重报与延续
 * 都不改它:已经看过的那条再报一次仍然不是「新出的」。
 *
 * 首次报出那一轮不在时间线上(不该发生)时,「全部轮次」留着它,选定某一轮一律筛掉——
 * 它排在第几轮都答不上来,更答不上来「是不是第 N 轮之后的」。
 */
export function firstReportedFrom(
  round: string,
  firstRunId: number,
  rounds: ReadonlyMap<number, number>,
): boolean {
  if (round === "all") return true;
  const first = rounds.get(firstRunId);
  return first !== undefined && first >= Number(round);
}

/** 时间线上的一段:一次代码推进照旧一组,或者相邻几组无变化的并成一行。 */
export type TimelineSegment =
  | { kind: "group"; group: StageRunGroup }
  | {
      kind: "quiet";
      /** 段内最早一轮的 id:新的安静轮次并进来时它不变,展开状态因此留得住。 */
      key: number;
      groups: StageRunGroup[];
      runIds: number[];
    };

/** 跑完、没出岔子、八个数全为 0 的一轮。「折叠」不为 0 说明模型又报了一次,有数可看。 */
function isQuiet(entry: StageTimelineEntry): boolean {
  return (
    entry.finishedAt !== null &&
    !entry.failed &&
    entry.failure === null &&
    entry.republish === null &&
    entry.reported === 0 &&
    entry.folded === 0 &&
    entry.fixed === 0 &&
    entry.continued === 0 &&
    entry.missedVerdicts === 0 &&
    entry.batchFailedVerdicts === 0 &&
    entry.uncoveredVerdicts === 0
  );
}

/**
 * 时间线分段。组是新的在前;一组里每一轮都安静才可折,相邻两组及以上才并——单独一组折起来
 * 省不下几像素,却多一次点击。最新一轮、最早那组(发起)与还没跑过的比较项不折。
 */
export function timelineSegments(groups: readonly StageRunGroup[]): TimelineSegment[] {
  const latestRunId = Math.max(...groups.flatMap((group) => group.runs.map((run) => run.runId)));
  const foldable = (group: StageRunGroup, index: number): boolean =>
    index !== groups.length - 1 &&
    group.runs.length > 0 &&
    group.runs.every((run) => run.runId !== latestRunId && isQuiet(run));
  const segments: TimelineSegment[] = [];
  let pending: StageRunGroup[] = [];
  const flush = (): void => {
    if (pending.length < 2) {
      segments.push(...pending.map((group) => ({ kind: "group" as const, group })));
    } else {
      const runIds = pending.flatMap((group) => group.runs.map((run) => run.runId));
      segments.push({ kind: "quiet", key: Math.min(...runIds), groups: pending, runIds });
    }
    pending = [];
  };
  for (const [index, group] of groups.entries()) {
    if (foldable(group, index)) {
      pending.push(group);
      continue;
    }
    flush();
    segments.push({ kind: "group", group });
  }
  flush();
  return segments;
}

/** 几轮的序号范围。序号不连续、或有哪一轮编不出号时没有范围可写。 */
export function roundRange(
  runIds: readonly number[],
  rounds: ReadonlyMap<number, number>,
): { from: number; to: number } | null {
  const numbers = runIds.flatMap((runId) => rounds.get(runId) ?? []);
  const from = Math.min(...numbers);
  const to = Math.max(...numbers);
  return numbers.length === runIds.length && to - from + 1 === numbers.length ? { from, to } : null;
}
