/**
 * 重跑的只复核准入从本地副本算变更文件(issue #250 的口径),不再翻 Forge 的变更文件。
 *
 * 起因是线上一个改了 1961 个文件的范围审查:Gitea 的 `/pulls/1/files` 每页五十条、约 3.3
 * 秒一页,四十一页一百三十八秒,而这道闸排在 202 之前,反代六十秒就超时。本地副本上算同一
 * 段 diff 只要几秒。
 *
 * 打在面板 API 的真实 HTTP 缝上(先例 `panel-range-review-rerun`):两种入参各验一次
 * 「`listChangedFiles` 一次都没被调」,再验判据本身没变——没有可复核历史时 409、文案不变;
 * 历史落在删除 / 改名 / 回退的文件上时先自动处置再 409。后三档只有在 PR 那一条入参上才是
 * 真实局面:范围审查重跑比的是同一段 base..比较项,首轮报得出来的文件不会在同一段里消失。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { openStore } from "../src/review/store/index.ts";
import {
  GITEA_REPO,
  HARNESS_PR,
  startRangeReview as startRangeReviewRow,
  startReadyPanelHarness,
  type PanelHarness,
} from "./support/panel-harness.ts";
import { confirmEmptyRuleSet, type FileTree } from "./support/git-fixture.ts";
import { scriptedReviewer } from "./support/memory-forge.ts";

/** 报一条 Finding 的 Reviewer:只复核那一轮要有未处置历史才开得起来。 */
const reportingReviewers: NonNullable<
  NonNullable<Parameters<typeof startReadyPanelHarness>[0]>["buildReviewers"]
> = (plans) =>
  plans.map((plan) =>
    scriptedReviewer(plan.spec.model, [
      { file: "src/answer.ts", line: 1, severity: "P1", category: "bug", description: "这里会越界" },
    ]),
  );

type RangeReview = { id: number; comparisonSha: string; containerPullNumber: number | null };

/**
 * 一个把 `listChangedFiles` 记下来的 harness。首轮完整审查与后台那一轮都不再调它
 * (编排层读 Review Range 也改从本地副本算),计数归零只是为了只断言重跑这一段。
 */
async function countingHarness(
  options: Parameters<typeof startReadyPanelHarness>[0] = {},
): Promise<PanelHarness & { changedFileReads: () => number; resetChangedFileReads: () => void }> {
  let reads = 0;
  const harness = await startReadyPanelHarness({
    ...options,
    registerRepo: true,
    wrapForge: (forge) => ({
      ...forge,
      listChangedFiles: async (ref) => {
        reads += 1;
        return forge.listChangedFiles(ref);
      },
    }),
  });
  // 门禁分代(issue #206):这几条用例要的是审查行为,仓库放到「知识集已确认」那一侧。
  await confirmEmptyRuleSet(harness.db.url, GITEA_REPO.id);
  return Object.assign(harness, {
    changedFileReads: () => reads,
    resetChangedFileReads: () => {
      reads = 0;
    },
  });
}

async function startRangeReview(h: PanelHarness): Promise<RangeReview> {
  return await startRangeReviewRow<RangeReview>(h);
}

test("范围审查重跑:准入与后台那一轮都不翻 Forge 的变更文件", async () => {
  const h = await countingHarness({ buildReviewers: reportingReviewers });
  const rangeReview = await startRangeReview(h);
  h.resetChangedFileReads();

  const response = await h.api("POST", "/rerun", { rangeReviewId: rangeReview.id });
  assert.equal(response.status, 202);
  await h.settledAtLeast(2);
  // 一次都不读:准入闸与后台那一轮读 Review Range 都从本地副本算。撤掉修法时这里是 2
  // ——准入闸先翻一遍、后台那一轮再翻一遍。
  assert.equal(h.changedFileReads(), 0);
});

test("范围审查重跑:没有未处置历史时照旧 409,文案不变,也不翻 Forge 的变更文件", async () => {
  const h = await countingHarness();
  const rangeReview = await startRangeReview(h);
  h.resetChangedFileReads();

  const denied = await h.api("POST", "/rerun", { rangeReviewId: rangeReview.id });
  assert.equal(denied.status, 409);
  assert.match(
    ((await denied.json()) as { error: string }).error,
    /这个阶段没有未处置的历史 Finding,只复核跑不出任何结果/,
  );
  assert.equal(h.changedFileReads(), 0);
  assert.equal(h.settled.length, 1);
});

test("PR 重跑:准入与后台那一轮都不翻 Forge 的变更文件", async () => {
  const h = await countingHarness({ buildReviewers: reportingReviewers });
  assert.equal((await h.deliverViaHook(h.repo.headSha)).status, 200);
  await h.settledAtLeast(1);
  h.resetChangedFileReads();

  const response = await h.api("POST", "/rerun", {
    owner: HARNESS_PR.owner,
    repo: HARNESS_PR.repo,
    pullNumber: HARNESS_PR.number,
  });
  assert.equal(response.status, 202);
  await h.settledAtLeast(2);
  // 一次都不读:准入闸与后台那一轮都一样(撤掉修法时是 2)。
  assert.equal(h.changedFileReads(), 0);
});

test("PR 重跑:没有未处置历史时照旧 409,文案不变,也不翻 Forge 的变更文件", async () => {
  const h = await countingHarness();
  assert.equal((await h.deliverViaHook(h.repo.headSha)).status, 200);
  await h.settledAtLeast(1);
  h.resetChangedFileReads();

  const denied = await h.api("POST", "/rerun", {
    owner: HARNESS_PR.owner,
    repo: HARNESS_PR.repo,
    pullNumber: HARNESS_PR.number,
  });
  assert.equal(denied.status, 409);
  assert.match(
    ((await denied.json()) as { error: string }).error,
    /这个阶段没有未处置的历史 Finding,只复核跑不出任何结果/,
  );
  assert.equal(h.changedFileReads(), 0);
  assert.equal(h.settled.length, 1);
});

/** 首轮报出 src/answer.ts 上那条之后,让 PR 的 head 前进到 `tree`,返回新的 head sha。 */
function pushToPullRequest(h: PanelHarness, tree: FileTree): string {
  const sha = h.repo.pushToHead(tree);
  // 内存 Forge 的 pull request 是可变的那一份(下一个 commit 之后读回来的就是它)。
  h.memory.pullRequest.headSha = sha;
  return sha;
}

test("PR 重跑:承载历史的文件被后面的提交删掉,先自动处置再 409(issue #251、#276)", async () => {
  const h = await countingHarness({ buildReviewers: reportingReviewers });
  assert.equal((await h.deliverViaHook(h.repo.headSha)).status, 200);
  await h.settledAtLeast(1);
  const carried = h.memory.publishedComments.find((comment) => comment.path === "src/answer.ts")!;
  pushToPullRequest(h, { "src/answer.ts": null, "src/other.ts": "export const other = 3;\n" });
  h.resetChangedFileReads();

  const denied = await h.api("POST", "/rerun", {
    owner: HARNESS_PR.owner,
    repo: HARNESS_PR.repo,
    pullNumber: HARNESS_PR.number,
  });
  assert.equal(denied.status, 409);
  assert.match(
    ((await denied.json()) as { error: string }).error,
    /^已自动处置 1 条回退或删除文件上的历史,/,
  );
  assert.equal(h.changedFileReads(), 0);
  assert.deepEqual(h.memory.resolvedIds, [carried.id]);
  const store = openStore(h.db.url);
  const history = await store.stageHistory({
    owner: HARNESS_PR.owner,
    repo: HARNESS_PR.repo,
    pullNumber: HARNESS_PR.number,
  });
  assert.deepEqual(
    history.map(({ file, disposition, note }) => ({ file, disposition, note: note ?? null })),
    [{ file: "src/answer.ts", disposition: "fixed", note: "文件已删除,自动处置" }],
  );
  assert.equal(h.settled.length, 1);
});

test("PR 重跑:承载历史的文件被改名,旧路径按删除算,先自动处置再 409(issue #251、#276)", async () => {
  const h = await countingHarness({ buildReviewers: reportingReviewers });
  assert.equal((await h.deliverViaHook(h.repo.headSha)).status, 200);
  await h.settledAtLeast(1);
  // 改名在本地 diff 里就是一删一增(`--no-renames`),旧路径按删除计。
  pushToPullRequest(h, {
    "src/answer.ts": null,
    "src/renamed.ts": "export const answer = 2;\n",
    "src/other.ts": "export const other = 3;\n",
  });
  h.resetChangedFileReads();

  const denied = await h.api("POST", "/rerun", {
    owner: HARNESS_PR.owner,
    repo: HARNESS_PR.repo,
    pullNumber: HARNESS_PR.number,
  });
  assert.equal(denied.status, 409);
  assert.match(
    ((await denied.json()) as { error: string }).error,
    /^已自动处置 1 条回退或删除文件上的历史,/,
  );
  assert.equal(h.changedFileReads(), 0);
  assert.equal(h.settled.length, 1);
});

test("PR 重跑:承载历史的文件被改回 base 的样子,按回退处置再 409(issue #276)", async () => {
  const h = await countingHarness({ buildReviewers: reportingReviewers });
  assert.equal((await h.deliverViaHook(h.repo.headSha)).status, 200);
  await h.settledAtLeast(1);
  const carried = h.memory.publishedComments.find((comment) => comment.path === "src/answer.ts")!;
  // 那个文件回到 base 的内容,于是它根本不进这一轮的 diff;另一个文件照旧改着。
  pushToPullRequest(h, {
    "src/answer.ts": "export const answer = 1;\n",
    "src/other.ts": "export const other = 3;\n",
  });
  h.resetChangedFileReads();

  const denied = await h.api("POST", "/rerun", {
    owner: HARNESS_PR.owner,
    repo: HARNESS_PR.repo,
    pullNumber: HARNESS_PR.number,
  });
  assert.equal(denied.status, 409);
  assert.match(
    ((await denied.json()) as { error: string }).error,
    /^已自动处置 1 条回退或删除文件上的历史,/,
  );
  assert.equal(h.changedFileReads(), 0);
  assert.deepEqual(h.memory.resolvedIds, [carried.id]);
  const store = openStore(h.db.url);
  const history = await store.stageHistory({
    owner: HARNESS_PR.owner,
    repo: HARNESS_PR.repo,
    pullNumber: HARNESS_PR.number,
  });
  assert.deepEqual(
    history.map(({ file, disposition, note }) => ({ file, disposition, note: note ?? null })),
    [{ file: "src/answer.ts", disposition: "fixed", note: "文件已回退,自动处置" }],
  );
  assert.equal(h.settled.length, 1);
});
