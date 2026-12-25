import assert from "node:assert/strict";
import { test } from "node:test";

import type {
  Finding,
  HistoryFinding,
  ReviewerInput,
  ReviewerOutcome,
  ReviewerUsage,
  ReviewRange,
  Reviewer,
} from "../src/review/finding.ts";
import {
  DEFAULT_MAX_CHANGED_LINES_PER_BATCH,
  mergeBatchOutcomes,
  splitIntoBatches,
} from "../src/review/batch.ts";
import { runReview } from "../src/review/run.ts";
import { reviewPrompt } from "../src/reviewer/worker.ts";
import { openStore } from "../src/review/store/index.ts";
import type { FileTree } from "./support/git-fixture.ts";
import { makeCacheDir, makeTestDatabase, makeRepo, testCleanups } from "./support/git-fixture.ts";
import { batchReviewer, query, setup as setupRepo } from "./support/batch-run.ts";
import {
  memoryForge,
  readingReviewer,
  scriptedReviewer,
  verdictReviewer,
} from "./support/memory-forge.ts";

const EVENT = { owner: "acme", repo: "widgets", number: 7 };

const STUB = "const a = 1;\nconst b = 2;\nconst c = 3;\n";

/** base 侧是三行的桩,head 侧在末尾追加 n 行,故该文件的改动行数恰为 n。 */
function trees(sizes: Record<string, number>): { base: FileTree; head: FileTree } {
  const base: FileTree = {};
  const head: FileTree = {};
  for (const [path, n] of Object.entries(sizes)) {
    base[path] = STUB;
    head[path] =
      STUB + Array.from({ length: n }, (_, i) => `const x${i} = ${i};`).join("\n") + "\n";
  }
  return { base, head };
}

const cleanups = testCleanups();

async function setup(sizes: Record<string, number>) {
  const { base, head } = trees(sizes);
  // 内存 Forge 直接返回这个数组,改它即改下一轮的变更文件清单。
  const changedFiles = Object.keys(sizes).map((path) => ({ path, status: "modified" as const }));
  const { repo, cache, db, forge } = (await setupRepo(cleanups, {
    tree: { base, head },
    changedFiles,
  }));

  return { repo, cache, db, forge, head };
}

type BatchScript = {
  findings?: readonly Omit<Finding, "model">[];
  failure?: string;
  anchorRejections?: number;
  /** 这一批跑多久才回。批次受限并行之后完成顺序由它决定(issue #232)。 */
  delayMs?: number;
};

/** 按批次给出不同结果的 Reviewer 桩:第 n 次调用取 script[n]。 */
function batchedReviewer(
  model: string,
  script: readonly BatchScript[],
): Reviewer & { calls: { range: ReviewRange; worktreePath: string }[] } {
  const calls: { range: ReviewRange; worktreePath: string }[] = [];
  return {
    model,
    calls,
    review: async ({ range, worktreePath }) => {
      const step = script[calls.length] ?? {};
      calls.push({ range, worktreePath });
      if (step.delayMs !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, step.delayMs));
      }
      return {
        model,
        findings: (step.findings ?? []).map((f) => ({ ...f, model })),
        anomalies: [],
        rejectedToolCalls: 0,
        anchorRejections: step.anchorRejections ?? 0,
        ...(step.failure === undefined ? {} : { failure: step.failure }),
      };
    },
  };
}

/** 追加行落在 diff 内,第 4 行是每个文件的首个新增行。 */
function findingAt(file: string, description: string): Omit<Finding, "model"> {
  return {
    file,
    line: 4,
    severity: "P0",
    category: "bug",
    title: "",
    description,
    impact: "",
    suggestion: "",
  };
}

test("规模在阈值内时不分批,Reviewer 只被调用一次", async () => {
  const { cache, db, forge } = (await setup({ "src/a.ts": 10, "src/b.ts": 10 }));
  const reviewer = scriptedReviewer("model-a", []);

  await runReview(EVENT, {
    forge: forge.forge,
    reviewers: [reviewer],
    cacheDir: cache.dir,
    store: openStore(db.url),
    maxChangedLinesPerBatch: 100,
  });

  assert.equal(reviewer.calls.length, 1);
  assert.deepEqual(reviewer.calls[0]!.range.files, ["src/a.ts", "src/b.ts"]);
  assert.equal((await query(db.url, "SELECT batch_count FROM review_run"))[0]!["batch_count"], 1);
});

test("规模超阈值时按文件分批,每个 Reviewer 每批各跑一次,批次互不相交且合起来是全部变更文件", async () => {
  const { cache, db, forge } = (await setup({ "src/a.ts": 60, "src/b.ts": 30, "src/c.ts": 60 }));
  const first = scriptedReviewer("model-a", []);
  const second = scriptedReviewer("model-b", []);

  await runReview(EVENT, {
    forge: forge.forge,
    reviewers: [first, second],
    cacheDir: cache.dir,
    store: openStore(db.url),
    maxChangedLinesPerBatch: 100,
  });

  for (const reviewer of [first, second]) {
    // a(60)+b(30) 装进第一批,c 会撑破阈值,另起一批。
    assert.equal(reviewer.calls.length, 2, `${reviewer.model} 的批数不对`);
    const batches = reviewer.calls.map((c) => c.range.files);
    assert.deepEqual(batches, [["src/a.ts", "src/b.ts"], ["src/c.ts"]]);

    const all = batches.flat();
    assert.equal(new Set(all).size, all.length, "同一文件出现在多个批次里");
    assert.deepEqual([...all].sort(), ["src/a.ts", "src/b.ts", "src/c.ts"]);
  }

  assert.equal((await query(db.url, "SELECT batch_count FROM review_run"))[0]!["batch_count"], 2);
});

test("文件数与改动行数任一超上限即封箱:40 个各 1 行的文件加 1 个是两批", () => {
  const files = Array.from({ length: 41 }, (_, i) => `src/f${i}.ts`);
  const changedLines = new Map(files.map((file) => [file, 1]));

  const batches = splitIntoBatches(files, changedLines, DEFAULT_MAX_CHANGED_LINES_PER_BATCH, 40);

  assert.deepEqual(batches.map((batch) => batch.length), [40, 1]);
  assert.deepEqual(batches.flat(), files, "文件顺序与归属不该因为按文件数封箱而变");
});

test("单个文件超改动行上限时仍自成一批,不受文件数上限影响", () => {
  const changedLines = new Map([["src/big.ts", 300], ["src/a.ts", 5], ["src/b.ts", 5]]);

  assert.deepEqual(
    splitIntoBatches(["src/big.ts", "src/a.ts", "src/b.ts"], changedLines, 100, 40),
    [["src/big.ts"], ["src/a.ts", "src/b.ts"]],
  );
});

test("文件数上限经 ReviewRunDeps 传到分批,改动行远没到上限也照样切", async () => {
  const { cache, db, forge } = (await setup({ "src/a.ts": 10, "src/b.ts": 10, "src/c.ts": 10 }));
  const reviewer = scriptedReviewer("model-a", []);

  await runReview(EVENT, {
    forge: forge.forge,
    reviewers: [reviewer],
    cacheDir: cache.dir,
    store: openStore(db.url),
    maxChangedLinesPerBatch: 100,
    maxFilesPerBatch: 2,
  });

  assert.deepEqual(
    reviewer.calls.map((c) => c.range.files),
    [["src/a.ts", "src/b.ts"], ["src/c.ts"]],
  );
  assert.equal((await query(db.url, "SELECT batch_count FROM review_run"))[0]!["batch_count"], 2);
});

test("单个文件的改动行数就超过阈值时它自成一批,不被拒审也不被截断", async () => {
  const { cache, db, forge } = (await setup({ "src/big.ts": 300, "src/small.ts": 5 }));
  const reviewer = scriptedReviewer("model-a", []);

  const result = await runReview(EVENT, {
    forge: forge.forge,
    reviewers: [reviewer],
    cacheDir: cache.dir,
    store: openStore(db.url),
    maxChangedLinesPerBatch: 100,
  });

  assert.equal(result.failed, false);
  assert.deepEqual(
    reviewer.calls.map((c) => c.range.files),
    [["src/big.ts"], ["src/small.ts"]],
  );
  assert.equal((await query(db.url, "SELECT batch_count FROM review_run"))[0]!["batch_count"], 2);
});

test("每一批拿到的都是同一个完整的 head commit 工作副本", async () => {
  const { cache, db, forge, head } = (await setup({ "src/a.ts": 60, "src/c.ts": 60 }));
  const reviewer = readingReviewer(scriptedReviewer("model-a", []), "src/c.ts");

  await runReview(EVENT, {
    forge: forge.forge,
    reviewers: [reviewer],
    cacheDir: cache.dir,
    store: openStore(db.url),
    maxChangedLinesPerBatch: 100,
  });

  assert.equal(reviewer.calls.length, 2);
  const paths = new Set(reviewer.calls.map((c) => c.worktreePath));
  assert.equal(paths.size, 1, "各批次的工作副本不是同一份");

  // 第一批只审 src/a.ts,但 src/c.ts 在工作副本里仍是 head 版本:分批不该让
  // Reviewer 读到旧代码,否则会报出「这个新函数没有调用者」这类误报。
  assert.deepEqual(reviewer.seen, [head["src/c.ts"], head["src/c.ts"]]);
});

test("跨批次的 Finding 汇总后统一去重,只发一次 review", async () => {
  const { cache, db, forge } = (await setup({ "src/a.ts": 60, "src/c.ts": 60 }));

  const result = await runReview(EVENT, {
    forge: forge.forge,
    reviewers: [
      batchedReviewer("model-a", [
        { findings: [findingAt("src/a.ts", "a 的问题")] },
        { findings: [findingAt("src/c.ts", "c 的问题")] },
      ]),
      batchedReviewer("model-b", [
        { findings: [findingAt("src/a.ts", "a 的另一种表述")] },
        { findings: [] },
      ]),
    ],
    cacheDir: cache.dir,
    store: openStore(db.url),
    maxChangedLinesPerBatch: 100,
  });

  assert.equal(forge.createdReviews.length, 1, "分批后 review 被发了不止一次");
  // 两个模型在第一批对 src/a.ts 同一处的 Finding 合并为一条,第二批的 src/c.ts 另算一条。
  assert.equal(result.findings.length, 2);
  const review = forge.createdReviews[0]!;
  assert.deepEqual(
    review.comments.map((c) => ({ path: c.path, line: c.line })).sort((x, y) => x.path.localeCompare(y.path)),
    [
      { path: "src/a.ts", line: 4 },
      { path: "src/c.ts", line: 4 },
    ],
  );
  // 两个模型的来源都在合并结果里;评论正文不署名,合并证据看数据层。
  const onA = result.findings.find((f) => f.file === "src/a.ts")!;
  assert.deepEqual([...onA.attributions.map((a) => a.model)].sort(), ["model-a", "model-b"]);
});

test("某模型部分批次失败时成功批次的 Finding 照常发布,正文标注覆盖不全并写出第几批失败", async () => {
  const { cache, db, forge } = (await setup({ "src/a.ts": 60, "src/c.ts": 60 }));

  const result = await runReview(EVENT, {
    forge: forge.forge,
    reviewers: [
      batchedReviewer("model-a", [
        { findings: [findingAt("src/a.ts", "a 的问题")] },
        { failure: "context length exceeded" },
      ]),
      batchedReviewer("model-b", [{}, {}]),
    ],
    cacheDir: cache.dir,
    store: openStore(db.url),
    maxChangedLinesPerBatch: 100,
  });

  assert.equal(result.failed, false);
  assert.equal(forge.createdReviews.length, 1);

  const review = forge.createdReviews[0]!;
  // 成功批次的结果自身是完整的,不因另一批失败而丢弃。
  assert.deepEqual(
    review.comments.map((c) => ({ path: c.path, line: c.line })),
    [{ path: "src/a.ts", line: 4 }],
  );
  assert.match(review.body, /model-a/);
  assert.match(review.body, /覆盖不全/);
  assert.match(review.body, /第 2 批/);
  // 厂商错误原文不外发到 PR:它是运维信息,只留在库里。
  assert.doesNotMatch(review.body, /context length exceeded/);
  // 覆盖不全与缺席是两回事:model-a 没有整体失败。
  assert.doesNotMatch(review.body, /缺席/);

  const outcome = result.outcomes.find((o) => o.model === "model-a")!;
  assert.equal(outcome.failure, undefined);
  assert.equal(outcome.incompleteCoverage?.batchCount, 2);
  assert.deepEqual(outcome.incompleteCoverage?.failures, [
    { batchIndex: 2, failure: "context length exceeded" },
  ]);

  const rows = (await query(db.url, "SELECT * FROM reviewer_outcome WHERE model = 'model-a'"));
  assert.equal(rows.length, 1, "分批后每个模型仍应只落一行 outcome");
  assert.equal(rows[0]!["failure"], null);
  assert.equal(rows[0]!["finding_count"], 1);
});

test("某模型全部批次失败时按缺席处理,其 Finding 丢弃", async () => {
  const { cache, db, forge } = (await setup({ "src/a.ts": 60, "src/c.ts": 60 }));

  const result = await runReview(EVENT, {
    forge: forge.forge,
    reviewers: [
      batchedReviewer("model-a", [
        { findings: [findingAt("src/a.ts", "失败批次里报出的 Finding")], failure: "timeout" },
        { failure: "timeout" },
      ]),
      // src/c.ts 在第 2 批,报在第 2 批才算数(issue #306)。
      batchedReviewer("model-b", [{}, { findings: [findingAt("src/c.ts", "c 的问题")] }]),
    ],
    cacheDir: cache.dir,
    store: openStore(db.url),
    maxChangedLinesPerBatch: 100,
  });

  assert.equal(result.failed, false);
  assert.equal(result.findings.length, 1);
  assert.deepEqual(result.findings[0]!.attributions.map((a) => a.model), ["model-b"]);

  const outcome = result.outcomes.find((o) => o.model === "model-a")!;
  assert.match(outcome.failure!, /timeout/);
  assert.equal(outcome.incompleteCoverage, undefined);

  const review = forge.createdReviews[0]!;
  assert.match(review.body, /缺席/);
  assert.doesNotMatch(review.body, /失败批次里报出的 Finding/);

  const rows = (await query(db.url, "SELECT * FROM reviewer_outcome WHERE model = 'model-a'"));
  assert.equal(rows.length, 1);
  assert.match(String(rows[0]!["failure"]), /timeout/);
  assert.equal(rows[0]!["finding_count"], 0);
});

test("锚定打回次数跨批次累加,不是只留最后一批的数", async () => {
  const { cache, db, forge } = (await setup({ "src/a.ts": 60, "src/c.ts": 60 }));

  const result = await runReview(EVENT, {
    forge: forge.forge,
    reviewers: [batchedReviewer("model-a", [{ anchorRejections: 2 }, { anchorRejections: 3 }])],
    cacheDir: cache.dir,
    store: openStore(db.url),
    maxChangedLinesPerBatch: 100,
  });

  assert.equal(result.outcomes[0]!.anchorRejections, 5);
  const rows = (await query(db.url, "SELECT anchor_rejections FROM reviewer_outcome"));
  assert.equal(rows[0]!["anchor_rejections"], 5);
});

test("跨批次的 token 用量按五列累加", () => {
  const usage = (totalTokens: number): ReviewerUsage => ({
    inputTokens: totalTokens - 3,
    outputTokens: 1,
    cacheReadTokens: 1,
    cacheWriteTokens: 1,
    totalTokens,
  });
  const timed = (entry: ReviewerUsage) => ({
    startedAt: 0,
    durationMs: 1,
    outcome: {
      model: "model-a",
      findings: [],
      anomalies: [],
      rejectedToolCalls: 0,
      anchorRejections: 0,
      usage: entry,
    },
  });

  const merged = mergeBatchOutcomes([timed(usage(10)), timed(usage(20))]);
  assert.deepEqual(merged.outcome.usage, {
    inputTokens: 24,
    outputTokens: 2,
    cacheReadTokens: 2,
    cacheWriteTokens: 2,
    totalTokens: 30,
  });
});

test("Review Run 开始时记录预估规模:变更文件数、改动行数与批数", async () => {
  const { cache, db, forge } = (await setup({ "src/a.ts": 60, "src/b.ts": 30, "src/c.ts": 60 }));

  await runReview(EVENT, {
    forge: forge.forge,
    reviewers: [scriptedReviewer("model-a", [])],
    cacheDir: cache.dir,
    store: openStore(db.url),
    maxChangedLinesPerBatch: 100,
  });

  const run = (await query(db.url, "SELECT * FROM review_run"))[0]!;
  assert.equal(run["changed_files"], 3);
  assert.equal(run["changed_lines"], 150);
  assert.equal(run["batch_count"], 2);
});

test("新增行以 `++ ` 起头时不被读成文件头,该文件的规模照常计入分批", async () => {
  // diff 里删掉的 SQL 注释长成 `--- `,新增的 `++ ` 行长成 `+++ `。把这两种正文读成
  // 文件头,会让此后整个文件的改动都记到一个不存在的路径上,该文件因此按零行参与
  // 分批,一个真正的巨型文件会被塞进任意一批。
  const bulk = Array.from({ length: 59 }, (_, i) => `- 第 ${i} 条`).join("\n");
  const repo = makeRepo({
    base: { "docs/tricky.md": STUB, "docs/other.md": STUB },
    head: {
      "docs/tricky.md": `${STUB}++ 这一行不是文件头\n${bulk}\n`,
      "docs/other.md": `${STUB}${bulk}\n- 第 59 条\n`,
    },
  });
  const cache = makeCacheDir();
  const db = await makeTestDatabase();
  cleanups.push(repo.cleanup, cache.cleanup, db.cleanup);

  const forge = memoryForge({
    pullRequest: {
      number: 7,
      title: "示例 PR",
      draft: false,
      baseSha: repo.baseSha,
      headSha: repo.headSha,
      cloneUrl: repo.dir,
    },
    changedFiles: [
      { path: "docs/tricky.md", status: "modified" },
      { path: "docs/other.md", status: "modified" },
    ],
  });
  const reviewer = scriptedReviewer("model-a", []);

  await runReview(EVENT, {
    forge: forge.forge,
    reviewers: [reviewer],
    cacheDir: cache.dir,
    store: openStore(db.url),
    maxChangedLinesPerBatch: 100,
  });

  // 两个文件各改 60 行,合起来撑破阈值,必须是两批。顺序是本地 diff 给的(按路径),
  // 不再是 Forge 那份清单的顺序——执行阶段读的是前者。
  assert.deepEqual(
    reviewer.calls.map((c) => c.range.files),
    [["docs/other.md"], ["docs/tricky.md"]],
  );
  const run = (await query(db.url, "SELECT * FROM review_run"))[0]!;
  assert.equal(run["changed_lines"], 120);
  assert.equal(run["batch_count"], 2);
});

test("每批只注入 glob 命中该批文件的知识条目,全仓库条目每批都给,两型同一条口径", async () => {
  const { cache, db, forge } = (await setup({ "src/a.ts": 60, "src/b.ts": 30, "src/c.ts": 60 }));
  const reviewer = scriptedReviewer("model-a", []);

  await runReview(EVENT, {
    forge: forge.forge,
    reviewers: [reviewer],
    cacheDir: cache.dir,
    store: openStore(db.url),
    maxChangedLinesPerBatch: 100,
    ruleSetVersion: 3,
    rules: [
      { id: 1, scope: "", statement: "改动要带测试" },
      { id: 2, scope: "src/a.ts", statement: "a 里不写 any" },
      { id: 3, scope: "src/c.*", statement: "c 里不写 console" },
      { id: 4, scope: "docs/**", statement: "文档要跟着改" },
    ],
    // 事实与规则同一条路由(issue #221):一条只描述某个目录的事实不进不含它的批次。
    facts: [
      { id: 11, scope: "", statement: "这个服务只跑在内网" },
      { id: 12, scope: "src/a.ts", statement: "a 的调用方只有 b" },
      { id: 13, scope: "docs/**", statement: "文档由另一个仓库生成" },
    ],
  });

  // a(60)+b(30) 是第一批,c 自成第二批。条目跟着批次里的文件走,一条都不该串批。
  assert.deepEqual(
    reviewer.calls.map((call) => call.rules.map((rule) => rule.id)),
    [
      [1, 2],
      [1, 3],
    ],
  );
  assert.deepEqual(
    reviewer.calls.map((call) => call.facts.map((fact) => fact.id)),
    [
      [11, 12],
      [11],
    ],
  );
});

/**
 * 记下同时在跑的批次数的 Reviewer 桩(issue #232)。每批睡一会儿才回,睡着的这段时间里
 * 并发池若还有名额就会开下一批,`peak` 因此等于实测的并发峰值。
 */
function probingReviewer(model: string, delayMs = 5): Reviewer & {
  peak: number;
  started: string[][];
} {
  let active = 0;
  const probe = {
    model,
    peak: 0,
    started: [] as string[][],
    review: async ({ range }: ReviewerInput): Promise<ReviewerOutcome> => {
      probe.started.push([...range.files]);
      active += 1;
      probe.peak = Math.max(probe.peak, active);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      active -= 1;
      return { model, findings: [], anomalies: [], rejectedToolCalls: 0, anchorRejections: 0 };
    },
  };
  return probe;
}

/** 六个各改 5 行的文件,配上文件数上限 1 即六个批次。 */
const SIX_FILES = Object.fromEntries(
  Array.from({ length: 6 }, (_, i) => [`src/f${i}.ts`, 5]),
) as Record<string, number>;

test("批次受限并行:同时在跑的批次数不超过并发上限", async () => {
  const { cache, db, forge } = (await setup(SIX_FILES));
  const reviewer = probingReviewer("model-a");

  await runReview(EVENT, {
    forge: forge.forge,
    reviewers: [reviewer],
    cacheDir: cache.dir,
    store: openStore(db.url),
    maxChangedLinesPerBatch: 100,
    maxFilesPerBatch: 1,
    maxParallelBatches: 3,
  });

  assert.equal(reviewer.started.length, 6);
  assert.equal(reviewer.peak, 3);
});

test("并发上限为 1 时逐批跑完再开下一批,与分批以来的行为一致", async () => {
  const { cache, db, forge } = (await setup(SIX_FILES));
  const reviewer = probingReviewer("model-a");

  await runReview(EVENT, {
    forge: forge.forge,
    reviewers: [reviewer],
    cacheDir: cache.dir,
    store: openStore(db.url),
    maxChangedLinesPerBatch: 100,
    maxFilesPerBatch: 1,
    maxParallelBatches: 1,
  });

  assert.equal(reviewer.peak, 1);
  assert.deepEqual(reviewer.started, Object.keys(SIX_FILES).map((file) => [file]));
});

test("各批完成顺序打乱时,汇总仍按批次序号定序", async () => {
  const { cache, db, forge } = (await setup({ "src/a.ts": 5, "src/b.ts": 5, "src/c.ts": 5 }));

  // 第 1 批最后才回,第 3 批最先回:按完成顺序记的话失败会被记成第 3 批。
  const result = await runReview(EVENT, {
    forge: forge.forge,
    reviewers: [
      batchedReviewer("model-a", [
        { failure: "context length exceeded", delayMs: 60 },
        { findings: [findingAt("src/b.ts", "b 的问题")], delayMs: 30 },
        { findings: [findingAt("src/c.ts", "c 的问题")], delayMs: 0 },
      ]),
    ],
    cacheDir: cache.dir,
    store: openStore(db.url),
    maxChangedLinesPerBatch: 100,
    maxFilesPerBatch: 1,
    maxParallelBatches: 3,
  });

  const outcome = result.outcomes[0]!;
  assert.deepEqual(outcome.incompleteCoverage?.failures, [
    { batchIndex: 1, failure: "context length exceeded" },
  ]);
  // 失败批之外的两批照常保留。
  assert.deepEqual(result.findings.map((f) => f.file).sort(), ["src/b.ts", "src/c.ts"]);
});

test("单模型耗时是各批时间区间的并集:重叠只算一次,空档不计", () => {
  const outcome = (): ReviewerOutcome => ({
    model: "model-a",
    findings: [],
    anomalies: [],
    rejectedToolCalls: 0,
    anchorRejections: 0,
  });

  const merged = mergeBatchOutcomes([
    { outcome: outcome(), startedAt: 1_000, durationMs: 100 },
    { outcome: outcome(), startedAt: 1_050, durationMs: 100 },
  ]);

  assert.equal(merged.startedAt, 1_000);
  assert.equal(merged.durationMs, 150);

  // 续跑的两段中间隔着停机(issue #415):那一段没有任何一批盖着,不算进耗时。
  const resumed = mergeBatchOutcomes([
    { outcome: outcome(), startedAt: 1_000, durationMs: 100 },
    { outcome: outcome(), startedAt: 3_600_000, durationMs: 100 },
  ]);

  assert.equal(resumed.startedAt, 1_000);
  assert.equal(resumed.durationMs, 200);
});

test("并行跑的三批落库的耗时是墙上时间,不是三批相加", async () => {
  const { cache, db, forge } = (await setup({ "src/a.ts": 5, "src/b.ts": 5, "src/c.ts": 5 }));

  await runReview(EVENT, {
    forge: forge.forge,
    reviewers: [probingReviewer("model-a", 100)],
    cacheDir: cache.dir,
    store: openStore(db.url),
    maxChangedLinesPerBatch: 100,
    maxFilesPerBatch: 1,
    maxParallelBatches: 3,
  });

  // 串行相加是 300 ms 起步,三批同时跑只用一批的时间。
  const duration = Number((await query(db.url, "SELECT duration_ms FROM reviewer_outcome"))[0]!["duration_ms"]);
  assert.ok(duration < 250, `耗时 ${duration} ms 看着像各批相加`);
});

test("Reviewer 作用域的轨迹事件带批次序号", async () => {
  const { cache, db, forge } = (await setup({ "src/a.ts": 5, "src/b.ts": 5 }));
  const reviewer = scriptedReviewer("model-a", [], {
    events: [{ kind: "assistant_message", text: "正在读文件" }],
  });

  await runReview(EVENT, {
    forge: forge.forge,
    reviewers: [reviewer],
    cacheDir: cache.dir,
    store: openStore(db.url),
    maxChangedLinesPerBatch: 100,
    maxFilesPerBatch: 1,
  });

  const rows = (await query(
    db.url,
    "SELECT payload FROM review_trace WHERE scope = 'reviewer' AND kind = 'assistant_message' ORDER BY seq",
  ));
  assert.deepEqual(
    rows.map((row) => JSON.parse(String(row["payload"])) as { text: string; batch: number }),
    [
      { text: "正在读文件", batch: 1 },
      { text: "正在读文件", batch: 2 },
    ],
  );
});

/**
 * 历史按所在文件路由到批次(issue #235)。一条未处置的历史只进包含它所在文件的那一批,
 * 只被真正审到那个文件的 Reviewer 复核一次;已处置的历史同一条规则,只作背景。
 */

/** 本轮落库的复核结论,按落库顺序。 */
async function verdictRows(databaseUrl: string): Promise<Record<string, unknown>[]> {
  return (await query(
    databaseUrl,
    // 主键三列即落库顺序:PostgreSQL 没有 rowid。布尔列取成 0/1 再断言。
    "SELECT model, finding_id, verdict, missing::int AS missing FROM finding_verdict\n      ORDER BY run_id, model, finding_id",
  )).map((row) => ({
    model: row["model"],
    findingId: row["finding_id"],
    verdict: row["verdict"],
    missing: row["missing"],
  }));
}

/** 每批收到的文件清单与历史,按首个文件排序:批次并行之后调用顺序不定。 */
function batchesOf(reviewer: {
  calls: readonly { range: ReviewRange; history: readonly HistoryFinding[] }[];
}) {
  return reviewer.calls
    .map((call) => ({ files: call.range.files, history: call.history }))
    .sort((a, b) => a.files[0]!.localeCompare(b.files[0]!));
}

/** 人在面板上处置一条 Finding:落库这一步与面板 API 走同一段代码。 */
async function disposeInPanel(databaseUrl: string, commentId: string): Promise<void> {
  const store = openStore(databaseUrl);
  await store.recordDisposition({
    owner: EVENT.owner,
    repo: EVENT.repo,
    commentId,
    disposition: "resolved",
    disposedBy: "kassol",
    disposedAt: "2026-09-04T00:00:00.000Z",
  });
}

/** 三批各一个文件的一轮:分批用例的历史路由都按这一份跑。 */
function routingDeps(setUp: Awaited<ReturnType<typeof setup>>) {
  return {
    forge: setUp.forge.forge,
    cacheDir: setUp.cache.dir,
    store: openStore(setUp.db.url),
    maxChangedLinesPerBatch: 100,
    maxFilesPerBatch: 1,
  };
}

test("三批时历史按所在文件路由:每条只进它所在文件的那一批,已处置的同样", async () => {
  const fixture = (await setup({ "src/a.ts": 5, "src/b.ts": 5, "src/c.ts": 5 }));
  const { db, forge } = fixture;
  const deps = routingDeps(fixture);

  await runReview(EVENT, {
    ...deps,
    reviewers: [
      scriptedReviewer("model-a", [
        findingAt("src/a.ts", "a 的问题"),
        findingAt("src/b.ts", "b 的问题"),
        findingAt("src/c.ts", "c 的问题"),
      ]),
    ],
  });
  // 人处置了 c 那条:已处置的只作背景,路由与未处置的同一条规则。
  await disposeInPanel(db.url, forge.publishedComments.find((c) => c.path === "src/c.ts")!.id);

  const second = scriptedReviewer("model-b", []);
  await runReview(EVENT, { ...deps, reviewers: [second] });

  assert.deepEqual(
    batchesOf(second).map((batch) => ({
      files: batch.files,
      history: batch.history.map((entry) => ({ file: entry.file, disposition: entry.disposition })),
    })),
    [
      { files: ["src/a.ts"], history: [{ file: "src/a.ts", disposition: "unknown" }] },
      { files: ["src/b.ts"], history: [{ file: "src/b.ts", disposition: "unknown" }] },
      { files: ["src/c.ts"], history: [{ file: "src/c.ts", disposition: "resolved" }] },
    ],
  );
});

test("所在批判已修、别的批没收到这条:落库一条 fixed,自动处置发生", async () => {
  const fixture = (await setup({ "src/a.ts": 5, "src/b.ts": 5, "src/c.ts": 5 }));
  const { db, forge } = fixture;
  const deps = routingDeps(fixture);

  await runReview(EVENT, {
    ...deps,
    reviewers: [scriptedReviewer("model-a", [findingAt("src/b.ts", "b 的问题")])],
  });

  await runReview(EVENT, { ...deps, reviewers: [verdictReviewer("model-a", "fixed")] });

  // 三批只落一条结论:另外两批压根没拿到这条历史,不构成「漏给结论」。
  assert.deepEqual((await verdictRows(db.url)), [
    { model: "model-a", findingId: 1, verdict: "fixed", missing: 0 },
  ]);
  assert.deepEqual(forge.resolvedIds, [forge.publishedComments[0]!.id]);
  assert.deepEqual(
    (await query(db.url, "SELECT disposition FROM finding ORDER BY id")).map((row) => row["disposition"]),
    ["fixed"],
  );
});

test("历史所在文件不在本轮任何批次:开跑就按「文件已回退」处置掉,不再要结论", async () => {
  const fixture = (await setup({ "src/a.ts": 5, "src/b.ts": 5, "src/c.ts": 5 }));
  const { repo, db, forge } = fixture;
  const deps = routingDeps(fixture);

  await runReview(EVENT, {
    ...deps,
    reviewers: [scriptedReviewer("model-a", [findingAt("src/c.ts", "c 的问题")])],
  });
  // 下一轮 c.ts 回到 base 的内容:它不在 base..head 的 diff 里,这条历史所在的文件
  // 没有任何一批看得到。
  forge.pullRequest.headSha = repo.pushToHead({ "src/c.ts": STUB });

  await runReview(EVENT, { ...deps, reviewers: [verdictReviewer("model-a", "fixed")] });

  // 开跑就处置掉了(issue #272):它不进这一轮的历史,谁都不必对它给结论。
  assert.deepEqual((await verdictRows(db.url)), []);
  assert.deepEqual(forge.resolvedIds, [forge.publishedComments[0]!.id]);
  assert.deepEqual(
    (await query(db.url, "SELECT disposition, disposition_note FROM finding")).map((row) => [
      row["disposition"],
      row["disposition_note"],
    ]),
    [["fixed", "文件已回退,自动处置"]],
  );
});

test("只复核时批次只含有未处置历史的文件,每批的 Reviewer 都收到模式项", async () => {
  const fixture = (await setup({ "src/a.ts": 5, "src/b.ts": 5, "src/c.ts": 5 }));
  const deps = routingDeps(fixture);

  await runReview(EVENT, {
    ...deps,
    reviewers: [
      scriptedReviewer("model-a", [
        findingAt("src/a.ts", "a 的问题"),
        findingAt("src/c.ts", "c 的问题"),
      ]),
    ],
  });

  // b.ts 一条历史都没有:只复核那一轮它不进任何批次,花费按历史所在文件数计。
  const second = verdictReviewer("model-b", "present");
  await runReview(EVENT, { ...deps, reviewers: [second], mode: "verdict-only" });

  assert.deepEqual(
    batchesOf(second).map((batch) => batch.files),
    [["src/a.ts"], ["src/c.ts"]],
  );
  assert.deepEqual(
    second.calls.map((call) => call.mode),
    ["verdict-only", "verdict-only"],
  );
  // 改动行数与文件数同一口径:只复核那一轮记的是过滤后那两个文件的行数,不是整段范围的。
  const runs = (await query(
    fixture.db.url,
    "SELECT changed_files, changed_lines FROM review_run ORDER BY id",
  )) as unknown as { changed_files: number; changed_lines: number }[];
  assert.deepEqual(runs.map((run) => ({ ...run })), [
    { changed_files: 3, changed_lines: 15 },
    { changed_files: 2, changed_lines: 10 },
  ]);
});

/** 四个文件一批一个,未处置历史依次 1、3、2、2 条:按条数取批与按序号取批给出不同次序。 */
async function unevenHistory() {
  const fixture = await setup({ "src/a.ts": 9, "src/b.ts": 9, "src/c.ts": 9, "src/d.ts": 9 });
  const deps = { ...routingDeps(fixture), maxParallelBatches: 1 };
  const counts = { "src/a.ts": 1, "src/b.ts": 3, "src/c.ts": 2, "src/d.ts": 2 };
  await runReview(EVENT, {
    ...deps,
    reviewers: [
      scriptedReviewer(
        "model-a",
        Object.entries(counts).flatMap(([file, count]) =>
          Array.from({ length: count }, (_, i) => ({
            ...findingAt(file, `${file} 的问题 ${i}`),
            line: 4 + i * 4,
          })),
        ),
      ),
    ],
  });
  return { fixture, deps };
}

test("只复核按本批未处置历史条数从多到少取批,条数相同按序号;批次序号不变", async () => {
  const { fixture, deps } = await unevenHistory();
  const reviewer = verdictReviewer("model-b", "present");
  await runReview(EVENT, { ...deps, reviewers: [reviewer], mode: "verdict-only" });

  assert.deepEqual(
    reviewer.calls.map((call) => [call.range.files[0], call.history.length]),
    [["src/b.ts", 3], ["src/c.ts", 2], ["src/d.ts", 2], ["src/a.ts", 1]],
  );
  const started = await query(
    fixture.db.url,
    `SELECT payload FROM review_trace WHERE kind = 'batch_started'
      AND run_id = (SELECT MAX(id) FROM review_run) ORDER BY seq`,
  );
  assert.deepEqual(
    started
      .map((row) => JSON.parse(String(row["payload"])) as { index: number; files: string[] })
      .map(({ index, files }) => [index, files]),
    [[2, ["src/b.ts"]], [3, ["src/c.ts"]], [4, ["src/d.ts"]], [1, ["src/a.ts"]]],
  );
});

test("只复核的轮次续跑时,剩余批次同样按条数取,已完成的不重跑", async () => {
  const { fixture, deps } = await unevenHistory();
  const crashed = batchReviewer("model-b", { throwOnCall: 2 });
  await assert.rejects(
    () => runReview(EVENT, { ...deps, reviewers: [crashed], mode: "verdict-only" }),
    /进程被重启了/,
  );
  const [run] = await query(fixture.db.url, "SELECT id FROM review_run WHERE finished_at IS NULL");
  // 先跑完的是条数最多的那一批,落库的仍是它切批时的序号。
  assert.deepEqual(
    (await query(fixture.db.url, "SELECT batch_index FROM review_run_batch_outcome")).map(
      (row) => row["batch_index"],
    ),
    [1],
  );

  const resumed = batchReviewer("model-b");
  await runReview(EVENT, {
    ...deps,
    reviewers: [resumed],
    mode: "verdict-only",
    resumeRunId: Number(run!["id"]),
  });
  assert.deepEqual(
    resumed.calls.map((call) => call.range.files),
    [["src/c.ts"], ["src/d.ts"], ["src/a.ts"]],
  );
  assert.deepEqual(
    (await verdictRows(fixture.db.url)).map((row) => row["missing"]),
    Array.from({ length: 8 }, () => 0),
  );
});

test("完整审查仍按批次序号取批,不看历史条数", async () => {
  const { deps } = await unevenHistory();
  const reviewer = scriptedReviewer("model-b", []);
  await runReview(EVENT, { ...deps, reviewers: [reviewer] });
  assert.deepEqual(
    reviewer.calls.map((call) => call.range.files[0]),
    ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"],
  );
});

test("不给模式即完整审查:全部变更文件照旧分批,Reviewer 收到的输入不带模式项", async () => {
  const fixture = (await setup({ "src/a.ts": 5, "src/b.ts": 5, "src/c.ts": 5 }));
  const deps = routingDeps(fixture);

  await runReview(EVENT, {
    ...deps,
    reviewers: [scriptedReviewer("model-a", [findingAt("src/a.ts", "a 的问题")])],
  });

  const second = scriptedReviewer("model-b", []);
  await runReview(EVENT, { ...deps, reviewers: [second] });

  assert.deepEqual(
    batchesOf(second).map((batch) => batch.files),
    [["src/a.ts"], ["src/b.ts"], ["src/c.ts"]],
  );
  assert.deepEqual(
    second.calls.map((call) => call.mode),
    [undefined, undefined, undefined],
  );
});

test("只复核时判已修的历史照常自动处置为「已修复」", async () => {
  const fixture = (await setup({ "src/a.ts": 5, "src/b.ts": 5, "src/c.ts": 5 }));
  const { db, forge } = fixture;
  const deps = routingDeps(fixture);

  await runReview(EVENT, {
    ...deps,
    reviewers: [scriptedReviewer("model-a", [findingAt("src/b.ts", "b 的问题")])],
  });

  await runReview(EVENT, {
    ...deps,
    reviewers: [verdictReviewer("model-a", "fixed")],
    mode: "verdict-only",
  });

  assert.deepEqual(forge.resolvedIds, [forge.publishedComments[0]!.id]);
  assert.deepEqual(
    (await query(db.url, "SELECT disposition FROM finding ORDER BY id")).map((row) => row["disposition"]),
    ["fixed"],
  );
});

/** 这一轮落库的全部轨迹事件。 */
async function runTrace(databaseUrl: string): Promise<{ scope: string; kind: string; payload: unknown }[]> {
  const store = openStore(databaseUrl);
  const runId = (await store.listRuns({ limit: 1 }))[0]!.id;
  return (await store.listTrace(runId)).map((event) => ({
    scope: event.scope,
    kind: event.kind,
    payload: event.payload,
  }));
}

test("分批时批外文件的报出被丢弃:不落库、不发评论,轨迹一条带批次且与锚不进 diff 的丢弃可区分", async () => {
  const { cache, db, forge } = (await setup({ "src/a.ts": 60, "src/c.ts": 60 }));
  const outOfBatchFinding = {
    ...findingAt("src/c.ts", "c 的收尾没有防护"),
    title: "c 的收尾没有防护",
  };

  const result = await runReview(EVENT, {
    forge: forge.forge,
    reviewers: [
      // 第 1 批只分到 src/a.ts,src/c.ts 只是它的阅读上下文,报在 c 上的那条越了批。
      batchedReviewer("model-a", [
        { findings: [findingAt("src/a.ts", "a 的问题"), outOfBatchFinding] },
        { findings: [] },
      ]),
    ],
    cacheDir: cache.dir,
    store: openStore(db.url),
    maxChangedLinesPerBatch: 100,
  });

  assert.deepEqual(result.findings.map((finding) => finding.file), ["src/a.ts"]);
  assert.deepEqual(
    (await query(db.url, "SELECT file FROM finding ORDER BY id")).map((row) => row["file"]),
    ["src/a.ts"],
  );
  const review = forge.createdReviews[0]!;
  assert.deepEqual(review.comments.map((comment) => comment.path), ["src/a.ts"]);
  assert.doesNotMatch(review.body, /c 的收尾没有防护/);

  const events = await runTrace(db.url);
  // 两种丢弃在轨迹里是不同类型:排查时要认得出是哪一道拦下的。
  assert.equal(events.filter((event) => event.kind === "finding_discarded").length, 0);
  const outOfBatch = events.filter((event) => event.kind === "finding_out_of_batch");
  assert.equal(outOfBatch.length, 1);
  assert.equal(outOfBatch[0]!.scope, "run", "丢弃是编排层的事,挂在轮次上");
  assert.deepEqual(outOfBatch[0]!.payload, {
    file: "src/c.ts",
    line: 4,
    title: "c 的收尾没有防护",
    reviewers: ["model-a"],
    batch: 1,
  });
});

test("分批时报在本轮范围外的文件上:仍按锚不进 diff 丢弃,不记成批外", async () => {
  const { cache, db, forge } = (await setup({ "src/a.ts": 60, "src/c.ts": 60 }));

  await runReview(EVENT, {
    forge: forge.forge,
    reviewers: [
      // src/z.ts 不在本轮任何一批里:没有哪一批会去审它,「别的批次拥有它」这件事不成立。
      batchedReviewer("model-a", [
        {
          findings: [
            findingAt("src/a.ts", "a 的问题"),
            { ...findingAt("src/z.ts", "范围外的问题"), title: "范围外的问题" },
          ],
        },
        { findings: [] },
      ]),
    ],
    cacheDir: cache.dir,
    store: openStore(db.url),
    maxChangedLinesPerBatch: 100,
  });

  const events = await runTrace(db.url);
  assert.equal(events.filter((event) => event.kind === "finding_out_of_batch").length, 0);
  const discarded = events.filter((event) => event.kind === "finding_discarded");
  assert.equal(discarded.length, 1);
  assert.deepEqual(discarded[0]!.payload, {
    file: "src/z.ts",
    line: 4,
    title: "范围外的问题",
    reviewers: ["model-a"],
  });
});

test("单批审查不过批外这一道:范围外文件的报出仍按锚不进 diff 丢弃", async () => {
  const { cache, db, forge } = (await setup({ "src/a.ts": 10 }));

  await runReview(EVENT, {
    forge: forge.forge,
    reviewers: [
      batchedReviewer("model-a", [
        { findings: [{ ...findingAt("src/z.ts", "范围外的问题"), title: "范围外的问题" }] },
      ]),
    ],
    cacheDir: cache.dir,
    store: openStore(db.url),
    maxChangedLinesPerBatch: 100,
  });

  const kinds = (await runTrace(db.url)).map((event) => event.kind);
  assert.equal(kinds.filter((kind) => kind === "finding_discarded").length, 1);
  assert.equal(kinds.includes("finding_out_of_batch"), false);
});

/**
 * 分批的完整审查要知道哪些文件被整个删除:它们不进任何一批的清单,而那一档的提示不再让
 * 模型看全范围改动。下面都拿编排层真正交下去的输入组装提示,断言打在模型读到的文字上。
 */

/** 两个改动文件各一批,另删 `deleted` 里的那些;`renamed` 是从 src/old.ts 挪到 src/new.ts。 */
async function withDeletions(deleted: readonly string[], options: { renamed?: boolean } = {}) {
  const base: FileTree = { "src/a.ts": STUB, "src/b.ts": STUB };
  const head: FileTree = {
    "src/a.ts": `${STUB}const x = 1;\n`,
    "src/b.ts": `${STUB}const x = 1;\n`,
  };
  for (const path of deleted) {
    base[path] = STUB;
    head[path] = null;
  }
  if (options.renamed === true) {
    base["src/old.ts"] = STUB;
    head["src/old.ts"] = null;
    head["src/new.ts"] = STUB;
  }
  const fixture = await setupRepo(cleanups, { tree: { base, head } });
  return {
    db: fixture.db,
    deps: {
      forge: fixture.forge.forge,
      cacheDir: fixture.cache.dir,
      store: openStore(fixture.db.url),
      maxFilesPerBatch: 1,
      maxParallelBatches: 1,
    },
  };
}

/** 记下每一批组装出来的提示。`throwOnCall` 模拟服务在那一批上被重启。 */
function promptReviewer(throwOnCall?: number): Reviewer & { inputs: ReviewerInput[]; prompts: string[] } {
  const inner = scriptedReviewer("model-a", []);
  const inputs: ReviewerInput[] = [];
  const prompts: string[] = [];
  return {
    model: inner.model,
    inputs,
    prompts,
    review: async (input) => {
      inputs.push(input);
      prompts.push(reviewPrompt(input));
      if (throwOnCall === prompts.length) throw new Error("进程被重启了");
      return inner.review(input);
    },
  };
}

test("分批的完整审查:每一批都看得到被整个删除的文件,报出范围仍只是本批", async () => {
  const { deps } = await withDeletions(["src/auth.ts", "src/guard.ts"], { renamed: true });
  const reviewer = promptReviewer();
  await runReview(EVENT, { ...deps, reviewers: [reviewer] });

  assert.deepEqual(
    reviewer.inputs.map((input) => input.range.files),
    [["src/a.ts"], ["src/b.ts"], ["src/new.ts"]],
  );
  for (const prompt of reviewer.prompts) {
    const [own, listed] = prompt.split("The following files no longer exist at the head commit.");
    // 改名按变更文件清单的规则算:旧路径是删除,新路径自成一批。
    assert.match(listed!, /\n- src\/auth\.ts\n- src\/guard\.ts\n- src\/old\.ts\n\n/);
    assert.match(listed!, /belong to no batch/);
    assert.match(listed!, /`diff [0-9a-f]{40}\.\.[0-9a-f]{40} -- <path>`/);
    // 约束与起手那一句都排在被删清单之前,「listed above」指的只是本批文件。
    assert.match(own!, /Report findings only on the files listed above/);
    assert.match(own!, /per-file diff of each file listed above/);
    // 「清单外由别的批次审」对被删的文件不成立,两处都要让开。
    assert.match(own!, /another batch reviews that file with its own diff, unless the change deleted it\./);
    assert.match(own!, /other batches review those that still exist\./);
    assert.doesNotMatch(prompt, /--stat/);
  }
});

test("没有删除、只复核、不分批三档:输入不带被删清单,提示逐字不变", async () => {
  const none = await withDeletions([]);
  const plain = promptReviewer();
  await runReview(EVENT, { ...none.deps, reviewers: [plain] });
  assert.equal(plain.prompts.length, 2);
  for (const prompt of plain.prompts) {
    assert.match(prompt, /another batch reviews that file with its own diff\.\n\nStart with/);
    assert.match(prompt, /and other batches review those\. The paths to pass are the files listed above, [^\n]* as well\. Then read the changed files and judge the current state of the code\.\n$/);
  }

  const { deps } = await withDeletions(["src/auth.ts"]);
  const single = promptReviewer();
  await runReview(EVENT, { ...deps, maxFilesPerBatch: 40, reviewers: [single] });
  await runReview(EVENT, {
    ...deps,
    reviewers: [
      scriptedReviewer("model-a", [findingAt("src/a.ts", "a 的问题"), findingAt("src/b.ts", "b 的问题")]),
    ],
  });
  const verdictOnly = promptReviewer();
  await runReview(EVENT, { ...deps, reviewers: [verdictOnly], mode: "verdict-only" });

  assert.equal(single.inputs.length, 1);
  assert.equal(verdictOnly.inputs.length, 2);
  for (const reviewer of [plain, single, verdictOnly]) {
    for (const [index, input] of reviewer.inputs.entries()) {
      assert.equal("deletedFiles" in input.range, false);
      assert.doesNotMatch(reviewer.prompts[index]!, /no longer exist at the head|deleted it|still exist\./);
    }
  }
});

test("被删文件超过上限:只列前 100 个,写明还有多少个", async () => {
  const deleted = Array.from({ length: 103 }, (_, i) => `gone/f${String(i).padStart(3, "0")}.ts`);
  const { deps } = await withDeletions(deleted);
  const reviewer = promptReviewer();
  await runReview(EVENT, { ...deps, reviewers: [reviewer] });

  assert.equal(reviewer.prompts.length, 2);
  for (const prompt of reviewer.prompts) {
    assert.deepEqual(prompt.match(/^- gone\/.*$/gm), deleted.slice(0, 100).map((path) => `- ${path}`));
    assert.match(prompt, /\(3 more deleted files not listed;/);
  }
});

test("续跑的批次拿到与原轮同一份被删清单", async () => {
  const { db, deps } = await withDeletions(["src/auth.ts"]);
  const crashed = promptReviewer(2);
  await assert.rejects(() => runReview(EVENT, { ...deps, reviewers: [crashed] }), /进程被重启了/);
  const [run] = await query(db.url, "SELECT id FROM review_run WHERE finished_at IS NULL");

  const resumed = promptReviewer();
  await runReview(EVENT, { ...deps, reviewers: [resumed], resumeRunId: Number(run!["id"]) });
  assert.match(resumed.prompts[0]!, /\n- src\/auth\.ts\n/);
  // 只补跑被打断的那一批,提示与原轮给它的那一份逐字相同。
  assert.deepEqual(resumed.prompts, [crashed.prompts[1]]);
});
