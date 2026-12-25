/*
 * 阶段筛选与地址的换算:写出去的要读得回来,认不出的当作没筛——判错一格,同事点开链接看到
 * 的就是另一份列表,而页面不会报错。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  NO_STAGE_FILTERS,
  parseStageFilters,
  recognizedFilters,
  stageFilterSearch,
  type StageFilters,
} from "./stage-filters.ts";

/** 与 TanStack Router 默认的读写同一口径:字符串看着像 JSON 时加引号,读回时按 JSON 解。 */
function throughAddress(search: Record<string, unknown>): Record<string, unknown> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(search)) {
    if (value === undefined) continue;
    let text = String(value);
    if (typeof value === "string") {
      try {
        JSON.parse(value);
        text = JSON.stringify(value);
      } catch {
        // 普通文本原样写。
      }
    }
    params.set(key, text);
  }
  return Object.fromEntries(
    [...new URLSearchParams(params.toString())].map(([key, value]) => {
      try {
        return [key, JSON.parse(value)];
      } catch {
        return [key, value];
      }
    }),
  );
}

test("缺省不写进地址,空地址读回没有筛选", () => {
  assert.deepEqual(throughAddress(stageFilterSearch(NO_STAGE_FILTERS)), {});
  assert.deepEqual(parseStageFilters({}), NO_STAGE_FILTERS);
});

test("四格写进地址再读回是同一份,作者名里的反斜杠、空格与纯数字都不变形", () => {
  for (const author of ["张三", "HOST\\27116", "a & b=c", "123", "true", "未知"]) {
    const filters: StageFilters = { disposition: "pending", severity: "P1", round: "12", fixedRound: "all", author };
    assert.deepEqual(parseStageFilters(throughAddress(stageFilterSearch(filters))), filters);
  }
});

test("认不出的值当作没筛,不连累同一条地址上认得出的那几格", () => {
  assert.deepEqual(
    parseStageFilters({ disposition: "done", severity: "P9", round: "x", author: ["a", "b"] }),
    NO_STAGE_FILTERS,
  );
  for (const round of [0, -1, 1.5, true, null, [2]]) {
    assert.equal(parseStageFilters({ round }).round, "all");
  }
  assert.deepEqual(parseStageFilters({ disposition: "fixed", severity: "p1" }), {
    ...NO_STAGE_FILTERS,
    disposition: "fixed",
  });
});

test("手写的纯数字作者名照样认", () => {
  assert.equal(parseStageFilters({ author: 123 }).author, "123");
});

test("来时列表的 status 与 source 不会被当成处置状态", () => {
  assert.deepEqual(parseStageFilters({ status: "closed", source: "range-review" }), NO_STAGE_FILTERS);
});

test("时间线上没有的轮次、阶段里没出现过的作者当作没筛", () => {
  const known = { rounds: 3, authors: new Set(["张三"]) };
  const filters: StageFilters = {
    disposition: "pending", severity: "P0", round: "3", fixedRound: "all", author: "张三",
  };
  assert.deepEqual(recognizedFilters(filters, known), filters);
  assert.deepEqual(recognizedFilters({ ...filters, round: "4", author: "李四" }, known), {
    ...filters,
    round: "all",
    author: "all",
  });
  assert.deepEqual(recognizedFilters(NO_STAGE_FILTERS, known), NO_STAGE_FILTERS);
});

test("「第 N 轮已修复」写成数,读回是同一份,与作者、等级叠得上", () => {
  const filters: StageFilters = {
    disposition: "fixed", severity: "P1", round: "all", fixedRound: "12", author: "张三",
  };
  assert.equal(stageFilterSearch(filters).fixedRound, 12);
  assert.deepEqual(parseStageFilters(throughAddress(stageFilterSearch(filters))), filters);
});

test("fixedRound 只在 disposition=fixed 时成立", () => {
  for (const disposition of [undefined, "pending", "resolved", "done"]) {
    const parsed = parseStageFilters({ disposition, fixedRound: 12, round: 3 });
    assert.equal(parsed.fixedRound, "all");
    assert.equal(parsed.round, "3");
  }
  assert.equal(parseStageFilters({ disposition: "fixed", fixedRound: "x" }).fixedRound, "all");
});

test("fixedRound 与 round 同时出现时认 fixedRound;它认不出时 round 照旧", () => {
  const both = parseStageFilters({ disposition: "fixed", fixedRound: 12, round: 3 });
  assert.deepEqual([both.fixedRound, both.round], ["12", "all"]);
  const broken = parseStageFilters({ disposition: "fixed", fixedRound: 0, round: 3 });
  assert.deepEqual([broken.fixedRound, broken.round], ["all", "3"]);
});

test("fixedRound 大于现有轮次数时当没筛,已修复那一档仍在", () => {
  const filters: StageFilters = { ...NO_STAGE_FILTERS, disposition: "fixed", fixedRound: "4" };
  const known = (rounds: number) => ({ rounds, authors: new Set<string>() });
  assert.deepEqual(recognizedFilters(filters, known(4)), filters);
  assert.deepEqual(recognizedFilters(filters, known(3)), { ...filters, fixedRound: "all" });
});
