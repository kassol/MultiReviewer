/*
 * 一轮对它所属阶段做了什么,时间线那一行(`StageRound`)与轨迹侧滑头部(`RoundChanges`)都读
 * 这一份:同一轮在两处不该有两组数。
 */
import type { StageTimelineEntry } from "../../../src/contracts/stages.ts";

export type RoundChange = { label: string; value: number; tone: "plain" | "muted" | "success" | "warning" };

export const ROUND_CHANGE_TONE: Record<RoundChange["tone"], string> = {
  plain: "text-text",
  muted: "text-text-secondary",
  success: "text-success",
  warning: "text-warning",
};

/** 为零的不列。没跑完与整轮失败的那一轮数字还不成立,一个都不给。 */
export function roundChanges(entry: StageTimelineEntry): RoundChange[] {
  if (entry.finishedAt === null || entry.failed) return [];
  const all: RoundChange[] = [
    { label: "新报出", value: entry.reported, tone: "plain" },
    { label: "折叠", value: entry.folded, tone: "muted" },
    { label: "已修复", value: entry.fixed, tone: "success" },
    { label: "已延续", value: entry.continued, tone: "muted" },
    { label: "漏复核", value: entry.missedVerdicts, tone: "warning" },
    { label: "批次没跑成", value: entry.batchFailedVerdicts, tone: "warning" },
    { label: "本轮没审到", value: entry.uncoveredVerdicts, tone: "warning" },
  ];
  return all.filter((change) => change.value > 0);
}
