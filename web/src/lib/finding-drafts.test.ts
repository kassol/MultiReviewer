import assert from "node:assert/strict";
import { test } from "node:test";

import { createFindingDrafts } from "./finding-drafts.ts";

test("写了字的草稿按 Finding 分开存,卡片离开之后还在", () => {
  const drafts = createFindingDrafts();
  drafts.open(1);
  drafts.write(1, "写给一号");
  drafts.leave(1);
  assert.equal(drafts.read(1)?.text, "写给一号");
  assert.equal(drafts.read(2), undefined);
});

test("展开了没写字的,卡片离开即收起", () => {
  const drafts = createFindingDrafts();
  drafts.open(1);
  assert.equal(drafts.read(1)?.text, "");
  drafts.leave(1);
  assert.equal(drafts.read(1), undefined);
});

test("再点一次展开不清掉已经写的字", () => {
  const drafts = createFindingDrafts();
  drafts.open(1);
  drafts.write(1, "字");
  drafts.open(1);
  assert.equal(drafts.read(1)?.text, "字");
});

test("提交途中换条:失败时文字与原因都在,重新提交先清掉原因", () => {
  const drafts = createFindingDrafts();
  drafts.open(1);
  drafts.write(1, "字");
  drafts.request(1, "resolved", "sending");
  drafts.leave(1);
  drafts.request(1, "resolved", new Error("网关超时"));
  assert.deepEqual(drafts.read(1), { text: "字", sending: false, error: "网关超时" });
  drafts.request(1, "resolved", "sending");
  assert.deepEqual(drafts.read(1), { text: "字", sending: true, error: null });
});

test("没写原因就提交,途中换条也留着等结果", () => {
  const drafts = createFindingDrafts();
  drafts.open(1);
  drafts.request(1, "resolved", "sending");
  drafts.leave(1);
  assert.equal(drafts.read(1)?.sending, true);
});

test("取消或登出之后才到的失败不让草稿再冒出来", () => {
  const drafts = createFindingDrafts();
  for (const id of [1, 2]) {
    drafts.open(id);
    drafts.write(id, "字");
    drafts.request(id, "resolved", "sending");
  }
  drafts.drop(1);
  drafts.clear();
  drafts.request(1, "resolved", new Error("网关超时"));
  drafts.request(2, "resolved", new Error("网关超时"));
  assert.equal(drafts.read(1), undefined);
  assert.equal(drafts.read(2), undefined);
});

test("改一条时别的那些引用不变,没有变化不通知", () => {
  const drafts = createFindingDrafts();
  drafts.open(1);
  drafts.open(2);
  const other = drafts.read(2);
  let notified = 0;
  const unsubscribe = drafts.subscribe(() => (notified += 1));
  drafts.write(1, "字");
  assert.equal(drafts.read(2), other);
  assert.equal(notified, 1);
  drafts.drop(3);
  drafts.leave(3);
  assert.equal(notified, 1);
  unsubscribe();
  drafts.write(1, "字字");
  assert.equal(notified, 1);
});

test("确认成功即清掉", () => {
  const drafts = createFindingDrafts();
  drafts.open(1);
  drafts.write(1, "字");
  drafts.request(1, "resolved", "sending");
  drafts.request(1, "resolved", "succeeded");
  assert.equal(drafts.read(1), undefined);
});

test("撤回成功后不再显示上一次确认失败的原因,文字留着", () => {
  const drafts = createFindingDrafts();
  drafts.open(1);
  drafts.write(1, "字");
  drafts.request(1, "resolved", new Error("网关超时"));
  drafts.request(1, "unresolved", "sending");
  assert.equal(drafts.read(1)?.error, "网关超时");
  drafts.request(1, "unresolved", "succeeded");
  assert.deepEqual(drafts.read(1), { text: "字", sending: false, error: null });
});

test("撤回的进行中、失败与成功都不动草稿", () => {
  const drafts = createFindingDrafts();
  drafts.open(1);
  drafts.write(1, "字");
  const before = drafts.read(1);
  for (const step of ["sending", new Error("网关超时"), "succeeded"] as const) {
    drafts.request(1, "unresolved", step);
    assert.equal(drafts.read(1), before);
  }
});
