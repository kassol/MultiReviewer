/*
 * 阶段轮次筛选的单测(issue #369)。每天看一次阶段汇总的人问的是「今天新出了什么」,
 * 答案由「首次报出在第几轮」决定:轮次编号、选项文案与那条判据错一处,筛出来的就是
 * 另一批 Finding,而人不会察觉。
 *
 * 时间戳一律写本地时刻(不带 `Z`):这样断言里的日期在任何时区上都是同一个。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { StageRunGroup, StageTimelineEntry } from "../../../src/contracts/stages.ts";
import {
  firstReportedFrom,
  roundFilterOptions,
  roundNumbers,
  roundRange,
  timelineSegments,
} from "./stage-rounds.ts";

const TIMELINE = [
  { runId: 41, startedAt: "2026-09-16T09:00:00", reported: 7 },
  { runId: 52, startedAt: "2026-09-17T09:30:00", reported: 0 },
  { runId: 63, startedAt: "2026-09-18T10:00:00", reported: 2 },
];

test("轮次编号按这个阶段自己数,与 Finding 卡上的「第 N 轮首次报出」同一份", () => {
  assert.deepEqual([...roundNumbers(TIMELINE)], [
    [41, 1],
    [52, 2],
    [63, 3],
  ]);
});

test("轮次选项新到旧,逐项写「第 N 轮 · 日期 · 新增 M」,本轮没新报的那一轮照样列出来", () => {
  assert.deepEqual(roundFilterOptions(TIMELINE), [
    { value: "3", label: "第 3 轮 · 2026-09-18 · 新增 2" },
    { value: "2", label: "第 2 轮 · 2026-09-17 · 新增 0" },
    { value: "1", label: "第 1 轮 · 2026-09-16 · 新增 7" },
  ]);
});

test("默认「全部轮次」一条不筛,时间线上没有的那一轮也留着", () => {
  const rounds = roundNumbers(TIMELINE);
  assert.equal(firstReportedFrom("all", 41, rounds), true);
  assert.equal(firstReportedFrom("all", 999, rounds), true);
});

test("选第 N 轮只留首次报出在第 N 轮或之后的", () => {
  const rounds = roundNumbers(TIMELINE);
  assert.deepEqual(
    [41, 52, 63].map((runId) => firstReportedFrom("2", runId, rounds)),
    [false, true, true],
  );
});

test("第 1 轮首次报出、第 3 轮又被折叠重报的那条,选第 3 轮时不出现", () => {
  const rounds = roundNumbers(TIMELINE);
  // 判据取首次报出那一轮(`firstRunId`),最近一次报出(`lastRunId`)不参与:重报的是
  // 已经看过的那条,把它算成「新出的」就等于每天重看一遍昨天。
  const folded = { firstRunId: 41, lastRunId: 63 };
  assert.equal(firstReportedFrom("3", folded.firstRunId, rounds), false);
});

test("第 1 轮报出、第 3 轮延续到新位置的那条,首次报出仍是第 1 轮,选第 3 轮时不出现", () => {
  const rounds = roundNumbers(TIMELINE);
  // 延续只换落点,`firstRunId` 由服务端的阶段汇总投影保持在最初那一轮
  // (`test/panel-stage-summary.test.ts` 钉住这一点)。
  const continued = { firstRunId: 41, lastRunId: 63 };
  assert.equal(firstReportedFrom("3", continued.firstRunId, rounds), false);
  assert.equal(firstReportedFrom("1", continued.firstRunId, rounds), true);
});

test("时间线上没有的那一轮在选定轮次下一律筛掉", () => {
  assert.equal(firstReportedFrom("1", 999, roundNumbers(TIMELINE)), false);
});

function run(runId: number, change: Partial<StageTimelineEntry> = {}): StageTimelineEntry {
  return {
    runId,
    headSha: `sha-${runId}`,
    startedAt: "2026-09-16T09:00:00",
    finishedAt: "2026-09-16T09:10:00",
    failed: false,
    failure: null,
    mode: "verdict-only",
    triggerSource: "scheduled",
    reported: 0,
    folded: 0,
    fixed: 0,
    continued: 0,
    missedVerdicts: 0,
    batchFailedVerdicts: 0,
    uncoveredVerdicts: 0,
    republish: null,
    ...change,
  };
}

function group(...runs: StageTimelineEntry[]): StageRunGroup {
  return { sha: runs[0]?.headSha ?? "sha-none", recordedBy: "", recordedAt: null, runs };
}

/** 照旧一组写它的轮次 id,折起的一段写成 `[…]`。 */
function shape(groups: StageRunGroup[]): string {
  return timelineSegments(groups)
    .map((segment) =>
      segment.kind === "quiet"
        ? `[${segment.runIds.join(",")}]`
        : segment.group.runs.map((entry) => entry.runId).join("+") || "-",
    )
    .join(" ");
}

test("相邻两组及以上无变化的并成一段,最新一轮与最早那组照旧", () => {
  assert.equal(shape([5, 4, 3, 2, 1].map((id) => group(run(id)))), "5 [4,3,2] 1");
  assert.equal(shape([3, 2, 1].map((id) => group(run(id)))), "3 2 1");
  assert.equal(shape([group(run(2)), group(run(1))]), "2 1");
  assert.equal(shape([group(run(1))]), "1");
  assert.equal(shape([]), "");
});

test("任何一格说明这一轮有事可看就不折", () => {
  const changes: Partial<StageTimelineEntry>[] = [
    { finishedAt: null },
    { failed: true },
    { failure: "发布失败" },
    { republish: "available" },
    { republish: "running" },
    { reported: 1 },
    { folded: 1 },
    { fixed: 1 },
    { continued: 1 },
    { missedVerdicts: 1 },
    { batchFailedVerdicts: 1 },
    { uncoveredVerdicts: 1 },
  ];
  for (const change of changes) {
    assert.equal(
      shape([group(run(6)), group(run(5)), group(run(4)), group(run(3, change)), group(run(2)), group(run(1))]),
      "6 [5,4] 3 2 1",
      JSON.stringify(change),
    );
  }
});

test("模式、来源与时刻不参与判断", () => {
  assert.equal(
    shape([
      group(run(4)),
      group(run(3, { mode: "full", triggerSource: "panel" })),
      group(run(2, { triggerSource: "delivery", startedAt: "2026-01-01T00:00:00" })),
      group(run(1)),
    ]),
    "4 [3,2] 1",
  );
});

test("没跑过的比较项把前后隔开,只有部分轮次安静的组照旧", () => {
  assert.equal(
    shape([group(run(7)), group(run(6)), group(run(5)), group(), group(run(4)), group(run(3)), group(run(1))]),
    "7 [6,5] - [4,3] 1",
  );
  assert.equal(
    shape([group(run(6)), group(run(5)), group(run(4), run(3, { reported: 1 })), group(run(2)), group(run(1))]),
    "6 5 4+3 2 1",
  );
});

test("一组几轮全安静时整组算进去;段的键是最早那一轮,新的并进来不变", () => {
  const older = [group(run(5), run(4)), group(run(3)), group(run(1))];
  const before = timelineSegments([group(run(6)), ...older]);
  const after = timelineSegments([group(run(7)), group(run(6)), ...older]);
  const quiet = (segments: typeof before) => segments.find((segment) => segment.kind === "quiet");
  assert.deepEqual(quiet(before)?.runIds, [5, 4, 3]);
  assert.deepEqual(quiet(after)?.runIds, [6, 5, 4, 3]);
  assert.equal(quiet(before)?.key, 3);
  assert.equal(quiet(after)?.key, 3);
});

test("轮次范围只在序号连续时写", () => {
  const rounds = roundNumbers([1, 3, 4, 6].map((runId) => ({ runId })));
  assert.deepEqual(roundRange([6, 4, 3], rounds), { from: 2, to: 4 });
  assert.equal(roundRange([6, 3], rounds), null);
  assert.equal(roundRange([6, 99], rounds), null);
});
