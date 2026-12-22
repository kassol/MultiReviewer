/**
 * 指派(CONTEXT.md 指派,issue #469)。
 *
 * 打在面板 API 的真实 HTTP 缝上:轮次由 Store 自己的写入口播种,指派经端点写,结果由
 * 阶段汇总读回。跨轮次继承跟着评论 id 与延续走,这两样都由播种的行给定。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import pg from "pg";

import type { RecordedLineAuthor } from "../src/contracts/finding.ts";
import type { StageSummary, StageSummaryFinding } from "../src/contracts/stage-summary.ts";
import { openStore, type FindingRecord } from "../src/review/store/index.ts";
import { query } from "./support/batch-run.ts";
import { seedRun } from "./support/git-fixture.ts";
import {
  GITEA_REPO,
  HARNESS_PR,
  PANEL_ADMIN_USERNAME,
  scopedUser,
  seedRepo,
  startPanelHarness,
  type PanelHarness,
} from "./support/panel-harness.ts";

const PASSWORD = "finding-assignee-test-password";
const AT = "2026-12-01T00:00:00.000Z";
const PULL = { owner: HARNESS_PR.owner, repo: HARNESS_PR.repo, pullNumber: HARNESS_PR.number };

function author(name: string): RecordedLineAuthor {
  return { sha: "a".repeat(40), name, email: "dev@example.test", authoredAt: AT, adjacent: false };
}

type Seed = { key: string; commentId?: string; author?: string; fingerprint?: string };

function record(seed: Seed, groupIndex: number): FindingRecord {
  const said = {
    severity: "P1" as const,
    category: "bug" as const,
    description: seed.key,
    impact: "",
    suggestion: "",
  };
  return {
    ...said,
    file: "src/a.ts",
    line: groupIndex + 1,
    title: seed.key,
    attributions: [{ model: "model-a", ...said }],
    fingerprint: seed.fingerprint ?? `fp-${seed.key}`,
    groupIndex,
    disposition: "unknown",
    placement: seed.commentId === undefined ? "body" : "inline",
    ...(seed.commentId === undefined
      ? {}
      : {
          commentId: seed.commentId,
          commentHtmlUrl: `https://gitea.example.test/comments/${seed.commentId}`,
        }),
    ...(seed.author === undefined ? {} : { lineAuthor: author(seed.author) }),
  };
}

let headCounter = 0;
async function round(h: PanelHarness, seeds: readonly Seed[]): Promise<number> {
  headCounter += 1;
  return await seedRun(
    openStore(h.db.url),
    { ...PULL, headSha: `sha-${headCounter}`, startedAt: AT },
    seeds.map(record),
  );
}

/** 两位行作者各一条,都有行级评论。 */
const TWO: readonly Seed[] = [
  { key: "one", commentId: "c1", author: "张三" },
  { key: "two", commentId: "c2", author: "李四" },
];

async function harness(seeds: readonly Seed[] = TWO): Promise<PanelHarness> {
  const h = await startPanelHarness();
  await seedRepo(h, GITEA_REPO.id, GITEA_REPO.owner, GITEA_REPO.repo);
  await round(h, seeds);
  return h;
}

async function current(h: PanelHarness, key: string): Promise<StageSummaryFinding> {
  const response = await h.api(
    "GET",
    `/stage-summary?owner=${PULL.owner}&repo=${PULL.repo}&pullNumber=${PULL.pullNumber}`,
  );
  assert.equal(response.status, 200);
  const found = ((await response.json()) as StageSummary).findings.filter(
    (entry) => entry.description === key,
  );
  assert.equal(found.length, 1, `阶段汇总里 ${key} 该恰好一条`);
  return found[0]!;
}

async function assign(h: PanelHarness, id: number, assignee: string | null): Promise<void> {
  const response = await h.api("PUT", `/findings/${id}/assignee`, { assignee });
  assert.equal(response.status, 200, await response.clone().text());
}

test("指派落库:响应与阶段汇总同一份,行作者不变,不写 Forge", async () => {
  const h = await harness();
  const one = await current(h, "one");
  assert.equal(one.assignee, null);

  const response = await h.api("PUT", `/findings/${one.id}/assignee`, { assignee: "李四" });
  assert.equal(response.status, 200);
  const body = (await response.json()) as { finding: { id: number; assignee: unknown } };

  const after = await current(h, "one");
  assert.equal(after.assignee!.name, "李四");
  assert.equal(after.assignee!.assignedBy, PANEL_ADMIN_USERNAME);
  assert.ok(Number.isFinite(Date.parse(after.assignee!.assignedAt)));
  assert.deepEqual(body, { finding: { id: one.id, assignee: after.assignee } });
  assert.deepEqual(after.lineAuthor, one.lineAuthor);
  assert.equal(after.disposition, "unknown");
  assert.equal((await current(h, "two")).assignee, null);
  assert.deepEqual(h.memory.resolvedIds, []);
});

test("改派覆盖旧值,null 取消,指派给行作者自己等于取消", async () => {
  const h = await harness([...TWO, { key: "three", commentId: "c3", author: "王五" }]);
  const { id } = await current(h, "one");

  await assign(h, id, "李四");
  await assign(h, id, "王五");
  assert.equal((await current(h, "one")).assignee!.name, "王五");

  await assign(h, id, null);
  assert.equal((await current(h, "one")).assignee, null);

  await assign(h, id, "李四");
  await assign(h, id, "张三");
  assert.equal((await current(h, "one")).assignee, null);
  assert.deepEqual(
    await query(h.db.url, `SELECT assignee, assigned_by, assigned_at FROM finding WHERE id = ${id}`),
    [{ assignee: null, assigned_by: null, assigned_at: null }],
  );
});

test("名字不在本阶段行作者里、形状不对:400,原指派不动", async () => {
  const h = await harness();
  // 别的审查阶段的行作者不算本阶段出现过。
  await seedRun(
    openStore(h.db.url),
    { ...PULL, pullNumber: 99, headSha: "other-stage", startedAt: AT },
    [record({ key: "elsewhere", commentId: "c9", author: "外人" }, 0)],
  );
  const { id } = await current(h, "one");
  await assign(h, id, "李四");
  for (const body of [
    { assignee: "外人" },
    { assignee: "" },
    { assignee: "  " },
    { assignee: 7 },
    {},
    [],
    null,
  ]) {
    const response = await h.api("PUT", `/findings/${id}/assignee`, body);
    assert.equal(response.status, 400, JSON.stringify(body));
  }
  assert.equal((await current(h, "one")).assignee!.name, "李四");
});

test("没有 finding:assign 即 403,有处置权也一样;没分到仓库与不存在 404", async () => {
  const h = await harness();
  const { id } = await current(h, "one");
  const put = async (cookie: string, findingId: number): Promise<number> =>
    (
      await fetch(`${h.serverUrl}/api/findings/${findingId}/assignee`, {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ assignee: "李四" }),
      })
    ).status;
  await seedRepo(h, 4243, "acme", "gadgets");

  const disposer = await scopedUser(h, "disposer", PASSWORD, AT, [GITEA_REPO.id], [
    "finding:dispose",
    "finding:dispose-batch",
  ]);
  assert.equal(await put(disposer, id), 403);
  const outsider = await scopedUser(h, "outsider", PASSWORD, AT, [4243], ["finding:assign"]);
  assert.equal(await put(outsider, id), 404);
  assert.equal((await current(h, "one")).assignee, null);

  const assigner = await scopedUser(h, "assigner", PASSWORD, AT, [GITEA_REPO.id], ["finding:assign"]);
  assert.equal(await put(assigner, id), 200);
  assert.equal((await current(h, "one")).assignee!.assignedBy, "assigner");
  assert.equal((await h.api("PUT", "/findings/999999/assignee", { assignee: null })).status, 404);
});

test("没有行级评论的 Finding 也能指派", async () => {
  const h = await harness([{ key: "body", author: "张三" }, TWO[1]!]);
  const body = await current(h, "body");
  assert.equal(body.commentId, null);
  await assign(h, body.id, "李四");
  assert.equal((await current(h, "body")).assignee!.name, "李四");
});

test("折叠到同一条评论的新行带着指派,没处置过也继承;旧行再指派 409", async () => {
  const h = await harness();
  const first = await current(h, "one");
  await assign(h, first.id, "李四");

  await round(h, TWO);
  const second = await current(h, "one");
  assert.notEqual(second.id, first.id);
  assert.equal(second.disposedAt, null);
  assert.equal(second.assignee!.name, "李四");
  assert.equal(second.assignee!.assignedBy, PANEL_ADMIN_USERNAME);
  assert.equal((await current(h, "two")).assignee, null);

  assert.equal(
    (await h.api("PUT", `/findings/${first.id}/assignee`, { assignee: null })).status,
    409,
  );
  assert.equal((await current(h, "one")).assignee!.name, "李四");
});

test("上一轮已取消的,新一轮不复活更早的指派", async () => {
  const h = await harness();
  await assign(h, (await current(h, "one")).id, "李四");
  await round(h, TWO);
  await assign(h, (await current(h, "one")).id, null);
  await round(h, TWO);
  assert.equal((await current(h, "one")).assignee, null);
});

test("轮次在跑时指派旧行,收尾后的新行带着它", async () => {
  const h = await harness();
  const store = openStore(h.db.url);
  const runId = await store.startRun({
    ...PULL,
    headSha: "in-flight",
    startedAt: AT,
    changedFiles: 1,
    changedLines: 1,
    batchCount: 1,
    reviewerPins: [],
  });
  const old = await current(h, "one");
  await assign(h, old.id, "李四");
  await store.finishRun(runId, {
    finishedAt: AT,
    durationMs: 1,
    failed: false,
    outcomes: [],
    findings: TWO.map(record),
    verdicts: [],
  });
  const after = await current(h, "one");
  assert.notEqual(after.id, old.id);
  assert.equal(after.assignee!.name, "李四");
});

test("与收尾并发的指派不落空:写成的一定在新行上,没写成的是 409", async () => {
  const h = await harness();
  const store = openStore(h.db.url);
  for (let turn = 0; turn < 8; turn += 1) {
    const old = await current(h, "one");
    const name = old.assignee === null ? "李四" : null;
    const [response] = await Promise.all([
      h.api("PUT", `/findings/${old.id}/assignee`, { assignee: name }),
      seedRun(store, { ...PULL, headSha: `race-${turn}`, startedAt: AT }, TWO.map(record)),
    ]);
    const after = await current(h, "one");
    assert.notEqual(after.id, old.id);
    if (response.status === 200) assert.equal(after.assignee?.name ?? null, name);
    else {
      assert.equal(response.status, 409);
      assert.deepEqual(after.assignee, old.assignee);
    }
  }
});

test("指派还没提交时新一轮开跑并收尾:收尾等指派提交,新行带着它", async () => {
  const h = await harness();
  const old = await current(h, "one");
  // 拿一条连接停在指派的半路:阶段已有的各轮锁着,新值写了还没提交。
  const assigning = new pg.Client({ connectionString: h.db.url });
  await assigning.connect();
  try {
    await assigning.query("BEGIN");
    await assigning.query("SELECT id FROM review_run ORDER BY id FOR NO KEY UPDATE");
    await assigning.query(
      "UPDATE finding SET assignee = '李四', assigned_by = 'panel-admin', assigned_at = $2 WHERE id = $1",
      [old.id, AT],
    );
    let finished = false;
    const next = round(h, TWO).then(() => {
      finished = true;
    });
    // 收尾要么在等锁,要么(没有错开时)已经跑完,两种都到了才放指派提交。
    for (let tries = 0; !finished && tries < 200; tries += 1) {
      const [waiting] = await query(
        h.db.url,
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
      );
      if (waiting!["n"] === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await assigning.query("COMMIT");
    await next;
  } finally {
    await assigning.end();
  }
  const after = await current(h, "one");
  assert.notEqual(after.id, old.id);
  assert.equal(after.assignee?.name, "李四");
});

test("延续到新位置带着指派;新行上已有的指派不被旧行盖掉", async () => {
  const h = await harness([...TWO, { key: "three", commentId: "c3", author: "王五" }]);
  const store = openStore(h.db.url);
  const one = await current(h, "one");
  const two = await current(h, "two");
  await assign(h, one.id, "李四");
  await assign(h, two.id, "张三");

  const runId = await round(h, [
    { key: "one-moved", commentId: "c4", author: "张三" },
    { key: "two-moved", commentId: "c5", author: "李四" },
  ]);
  // 发布没成、等补发的那段时间里,新行已经看得见,人可以先指派它。
  await assign(h, (await current(h, "two-moved")).id, "王五");
  for (const [groupIndex, id] of [one.id, two.id].entries()) {
    const [candidate] = await store.continuationCandidates([id]);
    await store.recordContinuation({
      ...PULL,
      runId,
      groupIndex,
      candidate: candidate!,
      handoffPending: false,
    });
  }

  const moved = await current(h, "one-moved");
  assert.equal(moved.continuedFrom, one.commentHtmlUrl);
  assert.equal(moved.assignee!.name, "李四");
  assert.equal((await current(h, "two-moved")).assignee!.name, "王五");
  // 被承接的旧行不再是当前行。
  assert.equal(
    (await h.api("PUT", `/findings/${one.id}/assignee`, { assignee: null })).status,
    409,
  );
});

test("同一处两条不同 Identity 的指派互不影响", async () => {
  const twins: readonly Seed[] = [
    { key: "left", commentId: "c1", author: "张三", fingerprint: "same" },
    { key: "right", commentId: "c2", author: "张三", fingerprint: "same" },
    { key: "other", commentId: "c3", author: "李四" },
  ];
  const h = await harness(twins);
  await assign(h, (await current(h, "left")).id, "李四");
  assert.equal((await current(h, "right")).assignee, null);
  await round(h, twins);
  assert.equal((await current(h, "left")).assignee!.name, "李四");
  assert.equal((await current(h, "right")).assignee, null);
});

/** 一个范围审查阶段。容器 PR 的号与 `PULL` 不同,与线上一致。 */
const CONTAINER = { ...PULL, pullNumber: 900 };

async function startRange(h: PanelHarness): Promise<number> {
  return await openStore(h.db.url).createRangeReview({
    repoId: GITEA_REPO.id,
    owner: PULL.owner,
    repo: PULL.repo,
    title: "指派夹具",
    baseSha: "base-sha",
    comparisonSha: "range-1",
    createdBy: PANEL_ADMIN_USERNAME,
    createdAt: AT,
  });
}

async function rangeRound(
  h: PanelHarness,
  rangeReviewId: number,
  headSha: string,
  seeds: readonly Seed[],
): Promise<number> {
  return await seedRun(
    openStore(h.db.url),
    { ...CONTAINER, headSha, startedAt: AT, rangeReviewId },
    seeds.map(record),
  );
}

async function rangeCurrent(
  h: PanelHarness,
  rangeReviewId: number,
  key: string,
): Promise<StageSummaryFinding> {
  const response = await h.api("GET", `/stage-summary?rangeReviewId=${rangeReviewId}`);
  assert.equal(response.status, 200);
  const found = ((await response.json()) as StageSummary).findings.filter(
    (entry) => entry.description === key,
  );
  assert.equal(found.length, 1, `范围审查汇总里 ${key} 该恰好一条`);
  return found[0]!;
}

const RANGE: readonly Seed[] = [
  { key: "r-one", commentId: "r1", author: "赵六" },
  { key: "r-two", commentId: "r2", author: "钱七" },
];

test("范围审查阶段:指派读得到,候选只认这个范围审查各轮的行作者", async () => {
  const h = await harness();
  const range = await startRange(h);
  await rangeRound(h, range, "range-1", RANGE);
  const other = await startRange(h);
  await rangeRound(h, other, "other-1", [{ key: "o-one", commentId: "o1", author: "孙八" }]);
  const { id } = await rangeCurrent(h, range, "r-one");

  await assign(h, id, "钱七");
  // 张三在同仓库的 PR 阶段,孙八在另一个范围审查。
  for (const assignee of ["张三", "孙八"]) {
    assert.equal((await h.api("PUT", `/findings/${id}/assignee`, { assignee })).status, 400);
  }
  const after = await rangeCurrent(h, range, "r-one");
  assert.equal(after.assignee!.name, "钱七");
  assert.equal(after.assignee!.assignedBy, PANEL_ADMIN_USERNAME);
  assert.equal(after.lineAuthor!.name, "赵六");

  // 后一轮才出现的行作者同样是候选。
  await rangeRound(h, range, "range-2", [{ key: "r-new", commentId: "r3", author: "周九" }]);
  await assign(h, id, "周九");
  assert.equal((await rangeCurrent(h, range, "r-one")).assignee!.name, "周九");
});

test("范围审查增量评审推进之后,折叠到同一条评论的新行带着指派", async () => {
  const h = await harness();
  const range = await startRange(h);
  await rangeRound(h, range, "range-1", RANGE);
  const first = await rangeCurrent(h, range, "r-one");
  await assign(h, first.id, "钱七");

  await openStore(h.db.url).advanceRangeReview({
    id: range,
    comparisonSha: "range-2",
    advancedBy: PANEL_ADMIN_USERNAME,
    advancedAt: AT,
  });
  await rangeRound(h, range, "range-2", RANGE);

  const second = await rangeCurrent(h, range, "r-one");
  assert.notEqual(second.id, first.id);
  assert.equal(second.assignee!.name, "钱七");
  assert.equal((await rangeCurrent(h, range, "r-two")).assignee, null);
  assert.equal(
    (await h.api("PUT", `/findings/${first.id}/assignee`, { assignee: null })).status,
    409,
  );
});

test("同仓库 PR 阶段与范围审查阶段并存:指派、取消与推进互不影响", async () => {
  // 两边同一个文件、同一个指纹、同一对行作者,只有评论与阶段不同。
  const seeds = (prefix: string): Seed[] => [
    { key: `${prefix}-one`, commentId: `${prefix}1`, author: "张三", fingerprint: "same" },
    { key: `${prefix}-two`, commentId: `${prefix}2`, author: "李四" },
  ];
  const h = await harness(seeds("p"));
  const range = await startRange(h);
  await rangeRound(h, range, "range-1", seeds("r"));

  await assign(h, (await current(h, "p-one")).id, "李四");
  assert.equal((await rangeCurrent(h, range, "r-one")).assignee, null);

  await rangeRound(h, range, "range-2", seeds("r"));
  assert.equal((await rangeCurrent(h, range, "r-one")).assignee, null);
  await assign(h, (await rangeCurrent(h, range, "r-one")).id, "李四");

  await assign(h, (await current(h, "p-one")).id, null);
  await round(h, seeds("p"));
  assert.equal((await current(h, "p-one")).assignee, null);
  assert.equal((await rangeCurrent(h, range, "r-one")).assignee!.name, "李四");
});
