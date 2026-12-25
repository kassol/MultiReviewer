/**
 * 阶段汇总(issue #168)。
 *
 * 打在面板 API 的真实 HTTP 缝上:库由 Store 自己的写入口播种(落轮次、自动处置、
 * 延续都走产品代码那几个方法),断言只看 HTTP 响应——列表按 Finding Identity 折叠成
 * 什么样、三个计数、时间线每轮五个数,以及这个端点登录即可读。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import type { PanelPermission } from "../src/panel/permissions.ts";
import { openStore, type Store } from "../src/review/store/index.ts";
import { seedRun as seedRunRow, withTestDb } from "./support/git-fixture.ts";
import {
  GITEA_REPO,
  HARNESS_PR,
  hashTestPassword,
  startPanelHarness,
  userCookie as userCookieRow,
  type PanelHarness,
} from "./support/panel-harness.ts";
import type { StageSummary } from "../src/contracts/stage-summary.ts";

const PASSWORD = "stage-summary-test-password";
const HASH = await hashTestPassword(PASSWORD);

// 响应类型引共享契约(issue #429):手抄一份的话契约改名这里不报错。
type SummaryBody = StageSummary;

type SeedFinding = {
  file: string;
  line: number;
  fingerprint: string;
  disposition?: "unknown" | "unresolved" | "resolved";
  placement?: "inline" | "body";
  models?: string[];
  commentId?: string;
  lineAuthor?: { sha: string; name: string; email: string; authoredAt: string; adjacent: boolean };
  /** 每个归属的影响与建议(issue #266),不给即空串。 */
  impact?: string;
  suggestion?: string;
  /** 延续承接来的历史说法(issue #267),只有合成的延续那一行才带。 */
  carried?: {
    model: string;
    runId: number;
    description: string;
    impact: string | null;
    suggestion: string | null;
  }[];
};

/** 落一轮 Review Run:一条 Finding 一个合并组,归属按传入的模型逐条落。 */
async function seedRun(
  store: Store,
  meta: {
    owner: string;
    repo: string;
    pullNumber: number;
    headSha: string;
    startedAt: string;
    rangeReviewId?: number;
  },
  findings: SeedFinding[],
  verdicts: { model: string; findingId: number; verdict: "present" | "fixed" | "unclear"; missing?: boolean }[] = [],
): Promise<number> {
  return await seedRunRow(
    store,
    meta,
    findings.map((finding, index) => ({
      file: finding.file,
      line: finding.line,
      title: `标题 ${finding.fingerprint}`,
      severity: "P1" as const,
      category: "bug" as const,
      description: `正文 ${finding.fingerprint}`,
      impact: finding.impact ?? "",
      suggestion: finding.suggestion ?? "",
      attributions: (finding.models ?? ["model-a"]).map((model) => ({
        model,
        severity: "P1" as const,
        category: "bug" as const,
        description: `正文 ${finding.fingerprint}`,
        impact: finding.impact ?? "",
        suggestion: finding.suggestion ?? "",
      })),
      fingerprint: finding.fingerprint,
      groupIndex: index,
      disposition: finding.disposition ?? "unknown",
      placement: finding.placement ?? "inline",
      ...(finding.commentId === undefined
        ? {}
        : {
            commentId: finding.commentId,
            commentHtmlUrl: `https://gitea.example.test/comments/${finding.commentId}`,
          }),
      ...(finding.lineAuthor === undefined ? {} : { lineAuthor: finding.lineAuthor }),
      ...(finding.carried === undefined ? {} : { carried: finding.carried }),
    })),
    [],
    // 这份夹具只造「跑了那一批却没给」那一档(issue #412),另两档由 `verdict-coverage`
    // 端到端覆盖:批次失败与覆盖缺口都要真跑一轮才造得出来。
    verdicts.map((entry) => ({
      model: entry.model,
      findingId: entry.findingId,
      verdict: entry.verdict,
      ...(entry.missing === true ? { missing: "no-verdict" as const } : {}),
    })),
  );
}

/** 库里那条 Finding 行的 id:按轮次与指纹认。 */
async function findingId(store: Store, runId: number, fingerprint: string): Promise<number> {
  const runs = await store.listRuns({ limit: 50 });
  const run = runs.find((item) => item.id === runId);
  assert.notEqual(run, undefined, `没有这一轮 ${runId}`);
  const row = run!.findings.find((item) => item.description === `正文 ${fingerprint}`);
  assert.notEqual(row, undefined, `第 ${runId} 轮里没有 ${fingerprint}`);
  return row!.id;
}

/**
 * 一个走完三轮的范围审查阶段:
 *
 * - `fp-a` 三轮都报出,最后一轮被人处置——同一条只该出现一次,状态取最新一轮。
 * - `fp-b` 第一轮报出,第二轮全部 Reviewer 复核判已修,自动记「已修复」。
 * - `fp-c` 第一轮报出,第二轮复核判仍在而代码已改写,交接给新位置的 `fp-c2`。
 * - `fp-d` 第二轮才新报出,第三轮折叠。
 */
async function seedStage(databaseUrl: string): Promise<{ rangeReviewId: number; runs: number[] }> {
  const store = openStore(databaseUrl);
  // 注册表里要有这个仓库:普通用户的可见范围由「分配的 repo id」经注册表认出来。
  await store.registerRepo({
    repoId: GITEA_REPO.id,
    owner: HARNESS_PR.owner,
    repo: HARNESS_PR.repo,
    generation: 1,
    key: "stage-summary-key",
  });
  const rangeReviewId = await store.createRangeReview({
    repoId: GITEA_REPO.id,
    owner: HARNESS_PR.owner,
    repo: HARNESS_PR.repo,
    title: "阶段汇总夹具",
    baseSha: "base-sha",
    comparisonSha: "sha-1",
    createdBy: "operator",
    createdAt: "2026-08-20T00:00:00.000Z",
  });
  const container = { owner: HARNESS_PR.owner, repo: HARNESS_PR.repo, pullNumber: 900 };

  const run1 = await seedRun(
    store,
    { ...container, headSha: "sha-1", startedAt: "2026-08-20T01:00:00.000Z", rangeReviewId },
    [
      { file: "src/a.ts", line: 5, fingerprint: "fp-a", commentId: "c1", models: ["model-a", "model-b"] },
      { file: "src/b.ts", line: 9, fingerprint: "fp-b", commentId: "c2" },
      { file: "src/c.ts", line: 3, fingerprint: "fp-c", commentId: "c3" },
    ],
  );
  const aRun1 = await findingId(store, run1, "fp-a");
  const bRun1 = await findingId(store, run1, "fp-b");
  const cRun1 = await findingId(store, run1, "fp-c");

  // 第二轮:a 折叠、d 新报出、c2 承接 c 的位置;b 由复核判已修自动处置。
  const run2 = await seedRun(
    store,
    { ...container, headSha: "sha-2", startedAt: "2026-08-20T02:00:00.000Z", rangeReviewId },
    [
      { file: "src/a.ts", line: 5, fingerprint: "fp-a", commentId: "c1", models: ["model-a", "model-b"] },
      { file: "src/c.ts", line: 20, fingerprint: "fp-c2", commentId: "c4" },
      { file: "src/d.ts", line: 1, fingerprint: "fp-d", commentId: "c5" },
    ],
    [
      // b:两个模型都判已修 → 自动处置。
      { model: "model-a", findingId: bRun1, verdict: "fixed" },
      { model: "model-b", findingId: bRun1, verdict: "fixed" },
      // c:任一判仍在即仍在 → 走延续。
      { model: "model-a", findingId: cRun1, verdict: "present" },
      { model: "model-b", findingId: cRun1, verdict: "unclear", missing: true },
      // a:漏复核不构成证据,原样留着。
      { model: "model-a", findingId: aRun1, verdict: "unclear", missing: true },
      { model: "model-b", findingId: aRun1, verdict: "unclear" },
    ],
  );
  await store.recordAutoDisposition(
    container.owner,
    container.repo,
    container.pullNumber,
    { findingId: bRun1, commentId: "c2" },
    "2026-08-20T02:05:00.000Z",
  );
  const [continuation] = await store.continuationCandidates([cRun1]);
  assert.notEqual(continuation, undefined, "c 应当还能被延续");
  await store.recordContinuation({
    ...container,
    runId: run2,
    // fp-c2 是这一轮的第二个合并组。
    groupIndex: 1,
    candidate: continuation!,
    handoffPending: false,
  });

  // 第三轮:三条都折叠,a 被人在面板上处置。
  const run3 = await seedRun(
    store,
    { ...container, headSha: "sha-3", startedAt: "2026-08-20T03:00:00.000Z", rangeReviewId },
    [
      {
        file: "src/a.ts",
        line: 5,
        fingerprint: "fp-a",
        commentId: "c1",
        models: ["model-a", "model-b"],
        disposition: "resolved",
      },
      { file: "src/c.ts", line: 20, fingerprint: "fp-c2", commentId: "c4" },
      { file: "src/d.ts", line: 1, fingerprint: "fp-d", commentId: "c5" },
    ],
  );
  return { rangeReviewId, runs: [run1, run2, run3] };
}

async function summaryOf(h: PanelHarness, query: string): Promise<SummaryBody> {
  const response = await h.api("GET", `/stage-summary?${query}`);
  assert.equal(response.status, 200);
  return (await response.json()) as SummaryBody;
}

test("阶段汇总:同一条只出现一次、状态取最新一轮,已延续不在待处置,计数与列表一致", async () => {
  const h = await startPanelHarness();
  const { rangeReviewId, runs } = await seedStage(h.db.url);

  const body = await summaryOf(h, `rangeReviewId=${rangeReviewId}`);

  // 三轮报出 9 行,折叠成 4 条 Identity:a、b、d 与承接了 c 的 c2。
  assert.deepEqual(
    body.findings.map((finding) => finding.description).sort(),
    ["正文 fp-a", "正文 fp-b", "正文 fp-c2", "正文 fp-d"],
  );

  const a = body.findings.find((finding) => finding.description === "正文 fp-a")!;
  // 状态取最新一轮那一行:前两轮还是未处置,第三轮人处置掉了。
  assert.equal(a.disposition, "resolved");
  assert.equal(a.firstRunId, runs[0]);
  assert.equal(a.lastRunId, runs[2]);
  assert.deepEqual(a.models, ["model-a", "model-b"]);
  assert.equal(a.commentHtmlUrl, "https://gitea.example.test/comments/c1");

  // 「已修复」是自动处置,处置人留空。
  const b = body.findings.find((finding) => finding.description === "正文 fp-b")!;
  assert.equal(b.disposition, "fixed");
  assert.equal(b.disposedBy, null);
  assert.equal(b.disposedAt, "2026-08-20T02:05:00.000Z");

  // 已延续的那条 Identity 交接给了新位置:旧行不出现,新行带着延续来源与原来的首见轮次。
  const c2 = body.findings.find((finding) => finding.description === "正文 fp-c2")!;
  assert.equal(c2.disposition, "unknown");
  assert.equal(c2.continuedFrom, "https://gitea.example.test/comments/c3");
  assert.equal(c2.firstRunId, runs[0]);
  assert.equal(c2.lastRunId, runs[2]);
  // 契约的类型已经排除了这一档;这里断言的是运行时的响应确实守住了它。
  assert.ok(!body.findings.some((finding) => (finding.disposition as string) === "continued"));

  // 三个计数与列表口径一致:待处置只数未处置那两条,已延续一条都不占。
  assert.deepEqual(body.counts, { pending: 2, resolved: 1, fixed: 1 });
  assert.equal(
    body.counts.pending + body.counts.resolved + body.counts.fixed,
    body.findings.length,
  );
});

/**
 * 代码差异侧滑要的就是这两格(issue #368):一条 Finding 此刻指着哪一行,以及那一行是在
 * 哪一轮的 head 上算出来的。侧滑按 `placedRunId` 取 diff,再对照时间线判要不要标「已过期」。
 */
test("阶段汇总:位置跟到重定位的那一轮,没重定位的停在报出它的那一轮", async () => {
  const h = await startPanelHarness();
  const store = openStore(h.db.url);
  await store.registerRepo({
    repoId: GITEA_REPO.id,
    owner: HARNESS_PR.owner,
    repo: HARNESS_PR.repo,
    generation: 1,
    key: "relocation-key",
  });
  const rangeReviewId = await store.createRangeReview({
    repoId: GITEA_REPO.id,
    owner: HARNESS_PR.owner,
    repo: HARNESS_PR.repo,
    title: "重定位夹具",
    baseSha: "base-sha",
    comparisonSha: "sha-1",
    createdBy: "operator",
    createdAt: "2026-08-20T00:00:00.000Z",
  });
  const container = { owner: HARNESS_PR.owner, repo: HARNESS_PR.repo, pullNumber: 901 };
  const run1 = await seedRun(
    store,
    { ...container, headSha: "sha-1", startedAt: "2026-08-20T01:00:00.000Z", rangeReviewId },
    [
      { file: "src/moved.ts", line: 6, fingerprint: "fp-moved", commentId: "c1" },
      { file: "src/frozen.ts", line: 3, fingerprint: "fp-frozen", commentId: "c2" },
    ],
  );
  // 第二轮一条都没报出:只把 moved 那条的位置挪到这一轮的 head 上。
  const run2 = await seedRun(
    store,
    { ...container, headSha: "sha-2", startedAt: "2026-08-20T02:00:00.000Z", rangeReviewId },
    [],
  );
  await store.recordFindingRelocations(run2, [
    { findingId: await findingId(store, run1, "fp-moved"), line: 16 },
  ]);

  const body = await summaryOf(h, `rangeReviewId=${rangeReviewId}`);

  // 指纹解析到新行:位置与它成立的那一轮一起前进,侧滑因此画最新一轮、不标已过期。
  const moved = body.findings.find((finding) => finding.description === "正文 fp-moved")!;
  assert.equal(moved.line, 16);
  assert.equal(moved.reportedLine, 6);
  assert.equal(moved.placedRunId, run2);
  // 报出的仍是第一轮:重定位只挪位置,不改报出轮次。
  assert.equal(moved.lastRunId, run1);

  // 解析不到的那条位置不动:侧滑画第 1 轮的 diff 并标「已过期」。
  const frozen = body.findings.find((finding) => finding.description === "正文 fp-frozen")!;
  assert.equal(frozen.line, 3);
  assert.equal(frozen.reportedLine, 3);
  assert.equal(frozen.placedRunId, run1);
  assert.equal(frozen.lastRunId, run1);

  // 标记上的「第 1 轮」与短 sha 出自时间线:轮次编号就是它在这份时间线里的次序。
  assert.deepEqual(
    body.timeline.map((entry) => [entry.runId, entry.headSha]),
    [
      [run1, "sha-1"],
      [run2, "sha-2"],
    ],
  );
});

test("阶段汇总逐归属带影响与建议,升级前落的行读回 null(issue #266)", async () => {
  const h = await startPanelHarness();
  const store = openStore(h.db.url);
  let rangeReviewId: number;
  let legacyId: number;
  await store.registerRepo({
    repoId: GITEA_REPO.id,
    owner: HARNESS_PR.owner,
    repo: HARNESS_PR.repo,
    generation: 1,
    key: "stage-summary-key",
  });
  rangeReviewId = await store.createRangeReview({
    repoId: GITEA_REPO.id,
    owner: HARNESS_PR.owner,
    repo: HARNESS_PR.repo,
    title: "归属两段夹具",
    baseSha: "base-sha",
    comparisonSha: "sha-1",
    createdBy: "operator",
    createdAt: "2026-08-20T00:00:00.000Z",
  });
  const runId = await seedRun(
    store,
    { owner: HARNESS_PR.owner, repo: HARNESS_PR.repo, pullNumber: 900, headSha: "sha-1", startedAt: "2026-08-20T01:00:00.000Z", rangeReviewId },
    [
      {
        file: "src/a.ts",
        line: 5,
        fingerprint: "fp-said",
        commentId: "c1",
        models: ["model-a", "model-b"],
        impact: "所有调用方拿到的差值都错",
        suggestion: "去掉多余的 - 1",
      },
      { file: "src/b.ts", line: 9, fingerprint: "fp-legacy", commentId: "c2" },
    ],
  );
  legacyId = await findingId(store, runId, "fp-legacy");
  // 升级前落的归属行两列是 NULL:当时没存,与模型没给的空串分开。
  await withTestDb(h.db.url, async (sql) => {
    await sql(
      "UPDATE finding_attribution SET impact = NULL, suggestion = NULL WHERE finding_id = $1",
      legacyId,
    );
  });

  const body = await summaryOf(h, `rangeReviewId=${rangeReviewId}`);

  const said = body.findings.find((finding) => finding.description === "正文 fp-said")!;
  assert.deepEqual(
    said.attributions.map((entry) => [entry.model, entry.impact, entry.suggestion]),
    [
      ["model-a", "所有调用方拿到的差值都错", "去掉多余的 - 1"],
      ["model-b", "所有调用方拿到的差值都错", "去掉多余的 - 1"],
    ],
  );
  const legacy = body.findings.find((finding) => finding.description === "正文 fp-legacy")!;
  assert.deepEqual(
    legacy.attributions.map((entry) => [entry.model, entry.impact, entry.suggestion]),
    [["model-a", null, null]],
  );
});

test("阶段汇总带代表段的影响与建议,升级前落的行按规则现算(issue #278)", async () => {
  const h = await startPanelHarness();
  const store = openStore(h.db.url);
  let rangeReviewId: number;
  let legacyId: number;
  /** 一条 Finding 的两条归属:一条说得长、一条说得短,代表段该取长的那条。 */
  const attributions = (fingerprint: string) => [
    {
      model: "model-a",
      severity: "P1" as const,
      category: "bug" as const,
      description: `正文 ${fingerprint}`,
      impact: "余额会算错",
      suggestion: "改成 a - b",
    },
    {
      model: "model-b",
      severity: "P1" as const,
      category: "bug" as const,
      description: `正文 ${fingerprint},少减一次导致返回值偏小`,
      impact: "所有调用方拿到的差值都错",
      suggestion: "去掉多余的 - 1",
    },
  ];
  await store.registerRepo({
    repoId: GITEA_REPO.id,
    owner: HARNESS_PR.owner,
    repo: HARNESS_PR.repo,
    generation: 1,
    key: "stage-summary-representative-key",
  });
  rangeReviewId = await store.createRangeReview({
    repoId: GITEA_REPO.id,
    owner: HARNESS_PR.owner,
    repo: HARNESS_PR.repo,
    title: "代表段夹具",
    baseSha: "base-sha",
    comparisonSha: "sha-1",
    createdBy: "operator",
    createdAt: "2026-08-20T00:00:00.000Z",
  });
  const runId = await store.startRun({
    owner: HARNESS_PR.owner,
    repo: HARNESS_PR.repo,
    pullNumber: 901,
    headSha: "sha-1",
    startedAt: "2026-08-20T01:00:00.000Z",
    rangeReviewId,
    changedFiles: 1,
    changedLines: 1,
    batchCount: 1,
    reviewerPins: [],
  });
  await store.finishRun(runId, {
    finishedAt: "2026-08-20T01:10:00.000Z",
    durationMs: 1,
    failed: false,
    outcomes: [],
    findings: [
      {
        file: "src/a.ts",
        line: 5,
        title: "sub 多减了 1",
        severity: "P1",
        category: "bug",
        // 落库的代表段就是描述最长那条归属的四段(issue #278)。
        description: "正文 fp-new,少减一次导致返回值偏小",
        impact: "所有调用方拿到的差值都错",
        suggestion: "去掉多余的 - 1",
        attributions: attributions("fp-new"),
        fingerprint: "fp-new",
        groupIndex: 0,
        disposition: "unknown",
        placement: "inline",
        commentId: "c1",
        commentHtmlUrl: "https://gitea.example.test/comments/c1",
      },
      {
        file: "src/b.ts",
        line: 9,
        title: "sub 多减了 1",
        severity: "P1",
        category: "bug",
        description: "正文 fp-legacy",
        impact: "余额会算错",
        suggestion: "改成 a - b",
        attributions: attributions("fp-legacy"),
        fingerprint: "fp-legacy",
        groupIndex: 1,
        disposition: "unknown",
        placement: "inline",
        commentId: "c2",
        commentHtmlUrl: "https://gitea.example.test/comments/c2",
      },
    ],
    verdicts: [],
  });
  legacyId = await findingId(store, runId, "fp-legacy");
  // 升级前落的行:两列是 NULL,前两段还是按旧规则(严重度最高那条)存下来的那份。
  await withTestDb(h.db.url, async (sql) => {
    await sql("UPDATE finding SET impact = NULL, suggestion = NULL WHERE id = $1", legacyId);
  });

  const body = await summaryOf(h, `rangeReviewId=${rangeReviewId}`);

  const fresh = body.findings.find((finding) => finding.file === "src/a.ts")!;
  assert.equal(fresh.description, "正文 fp-new,少减一次导致返回值偏小");
  assert.equal(fresh.impact, "所有调用方拿到的差值都错");
  assert.equal(fresh.suggestion, "去掉多余的 - 1");
  assert.deepEqual(fresh.models, ["model-a", "model-b"]);

  // 存量行按同一规则从归属现算:四段同出描述最长的那条,不拼两条归属的说法。
  const legacy = body.findings.find((finding) => finding.file === "src/b.ts")!;
  assert.equal(legacy.description, "正文 fp-legacy,少减一次导致返回值偏小");
  assert.equal(legacy.impact, "所有调用方拿到的差值都错");
  assert.equal(legacy.suggestion, "去掉多余的 - 1");
});

test("阶段汇总带出延续承接来的历史说法,head 按来源轮次补(issue #267)", async () => {
  const h = await startPanelHarness();
  const store = openStore(h.db.url);
  let rangeReviewId: number;
  let originRunId: number;
  await store.registerRepo({
    repoId: GITEA_REPO.id,
    owner: HARNESS_PR.owner,
    repo: HARNESS_PR.repo,
    generation: 1,
    key: "stage-summary-key",
  });
  rangeReviewId = await store.createRangeReview({
    repoId: GITEA_REPO.id,
    owner: HARNESS_PR.owner,
    repo: HARNESS_PR.repo,
    title: "历史说法夹具",
    baseSha: "base-sha",
    comparisonSha: "sha-2",
    createdBy: "operator",
    createdAt: "2026-08-20T00:00:00.000Z",
  });
  const container = { owner: HARNESS_PR.owner, repo: HARNESS_PR.repo, pullNumber: 901, rangeReviewId };
  // 第一轮说出问题;第二轮合成的延续把那段说法带到新位置,出处是第一轮。
  originRunId = await seedRun(
    store,
    { ...container, headSha: "sha-1", startedAt: "2026-08-20T01:00:00.000Z" },
    [{ file: "src/a.ts", line: 5, fingerprint: "fp-origin", commentId: "c1" }],
  );
  await seedRun(
    store,
    { ...container, headSha: "sha-2", startedAt: "2026-08-21T01:00:00.000Z" },
    [
      {
        file: "src/a.ts",
        line: 9,
        fingerprint: "fp-continued",
        commentId: "c2",
        models: ["model-c"],
        carried: [
          {
            model: "model-a",
            runId: originRunId,
            description: "正文 fp-origin",
            impact: "所有调用方拿到的差值都错",
            suggestion: "去掉多余的 - 1",
          },
        ],
      },
    ],
  );

  const body = await summaryOf(h, `rangeReviewId=${rangeReviewId}`);

  const continued = body.findings.find((finding) => finding.description === "正文 fp-continued")!;
  assert.deepEqual(continued.carried, [
    {
      model: "model-a",
      runId: originRunId,
      headSha: "sha-1",
      description: "正文 fp-origin",
      impact: "所有调用方拿到的差值都错",
      suggestion: "去掉多余的 - 1",
    },
  ]);
  // 本轮自己报出的没有历史说法。
  const origin = body.findings.find((finding) => finding.description === "正文 fp-origin")!;
  assert.deepEqual(origin.carried, []);
});

test("阶段汇总的时间线:每轮的新报出 / 折叠 / 已修复 / 已延续 / 漏复核", async () => {
  const h = await startPanelHarness();
  const { rangeReviewId, runs } = await seedStage(h.db.url);

  const body = await summaryOf(h, `rangeReviewId=${rangeReviewId}`);
  assert.deepEqual(
    body.timeline.map((entry) => entry.runId),
    runs,
  );
  assertFixedMatchesTimeline(body);
  assert.deepEqual(
    body.timeline.map((entry) => ({
      reported: entry.reported,
      folded: entry.folded,
      fixed: entry.fixed,
      continued: entry.continued,
      missed: entry.missedVerdicts,
    })),
    [
      // 第一轮三条都是新报出。
      { reported: 3, folded: 0, fixed: 0, continued: 0, missed: 0 },
      // 第二轮:d 新报出、a 折叠、b 自动处置、c 交接给 c2;两条漏复核。
      { reported: 1, folded: 1, fixed: 1, continued: 1, missed: 2 },
      // 第三轮三条都折叠。
      { reported: 0, folded: 3, fixed: 0, continued: 0, missed: 0 },
    ],
  );
  assert.deepEqual(
    body.timeline.map((entry) => entry.headSha),
    ["sha-1", "sha-2", "sha-3"],
  );
});

test("阶段汇总的漏给结论按由来分三档逐模型计数,没有由来的旧行算漏复核", async () => {
  const h = await startPanelHarness();
  const store = openStore(h.db.url);
  const pull = { owner: HARNESS_PR.owner, repo: HARNESS_PR.repo, pullNumber: HARNESS_PR.number };
  const spot = (fingerprint: string): SeedFinding => ({
    file: `src/${fingerprint}.ts`,
    line: 1,
    fingerprint,
    commentId: `c-${fingerprint}`,
  });
  const run1 = await seedRun(
    store,
    { ...pull, headSha: "sha-1", startedAt: "2026-08-20T01:00:00.000Z" },
    [spot("a"), spot("b")],
  );
  const a = await findingId(store, run1, "a");
  const b = await findingId(store, run1, "b");
  // 同一条上几个模型的由来各不相同;`b` 有一个模型给了结论。
  const missing = (model: string, id: number) =>
    ({ model, findingId: id, verdict: "unclear", missing: true }) as const;
  await seedRun(
    store,
    { ...pull, headSha: "sha-2", startedAt: "2026-08-20T02:00:00.000Z" },
    [],
    [
      missing("batch", a),
      missing("uncovered", a),
      missing("legacy", a),
      missing("silent", a),
      missing("batch", b),
      { model: "silent", findingId: b, verdict: "fixed" },
    ],
  );
  await withTestDb(h.db.url, async (sql) => {
    await sql(`UPDATE finding_verdict SET missing_reason = CASE model
                 WHEN 'batch' THEN 'batch-failed' WHEN 'uncovered' THEN 'no-batch' END
                WHERE model IN ('batch', 'uncovered', 'legacy')`);
  });

  const body = await summaryOf(
    h,
    `owner=${pull.owner}&repo=${pull.repo}&pullNumber=${pull.pullNumber}`,
  );
  assert.deepEqual(
    body.timeline.map((entry) => [
      entry.missedVerdicts,
      entry.batchFailedVerdicts,
      entry.uncoveredVerdicts,
    ]),
    [
      [0, 0, 0],
      [2, 2, 1],
    ],
  );
});

/** 每一轮的「已修复」条数都等于 `fixedRunId` 指着它的条数:时间线上点那个数筛的就是它们。 */
function assertFixedMatchesTimeline(body: SummaryBody): void {
  for (const entry of body.timeline) {
    assert.equal(
      entry.fixed,
      body.findings.filter((finding) => finding.fixedRunId === entry.runId).length,
      `第 ${entry.runId} 轮`,
    );
  }
}

test("阶段汇总的 fixedRunId:取复核全部判已修的最后一轮,没有结论或改回未处置的为 null", async () => {
  const h = await startPanelHarness();
  const store = openStore(h.db.url);
  const pull = { owner: HARNESS_PR.owner, repo: HARNESS_PR.repo, pullNumber: HARNESS_PR.number };
  const names = ["once", "again", "reopened", "reverted", "deleted", "moved", "split"];
  const spot = (fingerprint: string, index = 0): SeedFinding => ({
    file: `src/${fingerprint}.ts`,
    line: index + 1,
    fingerprint,
    commentId: `c-${fingerprint}`,
  });
  const at = (hour: number) => `2026-08-20T0${hour}:00:00.000Z`;
  const judged = (findingId: number, verdict: "present" | "fixed" | "unclear") =>
    ["model-a", "model-b"].map((model) => ({ model, findingId, verdict }));
  const dispose = async (findingId: number, fingerprint: string, hour: number, note?: string) =>
    await store.recordAutoDisposition(
      pull.owner,
      pull.repo,
      pull.pullNumber,
      { findingId, commentId: `c-${fingerprint}` },
      at(hour),
      note,
    );

  const run1 = await seedRun(store, { ...pull, headSha: "sha-1", startedAt: at(1) }, names.map(spot));
  const first = new Map<string, number>();
  for (const name of names) first.set(name, await findingId(store, run1, name));

  // 第二轮:三条判已修,`moved` 仍在并交接到新位置,`split` 只有一个模型判已修;文件回到 base
  // 与被删掉的那两条开跑时就处置掉,没有复核结论。
  await dispose(first.get("reverted")!, "reverted", 2, "文件已回退,自动处置");
  await dispose(first.get("deleted")!, "deleted", 2, "文件已删除,自动处置");
  const run2 = await seedRun(
    store,
    { ...pull, headSha: "sha-2", startedAt: at(2) },
    [spot("moved-to")],
    [
      ...["once", "again", "reopened"].flatMap((name) => judged(first.get(name)!, "fixed")),
      ...judged(first.get("moved")!, "present"),
      { model: "model-a", findingId: first.get("split")!, verdict: "fixed" },
      { model: "model-b", findingId: first.get("split")!, verdict: "unclear" },
    ],
  );
  for (const name of ["once", "again", "reopened"]) await dispose(first.get(name)!, name, 2);
  const [candidate] = await store.continuationCandidates([first.get("moved")!]);
  await store.recordContinuation({
    ...pull,
    runId: run2,
    groupIndex: 0,
    candidate: candidate!,
    handoffPending: false,
  });

  // 第三轮:`again` 又被报出;人把 `reopened` 改回未处置。
  const run3 = await seedRun(
    store,
    { ...pull, headSha: "sha-3", startedAt: at(3) },
    [{ ...spot("again"), disposition: "unresolved" }],
  );
  await store.recordDisposition({
    owner: pull.owner,
    repo: pull.repo,
    commentId: "c-reopened",
    disposition: "unresolved",
    disposedBy: "operator",
    disposedAt: at(3),
  });

  const fixedRuns = (body: SummaryBody) =>
    Object.fromEntries(
      body.findings.map((finding) => [finding.file.slice(4, -3), finding.fixedRunId]),
    );
  const query = `owner=${pull.owner}&repo=${pull.repo}&pullNumber=${pull.pullNumber}`;
  const between = await summaryOf(h, query);
  assert.deepEqual(fixedRuns(between), {
    once: run2,
    again: null,
    reopened: null,
    reverted: null,
    deleted: null,
    "moved-to": null,
    split: null,
  });
  assertFixedMatchesTimeline(between);

  // 第四轮:`again` 再次修好,承接 `moved` 的那条也修好。
  const again = await findingId(store, run3, "again");
  const movedTo = await findingId(store, run2, "moved-to");
  const run4 = await seedRun(
    store,
    { ...pull, headSha: "sha-4", startedAt: at(4) },
    [],
    [...judged(again, "fixed"), ...judged(movedTo, "fixed")],
  );
  // `again` 上一次处置之后又被报出,这里直接落最终状态:自动规则碰不碰得到它不是这条用例的事。
  await withTestDb(h.db.url, async (sql) => {
    await sql(`UPDATE finding SET disposition = 'fixed' WHERE comment_id = 'c-again'`);
  });
  await dispose(movedTo, "moved-to", 4);
  // `split` 从没被全部模型判已修,随后文件被删才处置掉:不能算到第二轮头上。
  await dispose(first.get("split")!, "split", 4, "文件已删除,自动处置");

  const body = await summaryOf(h, query);
  assert.deepEqual(fixedRuns(body), {
    once: run2,
    again: run4,
    reopened: null,
    reverted: null,
    deleted: null,
    "moved-to": run4,
    split: null,
  });
  // 两轮都判过已修的只算在最后那一轮;回退与删除处置的那几条此刻也是「已修复」,哪一轮都不计。
  assert.deepEqual(body.timeline.map((entry) => entry.fixed), [0, 1, 0, 2]);
  assert.equal(body.counts.fixed, 6);
  assertFixedMatchesTimeline(body);
});

test("阶段汇总按 pull request 取范围:容器 PR 的轮次不混进 PR 链路", async () => {
  const h = await startPanelHarness();
  await seedStage(h.db.url);
  const store = openStore(h.db.url);
  await seedRun(
    store,
    {
      owner: HARNESS_PR.owner,
      repo: HARNESS_PR.repo,
      pullNumber: HARNESS_PR.number,
      headSha: "pr-sha-1",
      startedAt: "2026-08-21T01:00:00.000Z",
    },
    [{ file: "src/pr.ts", line: 2, fingerprint: "fp-pr", commentId: "p1" }],
  );

  const body = await summaryOf(
    h,
    `owner=${HARNESS_PR.owner}&repo=${HARNESS_PR.repo}&pullNumber=${HARNESS_PR.number}`,
  );
  assert.deepEqual(
    body.findings.map((finding) => finding.description),
    ["正文 fp-pr"],
  );
  assert.deepEqual(body.counts, { pending: 1, resolved: 0, fixed: 0 });
  assert.equal(body.timeline.length, 1);
});

test("阶段汇总每条 Finding 带行作者,未判定的那条是 null", async () => {
  const h = await startPanelHarness();
  const store = openStore(h.db.url);
  await seedRun(
    store,
    {
      owner: HARNESS_PR.owner,
      repo: HARNESS_PR.repo,
      pullNumber: HARNESS_PR.number,
      headSha: "pr-sha-1",
      startedAt: "2026-08-21T01:00:00.000Z",
    },
    [
      {
        file: "src/pr.ts",
        line: 2,
        fingerprint: "fp-authored",
        commentId: "p1",
        lineAuthor: {
          sha: "0123456789abcdef0123456789abcdef01234567",
          name: "Alice Lin",
          email: "alice@example.invalid",
          authoredAt: "2026-08-21T00:30:00.000Z",
          // 相邻改动标记随行作者一起投影出去(issue #241)。
          adjacent: true,
        },
      },
      // 四列同 NULL 即未判定:侧滑显示「无法追溯」,读路径按 null 给。
      { file: "src/pr.ts", line: 9, fingerprint: "fp-unknown", commentId: "p2" },
    ],
  );

  const body = await summaryOf(
    h,
    `owner=${HARNESS_PR.owner}&repo=${HARNESS_PR.repo}&pullNumber=${HARNESS_PR.number}`,
  );
  const authored = body.findings.find((finding) => finding.description === "正文 fp-authored")!;
  assert.deepEqual(authored.lineAuthor, {
    sha: "0123456789abcdef0123456789abcdef01234567",
    name: "Alice Lin",
    email: "alice@example.invalid",
    authoredAt: "2026-08-21T00:30:00.000Z",
    adjacent: true,
  });
  const unknown = body.findings.find((finding) => finding.description === "正文 fp-unknown")!;
  assert.equal(unknown.lineAuthor, null);
});

type StoredLineAuthor = { sha: unknown; name: unknown; email: unknown; at: unknown };

/** 库里落着的行作者四列,按落库顺序。补录写没写回只能从库里看。 */
async function storedLineAuthors(databaseUrl: string): Promise<StoredLineAuthor[]> {
  return await withTestDb(databaseUrl, async (sql) => {
    const rows = await sql(
      `SELECT line_author_sha AS sha, line_author_name AS name,
              line_author_email AS email, line_author_at AS at
         FROM finding ORDER BY id`,
    );
    // 驱动给的行直接比会带上原型之外的东西,逐格取出来。
    return rows.map((row) => ({
      sha: row["sha"],
      name: row["name"],
      email: row["email"],
      at: row["at"],
    }));
  });
}

/** 把夹具仓库克隆成这个仓库的缓存副本:补录在它上面按 revision 判定。 */
function cloneRepoCache(h: PanelHarness): string {
  const path = join(h.cacheDir, HARNESS_PR.owner, HARNESS_PR.repo);
  mkdirSync(dirname(path), { recursive: true });
  execFileSync("git", ["clone", "--quiet", h.repo.dir, path]);
  return path;
}

const PR_QUERY = `owner=${HARNESS_PR.owner}&repo=${HARNESS_PR.repo}&pullNumber=${HARNESS_PR.number}`;

test("阶段汇总给升级前的 Finding 补录行作者并写回,之后不再重算", async () => {
  const h = await startPanelHarness();
  // 升级前那一轮的 head,由一个认得出的作者改出来。
  const headSha = h.repo.commitToBranch(
    "feature",
    { "src/answer.ts": "export const answer = 3;\n" },
    { authorName: "Alice Lin", authorEmail: "alice@example.invalid" },
  );
  const cached = cloneRepoCache(h);

  const store = openStore(h.db.url);
  // 行作者四列全空:这条是升级前落的。
  await seedRun(
    store,
    {
      owner: HARNESS_PR.owner,
      repo: HARNESS_PR.repo,
      pullNumber: HARNESS_PR.number,
      headSha,
      startedAt: "2026-08-21T01:00:00.000Z",
    },
    [{ file: "src/answer.ts", line: 1, fingerprint: "fp-old", commentId: "p1" }],
  );

  const body = await summaryOf(h, PR_QUERY);
  assert.equal(body.findings.length, 1);
  const lineAuthor = body.findings[0]!.lineAuthor;
  assert.notEqual(lineAuthor, null);
  assert.equal(lineAuthor!.sha, headSha);
  assert.equal(lineAuthor!.name, "Alice Lin");
  assert.equal(lineAuthor!.email, "alice@example.invalid");
  assert.match(lineAuthor!.authoredAt, /^\d{4}-\d{2}-\d{2}T/);

  // 库里已经写回,不只是这一次响应算出来的。
  assert.deepEqual(await storedLineAuthors(h.db.url), [
    {
      sha: headSha,
      name: "Alice Lin",
      email: "alice@example.invalid",
      at: lineAuthor!.authoredAt,
    },
  ]);

  // 写回之后不再重算:缓存副本没了也照样给得出同一个行作者。
  rmSync(cached, { recursive: true, force: true });
  const again = await summaryOf(h, PR_QUERY);
  assert.deepEqual(again.findings[0]!.lineAuthor, lineAuthor);
});

test("阶段汇总补录不了行作者时照常 200,那几条留空等下次读取再试", async () => {
  const h = await startPanelHarness();
  cloneRepoCache(h);

  const store = openStore(h.db.url);
  // 这一轮的 head 在缓存副本里不可达:评审失败提前退出、没跑过钉住那一步的旧轮次。
  await seedRun(
    store,
    {
      owner: HARNESS_PR.owner,
      repo: HARNESS_PR.repo,
      pullNumber: HARNESS_PR.number,
      headSha: "0000000000000000000000000000000000000000",
      startedAt: "2026-08-21T01:00:00.000Z",
    },
    [{ file: "src/answer.ts", line: 1, fingerprint: "fp-unreachable", commentId: "p1" }],
  );

  const body = await summaryOf(h, PR_QUERY);
  assert.equal(body.findings[0]!.lineAuthor, null);
  assert.deepEqual(await storedLineAuthors(h.db.url), [
    { sha: null, name: null, email: null, at: null },
  ]);
});

test("阶段汇总的入参:两条链路只能选一条,范围审查不存在时 404", async () => {
  const h = await startPanelHarness();
  assert.equal((await h.api("GET", "/stage-summary")).status, 400);
  assert.equal(
    (await h.api("GET", `/stage-summary?owner=${HARNESS_PR.owner}&repo=${HARNESS_PR.repo}`)).status,
    400,
  );
  assert.equal((await h.api("GET", "/stage-summary?rangeReviewId=abc")).status, 400);
  assert.equal((await h.api("GET", "/stage-summary?rangeReviewId=4242")).status, 404);
});

test("阶段汇总登录即可读:未登录 401,一格权限都没有的人分到仓库就读得到", async () => {
  const h = await startPanelHarness();
  const { rangeReviewId } = await seedStage(h.db.url);
  const path = `/api/stage-summary?rangeReviewId=${rangeReviewId}`;

  assert.equal((await fetch(`${h.serverUrl}${path}`)).status, 401);

  const readerCookie = await userCookie(h, "stage-reader", []);
  assert.equal((await fetch(`${h.serverUrl}${path}`, { headers: { cookie: readerCookie } })).status, 200);
});

/** 建一个只挂指定权限的用户并登录,拿它的会话 cookie。仓库一并分给他:可见才能读。 */
async function userCookie(
  h: PanelHarness,
  username: string,
  permissions: readonly PanelPermission[],
): Promise<string> {
  const store = openStore(h.db.url);
  const role = await store.createPanelRole({
    name: `role-${username}`,
    permissions,
    createdAt: "2026-08-20T00:00:00.000Z",
  });
  await store.createPanelUser({
    username,
    displayName: null,
    passwordHash: HASH,
    mustChangePassword: false,
    createdAt: "2026-08-20T00:00:00.000Z",
    isSystemAdmin: false,
    roleId: role.id,
  });
  await store.setPanelUserAssignment(username, [GITEA_REPO.id]);
  return userCookieRow(h.serverUrl, username, PASSWORD);
}
