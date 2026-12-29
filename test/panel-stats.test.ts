/**
 * 统计 API(issue #36):口径与 store 同源,库体量与 `pg_database_size` 说的一致。口径本身
 * 的表格驱动测试在 `disposition-stats.test.ts`,这里验 HTTP 缝上的打包与默认窗口。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { openStore } from "../src/review/store/index.ts";
import { withTestDb } from "./support/git-fixture.ts";
import { startPanelHarness } from "./support/panel-harness.ts";

test("统计 API:折叠后的矩阵、默认窗口与库体量", async () => {
  const h = await startPanelHarness();

  const seed = openStore(h.db.url);
  const runId = await seed.startRun({
    owner: "acme",
    repo: "widgets",
    pullNumber: 7,
    headSha: "sha-1",
    startedAt: "2026-08-10T00:00:00.000Z",
    changedFiles: 1,
    changedLines: 1,
    batchCount: 1,
    reviewerPins: [],
  });
  await seed.finishRun(runId, {
    finishedAt: "2026-08-10T00:01:00.000Z",
    durationMs: 1,
    failed: false,
    outcomes: [
      {
        model: "model-a",
        findingCount: 1,
        anomalyCount: 0,
        rejectedToolCalls: 0,
        anchorRejections: 0,
        durationMs: 1,
        usage: {
          inputTokens: 8,
          outputTokens: 2,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 10,
        },
      },
      {
        model: "model-b",
        findingCount: 0,
        anomalyCount: 0,
        rejectedToolCalls: 0,
        anchorRejections: 0,
        durationMs: 1,
        usage: {
          inputTokens: 15,
          outputTokens: 3,
          cacheReadTokens: 1,
          cacheWriteTokens: 1,
          totalTokens: 20,
        },
      },
    ],
    findings: [
      {
        file: "src/a.ts",
        line: 5,
        title: "有毛病",
        severity: "P0",
        category: "bug",
        description: "有毛病",
        impact: "",
        suggestion: "",
        // 两个模型报同一处:分母只加一次,参与条数各加一(ADR 0015)。
        attributions: [
          {
            model: "model-a",
            severity: "P0",
            category: "bug",
            description: "有毛病",
            impact: "",
            suggestion: "",
          },
          {
            model: "model-b",
            severity: "P1",
            category: "bug",
            description: "这里也有毛病",
            impact: "",
            suggestion: "",
          },
        ],
        groupIndex: 0,
        disposition: "resolved",
        placement: "inline",
        fingerprint: "fp-1",
      },
      // 「已修复」自动处置:与人工处置分列,分母口径不变。
      {
        file: "src/a.ts",
        line: 20,
        title: "另一处已经改掉了",
        severity: "P1",
        category: "bug",
        description: "另一处已经改掉了",
        impact: "",
        suggestion: "",
        attributions: [
          {
            model: "model-a",
            severity: "P1",
            category: "bug",
            description: "另一处已经改掉了",
            impact: "",
            suggestion: "",
          },
        ],
        groupIndex: 1,
        disposition: "fixed",
        placement: "inline",
        fingerprint: "fp-2",
      },
    ],
  });
  const secondRunId = await seed.startRun({
    owner: "acme",
    repo: "widgets",
    pullNumber: 8,
    headSha: "sha-2",
    startedAt: "2026-08-11T00:00:00.000Z",
    changedFiles: 1,
    changedLines: 1,
    batchCount: 1,
    reviewerPins: [],
  });
  await seed.finishRun(secondRunId, {
    finishedAt: "2026-08-11T00:01:00.000Z",
    durationMs: 1,
    failed: false,
    outcomes: [
      {
        model: "model-a",
        findingCount: 0,
        anomalyCount: 0,
        rejectedToolCalls: 0,
        anchorRejections: 0,
        durationMs: 1,
        usage: {
          inputTokens: 4,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 5,
        },
      },
    ],
    findings: [],
  });

  // 请求前后各问一次:autovacuum 随时会给库添几页,单问一次与接口那一次未必相等。
  const databaseBytes = (): Promise<number> =>
    withTestDb(h.db.url, async (sql) =>
      Number((await sql("SELECT pg_database_size(current_database()) AS bytes"))[0]!["bytes"]),
    );
  const bytesBefore = await databaseBytes();
  const response = await h.api(
    "GET",
    "/stats?from=2000-01-01T00:00:00.000Z&to=2999-01-01T00:00:00.000Z",
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    cells: unknown[];
    models: unknown[];
    usage: { runs: number; totalTokens: number } | null;
    database: { fileBytes: number; tables: { name: string; rows: number }[] };
  };
  assert.deepEqual(body.cells, [
    {
      owner: "acme",
      repo: "widgets",
      category: "bug",
      resolved: 1,
      fixed: 1,
      unresolved: 0,
      unknownClosed: 0,
      unknownOpen: 0,
    },
  ]);
  // 模型那一维只剩参与条数:model-a 报了两处,model-b 只跟报了其中一处。
  assert.deepEqual(body.models, [
    { model: "model-a", findings: 2 },
    { model: "model-b", findings: 1 },
  ]);
  // 用量只剩运行次数与 token 五列(issue #188):金额不再折算,也不再落库。
  assert.deepEqual(body.usage, {
    runs: 2,
    inputTokens: 27,
    outputTokens: 6,
    cacheReadTokens: 1,
    cacheWriteTokens: 1,
    totalTokens: 35,
  });

  // 库体量与 PostgreSQL 自己报的一致;行数与刚种进去的数据对得上。
  const { fileBytes } = body.database;
  const bytesAfter = await databaseBytes();
  assert.ok(
    fileBytes >= bytesBefore && fileBytes <= bytesAfter,
    `接口给的是 ${fileBytes},库自己前后报的是 ${bytesBefore} 与 ${bytesAfter}`,
  );
  const rows = new Map(body.database.tables.map((table) => [table.name, table.rows]));
  assert.equal(rows.get("finding"), 2);
  assert.equal(rows.get("review_run"), 2);
  assert.ok(rows.has("webhook_delivery"));
  assert.ok(rows.has("repo_key"));
  // 无参数时默认最近 30 天,窗口边界原样回显。
  const dflt = await h.api("GET", "/stats");
  assert.equal(dflt.status, 200);
  const defaults = (await dflt.json()) as { from: string; to: string };
  const spanDays =
    (Date.parse(defaults.to) - Date.parse(defaults.from)) / (24 * 60 * 60 * 1000);
  assert.equal(Math.round(spanDays), 30);

  // 窗口参数解析不了要显形,不是静默回落。
  assert.equal((await h.api("GET", "/stats?from=nonsense")).status, 400);
});
