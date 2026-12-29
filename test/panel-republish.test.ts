/**
 * 补发端点(ADR 0037,issue #468):受理与各种回绝、与重跑互斥、时间线上的补发状态,以及启动
 * 时对死在发布途中那些轮次的收尾。打在面板 API 的真实 HTTP 缝上。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { StageSummary } from "../src/contracts/stage-summary.ts";
import type { StageTimelineEntry } from "../src/contracts/stages.ts";
import { createDrain } from "../src/drain.ts";
import { PublishError } from "../src/forge/forge.ts";
import { openStore } from "../src/review/store/index.ts";
import { createWebhookServer } from "../src/webhook/server.ts";
import { query } from "./support/batch-run.ts";
import { confirmEmptyRuleSet } from "./support/git-fixture.ts";
import { scriptedReviewer } from "./support/memory-forge.ts";
import {
  GITEA_REPO,
  HARNESS_PR,
  PANEL_ADMIN_PASSWORD,
  scopedUser,
  startRangeReview,
  startReadyPanelHarness,
  type PanelHarness,
  type PanelHarnessOptions,
} from "./support/panel-harness.ts";

const TARGET = { owner: HARNESS_PR.owner, repo: HARNESS_PR.repo, pullNumber: HARNESS_PR.number };
const PR_SCOPE = `owner=${TARGET.owner}&repo=${TARGET.repo}&pullNumber=${TARGET.pullNumber}`;

/** 发布的三种样子:只发得出第一条、正常,或者卡住等放行。 */
type Publishing = {
  mode: "break" | "ok";
  gate?: Promise<void>;
  /** 关容器 PR 之前先跑它:审查完成因此停得住,也失败得了。 */
  closing?: (() => Promise<void>) | undefined;
};

async function harness(
  options: PanelHarnessOptions = {},
): Promise<{ h: PanelHarness; publishing: Publishing }> {
  const publishing: Publishing = { mode: "break" };
  const h = await startReadyPanelHarness({
    ...options,
    registerRepo: true,
    buildReviewers: (plans) =>
      plans.map((plan) =>
        scriptedReviewer(plan.spec.model, [
          { file: "src/answer.ts", line: 1, severity: "P0", category: "bug", description: "答案错了" },
          { file: "src/other.ts", line: 1, severity: "P1", category: "bug", description: "另一处溢出" },
        ]),
      ),
    wrapForge: (forge) => ({
      ...forge,
      closePullRequest: async (ref) => {
        await publishing.closing?.();
        await forge.closePullRequest(ref);
      },
      createReview: async (ref, draft) => {
        await publishing.gate;
        if (publishing.mode === "ok") return await forge.createReview(ref, draft);
        const published = await forge.createReview(ref, {
          ...draft,
          comments: draft.comments.slice(0, 1),
        });
        throw new PublishError("Gitea 回 504", published);
      },
    }),
  });
  await confirmEmptyRuleSet(h.db.url, GITEA_REPO.id);
  return { h, publishing };
}

/** 跑一轮,发布断在半路。返回那一轮的 id。 */
async function brokenRun(h: PanelHarness): Promise<number> {
  const before = h.settled.length;
  assert.equal((await h.api("POST", "/rerun", { ...TARGET, mode: "full" })).status, 202);
  await h.settledAtLeast(before + 1);
  return (await openStore(h.db.url).listRuns({ limit: 1 }))[0]!.id;
}

async function timeline(h: PanelHarness, scope = PR_SCOPE): Promise<StageTimelineEntry[]> {
  const response = await h.api("GET", `/stage-summary?${scope}`);
  assert.equal(response.status, 200);
  return ((await response.json()) as StageSummary).timeline;
}

async function waitFor(check: () => Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail(`等不到:${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function refused(response: Response, status: number, reason: RegExp): Promise<void> {
  assert.equal(response.status, status);
  assert.match(((await response.json()) as { error: string }).error, reason);
}

test("补发 202:进行中挡住重跑与再次补发,发完后草稿、失败原因与阶段警示都清掉", async () => {
  const { h, publishing } = await harness();
  const runId = await brokenRun(h);
  assert.equal((await timeline(h))[0]!.republish, "available");
  const alertOf = async (): Promise<unknown> =>
    ((await (await h.api("GET", "/stages")).json()) as { stages: { latestRunAlert: unknown }[] })
      .stages[0]!.latestRunAlert;
  assert.notEqual(await alertOf(), null);

  let open!: () => void;
  publishing.mode = "ok";
  publishing.gate = new Promise((resolve) => {
    open = resolve;
  });
  const accepted = await h.api("POST", `/runs/${runId}/republish`);
  assert.equal(accepted.status, 202);
  assert.deepEqual(await accepted.json(), { republish: "running" });
  assert.equal((await timeline(h))[0]!.republish, "running");
  // 详情页的时间线走另一个端点,同样看得到。
  const stageId = encodeURIComponent(`pr:${TARGET.owner}/${TARGET.repo}/${TARGET.pullNumber}`);
  const detail = (await (await h.api("GET", `/stages/${stageId}`)).json()) as {
    groups: { runs: StageTimelineEntry[] }[];
  };
  assert.equal(detail.groups[0]!.runs[0]!.republish, "running");

  await refused(await h.api("POST", `/runs/${runId}/republish`), 409, /正在发布评论/);
  await refused(await h.api("POST", "/rerun", { ...TARGET, mode: "full" }), 409, /正在发布评论/);

  open();
  await waitFor(async () => (await timeline(h))[0]!.republish === null, "补发结束");
  assert.equal((await timeline(h))[0]!.failure, null);
  assert.equal(await alertOf(), null);
  const rows = await query(h.db.url, "SELECT comment_id FROM finding");
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row["comment_id"] !== null));
  await refused(await h.api("POST", `/runs/${runId}/republish`), 409, /没有没发完/);
});

test("只有最新一轮能补发;没存草稿的失败轮次没有补发状态", async () => {
  const { h } = await harness();
  const first = await brokenRun(h);
  const second = await brokenRun(h);
  assert.deepEqual(
    (await timeline(h)).map((entry) => [entry.runId, entry.republish]),
    [
      [first, null],
      [second, "available"],
    ],
  );
  await refused(await h.api("POST", `/runs/${first}/republish`), 409, /最新一轮/);

  // 升级前就失败了的轮次:有原因,没有草稿。
  await query(h.db.url, "UPDATE review_run SET pending_publish_json = NULL WHERE id = $1", second);
  assert.equal((await timeline(h))[1]!.republish, null);
  await refused(await h.api("POST", `/runs/${second}/republish`), 409, /没有没发完/);
});

test("没开起来的一轮挤不掉上一轮的补发", async () => {
  const { h, publishing } = await harness();
  const runId = await brokenRun(h);
  await openStore(h.db.url).recordUnstartedRun(
    {
      owner: TARGET.owner,
      repo: TARGET.repo,
      pullNumber: TARGET.pullNumber,
      headSha: h.repo.headSha,
      startedAt: "2026-12-29T00:00:00.000Z",
      changedFiles: 0,
    },
    "审查没有开始:Gitea 502",
    "2026-12-29T00:00:01.000Z",
  );

  assert.deepEqual((await timeline(h)).map((entry) => entry.republish), ["available", null]);
  publishing.mode = "ok";
  assert.equal((await h.api("POST", `/runs/${runId}/republish`)).status, 202);
  await waitFor(async () => (await timeline(h))[0]!.republish === null, "补发结束");
  assert.equal((await timeline(h))[0]!.failure, null);
});

test("阶段有轮次在跑时不能补发", async () => {
  const { h } = await harness();
  const runId = await brokenRun(h);
  await openStore(h.db.url).startRun({
    owner: TARGET.owner,
    repo: TARGET.repo,
    pullNumber: TARGET.pullNumber,
    headSha: "deadbee",
    startedAt: "2026-12-22T00:00:00.000Z",
    changedFiles: 1,
    changedLines: 1,
    batchCount: 1,
    reviewerPins: [],
  });
  await refused(await h.api("POST", `/runs/${runId}/republish`), 409, /没跑完.*再补发/);
});

test("范围审查审查完成之后不能补发", async () => {
  const { h } = await harness();
  const range = await startRangeReview<{ id: number }>(h);
  const [entry] = await timeline(h, `rangeReviewId=${range.id}`);
  assert.equal(entry!.republish, "available");
  await openStore(h.db.url).completeRangeReview({
    id: range.id,
    completedBy: "panel-admin",
    completedAt: "2026-12-22T00:00:00.000Z",
  });
  await refused(await h.api("POST", `/runs/${entry!.runId}/republish`), 409, /审查完成/);
  // 点了必被拒的入口不该给出来。
  assert.equal((await timeline(h, `rangeReviewId=${range.id}`))[0]!.republish, null);
});

test("没有权限 403,没分到仓库与没有这一轮 404,排空中 503", async () => {
  const drain = createDrain();
  const { h } = await harness({ drain });
  const runId = await brokenRun(h);
  const as = async (
    name: string,
    repoIds: number[],
    permissions: Parameters<typeof scopedUser>[5],
  ): Promise<number> => {
    const cookie = await scopedUser(
      h,
      name,
      PANEL_ADMIN_PASSWORD,
      "2026-12-22T00:00:00.000Z",
      repoIds,
      permissions,
    );
    return (
      await fetch(`${h.serverUrl}/api/runs/${runId}/republish`, {
        method: "POST",
        headers: { cookie },
      })
    ).status;
  };
  assert.equal(await as("reader", [GITEA_REPO.id], ["finding:dispose"]), 403);
  assert.equal(await as("stranger", [], ["review:rerun"]), 404);
  assert.equal((await h.api("POST", "/runs/9999/republish")).status, 404);

  drain.begin();
  await refused(await h.api("POST", `/runs/${runId}/republish`), 503, /排空/);
});

test("排空要等补发到头", async () => {
  const drain = createDrain();
  const { h, publishing } = await harness({ drain });
  const runId = await brokenRun(h);
  let open!: () => void;
  publishing.gate = new Promise((resolve) => {
    open = resolve;
  });
  assert.equal((await h.api("POST", `/runs/${runId}/republish`)).status, 202);
  drain.begin();
  assert.deepEqual(await drain.settle(20), [`第 ${runId} 轮补发`]);
  open();
  assert.deepEqual(await drain.settle(5_000), []);
});

test("启动时把死在发布途中的轮次记成收尾失败,之后可以补发", async () => {
  const { h, publishing } = await harness();
  const runId = await brokenRun(h);
  // 进程死在发布途中:草稿与结束时间都在,失败原因还没来得及写。
  await query(h.db.url, "UPDATE review_run SET failure = NULL WHERE id = $1", runId);
  assert.equal((await timeline(h))[0]!.republish, "running");

  // 另起一个没配 Forge 的服务实例,顺带验补发缺 Forge 那一档。
  const restarted = await createWebhookServer({
    forges: {},
    cacheDir: h.cacheDir,
    store: openStore(h.db.url),
    dataDir: h.db.dataDir,
    baseUrl: "https://reviewer.example.test",
    panelDist: "web/dist",
    buildReviewers: () => [],
  });
  restarted.keepAliveTimeout = 0;
  await new Promise<void>((resolve) => restarted.listen(0, "127.0.0.1", resolve));
  const { port } = restarted.address() as { port: number };
  const noForge = await fetch(`http://127.0.0.1:${port}/api/runs/${runId}/republish`, {
    method: "POST",
    headers: { cookie: h.cookie },
  });
  // 接第一个请求之前就已经记成失败:重启之后没有谁在发布,不能还显示正在发布。
  const seen = (await (
    await fetch(`http://127.0.0.1:${port}/api/stage-summary?${PR_SCOPE}`, {
      headers: { cookie: h.cookie },
    })
  ).json()) as StageSummary;
  assert.equal(seen.timeline[0]!.republish, "available");
  restarted.closeAllConnections();
  restarted.close();
  await refused(noForge, 503, /没有配置 Forge/);

  const [entry] = await timeline(h);
  assert.match(entry!.failure!, /服务重启/);
  assert.equal(entry!.republish, "available");
  publishing.mode = "ok";
  assert.equal((await h.api("POST", `/runs/${runId}/republish`)).status, 202);
  await waitFor(async () => (await timeline(h))[0]!.failure === null, "补发成功");
});

/** 一个放得开的闸。 */
function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

type Range = { id: number; headBranch: string; comparisonSha: string };

async function rangeRunId(h: PanelHarness, id: number): Promise<number> {
  return (await timeline(h, `rangeReviewId=${id}`)).at(-1)!.runId;
}

test("正在补发时推进比较项与审查完成都 409,Forge 与比较项不动;补发完照常", async () => {
  const { h, publishing } = await harness();
  const range = await startRangeReview<Range>(h);
  const runId = await rangeRunId(h, range.id);
  const next = h.repo.pushToHead({ "src/answer.ts": "export const answer = 3;\n" });
  const publish = gate();
  publishing.mode = "ok";
  publishing.gate = publish.wait;
  assert.equal((await h.api("POST", `/runs/${runId}/republish`)).status, 202);

  const advance = (): Promise<Response> =>
    h.api("POST", `/range-reviews/${range.id}/advance`, { comparison: next });
  await refused(await advance(), 409, /正在发布评论,等它结束再推进/);
  await refused(
    await h.api("POST", `/range-reviews/${range.id}/complete`),
    409,
    /正在发布评论,等它结束再标记审查完成/,
  );
  assert.equal(h.repo.branchSha(range.headBranch), range.comparisonSha);
  assert.deepEqual(h.memory.closedPullRequests, []);
  const record = await openStore(h.db.url).getRangeReview(range.id);
  assert.equal(record!.comparisonSha, range.comparisonSha);
  assert.equal(record!.state, "in-progress");

  publish.open();
  await waitFor(
    async () => (await timeline(h, `rangeReviewId=${range.id}`))[0]!.republish === null,
    "补发结束",
  );
  assert.equal((await advance()).status, 202);
  await h.settledAtLeast(2);
  assert.equal((await h.api("POST", `/range-reviews/${range.id}/complete`)).status, 200);
});

test("定时检查遇到正在补发:记「有轮次在跑」,不推进", async () => {
  const day = 24 * 60 * 60 * 1000;
  let now = Date.parse("2026-12-22T09:00:00.000Z");
  const { h, publishing } = await harness({ now: () => now, scheduledCheckTickMs: 25 });
  const range = await startRangeReview<Range>(h);
  const runId = await rangeRunId(h, range.id);
  const next = h.repo.pushToHead({ "src/answer.ts": "export const answer = 3;\n" });
  const enabled = await h.api("PUT", `/range-reviews/${range.id}/daily-increment`, {
    enabled: true,
    branch: "feature",
  });
  assert.equal(enabled.status, 200);
  const publish = gate();
  publishing.mode = "ok";
  publishing.gate = publish.wait;
  assert.equal((await h.api("POST", `/runs/${runId}/republish`)).status, 202);

  now += day;
  await h.scheduledChecksAtLeast(1);
  assert.equal(h.scheduledChecks[0]!.result, "run-in-flight");
  assert.equal(h.repo.branchSha(range.headBranch), range.comparisonSha);

  // 第二天补发早已结束,照常跟上。
  publish.open();
  await waitFor(
    async () => (await timeline(h, `rangeReviewId=${range.id}`))[0]!.republish === null,
    "补发结束",
  );
  now += day;
  await h.scheduledChecksAtLeast(2);
  assert.equal(h.scheduledChecks[1]!.result, "advanced");
  await h.settledAtLeast(2);
  assert.equal(h.repo.branchSha(range.headBranch), next);
});

test("审查完成正在进行时补发 409;收尾失败即放开,补发照常", async () => {
  const { h, publishing } = await harness();
  const range = await startRangeReview<Range>(h);
  const runId = await rangeRunId(h, range.id);
  const reached = gate();
  const close = gate();
  publishing.closing = async () => {
    reached.open();
    await close.wait;
    throw new Error("Gitea 回 500");
  };
  const completing = h.api("POST", `/range-reviews/${range.id}/complete`);
  await reached.wait;
  await refused(await h.api("POST", `/runs/${runId}/republish`), 409, /审查完成,等它结束再补发/);
  close.open();
  assert.equal((await completing).status, 502);

  publishing.mode = "ok";
  assert.equal((await h.api("POST", `/runs/${runId}/republish`)).status, 202);
  await waitFor(
    async () => (await timeline(h, `rangeReviewId=${range.id}`))[0]!.republish === null,
    "补发结束",
  );
  // 成功那条路也放开:之后拦补发的是「已经审查完成」,不是占位。
  publishing.closing = undefined;
  assert.equal((await h.api("POST", `/range-reviews/${range.id}/complete`)).status, 200);
  await refused(await h.api("POST", `/runs/${runId}/republish`), 409, /已经审查完成/);
});

test("首次发布期间:时间线是正在发布,重跑、补发、推进、审查完成都 409,失败后变成可补发", async () => {
  const day = 24 * 60 * 60 * 1000;
  let now = Date.parse("2026-12-22T09:00:00.000Z");
  const { h, publishing } = await harness({ now: () => now, scheduledCheckTickMs: 25 });
  const range = await startRangeReview<Range>(h);
  const scope = `rangeReviewId=${range.id}`;
  const next = h.repo.pushToHead({ "src/answer.ts": "export const answer = 3;\n" });
  const publish = gate();
  publishing.gate = publish.wait;
  assert.equal(
    (await h.api("POST", "/rerun", { rangeReviewId: range.id, mode: "full" })).status,
    202,
  );
  await waitFor(
    async () => (await timeline(h, scope)).at(-1)!.republish === "running",
    "第二轮走到发布",
  );
  const entry = (await timeline(h, scope)).at(-1)!;
  assert.notEqual(entry.finishedAt, null);
  assert.equal(entry.failure, null);

  const busy = /正在发布评论/;
  await refused(await h.api("POST", "/rerun", { rangeReviewId: range.id, mode: "full" }), 409, busy);
  await refused(await h.api("POST", `/runs/${entry.runId}/republish`), 409, busy);
  await refused(
    await h.api("POST", `/range-reviews/${range.id}/advance`, { comparison: next }),
    409,
    busy,
  );
  await refused(await h.api("POST", `/range-reviews/${range.id}/complete`), 409, busy);
  assert.deepEqual(h.memory.closedPullRequests, []);
  assert.equal(
    (
      await h.api("PUT", `/range-reviews/${range.id}/daily-increment`, {
        enabled: true,
        branch: "feature",
      })
    ).status,
    200,
  );
  now += day;
  await h.scheduledChecksAtLeast(1);
  assert.equal(h.scheduledChecks[0]!.result, "run-in-flight");
  assert.equal(h.repo.branchSha(range.headBranch), range.comparisonSha);

  publish.open();
  await h.settledAtLeast(2);
  assert.equal((await timeline(h, scope)).at(-1)!.republish, "available");
});

test("PR 阶段首次发布期间:投递开的那一轮同样挡重跑,新 commit 的投递照常开轮", async () => {
  const { h, publishing } = await harness();
  const publish = gate();
  publishing.mode = "ok";
  publishing.gate = publish.wait;
  // 投递开的轮次没有进程内登记,挡得住重跑的只有库里那一份。
  assert.equal((await h.deliverViaHook(h.repo.headSha)).status, 200);
  await waitFor(async () => (await timeline(h))[0]?.republish === "running", "走到发布");
  await refused(await h.api("POST", "/rerun", { ...TARGET, mode: "full" }), 409, /正在发布评论/);

  const next = h.repo.pushToHead({ "src/answer.ts": "export const answer = 3;\n" });
  h.memory.pullRequest.headSha = next;
  assert.equal((await h.deliverViaHook(next)).status, 200);
  await waitFor(async () => (await timeline(h)).length === 2, "新 commit 开出第二轮");

  publish.open();
  await h.settledAtLeast(2);
  assert.deepEqual((await timeline(h)).map((entry) => entry.republish), [null, null]);
});
