import assert from "node:assert/strict";
import { test } from "node:test";

import { blockMark, blockText, fillMarks } from "./diff-copy.ts";

const lines = (...texts: string[]) => texts.map((text) => ({ text }));

test("一块的文本:hunk 头在前,缩进与制表符照原样,空行不占行", () => {
  assert.equal(blockText("@@ -1 +1 @@ f()", lines("  a", "", "\tb  ")), "@@ -1 +1 @@ f()\n  a\n\tb  ");
  assert.equal(blockText(null, lines("   ", "c")), "   \nc");
});

test("没画的块按数据补全,画着的部分一字不动", () => {
  const texts = new Map([[1, "l3\nl4"], [2, "$& l5"]]);
  assert.equal(
    fillMarks(`2 截断\n${blockMark(1)}\n${blockMark(2)}\nl6 截`, (index) => texts.get(index)!),
    "2 截断\nl3\nl4\n$& l5\nl6 截",
  );
});

test("整块都是空行时不多出一个换行;选区停在标记上时末尾不添换行", () => {
  assert.equal(fillMarks(`a\n${blockMark(12)}\nb`, () => ""), "a\nb");
  assert.equal(fillMarks(`a\n${blockMark(12)}`, () => "x"), "a\nx");
});

test("不换行空格换成普通空格,补上的与画着的都换", () => {
  assert.equal(fillMarks(`a\u00a0b\n${blockMark(3)}`, () => "c\u00a0d"), "a b\nc d");
});
