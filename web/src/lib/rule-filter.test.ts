/*
 * 知识集弹窗筛选的单测。批量裁决按筛完看得见的那些走,匹配错一条就会把人没看见的条目
 * 一起采纳或驳回。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { filterRules, isFiltering, toggleVisible, type RuleFilterFields } from "./rule-filter.ts";

const rows: RuleFilterFields[] = [
  { statement: "写库必须经 `Store` 的事务", scope: "", sources: ["基点探索"] },
  { statement: "接口返回统一包装", scope: "src/Api/**", sources: ["处置反哺", "备注说网关已校验"] },
  { statement: "定时任务要幂等", scope: "job/**", sources: ["知识整理"] },
];
const statements = (query: string): string[] =>
  filterRules(rows, query, (row) => row).map((row) => row.statement);

test("陈述、作用范围与出处任一格命中即留下,不分大小写", () => {
  assert.deepEqual(statements("幂等"), ["定时任务要幂等"]);
  assert.deepEqual(statements("src/api"), ["接口返回统一包装"]);
  assert.deepEqual(statements("处置反哺"), ["接口返回统一包装"]);
  assert.deepEqual(statements("网关"), ["接口返回统一包装"]);
  assert.deepEqual(statements("没有这句"), []);
});

test("空范围按「全仓库」匹配,有范围的不算", () => {
  assert.deepEqual(statements("全仓库"), ["写库必须经 `Store` 的事务"]);
});

test("反引号不挡匹配,打没打都一样", () => {
  assert.deepEqual(statements("经 store 的"), ["写库必须经 `Store` 的事务"]);
  assert.deepEqual(statements("`store`"), ["写库必须经 `Store` 的事务"]);
});

test("空白不算在筛,原样回全部且次序不变", () => {
  assert.equal(isFiltering("  "), false);
  assert.equal(isFiltering(" a "), true);
  assert.deepEqual(statements("  "), rows.map((row) => row.statement));
});

test("全选与全不选只动看得见的,被筛掉的勾选不变", () => {
  const picked = new Set([1, 9]);
  assert.deepEqual([...toggleVisible(picked, [1, 2], true)].sort(), [1, 2, 9]);
  assert.deepEqual([...toggleVisible(picked, [1, 2], false)], [9]);
  assert.deepEqual([...picked], [1, 9]);
});
