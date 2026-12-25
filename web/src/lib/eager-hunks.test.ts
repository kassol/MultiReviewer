import assert from "node:assert/strict";
import { test } from "node:test";

import { eagerHunks } from "./eager-hunks.ts";

/** 一个从 `start` 起、共 `count` 行的 hunk。 */
const hunk = (start: number, count: number): number[] =>
  Array.from({ length: count }, (_, index) => start + index);

test("焦点行附近的 hunk 都先排好,够远的不排", () => {
  // 每个 hunk 9 行加一行头,各 210px。
  const hunks = [1, 101, 201, 301, 401, 501, 601].map((start) => hunk(start, 9));
  // 焦点在第 4 个的第一行:上面已有 30px,要再要两个才到 300px;下面 180px,再要一个。
  assert.deepEqual(eagerHunks(hunks, 301, 300), { first: 1, last: 4 });
});

test("焦点落在一个长 hunk 中间时,前后都不必多排", () => {
  const hunks = [hunk(1, 5), hunk(100, 400), hunk(900, 5)];
  assert.deepEqual(eagerHunks(hunks, 300, 1000), { first: 1, last: 1 });
});

test("到头即停,不越界", () => {
  const hunks = [hunk(1, 3), hunk(50, 3), hunk(90, 3)];
  assert.deepEqual(eagerHunks(hunks, 51, 5000), { first: 0, last: 2 });
});

test("没有焦点行、或它不在这份 diff 里时一个都不先排", () => {
  const hunks = [hunk(1, 3), [null, null]];
  assert.deepEqual(eagerHunks(hunks, undefined, 900), { first: 0, last: -1 });
  assert.deepEqual(eagerHunks(hunks, 77, 900), { first: 0, last: -1 });
});
