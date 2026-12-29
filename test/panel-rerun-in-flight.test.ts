/**
 * 重跑的准入闸:同一个审查阶段已经有一轮没结束时回 409,不再并排开出第二轮。
 *
 * 线上一次重跑在反代那一侧超时(504),人又点了一次,同一个阶段的同一个 head 上于是并行
 * 跑了两轮只复核。判据有两半:库里这个阶段有没结束的轮次,以及本进程里已经回了 202、轮次
 * 行还没落库的那一段——`startRun` 在 202 之后才异步跑,只查库挡不住两个几乎同时到的请求。
 *
 * 打在面板 API 的真实 HTTP 缝上(先例 `panel-range-review-rerun`)。最后一条用例把
 * `getPullRequest` 卡住,让「202 已回、行还没落库」那一段真的停在那里:撤掉进程内登记时
 * 它拿到的是两个 202。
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
  type PanelHarnessOptions,
} from "./support/panel-harness.ts";
import { confirmEmptyRuleSet } from "./support/git-fixture.ts";

type RangeReview = { id: number; comparisonSha: string; containerPullNumber: number | null };

/** 注册好仓库、知识集已确认的 harness:这几条用例要的是重跑行为,不是注册门禁。 */
async function harness(options: PanelHarnessOptions = {}): Promise<PanelHarness> {
  const h = await startReadyPanelHarness({ ...options, registerRepo: true });
  await confirmEmptyRuleSet(h.db.url, GITEA_REPO.id);
  return h;
}

/**
 * 落一条停在运行中的轮次(没有结束时间),返回它的 id。两种阶段各由 `rangeReviewId` 分。
 *
 * 用它而不是让真跑一轮挂着:挂着的那一轮会在后面几条用例里一直占着工作副本与计时。
 */
async function seedRunningRun(
  databaseUrl: string,
  stage: { pullNumber: number; rangeReviewId?: number },
): Promise<number> {
  const store = openStore(databaseUrl);
  return await store.startRun({
    owner: GITEA_REPO.owner,
    repo: GITEA_REPO.repo,
    pullNumber: stage.pullNumber,
    ...(stage.rangeReviewId === undefined ? {} : { rangeReviewId: stage.rangeReviewId }),
    headSha: "deadbee",
    startedAt: "2026-11-17T00:00:00.000Z",
    changedFiles: 1,
    changedLines: 2,
    batchCount: 1,
    reviewerPins: [],
  });
}

/** 等到条件成立。卡住的那一段由服务自己在跑,只能轮询它留下来的痕迹。 */
async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`等不到:${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const TARGET = {
  owner: HARNESS_PR.owner,
  repo: HARNESS_PR.repo,
  pullNumber: HARNESS_PR.number,
};

test("PR 阶段有一轮没结束时重跑 409,带上轮次号,不开新的一轮", async () => {
  const h = await harness();
  const running = await seedRunningRun(h.db.url, { pullNumber: HARNESS_PR.number });

  // 默认的只复核模式在这里也回这一句:闸排在「这个阶段有没有可复核的东西」之前,先要看
  // 到的是「还有一轮在跑」。
  const denied = await h.api("POST", "/rerun", TARGET);
  assert.equal(denied.status, 409);
  const { error } = (await denied.json()) as { error: string };
  assert.match(error, new RegExp(`^这个阶段还有一轮没跑完\\(第 ${running} 轮\\),等它结束再重跑$`));
  assert.doesNotMatch(error, /未处置/);

  // 一轮都没开:库里只有种下的那一行,也没有任何一轮跑过。
  assert.equal((await openStore(h.db.url).listRuns({ limit: 30 })).length, 1);
  assert.equal(h.settled.length, 0);
});

test("范围审查阶段有一轮没结束时重跑 409;那一轮结束后同一个阶段又能重跑", async () => {
  const h = await harness();
  const rangeReview = await startRangeReviewRow<RangeReview>(h);
  const container = rangeReview.containerPullNumber;
  assert.notEqual(container, null);
  const running = await seedRunningRun(h.db.url, {
    pullNumber: container!,
    rangeReviewId: rangeReview.id,
  });

  const denied = await h.api("POST", "/rerun", { rangeReviewId: rangeReview.id });
  assert.equal(denied.status, 409);
  assert.match(
    ((await denied.json()) as { error: string }).error,
    new RegExp(`^这个阶段还有一轮没跑完\\(第 ${running} 轮\\),等它结束再重跑$`),
  );
  // 首轮加种下的那一行,没有第三个。
  const store = openStore(h.db.url);
  assert.equal((await store.listRuns({ limit: 30, rangeReviewId: rangeReview.id })).length, 2);
  assert.equal(h.settled.length, 1);

  // 那一轮结束了(重启改判那一档用的是同一个「没有结束时间就算在跑」的判据),闸就开了。
  await store.failInterruptedRuns("服务重启,上一轮没跑完", "2026-11-17T01:00:00.000Z", [running]);
  assert.equal(
    (await h.api("POST", "/rerun", { rangeReviewId: rangeReview.id, mode: "full" })).status,
    202,
  );
  await h.settledAtLeast(2);
});

test("两个并发重跑打同一阶段:恰好一个 202、一个 409", async () => {
  // 卡住后台那一轮读 PR 的那一步:202 已经回了,轮次行还没落库,这正是只查库挡不住的那
  // 一段。第二个请求因此只可能被进程内的登记挡下,而且此时还没有轮次号可报。
  let openRun!: () => void;
  const runGate = new Promise<void>((resolve) => {
    openRun = resolve;
  });
  let prReads = 0;
  const h = await harness({
    wrapForge: (forge) => ({
      ...forge,
      getPullRequest: async (ref) => {
        prReads += 1;
        if (prReads === 2) await runGate;
        return await forge.getPullRequest(ref);
      },
    }),
  });

  const first = await h.api("POST", "/rerun", { ...TARGET, mode: "full" });
  assert.equal(first.status, 202);
  await waitFor(() => prReads === 2, "后台那一轮读到 PR");
  // 行还没落库:库那一侧的判据此刻一句话都说不出,挡住第二个请求的是进程内的登记。
  assert.equal((await openStore(h.db.url).listRuns({ limit: 30 })).length, 0);

  const second = await h.api("POST", "/rerun", { ...TARGET, mode: "full" });
  assert.equal(second.status, 409);
  const { error } = (await second.json()) as { error: string };
  // 还没有轮次号,括号那半句省掉。
  assert.equal(error, "这个阶段还有一轮没跑完,等它结束再重跑");

  openRun();
  await h.settledAtLeast(1);
  // 先回 202 的那一个照常跑完,后到的那个一轮都没开。
  assert.equal((await openStore(h.db.url).listRuns({ limit: 30 })).length, 1);
  assert.equal(h.settled[0]!.error, undefined);
});

test("前一轮正常结束后再重跑 202", async () => {
  const h = await harness();
  assert.equal((await h.api("POST", "/rerun", { ...TARGET, mode: "full" })).status, 202);
  await h.settledAtLeast(1);

  // 第一轮已经收尾:库里有结束时间,进程内的登记也摘掉了。
  assert.equal((await h.api("POST", "/rerun", { ...TARGET, mode: "full" })).status, 202);
  await h.settledAtLeast(2);
  assert.equal((await openStore(h.db.url).listRuns({ limit: 30 })).length, 2);
});

test("别的阶段不受影响:范围审查那一轮在跑不挡 PR 阶段", async () => {
  const h = await harness();
  const rangeReview = await startRangeReviewRow<RangeReview>(h);
  assert.notEqual(rangeReview.containerPullNumber, null);
  await seedRunningRun(h.db.url, {
    pullNumber: rangeReview.containerPullNumber!,
    rangeReviewId: rangeReview.id,
  });

  // 范围审查的轮次同样记着容器 PR 的号,但它属于另一个阶段。
  assert.equal((await h.api("POST", "/rerun", { ...TARGET, mode: "full" })).status, 202);
  await h.settledAtLeast(2);
});

test("别的阶段不受影响:PR 阶段那一轮在跑不挡范围审查", async () => {
  const h = await harness();
  await seedRunningRun(h.db.url, { pullNumber: HARNESS_PR.number });
  const rangeReview = await startRangeReviewRow<RangeReview>(h);

  assert.equal(
    (await h.api("POST", "/rerun", { rangeReviewId: rangeReview.id, mode: "full" })).status,
    202,
  );
  await h.settledAtLeast(2);
});

test("前一轮抛错结束后登记摘掉了,同一个阶段还能再重跑", async () => {
  // 让后台那一轮在开跑之前失败(读 PR 那一步):留下的失败记录已经结束,挡与不挡全看进程内的
  // 登记有没有摘干净。不摘的话这条用例的第二次重跑会是 409。
  let prReads = 0;
  const h = await harness({
    wrapForge: (forge) => ({
      ...forge,
      getPullRequest: async (ref) => {
        prReads += 1;
        if (prReads === 2) throw new Error("Forge 读 PR 挂了");
        return await forge.getPullRequest(ref);
      },
    }),
  });

  assert.equal((await h.api("POST", "/rerun", { ...TARGET, mode: "full" })).status, 202);
  await h.settledAtLeast(1);
  assert.notEqual(h.settled[0]!.error, undefined);
  const [failed, ...rest] = await openStore(h.db.url).listRuns({ limit: 30 });
  assert.equal(rest.length, 0);
  assert.equal(failed!.failed, true);
  assert.notEqual(failed!.finishedAt, null);

  assert.equal((await h.api("POST", "/rerun", { ...TARGET, mode: "full" })).status, 202);
  await h.settledAtLeast(2);
  assert.equal(h.settled[1]!.error, undefined);
  assert.equal((await openStore(h.db.url).listRuns({ limit: 30 })).length, 2);
});

test("重跑还没落库时,同一 head commit 的投递不再并排开一轮;换了 commit 的照审", async () => {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  let prReads = 0;
  const h = await harness({
    wrapForge: (forge) => ({
      ...forge,
      getPullRequest: async (ref) => {
        prReads += 1;
        // 第一次是端点自己读,第二次才是后台那一轮:卡住它,停在「202 已回、行还没落库」。
        if (prReads === 2) await gate;
        return await forge.getPullRequest(ref);
      },
    }),
  });

  assert.equal((await h.api("POST", "/rerun", { ...TARGET, mode: "full" })).status, 202);
  await waitFor(() => prReads === 2, "后台那一轮停在读 PR 上");
  assert.equal((await h.deliverViaHook(h.repo.headSha)).status, 200);
  assert.equal(prReads, 2);
  assert.equal((await h.deliverViaHook("sha-next")).status, 200);
  assert.equal(prReads, 3);

  open();
  await h.settledAtLeast(2);
});
