/*
 * 指派候选人与作者筛选的单测。判错的后果都不会报错:候选里多出行作者自己等于一次「选了
 * 没反应」,筛选键漏看指派则是「刚指派给他的那条在他名下找不到」。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { StageSummaryFinding } from "../../../src/contracts/stage-summary.ts";

import {
  assigneeCandidates,
  authorFilterKey,
  authorFilterOptions,
  lineAuthorNames,
  withAssignee,
} from "./finding-assignee.ts";

function owned(author: string | null, assignee: string | null = null) {
  return {
    lineAuthor: author === null ? null : { name: author },
    assignee: assignee === null ? null : { name: assignee },
  };
}

test("候选全集去重、排序,判不出行作者的不产生「未知」", () => {
  assert.deepEqual(
    lineAuthorNames([owned("carol"), owned(null), owned("alice"), owned("carol"), owned("bob")]),
    ["alice", "bob", "carol"],
  );
});

test("候选全集只取行作者,被指派的人不因此混进别的 Finding 的候选", () => {
  assert.deepEqual(lineAuthorNames([owned("alice", "zoe")]), ["alice"]);
});

test("候选里没有这条自己的行作者;行作者无法追溯时全部列出", () => {
  const authors = ["alice", "bob", "carol"];
  assert.deepEqual(assigneeCandidates(authors, owned("bob")), ["alice", "carol"]);
  assert.deepEqual(assigneeCandidates(authors, owned(null)), authors);
});

test("只有一位行作者的阶段没有候选", () => {
  assert.deepEqual(assigneeCandidates(["alice"], owned("alice")), []);
});

test("当前被指派的人一定在候选里:不在全集里要补上,已在的不重复", () => {
  const authors = ["alice", "carol"];
  assert.deepEqual(assigneeCandidates(authors, owned("alice", "bob")), ["bob", "carol"]);
  assert.deepEqual(assigneeCandidates(authors, owned("alice", "carol")), ["carol"]);
  // 后一轮重算之后行作者正好变成被指派的人。
  assert.deepEqual(assigneeCandidates(authors, owned("alice", "alice")), ["alice", "carol"]);
});

test("筛选键:有指派归被指派的人,没有归行作者,两样都没有是「未知」", () => {
  assert.equal(authorFilterKey(owned("alice", "bob")), "bob");
  assert.equal(authorFilterKey(owned("alice")), "alice");
  assert.equal(authorFilterKey(owned(null, "bob")), "bob");
  assert.equal(authorFilterKey(owned(null)), "未知");
});

test("筛选选项并上当前选中的那个,他名下最后一条被指派走之后仍列得出来", () => {
  const findings = [owned("alice", "bob"), owned("bob")];
  assert.deepEqual(authorFilterOptions(findings, null), ["bob"]);
  assert.deepEqual(authorFilterOptions(findings, "alice"), ["alice", "bob"]);
  assert.deepEqual(authorFilterOptions(findings, "bob"), ["bob"]);
});

test("就地改缓存只换那一条的指派,不改原对象", () => {
  const findings = [
    { id: 1, assignee: null },
    { id: 2, assignee: null },
  ] as StageSummaryFinding[];
  const summary = { findings, counts: { pending: 2, resolved: 0, fixed: 0 } };
  const assignee = { name: "bob", assignedBy: "admin", assignedAt: "2026-12-22T10:05:00" };

  const assigned = withAssignee(summary, 2, assignee);
  assert.deepEqual(assigned.findings.map((finding) => finding.assignee), [null, assignee]);
  assert.equal(assigned.findings[0], findings[0]);
  assert.equal(assigned.counts, summary.counts);
  assert.equal(findings[1]!.assignee, null);

  assert.equal(withAssignee(assigned, 2, null).findings[1]!.assignee, null);
});
