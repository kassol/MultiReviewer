import assert from "node:assert/strict";
import { test } from "node:test";

import { noteBlocks, noteParts } from "./note-blocks.ts";

test("段落、列表与列表后的段落各成一块", () => {
  assert.deepEqual(noteBlocks("新增一条。\n\n- **内容**:甲\n- 依据\n\n没有别的。"), [
    { kind: "paragraph", text: "新增一条。" },
    { kind: "list", ordered: false, start: 1, depth: 0, items: ["**内容**:甲", "依据"] },
    { kind: "paragraph", text: "没有别的。" },
  ]);
});

test("子列表单独成块,外层编号接着数", () => {
  assert.deepEqual(noteBlocks("1. 甲\n   - 甲一\n2. 乙\n   续行"), [
    { kind: "list", ordered: true, start: 1, depth: 0, items: ["甲"] },
    { kind: "list", ordered: false, start: 1, depth: 1, items: ["甲一"] },
    { kind: "list", ordered: true, start: 2, depth: 0, items: ["乙\n续行"] },
  ]);
});

test("粗体不当成列表符号,减号开头的数字不当成列表", () => {
  assert.deepEqual(noteBlocks("**结论**:不改\n-1 是哨兵值"), [
    { kind: "paragraph", text: "**结论**:不改\n-1 是哨兵值" },
  ]);
});

test("粗体可以包住行内代码", () => {
  assert.deepEqual(noteParts("看 **字段 `a_b` 为空** 时"), [
    { code: false, bold: false, text: "看 " },
    { code: false, bold: true, text: "字段 " },
    { code: true, bold: true, text: "a_b" },
    { code: false, bold: true, text: " 为空" },
    { code: false, bold: false, text: " 时" },
  ]);
});

test("行内代码里的星号与没配对的星号原样留着", () => {
  assert.deepEqual(noteParts("`src/**` 下 **全部** 与 **"), [
    { code: true, bold: false, text: "src/**" },
    { code: false, bold: false, text: " 下 " },
    { code: false, bold: true, text: "全部" },
    { code: false, bold: false, text: " 与 **" },
  ]);
});

test("没包反引号的路径与乘方不当成粗体", () => {
  for (const text of ["改了 src/**、db/** 两处", "src/** 与 **/api 都算", "2**3 与 4**5", "a ** b ** c"]) {
    assert.deepEqual(noteParts(text), [{ code: false, bold: false, text }]);
  }
  assert.deepEqual(noteParts("src/** 下因**瞬时**原因失败"), [
    { code: false, bold: false, text: "src/** 下因" },
    { code: false, bold: true, text: "瞬时" },
    { code: false, bold: false, text: "原因失败" },
  ]);
});

test("行首的引用符号去掉,按段落显示", () => {
  assert.deepEqual(noteBlocks("新增一条:\n\n> 切换时丢弃\n>\n> 切回重填\n\n>5 条不算引用"), [
    { kind: "paragraph", text: "新增一条:" },
    { kind: "paragraph", text: "切换时丢弃" },
    { kind: "paragraph", text: "切回重填" },
    { kind: "paragraph", text: ">5 条不算引用" },
  ]);
});
