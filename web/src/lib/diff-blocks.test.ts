import assert from "node:assert/strict";
import { test } from "node:test";

import { blockVisibility, diffBlocks, scrollShift } from "./diff-blocks.ts";

test("不超过 3000 行的 diff 不切,一个 hunk 一块", () => {
  assert.deepEqual(diffBlocks([2990, 10]), {
    split: false,
    blocks: [
      { hunk: 0, start: 0, end: 2990 },
      { hunk: 1, start: 0, end: 10 },
    ],
  });
});

test("门槛按整份 diff 的总行数算,不按单个 hunk", () => {
  const { split, blocks } = diffBlocks([2990, 11]);
  assert.equal(split, true);
  assert.equal(blocks.length, 16);
  assert.deepEqual(blocks.at(-2), { hunk: 0, start: 2800, end: 2990 });
  assert.deepEqual(blocks.at(-1), { hunk: 1, start: 0, end: 11 });
});

test("四万行的单个 hunk 切成每块两百行,首尾相接、一行不漏", () => {
  const { blocks } = diffBlocks([40_107]);
  assert.equal(blocks.length, 201);
  let next = 0;
  for (const block of blocks) {
    assert.equal(block.start, next);
    assert.ok(block.end - block.start <= 200);
    next = block.end;
  }
  assert.equal(next, 40_107);
});

test("空 hunk 仍占一块,它的头要画出来", () => {
  assert.deepEqual(diffBlocks([0]).blocks, [{ hunk: 0, start: 0, end: 0 }]);
});

test("没切块的 diff 从不留占位", () => {
  const far = { split: false, eager: false, near: false, anchored: false };
  assert.equal(blockVisibility(far), "auto");
  assert.equal(blockVisibility({ ...far, eager: true }), "visible");
});

test("切块之后只有焦点附近、滚动附近与挂着 Finding 的块画出来", () => {
  const far = { split: true, eager: false, near: false, anchored: false };
  assert.equal(blockVisibility(far), "hidden");
  assert.equal(blockVisibility({ ...far, eager: true }), "visible");
  assert.equal(blockVisibility({ ...far, near: true }), "visible");
  assert.equal(blockVisibility({ ...far, anchored: true }), "auto");
});

test("视口上方的块变高多少就补多少,视口里和下面的不补", () => {
  const changes = [
    { top: -900, before: 400, after: 500, drawn: false },
    // 上一块长了 100,这一块原来在 -450..-50。
    { top: -350, before: 400, after: 430, drawn: true },
    { top: 230, before: 400, after: 900, drawn: false },
  ];
  assert.equal(scrollShift(0, changes), 130);
});

test("跨着视口顶端的块刚画出来时补,人展开里面的卡片时不补", () => {
  const change = { top: -300, before: 400, after: 700 };
  assert.equal(scrollShift(0, [{ ...change, drawn: false }]), 300);
  assert.equal(scrollShift(0, [{ ...change, drawn: true }]), 0);
});
