import assert from "node:assert/strict";
import { test } from "node:test";

import { daysBefore, durationText, localDay, localDayEnd, localDayStart } from "./time.ts";

// 东八区:UTC 日与本地日在每天 00:00–08:00 之间差一天。
process.env.TZ = "Asia/Shanghai";

test("东八区 07:59 与 08:00 落在同一个本地日", () => {
  assert.equal(localDay(new Date("2026-12-24T23:59:00.000Z")), "2026-12-25");
  assert.equal(localDay(new Date("2026-12-25T00:00:00.000Z")), "2026-12-25");
});

test("往前数 30 天跨月、跨年都按日历日", () => {
  assert.equal(localDay(daysBefore(new Date("2026-12-24T23:59:00.000Z"), 30)), "2026-11-25");
  assert.equal(localDay(daysBefore(new Date("2026-01-14T16:30:00.000Z"), 30)), "2025-12-16");
});

test("本地日的起止换算成时刻,月初的起点落在上个月的 UTC 日", () => {
  assert.equal(localDayStart("2026-12-01"), "2026-11-30T16:00:00.000Z");
  assert.equal(localDayEnd("2026-12-01"), "2026-12-01T15:59:59.999Z");
});

test("耗时不满一小时带秒,满一小时按时分写,进位不出现 60 秒", () => {
  assert.equal(durationText(0), "0s");
  assert.equal(durationText(59_400), "59s");
  assert.equal(durationText(59_500), "1m0s");
  assert.equal(durationText(3_599_499), "59m59s");
  assert.equal(durationText(3_600_000), "1h0m");
  assert.equal(durationText(18_781_000), "5h13m");
});
