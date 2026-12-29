/**
 * 评审记录列表的三个计数与阶段汇总对得上,且一页发几条查询不随行数走。
 *
 * 列表的计数在 SQL 里折叠,阶段汇总的在 JS 里折叠,同一份夹具逐阶段比对两边。夹具把会让
 * 两边分家的几种行都放进去:同一处两条不同评论、已延续、折叠、没有评论载体的行、已关闭
 * 阶段上没人处置过的、人改回未处置的,以及与 pull request 阶段撞号的容器 pull request。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import pg from "pg";

import { openStore, type FindingRecord, type Store } from "../src/review/store/index.ts";
import { makeTestDatabase, seedRun, withTestDb } from "./support/git-fixture.ts";

const OWNER = "acme";
const REPO = "widgets";
/** 容器 pull request 与普通 pull request 共用这个号:阶段归属只能看属不属于范围审查。 */
const SHARED_PULL = 7;

type Seeded = Pick<FindingRecord, "disposition"> & {
  /** 承载它的评论。不给即没有载体,来源类型记正文。 */
  comment?: string;
  fingerprint?: string;
};

function record(seeded: Seeded, index: number): FindingRecord {
  return {
    file: "src/a.ts",
    line: 5,
    title: "示例",
    severity: "P1",
    category: "bug",
    description: "示例",
    impact: "",
    suggestion: "",
    attributions: [
      {
        model: "model-a",
        severity: "P1",
        category: "bug",
        description: "示例",
        impact: "",
        suggestion: "",
      },
    ],
    groupIndex: index,
    disposition: seeded.disposition,
    placement: seeded.comment === undefined ? "body" : "inline",
    ...(seeded.fingerprint === undefined ? {} : { fingerprint: seeded.fingerprint }),
    ...(seeded.comment === undefined
      ? {}
      : { commentId: seeded.comment, commentHtmlUrl: `http://forge/${seeded.comment}` }),
  };
}

let minute = 0;
async function run(
  store: Store,
  stage: { pullNumber: number; rangeReviewId?: number },
  findings: readonly Seeded[],
): Promise<void> {
  minute += 1;
  await seedRun(
    store,
    {
      owner: OWNER,
      repo: REPO,
      headSha: `head-${minute}`,
      startedAt: new Date(Date.UTC(2026, 0, 1) + minute * 60_000).toISOString(),
      ...stage,
    },
    findings.map(record),
  );
}

async function startRange(store: Store, title: string): Promise<number> {
  return await store.createRangeReview({
    repoId: 1,
    owner: OWNER,
    repo: REPO,
    title,
    baseSha: "base",
    comparisonSha: title,
    createdBy: "seed",
    createdAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
  });
}

/** 播完返回每个阶段应有的计数,按阶段标识取。 */
async function seedStages(databaseUrl: string): Promise<Record<string, object>> {
  const store = openStore(databaseUrl);

  await run(store, { pullNumber: SHARED_PULL }, [
    // 同一处的两个不同问题:指纹相同、各挂各的评论,各算一条。
    { disposition: "resolved", comment: "spot-1", fingerprint: "spot" },
    { disposition: "unknown", comment: "spot-2", fingerprint: "spot" },
    { disposition: "unknown", comment: "moved", fingerprint: "old-place" },
    { disposition: "fixed", comment: "reopened", fingerprint: "reopened" },
    { disposition: "unresolved", comment: "later-fixed", fingerprint: "later-fixed" },
    { disposition: "unresolved", fingerprint: "body" },
    // 算不出指纹又没有评论的,各算各的一条。
    { disposition: "unknown" },
    { disposition: "unknown" },
  ]);
  await run(store, { pullNumber: SHARED_PULL }, [
    // 折叠回旧评论,本轮算出的指纹不同也仍是那一条。
    { disposition: "unknown", comment: "spot-2", fingerprint: "drifted" },
    // 最新一行是已延续:整条退出,更早那行未处置的不许顶上来。
    { disposition: "continued", comment: "moved", fingerprint: "old-place" },
    { disposition: "unknown", comment: "moved-to", fingerprint: "new-place" },
    // 自动处置之后人改回未处置。
    { disposition: "unresolved", comment: "reopened", fingerprint: "reopened" },
    { disposition: "fixed", comment: "later-fixed", fingerprint: "later-fixed" },
    { disposition: "resolved", fingerprint: "body" },
  ]);
  await withTestDb(databaseUrl, async (sql) => {
    await sql(
      `UPDATE finding SET continued_from = 'http://forge/moved' WHERE comment_id = 'moved-to'`,
    );
  });

  // 容器 pull request 与上面撞号,没有评论载体的那条指纹也一样:仍是两个阶段。
  const range = await startRange(store, "range");
  await run(store, { pullNumber: SHARED_PULL, rangeReviewId: range }, [
    { disposition: "fixed", fingerprint: "body" },
    { disposition: "unknown", comment: "range-1", fingerprint: "range-1" },
  ]);

  await run(store, { pullNumber: 8 }, [
    { disposition: "unknown", comment: "closed-1", fingerprint: "closed-1" },
    { disposition: "resolved", comment: "closed-2", fingerprint: "closed-2" },
  ]);
  await store.markPullRequestState(OWNER, REPO, 8, "closed");

  await run(store, { pullNumber: 9 }, []);
  const empty = await startRange(store, "empty");

  return {
    [`pr:${OWNER}/${REPO}/${SHARED_PULL}`]: { pending: 5, resolved: 2, fixed: 1 },
    [`range:${range}`]: { pending: 1, resolved: 0, fixed: 1 },
    [`pr:${OWNER}/${REPO}/8`]: { pending: 1, resolved: 1, fixed: 0 },
    [`pr:${OWNER}/${REPO}/9`]: { pending: 0, resolved: 0, fixed: 0 },
    [`range:${empty}`]: { pending: 0, resolved: 0, fixed: 0 },
  };
}

/** 跑一段读取期间真正发给 PostgreSQL 几条查询。 */
async function queryCount(body: () => Promise<unknown>): Promise<number> {
  let sent = 0;
  const original = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
    sent += 1;
    return Reflect.apply(original, this, args);
  } as typeof original;
  try {
    await body();
  } finally {
    pg.Client.prototype.query = original;
  }
  return sent;
}

test("阶段列表的三个计数逐阶段等于阶段汇总的,历史注入与历史 Finding 查询折叠出同一批", async () => {
  const db = await makeTestDatabase();
  try {
    const expected = await seedStages(db.url);
    const store = openStore(db.url);
    const stages = await store.listStages({ offset: 0, limit: 30 });
    assert.deepEqual(
      Object.fromEntries(stages.map((stage) => [stage.stageId, stage.counts])),
      expected,
    );

    // 「只看待处置」与行上那个数同一口径。
    const pending = await store.listStages({ offset: 0, limit: 30, pending: true });
    assert.deepEqual(
      pending.map((stage) => stage.stageId),
      stages.filter((stage) => stage.counts.pending > 0).map((stage) => stage.stageId),
    );

    const listed: number[] = [];
    for (const stage of stages) {
      const scope =
        stage.rangeReviewId === null
          ? { owner: stage.owner, repo: stage.repo, pullNumber: stage.pullNumber! }
          : { rangeReviewId: stage.rangeReviewId };
      const summary = await store.stageSummary(scope);
      assert.deepEqual(stage.counts, summary.counts, stage.stageId);
      assert.deepEqual(
        (await store.stageHistory(scope)).map((entry) => entry.id),
        summary.findings.map((entry) => entry.id).sort((a, b) => a - b),
        stage.stageId,
      );
      listed.push(...summary.findings.map((entry) => entry.id));
    }

    // 按仓库查时没有评论载体的那条跨阶段折成一条,取最新一行:范围审查里那条已修复。
    const repoFindings = async (disposition?: "resolved") =>
      await store.listRepoFindings(
        { owner: OWNER, repo: REPO, ...(disposition === undefined ? {} : { disposition }) },
        50,
      );
    assert.equal((await repoFindings()).length, listed.length - 1);
    // 先折叠再筛:正文那条更早的「人工已处置」不许因为按处置筛就顶上来。
    assert.equal((await repoFindings("resolved")).length, 2);
  } finally {
    await db.cleanup();
  }
});

test("阶段列表一页发几条查询不随行数走", async () => {
  const db = await makeTestDatabase();
  try {
    const stageCount = Object.keys(await seedStages(db.url)).length;
    const store = openStore(db.url);
    // 有一行跑完的与整页五行:两页都要算警示与计数,差别只在行数。
    const one = await queryCount(async () => {
      assert.equal((await store.listStages({ offset: 0, limit: 1 })).length, 1);
    });
    const all = await queryCount(async () => {
      assert.equal((await store.listStages({ offset: 0, limit: 30 })).length, stageCount);
    });
    assert.ok(one > 0, "一条查询都没截到");
    assert.equal(all, one);
  } finally {
    await db.cleanup();
  }
});
