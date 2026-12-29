/**
 * 开跑之前就失败的那一轮(读不到 pull request、取不回代码、差异过大)也要在评审记录里留下
 * 一条失败记录,PR 上的「正在审查」一并撤掉。线上 AI-UI PR #6 差异 76 MB,失败只进了服务
 * 日志,面板上看着像没有触发。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";

import type { RepoRef } from "../src/forge/forge.ts";
import { runReview, VERDICT_ONLY_NO_HISTORY } from "../src/review/run.ts";
import { openStore } from "../src/review/store/index.ts";
import { EVENT, query, setup } from "./support/batch-run.ts";
import { testCleanups } from "./support/git-fixture.ts";
import { scriptedReviewer } from "./support/memory-forge.ts";

const cleanups = testCleanups();

test("取不回代码:留下一轮失败记录与 run_failed 事件,原因不带凭据,眼睛撤掉", async () => {
  const h = await setup(cleanups);
  const store = openStore(h.db.url);
  // 连不上的 https 地址:git 的报错会带上整条命令行,凭据就在其中。
  h.forge.pullRequest.cloneUrl = "https://127.0.0.1:1/acme/widgets.git";
  const forge = {
    ...h.forge.forge,
    cloneCredentials: async (ref: RepoRef) => ({
      ...(await h.forge.forge.cloneCredentials(ref)),
      password: "clone-token",
    }),
  };

  await assert.rejects(
    runReview(EVENT, {
      forge,
      store,
      cacheDir: h.cache.dir,
      reviewers: [scriptedReviewer("model-a", [])],
      triggeredBy: "alice",
      triggerSource: "panel",
      reviewerPins: [
        {
          identity: "test:model-a",
          provider: "test",
          model: "model-a",
          thinkingLevel: null,
          modelServiceVersion: null,
          target: null,
          runtimeModel: null,
          failure: null,
        },
      ],
    }),
  );

  const [run, ...rest] = await store.listRuns({ limit: 10 });
  assert.equal(rest.length, 0);
  assert.equal(run!.headSha, h.repo.headSha);
  assert.equal(run!.title, "示例 PR");
  assert.equal(run!.failed, true);
  assert.notEqual(run!.finishedAt, null);
  const detail = await store.stageSummary({
    owner: EVENT.owner,
    repo: EVENT.repo,
    pullNumber: EVENT.number,
  });
  const failure = detail.timeline[0]!.failure!;
  assert.match(failure, /^审查没有开始:/);
  assert.match(failure, /Authorization: Basic \*\*\*/);
  assert.ok(!failure.includes(Buffer.from("bot:clone-token").toString("base64")));

  // 没有哪个模型跑过,不能说成「有模型没跑成」。
  assert.deepEqual(run!.models, []);
  const stages = await store.listStages({ limit: 1, offset: 0 });
  assert.deepEqual(stages[0]!.latestRunAlert, {
    modelFailed: false,
    batchFailed: false,
    closingFailure: failure.split("\n")[0]!.trim(),
    notStarted: true,
  });

  const trace = await store.listTrace(run!.id);
  assert.deepEqual(trace.map((event) => event.kind), ["run_failed"]);
  assert.deepEqual([...h.forge.reactions], []);
});

test("读不到 pull request:按触发时的 head commit 留下失败记录", async () => {
  const h = await setup(cleanups);
  const store = openStore(h.db.url);
  await runReview(EVENT, {
    forge: h.forge.forge,
    store,
    cacheDir: h.cache.dir,
    reviewers: [scriptedReviewer("model-a", [])],
  });
  const reactions = h.forge.reactionLog.length;
  const forge = {
    ...h.forge.forge,
    getPullRequest: async () => {
      throw new Error("Gitea 502");
    },
  };

  await assert.rejects(
    runReview(EVENT, { forge, store, cacheDir: h.cache.dir, reviewers: [], headSha: "sha-event" }),
    /Gitea 502/,
  );

  const [run] = await store.listRuns({ limit: 1 });
  assert.equal(run!.headSha, "sha-event");
  assert.equal(run!.failed, true);
  // 标题没读到,沿用上一轮的:一次 Gitea 502 不该让阶段丢了名字。
  assert.equal(run!.title, "示例 PR");
  // 没挂过眼睛就不去撤。
  assert.equal(h.forge.reactionLog.length, reactions);
});

test("只复核而没有可复核的历史:不算失败,不留记录,眼睛照样撤掉", async () => {
  const h = await setup(cleanups);
  const store = openStore(h.db.url);

  await assert.rejects(
    runReview(EVENT, {
      forge: h.forge.forge,
      store,
      cacheDir: h.cache.dir,
      reviewers: [scriptedReviewer("model-a", [])],
      mode: "verdict-only",
    }),
    new RegExp(VERDICT_ONLY_NO_HISTORY),
  );

  assert.deepEqual(await store.listRuns({ limit: 1 }), []);
  assert.deepEqual([...h.forge.reactions], []);
});

test("两端没有共同祖先:失败原因说人话,不露 git 命令", async () => {
  const h = await setup(cleanups);
  const store = openStore(h.db.url);
  const git = (...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd: h.repo.dir,
      encoding: "utf8",
    }).trim();
  const orphan = git("commit-tree", `${h.repo.headSha}^{tree}`, "-m", "orphan");
  git("branch", "orphan", orphan);
  h.forge.pullRequest.headSha = orphan;

  await assert.rejects(
    runReview(EVENT, {
      forge: h.forge.forge,
      store,
      cacheDir: h.cache.dir,
      reviewers: [scriptedReviewer("model-a", [])],
    }),
    /^Error: 目标分支与源分支没有共同祖先,算不出差异$/,
  );
});

test("差异超过读取上限:失败原因写明差异过大,变更文件数照记", async () => {
  const h = await setup(cleanups);
  const store = openStore(h.db.url);
  // 真造一份 64 MB 以上的 diff 太慢:PATH 前面垫一个 git,只把读整份 diff 的那一次换成大输出。
  const bin = mkdtempSync(join(tmpdir(), "multireviewer-git-"));
  cleanups.push(() => rmSync(bin, { recursive: true, force: true }));
  const real = process.env["PATH"]!
    .split(delimiter)
    .map((dir) => join(dir, "git"))
    .find((path) => existsSync(path))!;
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\ncase "$*" in *--unified=3*) exec head -c 70000000 /dev/zero;; esac\nexec "${real}" "$@"\n`,
  );
  chmodSync(join(bin, "git"), 0o755);
  const path = process.env["PATH"];
  process.env["PATH"] = `${bin}${delimiter}${path}`;
  try {
    await assert.rejects(
      runReview(EVENT, {
        forge: h.forge.forge,
        store,
        cacheDir: h.cache.dir,
        reviewers: [scriptedReviewer("model-a", [])],
      }),
      /差异过大/,
    );
  } finally {
    process.env["PATH"] = path;
  }

  const rows = await query(h.db.url, "SELECT changed_files FROM review_run");
  assert.deepEqual(rows, [{ changed_files: 3 }]);
  const { timeline } = await store.stageSummary({
    owner: EVENT.owner,
    repo: EVENT.repo,
    pullNumber: EVENT.number,
  });
  assert.equal(timeline[0]!.failure, "审查没有开始:差异过大,git 输出超过 64 MB 上限");
});

/**
 * 关闭标记打在已有的轮次上。closed 投递早于轮次落库时没有行可打,阶段会一直停在「进行中」;
 * 线上 zhangxu/review 的 #72、#73 就是这样留下的。
 */
test("轮次落库之前 PR 就关了:开成的与没开成的都记成已结束", async () => {
  for (const startable of [true, false]) {
    const h = await setup(cleanups);
    const store = openStore(h.db.url);
    // 投递先到:此刻一轮都没有,这一笔什么也没打上。
    await store.markPullRequestState(EVENT.owner, EVENT.repo, EVENT.number, "closed");
    h.forge.closedPullRequests.push(EVENT.number);
    if (!startable) h.forge.pullRequest.cloneUrl = "https://127.0.0.1:1/acme/widgets.git";

    const run = runReview(EVENT, {
      forge: h.forge.forge,
      store,
      cacheDir: h.cache.dir,
      reviewers: [scriptedReviewer("model-a", [])],
    });
    await (startable ? run : assert.rejects(run));

    assert.deepEqual(
      (await query(h.db.url, "SELECT failed, pr_state FROM review_run")).map((row) => [
        row["failed"],
        row["pr_state"],
      ]),
      [[!startable, "closed"]],
    );
  }
});

test("开关状态读不到:审查照常跑完,阶段仍是进行中", async () => {
  const h = await setup(cleanups);
  const store = openStore(h.db.url);

  const result = await runReview(EVENT, {
    forge: {
      ...h.forge.forge,
      isPullRequestClosed: async () => {
        throw new Error("Gitea 502");
      },
    },
    store,
    cacheDir: h.cache.dir,
    reviewers: [scriptedReviewer("model-a", [])],
  });

  assert.equal(result.failed, false);
  const [run] = await query(h.db.url, "SELECT pr_state FROM review_run");
  assert.equal(run!["pr_state"], null);
});
