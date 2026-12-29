import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DEFAULT_STAGE_LIST_FILTERS,
  isDefaultStageList,
  parseStageListFilters,
  stageListPath,
  stageListSearch,
  type StageListFilters,
} from "./stage-list-filters.ts";

const ALL_SET: StageListFilters = {
  status: "closed",
  source: "pull-request",
  creator: "carol",
  pending: true,
  query: "登录",
};

test("地址上什么都没有即默认:只看进行中的,默认值不写回地址", () => {
  assert.deepEqual(parseStageListFilters({}), DEFAULT_STAGE_LIST_FILTERS);
  assert.ok(Object.values(stageListSearch(DEFAULT_STAGE_LIST_FILTERS)).every((v) => v === undefined));
  assert.equal(isDefaultStageList(DEFAULT_STAGE_LIST_FILTERS), true);
  for (const key of ["status", "source", "creator", "pending", "query"] as const) {
    assert.equal(isDefaultStageList({ ...DEFAULT_STAGE_LIST_FILTERS, [key]: ALL_SET[key] }), false, key);
  }
  // 「全部」不是默认值,要写出来。
  assert.equal(stageListSearch({ ...DEFAULT_STAGE_LIST_FILTERS, status: "all" }).status, "all");
});

test("写进地址再读回来是同一份,数字的搜索词与登录名也一样", () => {
  for (const filters of [
    ALL_SET,
    { ...ALL_SET, query: "8", creator: "123" },
    { ...ALL_SET, query: "#8" },
    { ...ALL_SET, query: "007" },
  ]) {
    assert.deepEqual(parseStageListFilters(stageListSearch(filters)), filters);
  }
  // 数按数写:写成字符串地址上会多一对引号。
  assert.equal(stageListSearch({ ...ALL_SET, query: "8" }).q, 8);
  assert.equal(stageListSearch({ ...ALL_SET, query: "007" }).q, "007");
});

test("认不出的值当作没筛", () => {
  assert.deepEqual(
    parseStageListFilters({ status: "x", source: ["pull-request"], creator: {}, pending: "yes", q: null }),
    DEFAULT_STAGE_LIST_FILTERS,
  );
});

test("请求地址:默认要写明进行中,「全部」不带 status,搜索词去掉首尾空白", () => {
  assert.equal(stageListPath(DEFAULT_STAGE_LIST_FILTERS, null, 0), "/stages?status=active");
  assert.equal(stageListPath({ ...DEFAULT_STAGE_LIST_FILTERS, status: "all", query: "  " }, null, 0), "/stages");
  const params = new URLSearchParams(
    stageListPath({ ...ALL_SET, query: " #8 " }, { owner: "acme", repo: "widgets" }, 30).split("?")[1],
  );
  assert.deepEqual(Object.fromEntries(params), {
    offset: "30",
    status: "closed",
    source: "pull-request",
    creator: "carol",
    pending: "1",
    q: "#8",
    owner: "acme",
    repo: "widgets",
  });
});
