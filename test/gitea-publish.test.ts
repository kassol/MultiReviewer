/**
 * Gitea 的分批发布与对账(ADR 0037,issue #468)。打在 `createReview` 上,对面是一个有状态的
 * 假 Gitea:要验的是中断之后 PR 上最终有什么,不是发了哪几个请求。
 */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { PublishError, PublishUncertainError, type Forge } from "../src/forge/forge.ts";
import { createGiteaForge } from "../src/forge/gitea.ts";
import { startFakeGiteaReviews, type FakeGiteaReviews } from "./support/fake-gitea-reviews.ts";

const REF = { owner: "acme", repo: "widget", number: 7 };
const BODY = "审查概览";

function draftOf(count: number) {
  return {
    body: BODY,
    commitSha: "h".repeat(40),
    comments: Array.from({ length: count }, (_, i) => ({
      path: "src/a.ts",
      line: i + 1,
      body: `第 ${i + 1} 条`,
    })),
  };
}

async function setup(t: TestContext): Promise<{ gitea: FakeGiteaReviews; forge: Forge; waits: number[] }> {
  const gitea = await startFakeGiteaReviews();
  t.after(gitea.close);
  const waits: number[] = [];
  const forge = createGiteaForge({
    baseUrl: gitea.url,
    token: "pat",
    sleep: async (ms) => void waits.push(ms),
  });
  return { gitea, forge, waits };
}

/** PR 上最终的样子:全部提交、每条恰好一份、概览正文只有一份。 */
function assertComplete(gitea: FakeGiteaReviews, count: number): void {
  assert.ok(gitea.reviews.every((review) => review.state === "COMMENT"), "还有草稿没提交");
  const lines = gitea.reviews.flatMap((review) => review.comments.map((c) => c.position));
  assert.deepEqual(
    lines.sort((a, b) => a - b),
    Array.from({ length: count }, (_, i) => i + 1),
  );
  assert.equal(gitea.reviews.filter((review) => review.body === BODY).length, 1);
}

async function failure(promise: Promise<unknown>): Promise<PublishError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  assert.ok(error instanceof PublishError, `该抛 PublishError,得到 ${String(error)}`);
  return error;
}

test("120 条分 3 批,正文只在第一批,评论标识全部带回", async (t) => {
  const { gitea, forge, waits } = await setup(t);
  const published = await forge.createReview(REF, draftOf(120));

  assert.deepEqual(
    gitea.posts.map(({ body, comments }) => ({ body, comments })),
    [
      { body: BODY, comments: 50 },
      { body: "", comments: 50 },
      { body: "", comments: 20 },
    ],
  );
  assert.equal(new Set(published.map((comment) => comment.id)).size, 120);
  assertComplete(gitea, 120);
  assert.deepEqual(waits, [], "一路成功不该等");
});

test("第 2 批 504 而一部分已写进草稿:只补缺的,没有重复", async (t) => {
  const { gitea, forge } = await setup(t);
  gitea.faults.push(undefined, { status: 504, writes: 30 });

  const published = await forge.createReview(REF, draftOf(120));

  assert.deepEqual(gitea.posts.map((post) => post.comments), [50, 50, 20, 20]);
  assert.equal(published.length, 120);
  assertComplete(gitea, 120);
});

test("504 时 Gitea 还在往下写:等评论数稳定才对账,不把正在写的当成缺的", async (t) => {
  const { gitea, forge, waits } = await setup(t);
  gitea.faults.push({ status: 504, writes: 10 });
  const draft = draftOf(50);
  let written = 10;
  gitea.onList = () => {
    const review = gitea.reviews[0];
    if (review === undefined || review.state !== "PENDING" || written >= 40) return;
    for (const comment of draft.comments.slice(written, written + 10)) {
      review.comments.push({
        id: 9000 + comment.line,
        path: comment.path,
        position: comment.line,
        body: comment.body,
      });
    }
    written += 10;
  };

  await forge.createReview(REF, draft);

  assert.deepEqual(gitea.posts.map((post) => post.comments), [50, 10]);
  assert.ok(waits.length >= 3, `只等了 ${waits.length} 次`);
  assertComplete(gitea, 50);
});

test("504 而整批已写完、草稿没提交:提交草稿,不重发评论", async (t) => {
  const { gitea, forge } = await setup(t);
  gitea.faults.push({ status: 504 }, undefined, { status: 504 });

  const published = await forge.createReview(REF, draftOf(100));

  assert.deepEqual(
    gitea.posts.map(({ path, comments }) => [path.split("/reviews")[1], comments]),
    [
      ["", 50],
      [`/${gitea.reviews[0]!.id}`, 0],
      ["", 50],
      [`/${gitea.reviews[1]!.id}`, 0],
    ],
  );
  assert.equal(published.length, 100);
  assertComplete(gitea, 100);
});

test("504 而 review 其实已提交:不重发", async (t) => {
  const { gitea, forge } = await setup(t);
  gitea.faults.push({ status: 504, submits: true });

  const published = await forge.createReview(REF, draftOf(20));

  assert.equal(gitea.posts.length, 1);
  assert.equal(published.length, 20);
  assertComplete(gitea, 20);
});

test("一条行级评论都没有的 review 504 而已提交:正文不发第二份", async (t) => {
  const { gitea, forge } = await setup(t);
  gitea.faults.push({ status: 504, submits: true });

  assert.deepEqual(await forge.createReview(REF, draftOf(0)), []);

  assert.equal(gitea.posts.length, 1);
  assertComplete(gitea, 0);
});

test("422 不重试,错误带上此前已成功的批", async (t) => {
  const { gitea, forge, waits } = await setup(t);
  gitea.faults.push(undefined, { status: 422 });

  const error = await failure(forge.createReview(REF, draftOf(120)));

  assert.ok(!(error instanceof PublishUncertainError));
  assert.match(error.message, /422/);
  assert.equal(gitea.posts.length, 2);
  assert.equal(error.published.length, 50);
  assert.deepEqual(waits, []);
});

test("持续 5xx 到次数上限:停手并带上已发出的;补发只发缺的", async (t) => {
  const { gitea, forge } = await setup(t);
  gitea.faults.push(
    undefined,
    { status: 502, writes: 10 },
    { status: 502, writes: 10 },
    { status: 502, writes: 10 },
  );

  const error = await failure(forge.createReview(REF, draftOf(120)));

  assert.ok(error instanceof PublishUncertainError);
  assert.equal(gitea.posts.length, 4, "第 2 批最多发 3 次");
  // 草稿里的那 30 条没有提交,不算发出。
  assert.equal(error.published.length, 50);

  const published = await forge.createReview(REF, draftOf(120), { resume: true });
  assert.equal(published.length, 120, "已发出的一并带回");
  assertComplete(gitea, 120);
});

test("第一批就没发成:补发把正文与草稿一起提交", async (t) => {
  const { gitea, forge } = await setup(t);
  gitea.faults.push({ status: 502, writes: 20 }, { status: 502, writes: 0 }, { status: 502, writes: 0 });
  const error = await failure(forge.createReview(REF, draftOf(60)));
  assert.equal(error.published.length, 0);

  await forge.createReview(REF, draftOf(60), { resume: true });
  assertComplete(gitea, 60);
});

test("对账读不回来:不重发", async (t) => {
  const { gitea, forge } = await setup(t);
  gitea.faults.push({ status: 504, writes: 5 });
  gitea.listStatus = 500;

  const error = await failure(forge.createReview(REF, draftOf(20)));

  assert.ok(error instanceof PublishUncertainError);
  assert.equal(gitea.posts.length, 1);
  // 补发开头那次对账读不回来同样一条都不发。
  await failure(forge.createReview(REF, draftOf(20), { resume: true }));
  assert.equal(gitea.posts.length, 1);
});
