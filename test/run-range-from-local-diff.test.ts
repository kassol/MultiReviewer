/**
 * 一轮 Review Run 的变更文件集从本地副本算,不再翻 Forge 的变更文件。
 *
 * Gitea 的 `/pulls/{n}/files` 每页都重算整份 diff,线上一个改了 1961 个文件的范围审查
 * 要翻四十一页、约 138 秒,而这份清单是开跑之前的第二步。范围与 Reviewer 读的 diff、
 * 面板的文件列表同为 merge-base..head:删除的文件排除,改名只认新路径(本地 diff 关着
 * 重命名检测,改名是一删一增)。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Forge } from "../src/forge/forge.ts";
import { runReview } from "../src/review/run.ts";
import { openStore } from "../src/review/store/index.ts";
import { query } from "./support/batch-run.ts";
import { makeCacheDir, makeTestDatabase, makeRepo, testCleanups } from "./support/git-fixture.ts";
import { memoryForge, scriptedReviewer, type MemoryForge } from "./support/memory-forge.ts";

const cleanups = testCleanups();

const EVENT = { owner: "acme", repo: "widgets", number: 7 };

const KEEP_BASE = `export function keep(a: number) {
  return a;
}
`;

const KEEP_HEAD = KEEP_BASE.replace("return a;", "return a + 1;");

const PLAIN = `export function plain(a: number) {
  return a;
}
`;

const PLAIN_HEAD = PLAIN.replace("return a;", "return a + 2;");

/**
 * 把 `listChangedFiles` 记下来的 Forge。
 *
 * 这一票之后 `runReview` 一次都不该调它:调了就说明还在翻 Forge 的变更文件,大范围下
 * 那一百多秒会原样回来。
 */
function countingForge(inner: MemoryForge): { forge: Forge; calls: () => number } {
  let calls = 0;
  return {
    forge: {
      ...inner.forge,
      listChangedFiles: async (ref) => {
        calls += 1;
        return inner.forge.listChangedFiles(ref);
      },
    },
    calls: () => calls,
  };
}

/** 上一轮发出去的行级评论,按未处置预置回 Forge,下一轮的回填才读得到它们。 */
function carryComments(forge: MemoryForge): void {
  forge.existingComments.push(
    ...forge.publishedComments.map((comment) => ({ ...comment, resolved: false })),
  );
}

/** 某个文件上最新那一行 Finding 的落库 id、处置值与处置备注。 */
async function latestFinding(
  databaseUrl: string,
  file: string,
): Promise<{ id: number; disposition: string; note: string | null }> {
  const store = openStore(databaseUrl);
  const rows = await store.stageHistory({
    owner: EVENT.owner,
    repo: EVENT.repo,
    pullNumber: EVENT.number,
  });
  const [entry] = rows.filter((row) => row.file === file).sort((a, b) => b.id - a.id);
  assert.ok(entry !== undefined, `${file} 上没有历史`);
  return { id: entry.id, disposition: entry.disposition, note: entry.note ?? null };
}

/** 最近那一轮的轮次级轨迹。 */
async function lastRunTrace(databaseUrl: string): Promise<{ kind: string; payload: unknown }[]> {
  const store = openStore(databaseUrl);
  const runId = (await store.listRuns({ limit: 1 }))[0]!.id;
  return (await store
    .listTrace(runId))
    .filter((event) => event.scope === "run")
    .map((event) => ({ kind: event.kind, payload: event.payload }));
}

test("一轮跑完不调 Forge 的变更文件:删除排除、改名只认新路径,分批读的是本地 diff", async () => {
  const repo = makeRepo({
    base: { "src/keep.ts": KEEP_BASE, "src/gone.ts": PLAIN, "src/old.ts": PLAIN_HEAD },
    // 改名在本地 diff 里是旧路径删除加新路径新增,删掉的文件只剩删除那一半。
    head: {
      "src/keep.ts": KEEP_HEAD,
      "src/gone.ts": null,
      "src/old.ts": null,
      "src/new.ts": PLAIN_HEAD,
    },
  });
  const cache = makeCacheDir();
  const db = await makeTestDatabase();
  cleanups.push(repo.cleanup, cache.cleanup, db.cleanup);

  const inner = memoryForge({
    pullRequest: {
      number: 7,
      title: "示例 PR",
      draft: false,
      baseSha: repo.baseSha,
      headSha: repo.headSha,
      cloneUrl: repo.dir,
    },
    // 故意给一份与真实改动对不上的清单:执行阶段若还读它,下面的断言当场就对不上。
    changedFiles: [{ path: "src/gone.ts", status: "modified" }],
  });
  const { forge, calls } = countingForge(inner);
  const reviewer = scriptedReviewer("model-a", []);

  await runReview(EVENT, {
    forge,
    reviewers: [reviewer],
    cacheDir: cache.dir,
    store: openStore(db.url),
  });

  assert.equal(calls(), 0, "runReview 不该再读 Forge 的变更文件");
  assert.deepEqual(reviewer.calls.map((call) => call.range.files), [
    ["src/keep.ts", "src/new.ts"],
  ]);
  const [run] = await query(db.url, "SELECT changed_files FROM review_run");
  assert.equal(Number(run!["changed_files"]), 2);
});

test("开跑时回退 / 删除文件上的历史按本地清单自动处置,两档分得开", async () => {
  const repo = makeRepo({
    base: {
      "src/calc.ts": KEEP_BASE,
      "src/gone.ts": PLAIN,
      "src/reverted.ts": PLAIN,
    },
    head: {
      "src/calc.ts": KEEP_HEAD,
      "src/gone.ts": PLAIN_HEAD,
      "src/reverted.ts": PLAIN_HEAD,
    },
  });
  const cache = makeCacheDir();
  const db = await makeTestDatabase();
  cleanups.push(repo.cleanup, cache.cleanup, db.cleanup);

  const inner = memoryForge({
    pullRequest: {
      number: 7,
      title: "示例 PR",
      draft: false,
      baseSha: repo.baseSha,
      headSha: repo.headSha,
      cloneUrl: repo.dir,
    },
    changedFiles: [
      { path: "src/calc.ts", status: "modified" },
      { path: "src/gone.ts", status: "modified" },
      { path: "src/reverted.ts", status: "modified" },
    ],
  });
  const { forge, calls } = countingForge(inner);
  const deps = { forge, cacheDir: cache.dir, store: openStore(db.url) };

  await runReview(EVENT, {
    ...deps,
    reviewers: [
      scriptedReviewer("model-a", [
        { file: "src/gone.ts", line: 2, severity: "P1", category: "bug", description: "gone 的问题" },
        {
          file: "src/reverted.ts",
          line: 2,
          severity: "P1",
          category: "bug",
          description: "reverted 的问题",
        },
      ]),
    ],
  });
  carryComments(inner);
  const gone = await latestFinding(db.url, "src/gone.ts");
  const reverted = await latestFinding(db.url, "src/reverted.ts");

  // 下一轮删掉 gone.ts,把 reverted.ts 改回 base 的内容:前者还在变更文件里(按删除),
  // 后者根本不在 base..head 的 diff 里。
  inner.pullRequest.headSha = repo.pushToHead({
    "src/gone.ts": null,
    "src/reverted.ts": PLAIN,
  });

  await runReview(EVENT, { ...deps, reviewers: [scriptedReviewer("model-a", [])] });

  assert.equal(calls(), 0, "两轮都不该读 Forge 的变更文件");
  assert.deepEqual(await latestFinding(db.url, "src/gone.ts"), {
    id: gone.id,
    disposition: "fixed",
    note: "文件已删除,自动处置",
  });
  assert.deepEqual(await latestFinding(db.url, "src/reverted.ts"), {
    id: reverted.id,
    disposition: "fixed",
    note: "文件已回退,自动处置",
  });
  const traced = (await lastRunTrace(db.url)).find((event) => event.kind === "history_auto_disposed");
  assert.deepEqual(traced?.payload, { deleted: [gone.id], reverted: [reverted.id] });
});
