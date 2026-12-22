/*
 * 补发状态变化的单测。面板只看得到前后两个值:把「又失败了」认成「发完了」,人就不会再点
 * 一次,而 Forge 上还缺着评论。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { StageRunGroup, StageTimelineEntry } from "../../../src/contracts/stages.ts";

import {
  isRepublishing,
  republishEntry,
  republishOutcome,
  seenRepublish,
  withRepublishing,
} from "./republish.ts";

function run(runId: number, republish: StageTimelineEntry["republish"]): StageTimelineEntry {
  return {
    runId,
    headSha: "a".repeat(40),
    startedAt: "2026-12-22T10:00:00",
    finishedAt: "2026-12-22T10:20:00",
    failed: false,
    failure: republish === null ? null : "发布 review 失败",
    mode: "full",
    triggerSource: "panel",
    reported: 3,
    folded: 0,
    fixed: 0,
    continued: 0,
    missedVerdicts: 0,
    batchFailedVerdicts: 0,
    uncoveredVerdicts: 0,
    republish,
  };
}

function group(sha: string, runs: StageTimelineEntry[]): StageRunGroup {
  return { sha, recordedBy: null, recordedAt: null, runs };
}

test("在全部分组里找能补发或正在补发的那一轮,一条都没有是 null", () => {
  const groups = [group("b", []), group("a", [run(12, "available"), run(11, null)])];
  assert.equal(republishEntry(groups)?.runId, 12);
  assert.equal(republishEntry([group("b", [run(13, null)])]), null);
  assert.equal(republishEntry([]), null);
});

test("只有正在补发才续查,可以补发不算", () => {
  assert.equal(isRepublishing([group("a", [run(12, "available")])]), false);
  assert.equal(isRepublishing([group("b", []), group("a", [run(12, "running")])]), true);
});

test("正在补发变回可以补发是再次失败,变成没有是发完了", () => {
  const before = seenRepublish("range:1", run(12, "running"));
  assert.equal(republishOutcome(before, "range:1", run(12, "available")), "failed");
  assert.equal(republishOutcome(before, "range:1", null), "done");
  assert.equal(republishOutcome(before, "range:1", run(12, "running")), null);
});

test("没在这一页看到过正在补发时,什么结果都不报", () => {
  assert.equal(republishOutcome(null, "range:1", run(12, "available")), null);
  const available = seenRepublish("range:1", run(12, "available"));
  assert.equal(republishOutcome(available, "range:1", run(12, "running")), null);
  assert.equal(republishOutcome(available, "range:1", null), null);
});

test("换阶段看到的变化不算这一次补发的结果", () => {
  const before = seenRepublish("range:1", run(12, "running"));
  assert.equal(republishOutcome(before, "range:2", null), null);
  assert.equal(republishOutcome(before, "range:2", run(20, "available")), null);
});

test("更新的一轮又没发完时,先前那一轮的补发仍是发完了", () => {
  const before = seenRepublish("range:1", run(12, "running"));
  assert.equal(republishOutcome(before, "range:1", run(13, "available")), "done");
});

test("就地标成正在补发只改那一轮,不改原对象", () => {
  const detail = { stage: "x", groups: [group("a", [run(12, "available"), run(11, null)])] };
  const next = withRepublishing(detail, 12);
  assert.deepEqual(next.groups[0]!.runs.map((entry) => entry.republish), ["running", null]);
  assert.equal(detail.groups[0]!.runs[0]!.republish, "available");
  assert.equal(next.stage, "x");
});
