/**
 * 仓库注册与移除全流程(issue #31)。
 *
 * 三条缝各就各位:面板 API 走真实 HTTP,hook 操作打到假 Gitea HTTP server,评审
 * 记录落在一次性 PostgreSQL 库。投递用「从假 Gitea 读回的 hook secret 与 ?k=」来签——注册
 * 写进 hook 的 Key 与准入认的 Key 必须是同一把,这条链路本身就是被测行为。
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import type { ReviewerSpec } from "../src/config.ts";
import { openStore } from "../src/review/store/index.ts";
import { createWebhookServer } from "../src/webhook/server.ts";
import {
  confirmEmptyRuleSet,
  makeCacheDir,
  makeTestDatabase,
  testCleanups,
  withTestDb,
} from "./support/git-fixture.ts";
import {
  GITEA_REPO,
  HARNESS_PR as PR,
  PANEL_ADMIN_PASSWORD as ADMIN_PASSWORD,
  PANEL_ADMIN_USERNAME as ADMIN_USERNAME,
  PANEL_BASE_URL as BASE_URL,
  PANEL_CREDENTIAL_MASTER_KEY,
  type PanelHarness,
  seedAvailableModelService,
  startPanelHarness,
  startReadyPanelHarness,
} from "./support/panel-harness.ts";
import { putGlobalSettings } from "./support/store-seed.ts";

const cleanups = testCleanups();

const startHarness = (): ReturnType<typeof startReadyPanelHarness> => startReadyPanelHarness();

test("注册建好 hook,种子 PR 的投递被受理并跑完审查", async () => {
  const h = await startHarness();

  const register = await h.api("POST", "/repos", { owner: PR.owner, repo: PR.repo });
  assert.equal(register.status, 201);
  assert.deepEqual(await register.json(), {
    repoId: GITEA_REPO.id,
    owner: PR.owner,
    repo: PR.repo,
    generation: 1,
  });
  await confirmEmptyRuleSet(h.db.url, GITEA_REPO.id);

  // hook 由面板建出:URL 带 ?k=1、secret 是 64 位十六进制 Key、窄订阅、显式激活。
  assert.equal(h.gitea.hooks.length, 1);
  const hook = h.gitea.hooks[0]!;
  assert.equal(hook.config.url, `${BASE_URL}/webhook?k=1`);
  assert.match(hook.config.secret!, /^[0-9a-f]{64}$/);
  assert.equal(hook.active, true);
  // 载荷里发的是窄订阅哨兵;读回形态(events)则是展开后的裸 pull_request。
  assert.deepEqual([...hook.requestedEvents].sort(), [
    "pull_request_only",
    "pull_request_sync",
  ]);

  // 用 hook 里的 secret 签投递——面板写的 Key 与准入认的 Key 是同一把。
  assert.equal((await h.deliverViaHook("sha-1")).status, 200);
  await h.settledAtLeast(1);
  assert.equal(h.settled[0]!.error, undefined);
  assert.deepEqual(h.dispatched, [PR]);
});

test("bot 权限不足时注册被拒,响应说明缺什么", async () => {
  const h = await startHarness();
  h.gitea.control.admin = false;

  const register = await h.api("POST", "/repos", { owner: PR.owner, repo: PR.repo });

  assert.equal(register.status, 403);
  const body = (await register.json()) as { error: string };
  assert.match(body.error, /admin/);
  assert.deepEqual(h.gitea.hooks, []);
  assert.deepEqual(await (await h.api("GET", "/repos")).json(), []);
});

test("重复注册回 409", async () => {
  const h = await startHarness();

  assert.equal((await h.api("POST", "/repos", { owner: PR.owner, repo: PR.repo })).status, 201);
  const again = await h.api("POST", "/repos", { owner: PR.owner, repo: PR.repo });

  assert.equal(again.status, 409);
  assert.equal(h.gitea.hooks.length, 1);
});

test("移除删掉 hook 并摘注册表,历史保留,投递从此 401", async () => {
  const h = await startHarness();
  assert.equal((await h.api("POST", "/repos", { owner: PR.owner, repo: PR.repo })).status, 201);
  await confirmEmptyRuleSet(h.db.url, GITEA_REPO.id);
  assert.equal((await h.deliverViaHook("sha-1")).status, 200);
  await h.settledAtLeast(1);

  // 移除前快照签名材料——移除后 hooks 清空,重放同一份凭据要证明它已失效。
  const hook = h.gitea.hooks[0]!;
  const snapshot = { url: hook.config.url!, secret: hook.config.secret! };

  const removal = await h.api("DELETE", `/repos/${GITEA_REPO.id}`);
  assert.equal(removal.status, 204);
  assert.deepEqual(h.gitea.hooks, []);
  assert.deepEqual(await (await h.api("GET", "/repos")).json(), []);

  // 曾经合法的凭据现在按未注册拒掉。
  assert.equal((await h.deliverViaHook("sha-2", snapshot)).status, 401);

  // 评审记录一行不动:模型选型的历史不因下线而断。
  await withTestDb(h.db.url, async (sql) => {
    const [row] = await sql(
      "SELECT COUNT(*) AS count FROM review_run WHERE owner = $1 AND repo = $2",
      PR.owner,
      PR.repo,
    );
    assert.equal(Number(row!["count"]), 1);
  });
});

test("hook 删除失败时移除被阻止,注册保持原样", async () => {
  const h = await startHarness();
  assert.equal((await h.api("POST", "/repos", { owner: PR.owner, repo: PR.repo })).status, 201);
  await confirmEmptyRuleSet(h.db.url, GITEA_REPO.id);
  h.gitea.control.failDelete = true;

  const removal = await h.api("DELETE", `/repos/${GITEA_REPO.id}`);

  assert.equal(removal.status, 502);
  assert.equal(h.gitea.hooks.length, 1);
  const list = (await (await h.api("GET", "/repos")).json()) as unknown[];
  assert.equal(list.length, 1);
  // 注册未被摘掉,投递照常受理。
  assert.equal((await h.deliverViaHook("sha-3")).status, 200);
});

test("配置了模型覆盖的仓库,Review Run 用覆盖后的组合", async () => {
  const h = await startPanelHarness();
  await seedAvailableModelService(h, "test", ["global-model", "override-model"]);
  const override: ReviewerSpec[] = [
    { provider: "test", model: "override-model" },
  ];

  assert.equal(
    (await h.api("POST", "/repos", { owner: PR.owner, repo: PR.repo, reviewers: override }))
      .status,
    201,
  );
  await confirmEmptyRuleSet(h.db.url, GITEA_REPO.id);
  assert.equal((await h.deliverViaHook("sha-1")).status, 200);
  await h.settledAtLeast(1);
  assert.equal(h.settled[0]!.error, undefined);

  // 组装只在 Review Run 开始时发生一次,用的是覆盖组合。落库的执行结果归属覆盖后的
  // 模型,不见全局模型。
  assert.deepEqual(
    h.runtimePlans.map((plans) => plans.map((plan) => plan.spec)),
    [override],
  );
  await withTestDb(h.db.url, async (sql) => {
    const rows = await sql("SELECT model FROM reviewer_outcome");
    assert.deepEqual(
      rows.map((row) => row["model"]),
      ["override-model"],
    );
  });
});

/**
 * 仓库配置整块保存(issue #302、#303)。模型覆盖、辅助模型覆盖与最低报告等级在一个端点
 * 里一次写完,带整块版本号;三项都是可空即跟随全局的全量替换。
 */
type RepoSettingsRow = {
  repoId: number;
  reviewers: unknown;
  auxiliaryModel: unknown;
  minReportSeverity: unknown;
  defaultBranch: unknown;
  autoReviewBranches: unknown;
  globalMinReportSeverity: unknown;
  settingsVersion: number;
};

const repoSettingsRow = async (h: PanelHarness): Promise<Omit<RepoSettingsRow, "repoId">> => {
  const rows = (await (await h.api("GET", "/repos")).json()) as RepoSettingsRow[];
  const row = rows.find((entry) => entry.repoId === GITEA_REPO.id)!;
  return {
    reviewers: row.reviewers,
    auxiliaryModel: row.auxiliaryModel,
    minReportSeverity: row.minReportSeverity,
    defaultBranch: row.defaultBranch,
    autoReviewBranches: row.autoReviewBranches,
    globalMinReportSeverity: row.globalMinReportSeverity,
    settingsVersion: row.settingsVersion,
  };
};

/** 生效辅助模型的只读投影(issue #303):面板拿它显示知识任务将用哪一处模型。 */
type AuxiliaryModelView = {
  identity: string | null;
  thinkingLevel: string | null;
  source: "repo" | "global" | "first-reviewer" | null;
  available: boolean;
  unavailableReason: string | null;
};

const auxiliaryModelView = async (h: PanelHarness): Promise<AuxiliaryModelView> => {
  const response = await h.api("GET", `/repos/${GITEA_REPO.id}/auxiliary-model`);
  assert.equal(response.status, 200);
  return (await response.json()) as AuxiliaryModelView;
};

test("仓库配置一次写两项:版本加一、null 即跟随全局、坏取值 400 一项都不写", async () => {
  const h = await startPanelHarness();
  await seedAvailableModelService(h, "test", ["global-model", "swapped-model"]);
  assert.equal((await h.api("POST", "/repos", { owner: PR.owner, repo: PR.repo })).status, 201);
  await confirmEmptyRuleSet(h.db.url, GITEA_REPO.id);

  // 刚注册即两项都跟随全局,整块版本号从 0 起。
  assert.deepEqual(await repoSettingsRow(h), {
    reviewers: null,
    auxiliaryModel: null,
    minReportSeverity: null,
    defaultBranch: null,
    autoReviewBranches: null,
    globalMinReportSeverity: "P2",
    settingsVersion: 0,
  });

  const put = (body: unknown): Promise<Response> =>
    h.api("PUT", `/repos/${GITEA_REPO.id}/settings`, body);
  const override: ReviewerSpec[] = [{ provider: "test", model: "swapped-model" }];

  const saved = await put({
    reviewers: override,
    auxiliaryModel: null,
    minReportSeverity: "P1",
    defaultBranch: null,
    autoReviewBranches: null,
    expectedVersion: 0,
  });
  const savedBody = await saved.json();
  assert.equal(saved.status, 200, JSON.stringify(savedBody));
  assert.deepEqual(savedBody, { settingsVersion: 1 });
  assert.deepEqual(await repoSettingsRow(h), {
    reviewers: override,
    auxiliaryModel: null,
    minReportSeverity: "P1",
    defaultBranch: null,
    autoReviewBranches: null,
    globalMinReportSeverity: "P2",
    settingsVersion: 1,
  });

  // 注册后的下一次投递真实生效:用的是覆盖后的模型。
  assert.equal((await h.deliverViaHook("sha-1")).status, 200);
  await h.settledAtLeast(1);
  await withTestDb(h.db.url, async (sql) => {
    const models = (await sql("SELECT model FROM reviewer_outcome")).map((row) => row["model"]);
    assert.deepEqual(models, ["swapped-model"]);
  });

  // 坏取值整次拒绝:版本与两项原样不动。跟随全局那一份写在这里,逐例只换要试的那一格。
  const follow = {
    reviewers: null,
    auxiliaryModel: null,
    minReportSeverity: null,
    defaultBranch: null,
    autoReviewBranches: null,
    expectedVersion: 1,
  };
  for (
    const body of [
      { ...follow, reviewers: [{ provider: "x" }] },
      { ...follow, minReportSeverity: "P3" },
      { ...follow, expectedVersion: "1" },
      { reviewers: null, auxiliaryModel: null, defaultBranch: null, autoReviewBranches: null, expectedVersion: 1 },
      { auxiliaryModel: null, minReportSeverity: null, defaultBranch: null, autoReviewBranches: null, expectedVersion: 1 },
      // 五项必给:少了辅助模型那一项同样整次拒收。
      { reviewers: null, minReportSeverity: null, defaultBranch: null, autoReviewBranches: null, expectedVersion: 1 },
      // 默认分支那一项同律(issue #350)。
      { reviewers: null, auxiliaryModel: null, minReportSeverity: null, autoReviewBranches: null, expectedVersion: 1 },
      // 自动评审分支同律(ADR 0038)。
      { reviewers: null, auxiliaryModel: null, minReportSeverity: null, defaultBranch: null, expectedVersion: 1 },
      // 辅助模型是一处模型引用,不是列表。
      { ...follow, auxiliaryModel: [] },
      // 默认分支要是一条分支名或 null,空白不算。
      { ...follow, defaultBranch: "   " },
      { ...follow, defaultBranch: 7 },
      // 自动评审分支要么是 null,要么至少一条不含空白的写法。
      { ...follow, autoReviewBranches: [] },
      { ...follow, autoReviewBranches: ["dev", " "] },
      { ...follow, autoReviewBranches: ["release 1"] },
      { ...follow, autoReviewBranches: "dev" },
    ]
  ) {
    const rejected = await put(body);
    assert.equal(rejected.status, 400, `${JSON.stringify(body)} 应该被拒`);
  }
  assert.deepEqual(await repoSettingsRow(h), {
    reviewers: override,
    auxiliaryModel: null,
    minReportSeverity: "P1",
    defaultBranch: null,
    autoReviewBranches: null,
    globalMinReportSeverity: "P2",
    settingsVersion: 1,
  });

  // 两项一起清成 null,回到跟随全局。
  const cleared = await put({
    reviewers: null,
    auxiliaryModel: null,
    minReportSeverity: null,
    defaultBranch: null,
    autoReviewBranches: null,
    expectedVersion: 1,
  });
  assert.equal(cleared.status, 200);
  assert.deepEqual(await repoSettingsRow(h), {
    reviewers: null,
    auxiliaryModel: null,
    minReportSeverity: null,
    defaultBranch: null,
    autoReviewBranches: null,
    globalMinReportSeverity: "P2",
    settingsVersion: 2,
  });

  // 未注册仓库 404。
  assert.equal(
    (
      await h.api("PUT", "/repos/999/settings", {
        reviewers: null,
        auxiliaryModel: null,
        minReportSeverity: null,
        defaultBranch: null,
        autoReviewBranches: null,
        expectedVersion: 0,
      })
    ).status,
    404,
  );
});

test("默认分支:设成仓库真有的一条即读得回来,远端没有的那条整次不写", async () => {
  const h = await startReadyPanelHarness({ registerRepo: true });
  const put = (body: unknown): Promise<Response> =>
    h.api("PUT", `/repos/${GITEA_REPO.id}/settings`, body);
  const follow = {
    reviewers: null,
    auxiliaryModel: null,
    minReportSeverity: null,
    autoReviewBranches: null,
  };

  // 刚注册即跟随 Gitea 的默认分支。
  assert.equal((await repoSettingsRow(h)).defaultBranch, null);

  // 夹具仓库真有 `feature` 这一条:收下,版本加一。
  const saved = await put({ ...follow, defaultBranch: "feature", expectedVersion: 0 });
  assert.equal(saved.status, 200, await saved.text());
  assert.deepEqual(await repoSettingsRow(h), {
    reviewers: null,
    auxiliaryModel: null,
    minReportSeverity: null,
    defaultBranch: "feature",
    autoReviewBranches: null,
    globalMinReportSeverity: "P2",
    settingsVersion: 1,
  });

  // 远端没有的那一条:400 说清是哪个仓库没有哪条分支,版本与四项一格不动。
  const unknown = await put({ ...follow, defaultBranch: "release/9", expectedVersion: 1 });
  assert.equal(unknown.status, 400);
  assert.deepEqual(await unknown.json(), {
    error: `${GITEA_REPO.owner}/${GITEA_REPO.repo} 没有分支 release/9,核对后再保存`,
  });
  assert.equal((await repoSettingsRow(h)).defaultBranch, "feature");
  assert.equal((await repoSettingsRow(h)).settingsVersion, 1);

  // 版本过期时回的那一份带上此刻的默认分支:面板据它换基线。
  const stale = await put({ ...follow, defaultBranch: "main", expectedVersion: 0 });
  assert.equal(stale.status, 409);
  assert.deepEqual((await stale.json()) as unknown, {
    error: "这个仓库的配置已经被其他人修改，请核对后再保存",
    current: {
      reviewers: null,
      auxiliaryModel: null,
      minReportSeverity: null,
      defaultBranch: "feature",
      autoReviewBranches: null,
      settingsVersion: 1,
    },
  });

  // 清成 null 即回到跟随 Gitea 的默认分支。
  assert.equal((await put({ ...follow, defaultBranch: null, expectedVersion: 1 })).status, 200);
  assert.equal((await repoSettingsRow(h)).defaultBranch, null);
});

test("自动评审分支:去空白去重后落库,列表与 409 都带得出,清成 null 即所有分支", async () => {
  const h = await startPanelHarness();
  await seedAvailableModelService(h, "test", ["global-model"]);
  assert.equal((await h.api("POST", "/repos", { owner: PR.owner, repo: PR.repo })).status, 201);
  const put = (autoReviewBranches: unknown, expectedVersion: number): Promise<Response> =>
    h.api("PUT", `/repos/${GITEA_REPO.id}/settings`, {
      reviewers: null,
      auxiliaryModel: null,
      minReportSeverity: null,
      defaultBranch: null,
      autoReviewBranches,
      expectedVersion,
    });

  assert.equal((await put([" dev ", "release/*", "dev"], 0)).status, 200);
  assert.deepEqual((await repoSettingsRow(h)).autoReviewBranches, ["dev", "release/*"]);

  const stale = await put(null, 0);
  assert.equal(stale.status, 409);
  const { current } = (await stale.json()) as { current: { autoReviewBranches: unknown } };
  assert.deepEqual(current.autoReviewBranches, ["dev", "release/*"]);

  assert.equal((await put(null, 1)).status, 200);
  assert.equal((await repoSettingsRow(h)).autoReviewBranches, null);
});

test("仓库配置的期望版本过期即 409,响应带当前值", async () => {
  const h = await startPanelHarness();
  await seedAvailableModelService(h, "test", ["global-model", "swapped-model"]);
  assert.equal((await h.api("POST", "/repos", { owner: PR.owner, repo: PR.repo })).status, 201);
  const override: ReviewerSpec[] = [{ provider: "test", model: "swapped-model" }];
  const put = (body: unknown): Promise<Response> =>
    h.api("PUT", `/repos/${GITEA_REPO.id}/settings`, body);

  assert.equal(
    (await put({
      reviewers: override,
      auxiliaryModel: null,
      minReportSeverity: "P0",
      defaultBranch: null,
      autoReviewBranches: null,
      expectedVersion: 0,
    })).status,
    200,
  );

  // 另一个人拿着旧版本号再保存:整次拒绝,库里仍是先写成的那一份。
  const stale = await put({
    reviewers: null,
    auxiliaryModel: null,
    minReportSeverity: "P2",
    defaultBranch: null,
    autoReviewBranches: null,
    expectedVersion: 0,
  });
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), {
    error: "这个仓库的配置已经被其他人修改，请核对后再保存",
    current: {
      reviewers: override,
      auxiliaryModel: null,
      minReportSeverity: "P0",
      defaultBranch: null,
      autoReviewBranches: null,
      settingsVersion: 1,
    },
  });
  assert.deepEqual(await repoSettingsRow(h), {
    reviewers: override,
    auxiliaryModel: null,
    minReportSeverity: "P0",
    defaultBranch: null,
    autoReviewBranches: null,
    globalMinReportSeverity: "P2",
    settingsVersion: 1,
  });

  // 版本先核、再问模型可用性:过期的那一份里即使还带着失效模型,回的也是带当前值的
  // 409——先报失效模型会让人对着一份已经过期的表单去改模型。
  const staleWithMissingModel = await put({
    reviewers: [{ provider: "test", model: "ghost" }],
    auxiliaryModel: null,
    minReportSeverity: "P2",
    defaultBranch: null,
    autoReviewBranches: null,
    expectedVersion: 0,
  });
  assert.equal(staleWithMissingModel.status, 409);
  assert.deepEqual((await staleWithMissingModel.json()) as unknown, {
    error: "这个仓库的配置已经被其他人修改，请核对后再保存",
    current: {
      reviewers: override,
      auxiliaryModel: null,
      minReportSeverity: "P0",
      defaultBranch: null,
      autoReviewBranches: null,
      settingsVersion: 1,
    },
  });
});

test("仓库覆盖里已有失效模型:只改等级与辅助模型照常保存,改组合仍被拒", async () => {
  const h = await startPanelHarness();
  await seedAvailableModelService(h, "test", ["global-model"]);
  assert.equal((await h.api("POST", "/repos", { owner: PR.owner, repo: PR.repo })).status, 201);
  // 升级前留下的一份覆盖,里面的模型此刻已经失效(播种走库,与 harness 播种全局组合同律)。
  const stale: ReviewerSpec[] = [{ provider: "vanished-service", model: "missing" }];
  await withTestDb(h.db.url, async (sql) => {
    await sql("UPDATE repo SET reviewers = $1 WHERE id = $2", JSON.stringify(stale), GITEA_REPO.id);
  });
  const put = (body: unknown): Promise<Response> =>
    h.api("PUT", `/repos/${GITEA_REPO.id}/settings`, body);
  const auxiliary = { provider: "test", model: "global-model" };

  // 组合原样回传:失效模型门禁的是组合本身的写入,同一份提交里的等级与辅助模型不被连坐。
  const kept = await put({
    reviewers: stale,
    auxiliaryModel: auxiliary,
    minReportSeverity: "P1",
    defaultBranch: null,
    autoReviewBranches: null,
    expectedVersion: 0,
  });
  assert.equal(kept.status, 200, await kept.text());
  assert.deepEqual(await repoSettingsRow(h), {
    reviewers: stale,
    auxiliaryModel: auxiliary,
    minReportSeverity: "P1",
    defaultBranch: null,
    autoReviewBranches: null,
    globalMinReportSeverity: "P2",
    settingsVersion: 1,
  });

  // 动了组合:那一份里还有失效模型,整份仍被拒,一项都不写。
  const changed = await put({
    reviewers: [...stale, { provider: "test", model: "global-model" }],
    auxiliaryModel: auxiliary,
    minReportSeverity: "P0",
    defaultBranch: null,
    autoReviewBranches: null,
    expectedVersion: 1,
  });
  assert.equal(changed.status, 400);
  assert.match(await changed.text(), /模型来源消失/);

  // 辅助模型换成失效的一处:与组合并列同一道,整份同样拒收。
  const badAuxiliary = await put({
    reviewers: stale,
    auxiliaryModel: { provider: "vanished-service", model: "missing" },
    minReportSeverity: "P1",
    defaultBranch: null,
    autoReviewBranches: null,
    expectedVersion: 1,
  });
  assert.equal(badAuxiliary.status, 400);
  assert.match(await badAuxiliary.text(), /模型来源消失/);
  assert.deepEqual(await repoSettingsRow(h), {
    reviewers: stale,
    auxiliaryModel: auxiliary,
    minReportSeverity: "P1",
    defaultBranch: null,
    autoReviewBranches: null,
    globalMinReportSeverity: "P2",
    settingsVersion: 1,
  });
});

test("仓库辅助模型的档位判据与全局同一套:模型不支持的那一档整份拒收", async () => {
  const h = await startPanelHarness();
  // 播种的模型不声明推理能力,它只支持「关闭」。
  await seedAvailableModelService(h, "test", ["global-model"]);
  assert.equal((await h.api("POST", "/repos", { owner: PR.owner, repo: PR.repo })).status, 201);

  const level = await h.api("PUT", `/repos/${GITEA_REPO.id}/settings`, {
    reviewers: null,
    auxiliaryModel: { provider: "test", model: "global-model", thinkingLevel: "high" },
    minReportSeverity: "P1",
    defaultBranch: null,
    autoReviewBranches: null,
    expectedVersion: 0,
  });
  assert.equal(level.status, 400);
  assert.match(await level.text(), /不支持思考档位 high/);
  assert.deepEqual(await repoSettingsRow(h), {
    reviewers: null,
    auxiliaryModel: null,
    minReportSeverity: null,
    defaultBranch: null,
    autoReviewBranches: null,
    globalMinReportSeverity: "P2",
    settingsVersion: 0,
  }, "被拒的那一次一项都不写");

  // 它支持的那一档收得下。
  const off = await h.api("PUT", `/repos/${GITEA_REPO.id}/settings`, {
    reviewers: null,
    auxiliaryModel: { provider: "test", model: "global-model" },
    minReportSeverity: null,
    defaultBranch: null,
    autoReviewBranches: null,
    expectedVersion: 0,
  });
  assert.equal(off.status, 200, await off.text());
});

test("模型覆盖与最低报告等级的旧端点回没有这个端点", async () => {
  const h = await startPanelHarness();
  await seedAvailableModelService(h, "test", ["global-model"]);
  assert.equal((await h.api("POST", "/repos", { owner: PR.owner, repo: PR.repo })).status, 201);

  for (
    const [path, body] of [
      [`/repos/${GITEA_REPO.id}/reviewers`, { reviewers: null }],
      [`/repos/${GITEA_REPO.id}/min-report-severity`, { minReportSeverity: null }],
    ] as const
  ) {
    const response = await h.api("PUT", path, body);
    assert.equal(response.status, 404, path);
    assert.deepEqual(await response.json(), { error: "没有这个端点" });
  }
});

test("辅助模型三级解析:仓库覆盖 ?? 全局 ?? 生效组合第一个,换了组合退路跟着变", async () => {
  const h = await startPanelHarness();
  await seedAvailableModelService(h, "test", ["global-model", "swapped-model"]);
  await seedAvailableModelService(h, "think", ["deep"], { reasoning: true });
  assert.equal((await h.api("POST", "/repos", { owner: PR.owner, repo: PR.repo })).status, 201);
  const override: ReviewerSpec[] = [{ provider: "test", model: "swapped-model" }];

  // 两处都没设:退回这个仓库生效模型组合的第一个,眼下即全局组合的第一个。
  assert.deepEqual(await auxiliaryModelView(h), {
    identity: "test:global-model",
    thinkingLevel: null,
    source: "first-reviewer",
    available: true,
    unavailableReason: null,
  });

  // 仓库换了模型覆盖、两处仍没设辅助模型:退路跟着换成覆盖组合的第一个。
  assert.equal(
    (await h.api("PUT", `/repos/${GITEA_REPO.id}/settings`, {
      reviewers: override,
      auxiliaryModel: null,
      minReportSeverity: null,
      defaultBranch: null,
      autoReviewBranches: null,
      expectedVersion: 0,
    })).status,
    200,
  );
  assert.deepEqual(await auxiliaryModelView(h), {
    identity: "test:swapped-model",
    thinkingLevel: null,
    source: "first-reviewer",
    available: true,
    unavailableReason: null,
  });

  // 全局设了一处:它盖过组合第一个,档位跟着这一处走。
  const settings = (await (await h.api("GET", "/settings")).json()) as {
    reviewers: unknown;
    version: number;
  };
  assert.equal(
    (await h.api("PUT", "/settings", {
      reviewers: settings.reviewers,
      auxiliaryModel: { provider: "think", model: "deep", thinkingLevel: "medium" },
      maxChangedLinesPerBatch: null,
      maxParallelBatches: null,
      maxFilesPerBatch: null,
      maxEvidenceCallsPerBatch: null,
      minReportSeverity: null,
      expectedVersion: settings.version,
    })).status,
    200,
  );
  assert.deepEqual(await auxiliaryModelView(h), {
    identity: "think:deep",
    thinkingLevel: "medium",
    source: "global",
    available: true,
    unavailableReason: null,
  });

  // 仓库自己设一处:它盖过全局。
  assert.equal(
    (await h.api("PUT", `/repos/${GITEA_REPO.id}/settings`, {
      reviewers: override,
      auxiliaryModel: { provider: "test", model: "swapped-model" },
      minReportSeverity: null,
      defaultBranch: null,
      autoReviewBranches: null,
      expectedVersion: 1,
    })).status,
    200,
  );
  assert.deepEqual(await auxiliaryModelView(h), {
    identity: "test:swapped-model",
    thinkingLevel: null,
    source: "repo",
    available: true,
    unavailableReason: null,
  });
  assert.deepEqual((await repoSettingsRow(h)).auxiliaryModel, {
    provider: "test",
    model: "swapped-model",
  });
});

test("仓库覆盖只接受可用候选，失效保存项仍能移除或清为跟随全局", async () => {
  const h = await startHarness();
  await seedAvailableModelService(h, "repo-healthy", ["keep"]);
  await seedAvailableModelService(h, "repo-broken", ["saved"]);

  await withTestDb(h.db.url, async (sql) => {
    await sql(
      `UPDATE model_service_credential
          SET state = 'pending-reverification', verified_at = NULL,
              validation_model = NULL, verification_source = NULL
        WHERE provider = $1`,
      "repo-broken",
    );
  });

  const invalidRegister = await h.api("POST", "/repos", {
    owner: PR.owner,
    repo: PR.repo,
    reviewers: [{ provider: "vanished-repo-service", model: "missing" }],
  });
  assert.equal(invalidRegister.status, 400);
  assert.match(await invalidRegister.text(), /模型来源消失/);
  assert.deepEqual(h.gitea.hooks, [], "候选校验应先于注册与 hook 副作用");

  assert.equal((await h.api("POST", "/repos", { owner: PR.owner, repo: PR.repo })).status, 201);
  const selected = [
    { provider: "repo-healthy", model: "keep" },
    { provider: "repo-broken", model: "saved" },
    { provider: "vanished-repo-service", model: "missing" },
  ];
  const serviceState = async () => {
    const store = openStore(h.db.url);
    return {
      services: await store.listModelServices(),
      supplements: await store.listModelSupplements(),
    };
  };
  const before = await serviceState();

  const blocked = await h.api("PUT", `/repos/${GITEA_REPO.id}/settings`, {
    reviewers: selected,
    auxiliaryModel: null,
    minReportSeverity: null,
    defaultBranch: null,
    autoReviewBranches: null,
    expectedVersion: 0,
  });
  assert.equal(blocked.status, 400);
  assert.match(await blocked.text(), /模型凭据不可用.*模型来源消失/);

  const saved = await h.api("PUT", `/repos/${GITEA_REPO.id}/settings`, {
    reviewers: [selected[0]],
    auxiliaryModel: null,
    minReportSeverity: null,
    defaultBranch: null,
    autoReviewBranches: null,
    expectedVersion: 0,
  });
  assert.equal(saved.status, 200);
  const rowsAfterSave = (await (await h.api("GET", "/repos")).json()) as {
    repoId: number;
    reviewers: unknown;
  }[];
  assert.deepEqual(rowsAfterSave.find((repo) => repo.repoId === GITEA_REPO.id)?.reviewers, [
    { provider: "repo-healthy", model: "keep" },
  ]);
  assert.deepEqual(await serviceState(), before, "覆盖写入不得创建、删除或改写模型服务与来源");

  assert.equal(
    (
      await h.api("PUT", `/repos/${GITEA_REPO.id}/settings`, {
        reviewers: null,
        auxiliaryModel: null,
        minReportSeverity: null,
        defaultBranch: null,
        autoReviewBranches: null,
        expectedVersion: 1,
      })
    ).status,
    200,
  );
  const rowsAfterClear = (await (await h.api("GET", "/repos")).json()) as {
    repoId: number;
    reviewers: unknown;
  }[];
  assert.equal(rowsAfterClear.find((repo) => repo.repoId === GITEA_REPO.id)?.reviewers, null);
  assert.deepEqual(await serviceState(), before);
});

test("仓库列表带累计量,按最近活动排序,没跑过的排最后", async () => {
  const h = await startHarness();
  assert.equal((await h.api("POST", "/repos", { owner: PR.owner, repo: PR.repo })).status, 201);
  await confirmEmptyRuleSet(h.db.url, GITEA_REPO.id);
  assert.equal((await h.deliverViaHook("sha-1")).status, 200);
  await h.settledAtLeast(1);

  // 另外两个仓库直接种进库(一次性 PostgreSQL 库是既定测试缝):一个活动时间在遥远的未来,
  // 一个从没跑过 Review Run。
  const seed = openStore(h.db.url);
  await seed.registerRepo({ repoId: 555, owner: "acme", repo: "gadgets", generation: 1, key: "kb" });
  await seed.startRun({
    owner: "acme",
    repo: "gadgets",
    pullNumber: 1,
    headSha: "sha-b",
    startedAt: "9999-01-01T00:00:00.000Z",
    changedFiles: 1,
    changedLines: 1,
    batchCount: 1,
    reviewerPins: [],
  });
  await seed.registerRepo({ repoId: 556, owner: "acme", repo: "sprockets", generation: 1, key: "kc" });

  const list = (await (await h.api("GET", "/repos")).json()) as {
    repoId: number;
    runCount: number;
    findingCount: number;
    lastActivity: string | null;
  }[];
  assert.deepEqual(
    list.map((row) => row.repoId),
    [555, GITEA_REPO.id, 556],
  );
  assert.equal(list[1]!.runCount, 1);
  assert.equal(list[1]!.findingCount, 0);
  assert.notEqual(list[1]!.lastActivity, null);
  assert.equal(list[2]!.runCount, 0);
  assert.equal(list[2]!.lastActivity, null);
});

test("建 hook 失败时注册回滚,不留哑仓库", async () => {
  const h = await startHarness();
  h.gitea.control.failCreate = true;

  const register = await h.api("POST", "/repos", { owner: PR.owner, repo: PR.repo });
  assert.equal(register.status, 502);
  assert.deepEqual(await (await h.api("GET", "/repos")).json(), []);

  // 回滚干净:故障排除后同一仓库能直接重新注册,不撞 409。
  h.gitea.control.failCreate = false;
  assert.equal((await h.api("POST", "/repos", { owner: PR.owner, repo: PR.repo })).status, 201);
});

test("注册入参不合法回 400:body 形状与模型覆盖各一档", async () => {
  const h = await startHarness();

  assert.equal((await h.api("POST", "/repos", { owner: PR.owner })).status, 400);
  const badOverride = await h.api("POST", "/repos", {
    owner: PR.owner,
    repo: PR.repo,
    reviewers: [{ provider: "test" }],
  });
  assert.equal(badOverride.status, 400);
  assert.match(((await badOverride.json()) as { error: string }).error, /model/);
  assert.deepEqual(h.gitea.hooks, []);
});

test("Gitea 上残留本服务的旧 hook 时,代次取最大 +1,旧 hook 不动", async () => {
  const h = await startHarness();
  h.gitea.hooks.push({
    id: 99,
    config: { url: `${BASE_URL}/webhook?k=7`, content_type: "json", secret: "stale" },
    events: ["pull_request", "pull_request_sync"],
    requestedEvents: [],
    active: true,
  });

  const register = await h.api("POST", "/repos", { owner: PR.owner, repo: PR.repo });

  assert.equal(register.status, 201);
  assert.equal(((await register.json()) as { generation: number }).generation, 8);
  assert.deepEqual(
    h.gitea.hooks.map((hook) => hook.config.url),
    [`${BASE_URL}/webhook?k=7`, `${BASE_URL}/webhook?k=8`],
  );
});

test("仓库改名后移除仍按现名删掉 hook,不留孤儿", async () => {
  const h = await startHarness();
  assert.equal((await h.api("POST", "/repos", { owner: PR.owner, repo: PR.repo })).status, 201);
  assert.equal(h.gitea.hooks.length, 1);

  // 改名 + 转移 owner:id 不变,旧路径 404。按旧名寻址会把「改名」误判成「已删」。
  h.gitea.rename("neworg", "renamed");

  const removal = await h.api("DELETE", `/repos/${GITEA_REPO.id}`);
  assert.equal(removal.status, 204);
  assert.deepEqual(h.gitea.hooks, []);
});

test("没配 Gitea 时注册与移除回 500,说明配置缺口", async () => {
  const cache = makeCacheDir();
  const db = await makeTestDatabase();
  cleanups.push(cache.cleanup, db.cleanup);
  await seedAvailableModelService({ db }, "test", ["global-model"]);
  const seed = openStore(db.url);
  assert.equal(await putGlobalSettings(seed, {
    reviewersJson: JSON.stringify([{ provider: "test", model: "global-model" }]),
    maxChangedLinesPerBatch: null,
  }), true);
  const server = await createWebhookServer({
    forges: {},
    buildReviewers: () => [],
    cacheDir: cache.dir,
    store: openStore(db.url),
    dataDir: db.dataDir,
    bootstrapSecret: "panel-repos-bootstrap",
    baseUrl: BASE_URL,
    credentialMasterKey: PANEL_CREDENTIAL_MASTER_KEY,
    panelDist: `${cache.dir}/no-dist`,
    onDelivery: () => {},
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const registered = await fetch(`http://127.0.0.1:${port}/api/users/bootstrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      bootstrap: "panel-repos-bootstrap",
      username: ADMIN_USERNAME,
      password: ADMIN_PASSWORD,
    }),
  });
  assert.equal(registered.status, 201);
  const login = await fetch(`http://127.0.0.1:${port}/api/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: ADMIN_USERNAME, password: ADMIN_PASSWORD }),
  });
  const cookie = login.headers.getSetCookie()[0]!.split(";", 1)[0]!;

  const register = await fetch(`http://127.0.0.1:${port}/api/repos`, {
    method: "POST",
    headers: { cookie },
    body: JSON.stringify({ owner: "a", repo: "b" }),
  });
  assert.equal(register.status, 500);
  assert.match(((await register.json()) as { error: string }).error, /Gitea/);
});
