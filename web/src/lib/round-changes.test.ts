import assert from "node:assert/strict";
import { test } from "node:test";

import type { StageTimelineEntry } from "../../../src/contracts/stages.ts";
import { roundChanges } from "./round-changes.ts";

const ENTRY: StageTimelineEntry = {
  runId: 274,
  headSha: "abc",
  startedAt: "2026-12-25T00:00:00Z",
  finishedAt: "2026-12-25T00:10:00Z",
  failed: false,
  failure: null,
  mode: "verdict-only",
  triggerSource: "scheduled",
  reported: 0,
  folded: 0,
  fixed: 64,
  continued: 3,
  missedVerdicts: 0,
  batchFailedVerdicts: 0,
  uncoveredVerdicts: 0,
  republish: null,
};

test("只列非零的几项,次序与时间线那一行一致", () => {
  assert.deepEqual(
    roundChanges(ENTRY).map((change) => [change.label, change.value]),
    [["已修复", 64], ["已延续", 3]],
  );
});

test("什么都没变、没跑完、整轮失败的那几轮一个数都不给", () => {
  assert.deepEqual(roundChanges({ ...ENTRY, fixed: 0, continued: 0 }), []);
  assert.deepEqual(roundChanges({ ...ENTRY, finishedAt: null }), []);
  assert.deepEqual(roundChanges({ ...ENTRY, failed: true }), []);
});
