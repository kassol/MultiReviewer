/*
 * 审查轨迹归并的单测。批次折起来之后,「完成几批、失败几批」只剩标题那一行说得出,
 * 数错一批人不会察觉;续跑那几批最容易数重或把停机算进耗时。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { batchProgress, groupKey, groupReviewerEvents, isBatchEvent } from "./run-trace-groups.ts";

const at = (time: string) => `2026-12-25T${time}Z`;
const run = (time: string, kind: string, payload: Record<string, unknown> = {}) =>
  ({ at: at(time), scope: "run", kind, payload }) as const;
const reviewer = (name: string, kind: string, payload: Record<string, unknown> = {}) =>
  ({ at: at("00:00:00"), scope: "reviewer", reviewer: name, kind, payload }) as const;

test("Reviewer 事件按模型 × 批分组,交错到达也保持组内次序,轮次级事件不进来", () => {
  const events = [
    reviewer("a", "tool_call", { batch: 1, n: 1 }),
    reviewer("b", "tool_call", { batch: 1, n: 2 }),
    reviewer("a", "tool_call", { batch: 2, n: 3 }),
    run("00:00:01", "batch_started", { index: 1 }),
    reviewer("a", "tool_call", { batch: 1, n: 4 }),
    reviewer("a", "reviewer_finished", { n: 5 }),
  ];
  const groups = groupReviewerEvents(events);
  assert.deepEqual(
    [...groups].map(([key, list]) => [key, list.map((event) => event.payload["n"])]),
    [
      [groupKey("a", 1), [1, 4]],
      [groupKey("b", 1), [2]],
      [groupKey("a", 2), [3]],
      [groupKey("a", null), [5]],
    ],
  );
});

test("批次起止并成一批一行,按序号排,乱序结束各算各的耗时", () => {
  const progress = batchProgress([
    run("00:00:00", "worktree_ready"),
    run("00:00:01", "batch_started", { index: 2, total: 2, files: ["b.ts"] }),
    run("00:00:02", "batch_started", { index: 1, total: 2, files: ["a.ts"] }),
    run("00:01:02", "batch_finished", { index: 1, total: 2, files: ["a.ts"] }),
    run("00:02:01", "batch_finished", { index: 2, total: 2, files: ["b.ts"] }),
  ]);
  assert.deepEqual(
    progress?.rows.map((row) => [row.index, row.at, row.durationMs, row.finished, row.files]),
    [
      [1, at("00:00:02"), 60_000, true, ["a.ts"]],
      [2, at("00:00:01"), 120_000, true, ["b.ts"]],
    ],
  );
  assert.deepEqual([progress?.total, progress?.completed, progress?.failed], [2, 2, 0]);
});

test("续跑的第二次起止并进同一行:不多数一批,耗时不含停机,补跑成功的不再算失败", () => {
  const progress = batchProgress([
    run("00:00:00", "batch_started", { index: 1, total: 1 }),
    reviewer("a", "reviewer_batch_finished", { batch: 1, failed: false }),
    reviewer("b", "reviewer_batch_finished", { batch: 1, failed: true }),
    run("05:00:00", "batch_started", { index: 1, total: 1, resumed: true, models: ["b"] }),
    reviewer("b", "reviewer_batch_finished", { batch: 1, failed: false }),
    run("05:00:30", "batch_finished", { index: 1, total: 1, resumed: true, models: ["b"] }),
  ]);
  assert.equal(progress?.rows.length, 1);
  const row = progress!.rows[0]!;
  assert.deepEqual(
    [row.at, row.durationMs, row.resumed, row.models, row.failedReviewers],
    [at("05:00:00"), 30_000, true, ["b"], []],
  );
  assert.deepEqual([progress?.completed, progress?.failed], [1, 0]);
});

test("有模型没跑成的那一批算失败、写出是哪个模型,不同时算完成", () => {
  const progress = batchProgress([
    run("00:00:00", "batch_started", { index: 1, total: 2 }),
    reviewer("a", "reviewer_batch_finished", { batch: 1, failed: true }),
    reviewer("b", "reviewer_batch_finished", { batch: 1, failed: false }),
    run("00:00:10", "batch_finished", { index: 1, total: 2 }),
    run("00:00:10", "batch_started", { index: 2, total: 2 }),
    run("00:00:20", "batch_finished", { index: 2, total: 2 }),
  ]);
  assert.deepEqual(progress?.rows.map((row) => row.failedReviewers), [["a"], []]);
  assert.deepEqual([progress?.total, progress?.completed, progress?.failed], [2, 1, 1]);
});

test("进行中:还没开始的批次算进总数,没结束的那一批没有耗时", () => {
  const progress = batchProgress([
    run("00:00:00", "batch_started", { index: 1, total: 5 }),
    run("00:00:10", "batch_finished", { index: 1, total: 5 }),
    run("00:00:10", "batch_started", { index: 2, total: 5 }),
  ]);
  assert.deepEqual([progress?.total, progress?.completed, progress?.rows.length], [5, 1, 2]);
  assert.deepEqual([progress?.rows[1]?.finished, progress?.rows[1]?.durationMs], [false, null]);
});

test("续跑刚重新开始时不拿停机前那一对说它已经跑完", () => {
  const progress = batchProgress([
    run("00:00:00", "batch_started", { index: 1, total: 1 }),
    run("00:00:10", "batch_finished", { index: 1, total: 1 }),
    run("01:00:00", "batch_started", { index: 1, total: 1, resumed: true, models: ["b"] }),
  ]);
  assert.deepEqual([progress?.rows[0]?.finished, progress?.rows[0]?.durationMs], [false, null]);
  assert.equal(progress?.completed, 0);
});

test("旧轨迹没有逐批收尾事件与总数,照常成行,读不出失败就不写", () => {
  const progress = batchProgress([
    run("00:00:00", "batch_started", { index: 1 }),
    run("00:00:10", "batch_finished", { index: 1 }),
    reviewer("a", "reviewer_finished"),
  ]);
  assert.deepEqual([progress?.total, progress?.completed, progress?.failed], [1, 1, 0]);
  assert.equal(batchProgress([run("00:00:00", "worktree_ready")]), null);
});

test("读不出序号的批次事件不并进来,留在外面平铺", () => {
  const event = run("00:00:00", "batch_started", { index: "1" });
  assert.equal(isBatchEvent(event), false);
  assert.equal(batchProgress([event]), null);
});
