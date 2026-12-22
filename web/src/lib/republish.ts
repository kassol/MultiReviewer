/**
 * 补发(ADR 0037)在阶段页上的判据。补发在后台跑,面板只看得到阶段详情里那一格的前后两个
 * 值,「又失败了」与「发完了」都要从它的变化里认出来。
 */
import type { StageRunGroup, StageTimelineEntry } from "../../../src/contracts/stages.ts";

type Groups = readonly { runs: readonly Pick<StageTimelineEntry, "runId" | "republish">[] }[];

/** 能补发或正在发布的那一轮(首次发布与补发是同一档 `running`)。服务端只给最新一轮这一格,因此最多一条。 */
export function republishEntry(groups: readonly StageRunGroup[]): StageTimelineEntry | null {
  return groups.flatMap((group) => group.runs).find((run) => run.republish !== null) ?? null;
}

/** 正在发布:阶段详情据它续查,重跑与增量评审据它禁用(服务端此时一律 409)。 */
export function isRepublishing(groups: Groups): boolean {
  return groups.some((group) => group.runs.some((run) => run.republish === "running"));
}

/** 上一次看到的那一格,连同它属于哪个阶段的哪一轮。 */
export type SeenRepublish = {
  stageId: string;
  runId: number;
  republish: "available" | "running";
};

export function seenRepublish(
  stageId: string,
  entry: Pick<StageTimelineEntry, "runId" | "republish"> | null,
): SeenRepublish | null {
  return entry === null || entry.republish === null
    ? null
    : { stageId, runId: entry.runId, republish: entry.republish };
}

/**
 * 补发刚刚停下来的结果。只认在这一页上亲眼看到过的「正在补发」:刷新进来看到的「可以补发」
 * 分不出试没试过,换到另一个阶段看到的变化也不是这一次补发的结果,两档都不算。
 */
export function republishOutcome(
  before: SeenRepublish | null,
  stageId: string,
  entry: Pick<StageTimelineEntry, "runId" | "republish"> | null,
): "failed" | "done" | null {
  if (before === null || before.republish !== "running" || before.stageId !== stageId) return null;
  const now = entry?.runId === before.runId ? entry.republish : null;
  if (now === "running") return null;
  return now === "available" ? "failed" : "done";
}

/** 服务端收下补发之后先把缓存里那一轮记成正在补发,不等下一次续查。 */
export function withRepublishing<T extends { groups: StageRunGroup[] }>(detail: T, runId: number): T {
  return {
    ...detail,
    groups: detail.groups.map((group) => ({
      ...group,
      runs: group.runs.map((run) =>
        run.runId === runId ? { ...run, republish: "running" as const } : run,
      ),
    })),
  };
}
