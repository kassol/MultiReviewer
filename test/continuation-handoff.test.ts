/**
 * 延续的交接在新评论发布确认后完成(ADR 0025,issue #252)。
 *
 * 顺序是发布 review 并读回评论标识 → resolve 旧评论 → 落库延续。三种失败各有归宿:
 * 发布明确失败不 resolve、不记延续,轮次记失败原因;发布成功而 resolve 失败仍记延续、
 * 带「交接未完成」并由下一轮重试;发布结果不确定按发布失败处理,禁止自动重发。
 *
 * 打在 `runReview` 入口上:内存 Forge 注入失败,真实 git 落在临时目录、库是一次性的 PostgreSQL 库,
 * 观察评论写入、持久化状态与重启选择结果。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { PublishError, PublishUncertainError } from "../src/forge/forge.ts";
import type { Reviewer } from "../src/review/finding.ts";
import { republishRun, type PendingPublish } from "../src/review/publish.ts";
import { runReview } from "../src/review/run.ts";
import { openStore } from "../src/review/store/index.ts";
import type { TraceEvent } from "../src/review/trace.ts";
import { testCleanups } from "./support/git-fixture.ts";
import { query, setup as setupRepo } from "./support/batch-run.ts";
import { scriptedReviewer, verdictReviewer } from "./support/memory-forge.ts";

const BASE = `export function add(a, b) {
  return a + b;
}

export function sub(a, b) {
  return a - b;
}

export function mul(a, b) {
  return a * b;
}
`;

const HEAD = BASE.replace("return a - b;", "return a - b - 1;");
/** 改的正是 Finding 指向的那一行,指纹必变。 */
const SAME_LINE_CHANGE = HEAD.replace("return a - b - 1;", "return a - b - 2;");

const EVENT = { owner: "acme", repo: "widgets", number: 7 };

const FINDING = {
  file: "src/calc.js",
  line: 6,
  severity: "P0" as const,
  category: "bug" as const,
  description: "sub 多减了 1",
};

const cleanups = testCleanups();

async function setup() {
  const { repo, cache, db, forge } = (await setupRepo(cleanups, {
    tree: { base: { "src/calc.js": BASE }, head: { "src/calc.js": HEAD } },
    changedFiles: [{ path: "src/calc.js", status: "modified" }],
  }));

  const deps = {
    forge: forge.forge,
    reviewers: [scriptedReviewer("model-a", [FINDING])],
    cacheDir: cache.dir,
    store: openStore(db.url),
  };

  return { repo, db, forge, deps };
}

/** 本轮判仍在,并在同一个文件的新位置报出一条:延续要的两个条件都由它给出。 */
function continuing(): Reviewer[] {
  return [
    verdictReviewer("model-a", "present", [{ ...FINDING, description: "减法仍然多减了 1" }]),
  ];
}


async function findingRows(databaseUrl: string): Promise<{
  disposition: string;
  continuedFrom: unknown;
  handoffPending: unknown;
}[]> {
  return (await query(
    databaseUrl,
    // 布尔列取成 0/1 再断言:断言说的是「标记在不在」,与列的存储类型无关。
    "SELECT disposition, continued_from, handoff_pending::int AS handoff_pending FROM finding ORDER BY id",
  )).map((row) => ({
    disposition: String(row["disposition"]),
    continuedFrom: row["continued_from"],
    handoffPending: row["handoff_pending"],
  }));
}

async function runRows(databaseUrl: string): Promise<{ failed: number; failure: unknown; finishedAt: unknown }[]> {
  return (await query(databaseUrl, "SELECT failed, failure, finished_at FROM review_run ORDER BY id")).map(
    (row) => ({
      failed: Number(row["failed"]),
      failure: row["failure"],
      finishedAt: row["finished_at"],
    }),
  );
}

async function traceKinds(databaseUrl: string, runId: number): Promise<TraceEvent[]> {
  const store = openStore(databaseUrl);
  return (await store.listTrace(runId)).filter((event) => event.scope === "run");
}

async function interruptedRunIds(databaseUrl: string): Promise<number[]> {
  const store = openStore(databaseUrl);
  return (await store.interruptedRuns()).map((run) => run.runId);
}

/**
 * 第一轮报出一条并把它当成 Forge 上未处置的既有评论,第二轮把那处代码改写掉(指纹
 * 必变),模型判仍在并在同一个文件报出新位置的那一条——延续在第二轮触发。
 */
async function firstRound(): Promise<Awaited<ReturnType<typeof setup>>> {
  const fixture = (await setup());
  await runReview(EVENT, fixture.deps);
  fixture.forge.existingComments.push(
    ...fixture.forge.publishedComments.map((comment) => ({ ...comment, resolved: false })),
  );
  fixture.forge.pullRequest.headSha = fixture.repo.pushToHead({
    "src/calc.js": SAME_LINE_CHANGE,
  });
  return fixture;
}

/** 发布失败的三档共用的断言:不 resolve、不记延续,轮次记原因而不算 Reviewer 失败。 */
async function assertPublishFailed(fixture: Awaited<ReturnType<typeof setup>>, reason: RegExp): Promise<void> {
  const { db, forge } = fixture;
  assert.deepEqual(forge.resolvedIds, [], "发布没成却把旧评论 resolve 了");
  // 旧行留在未处置,本轮那条照常落库,谁都没记延续。
  assert.deepEqual((await findingRows(db.url)), [
    { disposition: "unresolved", continuedFrom: null, handoffPending: null },
    { disposition: "unknown", continuedFrom: null, handoffPending: null },
  ]);
  const [, second] = (await runRows(db.url));
  assert.ok(second !== undefined);
  assert.equal(second.failed, 0, "发布失败不是 Reviewer 失败,failed 不该置位");
  assert.notEqual(second.finishedAt, null, "本轮的结果已落库,结束时间该有");
  assert.match(String(second.failure), reason);
  assert.match(String(second.failure), /发布 review 失败/);
  // 轨迹里只有失败,没有「已发布」与正常收尾;PR 上也不点 👍。
  const kinds = (await traceKinds(db.url, 2)).map((event) => event.kind);
  assert.ok(kinds.includes("run_failed"), `轨迹缺 run_failed:${kinds.join(",")}`);
  assert.ok(!kinds.includes("review_posted"), "发布失败却记了 review_posted");
  assert.ok(!kinds.includes("run_finished"), "发布失败却记了正常收尾");
  const failedEvent = (await traceKinds(db.url, 2)).find((event) => event.kind === "run_failed");
  assert.equal(
    (failedEvent?.payload as { reason?: string }).reason,
    String(second.failure),
    "轨迹上的原因与轮次上的该是同一句",
  );
  assert.ok(!forge.reactionLog.includes("add:+1"), "发布失败却点了 👍");
  assert.ok(forge.reactionLog.includes("remove:eyes"), "👀 该撤掉");
  // 轮次已有结束时间,启动续跑不会再选中它:这一轮不自动重发。
  assert.deepEqual(await interruptedRunIds(db.url), []);
}

test("发布明确失败:不 resolve 旧评论、不记延续,轮次记发布失败原因", async () => {
  const fixture = await firstRound();
  const { forge, deps } = fixture;
  forge.forge.createReview = async () => {
    throw new Error("Gitea POST /repos/acme/widgets/pulls/7/reviews failed: 422 行号越界");
  };

  await runReview(EVENT, { ...deps, reviewers: continuing() });

  await assertPublishFailed(fixture, /422 行号越界/);
  assert.equal(forge.createdReviews.length, 1, "review 未创建,记录里只该有第一轮那条");
});

test("review 已创建但读回评论失败:按发布失败处理,review id 随原因保存,不自动重发", async () => {
  const fixture = await firstRound();
  const { forge, deps } = fixture;
  const publish = forge.forge.createReview;
  forge.forge.createReview = async (ref, draft) => {
    // Gitea 两步调用的第二步失败:review 已经在 Forge 上了,评论标识却没读回来。
    await publish(ref, draft);
    throw new PublishUncertainError("Gitea review 99 已创建,读回评论失败: 500", "99");
  };

  await runReview(EVENT, { ...deps, reviewers: continuing() });

  await assertPublishFailed(fixture, /99/);
  assert.equal(forge.createdReviews.length, 2, "这一轮发过一次;读回失败不该再发一次");
});

test("无法判定 review 是否已创建:按发布失败处理,原因说明不确定,不自动重发", async () => {
  const fixture = await firstRound();
  const { forge, deps } = fixture;
  forge.forge.createReview = async () => {
    throw new PublishUncertainError("Gitea POST 未收到响应,无法判定 review 是否已创建");
  };

  await runReview(EVENT, { ...deps, reviewers: continuing() });

  await assertPublishFailed(fixture, /无法判定/);
  assert.equal(forge.createdReviews.length, 1);
});

test("发布成功而 resolve 旧评论失败:仍记延续并标「交接未完成」,旧评论留在 Forge 上", async () => {
  const fixture = await firstRound();
  const { db, forge, deps } = fixture;
  const old = forge.publishedComments[0]!;
  forge.forge.resolveComment = async () => {
    throw new Error("Gitea POST /pulls/comments/1/resolve failed: 502");
  };

  await runReview(EVENT, { ...deps, reviewers: continuing() });

  // 新评论发出去了,正文带「延续自」;延续照记,旧行带待办标记。
  const second = forge.createdReviews[1]!;
  assert.equal(second.comments.length, 1);
  assert.match(second.comments[0]!.body, /延续自/);
  assert.ok(second.comments[0]!.body.includes(old.htmlUrl));
  assert.deepEqual((await findingRows(db.url)), [
    { disposition: "continued", continuedFrom: null, handoffPending: 1 },
    { disposition: "unknown", continuedFrom: old.htmlUrl, handoffPending: null },
  ]);
  // 本轮是正常收尾:发布成了,resolve 没成只是交接的收尾动作没做完。
  const [, run] = (await runRows(db.url));
  assert.equal(run!.failure, null);
  const kinds = (await traceKinds(db.url, 2)).map((event) => event.kind);
  assert.ok(kinds.includes("review_posted"));
  assert.ok(kinds.includes("run_finished"));
  const continued = (await traceKinds(db.url, 2)).find((event) => event.kind === "finding_continued");
  assert.equal(
    (continued?.payload as { handoff?: string }).handoff,
    "pending",
    "轨迹不该声称交接完成",
  );

  // 面板:旧行不在阶段汇总里,承接它的那条标「交接未完成」;轮次投影上旧行自己带着
  // 标记,新行没有。
  const store = openStore(db.url);
  const summary = await store.stageSummary({ owner: EVENT.owner, repo: EVENT.repo, pullNumber: 7 });
  const [firstRun, secondRun] = (await store.listRuns({ limit: 2 })).sort((a, b) => a.id - b.id);
  assert.equal(summary.findings.length, 1);
  assert.equal(summary.findings[0]!.handoffPending, true);
  assert.equal(summary.findings[0]!.continuedFrom, old.htmlUrl);
  assert.deepEqual(firstRun!.findings.map((finding) => finding.handoffPending), [true]);
  assert.deepEqual(secondRun!.findings.map((finding) => finding.handoffPending), [false]);
});

test("交接未完成的旧评论由下一轮 Review Run 收尾时重试 resolve,成功即清掉标记", async () => {
  const fixture = await firstRound();
  const { db, forge, deps } = fixture;
  const old = forge.publishedComments[0]!;
  const resolve = forge.forge.resolveComment;
  forge.forge.resolveComment = async () => {
    throw new Error("Gitea POST /pulls/comments/1/resolve failed: 502");
  };
  await runReview(EVENT, { ...deps, reviewers: continuing() });
  assert.deepEqual(forge.resolvedIds, []);

  // Forge 恢复;第二轮的新评论也成了既有评论(旧评论仍未 resolve)。第三轮只复核。
  forge.forge.resolveComment = resolve;
  forge.existingComments.push(
    ...forge.publishedComments.slice(1).map((comment) => ({ ...comment, resolved: false })),
  );
  await runReview(EVENT, { ...deps, reviewers: [verdictReviewer("model-a", "present")] });

  assert.deepEqual(forge.resolvedIds, [old.id], "下一轮该把待关闭的旧评论 resolve 掉");
  const rows = (await findingRows(db.url));
  assert.equal(rows[0]!.disposition, "continued");
  assert.equal(rows[0]!.handoffPending, null, "交接完成后标记该清掉");
  const store = openStore(db.url);
  const summary = await store.stageSummary({ owner: EVENT.owner, repo: EVENT.repo, pullNumber: 7 });
  assert.equal(summary.findings[0]!.handoffPending, false);
});

test("回填读到交接未完成的旧评论已被 resolve:标记清掉,不再重试", async () => {
  const fixture = await firstRound();
  const { db, forge, deps } = fixture;
  const old = forge.publishedComments[0]!;
  forge.forge.resolveComment = async () => {
    throw new Error("Gitea POST /pulls/comments/1/resolve failed: 502");
  };
  await runReview(EVENT, { ...deps, reviewers: continuing() });

  // 人在 Forge 上把旧评论关了。第三轮读回它已 resolve;resolve 端点仍然坏着。
  forge.existingComments[0] = { ...old, resolved: true };
  forge.existingComments.push(
    ...forge.publishedComments.slice(1).map((comment) => ({ ...comment, resolved: false })),
  );
  await runReview(EVENT, { ...deps, reviewers: [verdictReviewer("model-a", "present")] });

  assert.deepEqual(forge.resolvedIds, [], "回填已经确认关闭,不该再去 resolve");
  const rows = (await findingRows(db.url));
  assert.equal(rows[0]!.disposition, "continued", "「已延续」的处置值不被回填覆盖");
  assert.equal(rows[0]!.handoffPending, null);
});

test("新评论标识没读回的那一条不算确认:不 resolve 旧评论、不记延续", async () => {
  const fixture = await firstRound();
  const { db, forge, deps } = fixture;
  const publish = forge.forge.createReview;
  forge.forge.createReview = async (ref, draft) => {
    // 平台读回的清单里没有这条评论:载体没确认,延续的交接不做。
    await publish(ref, draft);
    return [];
  };

  await runReview(EVENT, { ...deps, reviewers: continuing() });

  assert.deepEqual(forge.resolvedIds, []);
  assert.deepEqual((await findingRows(db.url)), [
    { disposition: "unresolved", continuedFrom: null, handoffPending: null },
    { disposition: "unknown", continuedFrom: null, handoffPending: null },
  ]);
  const [, run] = (await runRows(db.url));
  assert.equal(run!.failure, null);
});

test("正常发布:新评论确认后才 resolve 旧评论,延续不带待办标记", async () => {
  const fixture = await firstRound();
  const { db, forge, deps } = fixture;
  const old = forge.publishedComments[0]!;
  const order: string[] = [];
  const publish = forge.forge.createReview;
  const resolve = forge.forge.resolveComment;
  forge.forge.createReview = async (ref, draft) => {
    order.push("publish");
    return publish(ref, draft);
  };
  forge.forge.resolveComment = async (ref, id) => {
    order.push(`resolve:${id}`);
    return resolve(ref, id);
  };

  await runReview(EVENT, { ...deps, reviewers: continuing() });

  assert.deepEqual(order, ["publish", `resolve:${old.id}`]);
  assert.deepEqual((await findingRows(db.url)), [
    { disposition: "continued", continuedFrom: null, handoffPending: null },
    { disposition: "unknown", continuedFrom: old.htmlUrl, handoffPending: null },
  ]);
  const continued = (await traceKinds(db.url, 2)).find((event) => event.kind === "finding_continued");
  assert.equal((continued?.payload as { handoff?: string }).handoff, "complete");
});

/** 第二轮报出两条:一条承接旧评论,一条是新的。 */
function continuingWithAnother(): Reviewer[] {
  return [
    verdictReviewer("model-a", "present", [
      { ...FINDING, description: "减法仍然多减了 1" },
      { ...FINDING, line: 9, description: "乘法入口缺少类型校验" },
    ]),
  ];
}

/** 只发得出 `sends` 认的那几条,其余的留在没发出去的状态。 */
function publishOnly(
  fixture: Awaited<ReturnType<typeof setup>>,
  sends: (body: string) => boolean,
): () => void {
  const { forge } = fixture.forge;
  const publish = forge.createReview;
  forge.createReview = async (ref, draft) => {
    const comments = draft.comments.filter((comment) => sends(comment.body));
    const published = comments.length === 0 ? [] : await publish(ref, { ...draft, comments });
    throw new PublishError("Gitea 回 504", published);
  };
  return () => {
    forge.createReview = publish;
  };
}

async function secondRun(url: string) {
  const [run] = await query(
    url,
    "SELECT failure, pending_publish_json FROM review_run WHERE id = 2",
  );
  const pending = run!["pending_publish_json"];
  return {
    failure: run!["failure"] as string | null,
    pending:
      pending === null
        ? undefined
        : ((typeof pending === "string" ? JSON.parse(pending) : pending) as PendingPublish),
    rows: await query(
      url,
      `SELECT line, comment_id, disposition, disposed_by, disposition_note, continued_from
         FROM finding WHERE run_id = 2 ORDER BY line`,
    ),
  };
}

test("发出一部分:发出的可处置且已交接,草稿留着;补发只发缺的,不动人处置过的", async () => {
  const fixture = await firstRound();
  const { db, forge, deps } = fixture;
  const old = forge.publishedComments[0]!;
  const restore = publishOnly(fixture, (body) => body.includes("延续自"));

  await runReview(EVENT, { ...deps, reviewers: continuingWithAnother() });

  const broken = await secondRun(db.url);
  assert.match(broken.failure!, /已发出 1 \/ 共 2 条/);
  assert.equal(broken.pending?.comments.length, 2);
  assert.deepEqual(forge.resolvedIds, [old.id], "已发出那条的延续该交接");
  const [continued, fresh] = broken.rows;
  assert.notEqual(continued!["comment_id"], null);
  assert.equal(continued!["continued_from"], old.htmlUrl);
  assert.equal(fresh!["comment_id"], null);

  // 人先处置了发出去的那一条。
  await deps.store.recordDisposition({
    owner: EVENT.owner,
    repo: EVENT.repo,
    commentId: String(continued!["comment_id"]),
    disposition: "resolved",
    disposedBy: "alice",
    disposedAt: "2026-12-22T00:00:00.000Z",
    note: "已在别处修",
  });
  const disposed = (await secondRun(db.url)).rows[0];

  restore();
  const target = { forge: forge.forge, store: deps.store, ref: EVENT, runId: 2 };
  assert.equal(await republishRun(target, broken.pending!), undefined);

  const done = await secondRun(db.url);
  assert.equal(done.failure, null);
  assert.equal(done.pending, undefined);
  assert.deepEqual(done.rows[0], disposed, "人处置过的那条不该被补发改动");
  assert.equal(disposed!["disposed_by"], "alice");
  assert.notEqual(done.rows[1]!["comment_id"], null);
  assert.deepEqual(forge.resolvedIds, [old.id], "交接过的不再交接一次");
  const last = forge.createdReviews.at(-1)!;
  assert.equal(last.comments.length, 1);
  assert.equal(last.body, "", "概览正文已经发过");
});

test("没发出去的延续不交接;补发再失败仍可再补发,成了才交接", async () => {
  const fixture = await firstRound();
  const { db, forge, deps } = fixture;
  const old = forge.publishedComments[0]!;
  const restore = publishOnly(fixture, (body) => !body.includes("延续自"));

  await runReview(EVENT, { ...deps, reviewers: continuingWithAnother() });

  assert.deepEqual(forge.resolvedIds, []);
  assert.equal((await secondRun(db.url)).rows[0]!["continued_from"], null);

  const target = { forge: forge.forge, store: deps.store, ref: EVENT, runId: 2 };
  const { pending } = await secondRun(db.url);
  assert.match((await republishRun(target, pending!))!, /已发出 1 \/ 共 2 条/);
  const again = await secondRun(db.url);
  assert.deepEqual(again.pending, pending, "草稿该原样留着");
  assert.deepEqual(forge.resolvedIds, []);

  restore();
  assert.equal(await republishRun(target, again.pending!), undefined);
  const done = await secondRun(db.url);
  assert.equal(done.failure, null);
  assert.equal(done.rows[0]!["continued_from"], old.htmlUrl);
  assert.deepEqual(forge.resolvedIds, [old.id]);
  assert.equal((await findingRows(db.url))[0]!.disposition, "continued");
});

/** 带延续的一轮没发完,人在补发之前先处置了旧的那条。 */
async function disposedBeforeHandoff() {
  const fixture = await firstRound();
  const { db, forge, deps } = fixture;
  const old = forge.publishedComments[0]!;
  const restore = publishOnly(fixture, () => false);
  await runReview(EVENT, { ...deps, reviewers: continuingWithAnother() });
  await deps.store.recordDisposition({
    owner: EVENT.owner,
    repo: EVENT.repo,
    commentId: old.id,
    disposition: "resolved",
    disposedBy: "alice",
    disposedAt: "2026-12-22T00:00:00.000Z",
    note: "不用改",
  });
  restore();
  const { pending } = await secondRun(db.url);
  const target = { forge: forge.forge, store: deps.store, ref: EVENT, runId: 2 };
  const stage = async () =>
    (
      await deps.store.stageSummary({ owner: EVENT.owner, repo: EVENT.repo, pullNumber: 7 })
    ).findings.filter((finding) => finding.continuedFrom === old.htmlUrl || finding.commentId === old.id);
  return { fixture, old, pending: pending!, target, stage };
}

test("交接之前旧条已被人处置:新评论跟着 resolve,新行沿用那次处置", async () => {
  const { fixture, old, pending, target, stage } = await disposedBeforeHandoff();

  assert.equal(await republishRun(target, pending), undefined);

  const [current, ...others] = await stage();
  assert.deepEqual(others, [], "阶段汇总里该只剩承接的那一条");
  assert.equal(current!.continuedFrom, old.htmlUrl);
  assert.equal(current!.disposition, "resolved");
  assert.equal(current!.disposedBy, "alice");
  assert.equal(current!.disposedAt, "2026-12-22T00:00:00.000Z");
  assert.equal(current!.note, "不用改");
  assert.equal(current!.handoffPending, false);
  assert.deepEqual(fixture.forge.resolvedIds, [current!.commentId]);
  assert.equal((await findingRows(fixture.db.url))[0]!.disposition, "continued");
});

test("旧条已处置而新评论 resolve 失败:新行留在未处置,不带处置时刻", async () => {
  const { fixture, pending, target, stage } = await disposedBeforeHandoff();
  fixture.forge.forge.resolveComment = async () => {
    throw new Error("Gitea 回 502");
  };

  assert.equal(await republishRun(target, pending), undefined);

  const [current, ...others] = await stage();
  assert.deepEqual(others, []);
  assert.equal(current!.disposition, "unknown");
  assert.equal(current!.disposedBy, null);
  assert.equal(current!.disposedAt, null);
  assert.equal(current!.handoffPending, false, "旧评论早已关掉,没有待交接的");
});

test("交接已落库、评论标识没写就断了:再补发不重做交接", async () => {
  const { fixture, pending, target, stage } = await disposedBeforeHandoff();
  const { store } = target;
  const record = store.recordFindingComments;
  let calls = 0;
  const dying = Object.assign(Object.create(store), {
    recordFindingComments: async (...args: Parameters<typeof record>) => {
      calls += 1;
      if (calls === 2) throw new Error("库断了");
      return await record.apply(store, args);
    },
  }) as typeof store;
  assert.match((await republishRun({ ...target, store: dying }, pending))!, /库断了/);
  const { length } = fixture.forge.resolvedIds;

  // 内存 Forge 不对账,第二次会再发一条;要看的是交接没有重做、处置还在。
  assert.equal(await republishRun(target, pending), undefined);
  assert.equal(fixture.forge.resolvedIds.length, length);
  assert.equal((await stage())[0]!.disposedBy, "alice");
});
