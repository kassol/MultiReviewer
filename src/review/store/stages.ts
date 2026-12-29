/**
 * 范围审查、审查阶段与统计域的持久化(spec #445 第二段,issue #453)。
 *
 * 装的是四件事:范围审查那一串写入与读取(含每日增量的定时检查)、评审记录的阶段列表
 * 与阶段详情、一个阶段的汇总,以及处置率 / 参与条数 / token 用量与库体量。
 *
 * 简单读写走 builder,UNION、CTE 与四段聚合那几条走 `sql` 模板并引 schema 的列对象。
 * 写法见 `src/AGENTS.md` 的「域文件的分工与写法」。
 */
import { and, asc, eq, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type {
  FindingPlacement,
  RecordedFindingAttribution,
} from "../../contracts/finding.ts";
import type {
  StageDetail,
  StageListItem,
  StageRunAlert,
  StageRunGroup,
  StageSource,
  StageStatus,
  StageTimelineEntry,
} from "../../contracts/stages.ts";
import type {
  StageRootCauseGroup,
  StageRootCauseRef,
  StageSummaryFinding,
} from "../../contracts/stage-summary.ts";
import type { Category, Disposition, Severity } from "../finding.ts";
import { containerBranches } from "../range-review.ts";
import { rangeReview, rangeReviewComparison } from "../schema/stages.ts";
import {
  finding,
  findingAttribution,
  findingCarriedAttribution,
  findingVerdict,
  reviewRun,
  reviewerOutcome,
  reviewTrace,
} from "../schema/runs.ts";
import type {
  ComparisonSource,
  RangeReviewRecord,
  ScheduledCheckResult,
  StageRowEntry,
  Store,
} from "./index.ts";
import { runFailureText, UNRECORDED_RUN_FAILURE } from "./runs.ts";
import {
  carriedAttribution,
  identityKey,
  isoTime,
  readTriggerSource,
  recordedAttribution,
  repoPairFilter,
  representativeSegment,
  stageScopeFilter,
  STATS_IDENTITY_CTE,
  type StoreContext,
} from "./shared.ts";

/** 一行 finding 属于哪条 Finding Identity。 */
const FINDING_IDENTITY = identityKey(finding);

/**
 * 三个计数的口径:一条 Finding Identity 按它**最新一行**的处置落进哪一格。最新一行是
 * 「已延续」的整条不占——位置已经交接,承接它的那条自己在数。阶段汇总与评审记录列表都从
 * 这里出数:前者交进来的是折叠好的逐条处置,后者是 SQL 折叠后按处置归好的条数。
 */
function stageCounts(
  latest: Iterable<{ disposition: Disposition; count: number }>,
): StageListItem["counts"] {
  const counts = { pending: 0, resolved: 0, fixed: 0 };
  for (const { disposition, count } of latest) {
    if (disposition === "continued") continue;
    if (disposition === "fixed") counts.fixed += count;
    else if (disposition === "resolved") counts.resolved += count;
    else counts.pending += count;
  }
  return counts;
}

/** 两段阶段行 SELECT 里 range_review 与 review_run 的别名。 */
const RR = alias(rangeReview, "rr");
const LATEST_RUN = alias(reviewRun, "latest");
const RUN = alias(reviewRun, "run");
/** 参与条数那条查询里 finding_attribution 的别名。 */
const ATTRIBUTION = alias(findingAttribution, "a");
/** 阶段警示那条查询里审查轨迹与 Reviewer 结果的别名。 */
const TRACE = alias(reviewTrace, "t");
const OUTCOME = alias(reviewerOutcome, "o");

/** pull request 阶段的标识。行查询与计数查询都要拼它,只写这一处。 */
const PULL_STAGE_ID = sql`'pr:' || ${reviewRun.owner} || '/' || ${reviewRun.repo} || '/' || ${reviewRun.pullNumber}`;

/** 阶段行查询回来的一行。两段 SELECT 的列名与顺序逐字对齐。 */
type StageQueryRow = {
  source: string;
  stage_id: string;
  owner: string;
  repo: string;
  pull_number: number | null;
  range_review_id: number | null;
  title: string | null;
  creator: string | null;
  status: string;
  latest_run_id: number | null;
  latest_run_at: string | null;
  latest_run_finished_at: string | null;
  activity_at: string;
};

/**
 * 评审记录一行的两条来源各一段 SELECT(issue #174,归并与排序在 issue #183 进的 SQL)。
 *
 * 两段的列名与顺序逐字对齐:列表把它们 UNION 起来,在 SQL 里筛、排序、切页;详情按阶段
 * 标识只跑其中一段,直接查那一个阶段。行的形状因此仍然只定义这一处。
 *
 * `activity_at` 是排序键:最近有动静的排在前面,范围审查还没有轮次时用它的发起时刻。
 * `filter` 由调用方给——列表给仓库过滤,详情给这一个阶段的键。
 *
 * 每个 pull request 取 id 最大的那一轮——id 即落库顺序,与开跑时间同序,那一轮带着这个
 * 阶段当前的标题与关闭标记。`DISTINCT ON (owner, repo, pull_number)` 加 `ORDER BY … id DESC`
 * 让 PostgreSQL 每组只留 id 最大的那一行(ADR 0036):`GROUP BY` 里与 `MAX()` 同行的裸列
 * PostgreSQL 不认。
 */
function pullStageSelect(filter: SQL): SQL {
  const { owner, repo, pullNumber, prState, id, startedAt, finishedAt } = reviewRun;
  return sql`SELECT DISTINCT ON (${owner}, ${repo}, ${pullNumber})
                    'pull-request' AS source,
                    ${PULL_STAGE_ID} AS stage_id,
                    ${owner}, ${repo}, ${pullNumber},
                    NULL::integer AS range_review_id, ${reviewRun.title},
                    ${reviewRun.author} AS creator,
                    CASE WHEN ${prState} = 'closed' THEN 'closed' ELSE 'active' END AS status,
                    ${id} AS latest_run_id, ${startedAt} AS latest_run_at,
                    ${finishedAt} AS latest_run_finished_at, ${startedAt} AS activity_at
               FROM ${reviewRun}
              WHERE ${reviewRun.rangeReviewId} IS NULL AND ${filter}
              ORDER BY ${owner}, ${repo}, ${pullNumber}, ${id} DESC`;
}

/** 见 `pullStageSelect`。一轮都还没跑的范围审查也是一个阶段,因此从 `range_review` 出发。 */
function rangeStageSelect(filter: SQL): SQL {
  return sql`SELECT 'range-review' AS source,
                    'range:' || ${RR.id} AS stage_id,
                    ${RR.owner} AS owner, ${RR.repo} AS repo, NULL::integer AS pull_number,
                    ${RR.id} AS range_review_id, ${RR.title} AS title,
                    ${RR.createdBy} AS creator,
                    CASE WHEN ${RR.state} = 'in-progress' THEN 'active' ELSE 'closed' END AS status,
                    ${LATEST_RUN.id} AS latest_run_id,
                    ${LATEST_RUN.startedAt} AS latest_run_at,
                    ${LATEST_RUN.finishedAt} AS latest_run_finished_at,
                    COALESCE(${LATEST_RUN.startedAt}, ${RR.createdAt}) AS activity_at
               FROM ${rangeReview} ${RR}
               LEFT JOIN ${reviewRun} ${LATEST_RUN}
                 ON ${LATEST_RUN.id} = (SELECT MAX(${RUN.id}) FROM ${reviewRun} ${RUN}
                                         WHERE ${RUN.rangeReviewId} = ${RR.id})
              WHERE ${filter}`;
}

/**
 * 每个阶段里每条 Finding Identity 此刻的处置,一行一条 `(stage_id, disposition)`:同一阶段里
 * `identityKey` 相同的归一条,取 id 最大的那一行。计数与「只看待处置」都从它来。
 */
function latestDispositions(filter: SQL): SQL {
  return sql`SELECT DISTINCT ON (stage_id, file, fp) stage_id, disposition
               FROM (SELECT CASE WHEN ${reviewRun.rangeReviewId} IS NULL THEN ${PULL_STAGE_ID}
                                 ELSE 'range:' || ${reviewRun.rangeReviewId} END AS stage_id,
                            ${finding.id}, ${finding.file}, ${finding.disposition},
                            ${FINDING_IDENTITY} AS fp
                       FROM ${finding}
                       JOIN ${reviewRun} ON ${finding.runId} = ${reviewRun.id}
                      WHERE ${filter}) scoped
              ORDER BY stage_id, file, fp, id DESC`;
}

/** 两种来源的全部阶段行。仓库过滤先合成一组 owner/repo 对:请求给的那一对与账号可见的那些是同一个维度。 */
function stageRows(pairs: readonly { owner: string; repo: string }[] | undefined): SQL {
  // 两段各自加括号:pull 那一段带自己的 `ORDER BY`(DISTINCT ON 要它),不括起来
  // PostgreSQL 会把它读成整个 UNION 的排序而在 `UNION` 处报语法错。
  return sql`((${pullStageSelect(repoPairFilter(pairs, reviewRun.owner, reviewRun.repo))})
              UNION ALL
              (${rangeStageSelect(repoPairFilter(pairs, RR.owner, RR.repo))})) stages`;
}

function scopePairs(opts: {
  owner?: string;
  repo?: string;
  repos?: readonly { owner: string; repo: string }[];
}): readonly { owner: string; repo: string }[] | undefined {
  const { owner, repo, repos } = opts;
  if (owner === undefined || repo === undefined) return repos;
  return repos === undefined
    ? [{ owner, repo }]
    : repos.filter((pair) => pair.owner === owner && pair.repo === repo);
}

/** 把阶段行查询的一行读成评审记录里的那一行,加上算计数与时间线要用的范围。 */
function stageRowEntry(row: StageQueryRow): StageRowEntry {
  const { owner, repo } = row;
  const pullNumber = row.pull_number;
  const rangeReviewId = row.range_review_id;
  return {
    item: {
      stageId: row.stage_id,
      source: row.source as StageSource,
      owner,
      repo,
      pullNumber,
      rangeReviewId,
      title: row.title,
      creator: row.creator,
      status: row.status as StageStatus,
      latestRunId: row.latest_run_id,
      latestRunAt: isoTime(row.latest_run_at),
      latestRunFinishedAt: isoTime(row.latest_run_finished_at),
    },
    scope: rangeReviewId === null ? { owner, repo, pullNumber: pullNumber! } : { rangeReviewId },
  };
}

/** 这一行要问警示的那一轮:最新一轮跑完了才问(见 `stageRunAlerts`)。 */
function alertRunId(item: StageRowEntry["item"]): number | null {
  return item.latestRunFinishedAt === null ? null : item.latestRunId;
}

/**
 * 时间线分组(issue #175):一组是一次代码推进。范围审查按比较项分,pull request 没有
 * 比较项这张表,按 head commit 分——两边的分组键都是轮次的 head。
 *
 * 比较项在前,顺序就是推进顺序;head 认不出比较项的轮次仍按自己的 head 单独成一组,
 * 而不是被丢掉——它是真跑过的一轮,时间线上不能没有它。组与组内的轮次都是新的在前。
 */
function groupStageRuns(
  timeline: readonly StageTimelineEntry[],
  comparisons: readonly { sha: string; recordedBy: string; recordedAt: string }[],
): StageRunGroup[] {
  // 时间线本身按轮次落库顺序升序,这里的每一组因此也是升序。
  const byHead = new Map<string, StageTimelineEntry[]>();
  for (const entry of timeline) {
    byHead.set(entry.headSha, [...(byHead.get(entry.headSha) ?? []), entry]);
  }
  const ascending: StageRunGroup[] = [];
  for (const comparison of comparisons) {
    ascending.push({
      sha: comparison.sha,
      recordedBy: comparison.recordedBy,
      recordedAt: comparison.recordedAt,
      runs: byHead.get(comparison.sha) ?? [],
    });
    byHead.delete(comparison.sha);
  }
  const rest = [...byHead.entries()].sort((a, b) => a[1].at(-1)!.runId - b[1].at(-1)!.runId);
  for (const [sha, runs] of rest) {
    ascending.push({ sha, recordedBy: null, recordedAt: null, runs });
  }
  return ascending.reverse().map((group) => ({ ...group, runs: [...group.runs].reverse() }));
}

function rangeReviewRecord(row: typeof rangeReview.$inferSelect): RangeReviewRecord {
  return {
    id: row.id,
    repoId: row.repoId,
    owner: row.owner,
    repo: row.repo,
    title: row.title,
    baseSha: row.baseSha,
    comparisonSha: row.comparisonSha,
    comparisonSource:
      row.comparisonSourceKind === null
        ? null
        : {
            kind: row.comparisonSourceKind as ComparisonSource["kind"],
            name: row.comparisonSourceName ?? "",
          },
    state: row.state as RangeReviewRecord["state"],
    containerPullNumber: row.containerPullNumber,
    baseBranch: row.baseBranch,
    headBranch: row.headBranch,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    completedBy: row.completedBy,
    completedAt: row.completedAt,
    lastForgeFailure: row.lastForgeFailure,
    dailyIncrementEnabled: row.dailyIncrementEnabled,
    dailyIncrementBranch: row.dailyIncrementBranch,
    dailyIncrementEnabledAt: row.dailyIncrementEnabledAt,
    scheduledCheckAt: row.scheduledCheckAt,
    scheduledCheckResult: row.scheduledCheckResult as ScheduledCheckResult | null,
    scheduledCheckTime: row.scheduledCheckTime,
    scheduledCheckMode: row.scheduledCheckMode === "full" ? "full" : "verdict-only",
  };
}

type StagesMethods = Pick<
  Store,
  | "stageSummary"
  | "listStages"
  | "stageListFacets"
  | "stageDetail"
  | "createRangeReview"
  | "attachRangeReviewContainer"
  | "failRangeReview"
  | "recordRangeReviewForgeFailure"
  | "advanceRangeReview"
  | "listRangeReviewComparisons"
  | "completeRangeReview"
  | "setRangeReviewDailyIncrement"
  | "recordRangeReviewScheduledCheck"
  | "getRangeReview"
  | "listRangeReviews"
  | "dispositionStats"
  | "modelParticipation"
  | "usageStats"
  | "tableCounts"
  | "databaseSize"
>;

export function stagesMethods({ orm, transaction, store }: StoreContext): StagesMethods {
  /**
   * 给定这几轮的警示(issue #421、#424):哪几轮有模型整轮没跑成、哪几轮有模型的某几批
   * 没跑成、哪几轮没有正常收尾。
   *
   * 一条查询算完这一页:逐行回查会让翻一页多发几十次。没有警示的那几轮不在结果里,
   * 调用方取不到即 null——四段各自只在那一档成立时出行,一档都不成立的轮次因此落不进
   * `GROUP BY`。
   *
   * 调用方只把**跑完的**那几轮交进来(见 `alertRunId`):警示说的是这一轮跑出来的结论
   * 不完整,而还在跑的那一轮还没有结论。
   */
  const stageRunAlerts = async (
    runIds: readonly number[],
  ): Promise<Map<number, StageRunAlert>> => {
    const alerts = new Map<number, StageRunAlert>();
    if (runIds.length === 0) return alerts;
    const ids = sql`(${sql.join(runIds.map((id) => sql`${id}`), sql`, `)})`;
    const rows = (
      await orm.execute<{
        run_id: number;
        batch_failed: number;
        model_failed: number;
        failure: string | null;
        not_started: boolean;
      }>(sql`
        SELECT run_id, MAX(batch_failed) AS batch_failed, MAX(model_failed) AS model_failed,
               MAX(failure) AS failure,
               EXISTS (SELECT 1 FROM ${reviewRun}
                        WHERE ${reviewRun.id} = run_id AND ${reviewRun.batchCount} = 0) AS not_started
          FROM (SELECT ${findingVerdict.runId} AS run_id, 1 AS batch_failed, 0 AS model_failed,
                       NULL::text AS failure
                  FROM ${findingVerdict}
                 WHERE ${findingVerdict.runId} IN ${ids}
                   AND ${findingVerdict.missingReason} = 'batch-failed'
                 UNION ALL
                SELECT ${TRACE.runId} AS run_id, 1 AS batch_failed, 0 AS model_failed,
                       NULL::text AS failure
                  FROM ${reviewTrace} ${TRACE}
                 WHERE ${TRACE.runId} IN ${ids} AND ${TRACE.kind} = 'reviewer_batch_finished'
                   AND ${TRACE.payload}->>'failed' = 'true'
                   AND NOT EXISTS (SELECT 1 FROM ${reviewerOutcome} ${OUTCOME}
                                    WHERE ${OUTCOME.runId} = ${TRACE.runId}
                                      AND ${OUTCOME.model} = ${TRACE.reviewer}
                                      AND ${OUTCOME.failure} IS NOT NULL)
                 UNION ALL
                SELECT ${reviewerOutcome.runId} AS run_id, 0 AS batch_failed, 1 AS model_failed,
                       NULL::text AS failure
                  FROM ${reviewerOutcome}
                 WHERE ${reviewerOutcome.runId} IN ${ids}
                   AND ${reviewerOutcome.failure} IS NOT NULL
                 UNION ALL
                 -- 一轮至多一行,MAX() 因此取的就是它自己那句话。
                SELECT ${reviewRun.id} AS run_id, 0 AS batch_failed, 0 AS model_failed,
                       ${reviewRun.failure} AS failure
                  FROM ${reviewRun}
                 WHERE ${reviewRun.id} IN ${ids} AND ${reviewRun.failure} IS NOT NULL) marked
         GROUP BY run_id`)
    ).rows;
    for (const row of rows) {
      const failure = row.failure;
      alerts.set(Number(row.run_id), {
        modelFailed: Number(row.model_failed) === 1,
        batchFailed: Number(row.batch_failed) === 1,
        notStarted: row.not_started,
        // 第一行去掉首尾空白(issue #428):这一格是面板直接读给人看的,空原因会让悬停
        // 说明停在一个「:」上。取不出东西时的那道回落只为写入侧收口(issue #432)之前
        // 落下的旧行留着——新落的行整篇空白已经换成了同一句话。
        closingFailure:
          failure === null
            ? null
            : (failure
                .split("\n")
                .map((line) => line.trim())
                .find((line) => line !== "") ?? UNRECORDED_RUN_FAILURE),
      });
    }
    return alerts;
  };

  /**
   * 这一页每个阶段的三个计数,按阶段标识取。一条查询算完整页:逐行跑 `stageSummary` 会把
   * 每个阶段的正文、归属与复核结论全拉回来,只为数三个数。
   *
   * 折叠(`latestDispositions`)与 `stageSummary` 同一回事;一行落进哪一格由 `stageCounts` 说了算。没有 Finding 的阶段不在结果里。
   */
  const stageCountsById = async (
    rows: readonly StageRowEntry[],
  ): Promise<Map<string, StageListItem["counts"]>> => {
    if (rows.length === 0) return new Map();
    const latest = (
      await orm.execute<{ stage_id: string; disposition: string; count: number }>(sql`
        SELECT stage_id, disposition, COUNT(*) AS count
          FROM (${latestDispositions(
            sql.join(
              rows.map((row) => sql`(${stageScopeFilter(row.scope)})`),
              sql` OR `,
            ),
          )}) latest
         GROUP BY stage_id, disposition`)
    ).rows;
    return new Map(
      [...Map.groupBy(latest, (row) => row.stage_id)].map(([stageId, group]) => [
        stageId,
        stageCounts(
          group.map((row) => ({
            disposition: row.disposition as Disposition,
            count: Number(row.count),
          })),
        ),
      ]),
    );
  };

  /**
   * 评审记录里的一个阶段:按阶段标识直接查它那一行(issue #175,查询在 issue #183 收进
   * SQL)。认不出的标识、以及查不到的阶段都是 undefined,调用方一律按「没有这个阶段」处理。
   *
   * 标识由行自己拼出(`pr:<owner>/<repo>/<number>` 与 `range:<id>`),因此拿回来的行要与
   * 请求的标识逐字相同才算命中——`pr:o/r/007` 解析出的是 7 号,那是另一个标识。
   */
  const stageRowById = async (stageId: string): Promise<StageRowEntry | undefined> => {
    let query: SQL;
    if (stageId.startsWith("range:")) {
      const rangeReviewId = Number(stageId.slice("range:".length));
      if (!Number.isSafeInteger(rangeReviewId) || rangeReviewId <= 0) return undefined;
      query = rangeStageSelect(sql`${RR.id} = ${rangeReviewId}`);
    } else if (stageId.startsWith("pr:")) {
      const parts = stageId.slice("pr:".length).split("/");
      if (parts.length !== 3) return undefined;
      const pullNumber = Number(parts[2]);
      if (!Number.isSafeInteger(pullNumber) || pullNumber <= 0) return undefined;
      query = pullStageSelect(
        sql`${reviewRun.owner} = ${parts[0]!} AND ${reviewRun.repo} = ${parts[1]!}
            AND ${reviewRun.pullNumber} = ${pullNumber}`,
      );
    } else {
      return undefined;
    }
    const [row] = (await orm.execute<StageQueryRow>(query)).rows;
    if (row === undefined) return undefined;
    const entry = stageRowEntry(row);
    return entry.item.stageId === stageId ? entry : undefined;
  };

  return {
    async stageSummary(scope) {
      const where = stageScopeFilter(scope);
      const runRows = await orm
        .select({
          id: reviewRun.id,
          head_sha: reviewRun.headSha,
          started_at: reviewRun.startedAt,
          finished_at: reviewRun.finishedAt,
          failed: reviewRun.failed,
          failure: reviewRun.failure,
          // 审查完成的范围审查不再补发(容器 PR 已关、分支已删),草稿还在也不算没发完:
          // 给出入口,点了也必被端点回绝。
          batch_count: reviewRun.batchCount,
          publish_pending: sql<boolean>`${reviewRun.pendingPublishJson} IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM ${rangeReview} ${RR}
                             WHERE ${RR}.id = ${reviewRun.rangeReviewId}
                               AND ${RR}.state = 'completed')`,
          mode: reviewRun.mode,
          trigger_source: reviewRun.triggerSource,
        })
        .from(reviewRun)
        .where(where)
        .orderBy(asc(reviewRun.id));
      if (runRows.length === 0) {
        return {
          findings: [],
          counts: { pending: 0, resolved: 0, fixed: 0 },
          timeline: [],
          rootCauseGroups: [],
        };
      }
      // 一个阶段的行数有界(轮次 × 每轮的 Finding),折叠在这里用 JS 做:延续要把两个
      // 指纹接成同一条 Identity,写成 SQL 只会让这一步看不出在做什么。
      const findingRows = await orm
        .select({
          id: finding.id,
          run_id: finding.runId,
          file: finding.file,
          line: finding.line,
          title: finding.title,
          severity: finding.severity,
          category: finding.category,
          description: finding.description,
          impact: finding.impact,
          suggestion: finding.suggestion,
          disposition: finding.disposition,
          placement: finding.placement,
          comment_id: finding.commentId,
          comment_html_url: finding.commentHtmlUrl,
          disposed_by: finding.disposedBy,
          disposed_at: finding.disposedAt,
          note: finding.dispositionNote,
          continued_from: finding.continuedFrom,
          handoff_pending: finding.handoffPending,
          line_author_sha: finding.lineAuthorSha,
          line_author_name: finding.lineAuthorName,
          line_author_email: finding.lineAuthorEmail,
          line_author_at: finding.lineAuthorAt,
          line_author_adjacent: finding.lineAuthorAdjacent,
          assignee: finding.assignee,
          assigned_by: finding.assignedBy,
          assigned_at: finding.assignedAt,
          placed_line: finding.placedLine,
          placed_run_id: finding.placedRunId,
          fp: sql<string>`${FINDING_IDENTITY}`,
        })
        .from(finding)
        .innerJoin(reviewRun, eq(finding.runId, reviewRun.id))
        .where(where)
        .orderBy(asc(finding.id));
      const attributionRows = await orm
        .select({
          finding_id: findingAttribution.findingId,
          model: findingAttribution.model,
          severity: findingAttribution.severity,
          category: findingAttribution.category,
          description: findingAttribution.description,
          impact: findingAttribution.impact,
          suggestion: findingAttribution.suggestion,
        })
        .from(findingAttribution)
        .innerJoin(finding, eq(finding.id, findingAttribution.findingId))
        .innerJoin(reviewRun, eq(finding.runId, reviewRun.id))
        .where(where)
        .orderBy(asc(findingAttribution.findingId), asc(findingAttribution.position));
      // 承接来的历史说法(issue #267)记的是它出自哪一轮,那一轮的 head 要一并带出来。
      const origin = alias(reviewRun, "origin");
      const carriedRows = await orm
        .select({
          finding_id: findingCarriedAttribution.findingId,
          model: findingCarriedAttribution.model,
          run_id: findingCarriedAttribution.runId,
          description: findingCarriedAttribution.description,
          impact: findingCarriedAttribution.impact,
          suggestion: findingCarriedAttribution.suggestion,
          head_sha: origin.headSha,
        })
        .from(findingCarriedAttribution)
        .innerJoin(finding, eq(finding.id, findingCarriedAttribution.findingId))
        .innerJoin(reviewRun, eq(finding.runId, reviewRun.id))
        .innerJoin(origin, eq(origin.id, findingCarriedAttribution.runId))
        .where(where)
        .orderBy(asc(findingCarriedAttribution.findingId), asc(findingCarriedAttribution.position));
      const carried = new Map(
        [...Map.groupBy(carriedRows, (row) => row.finding_id)].map(([id, group]) => [
          id,
          group.map(carriedAttribution),
        ]),
      );
      // 复核结论按「轮次 × 模型 × 未处置历史」落行,一个长阶段能有几万行,而这里只问两件事:
      // 哪一轮全部判已修、每一轮各有几条没给结论。在库里按轮次与 Finding 归并,两件都不沾
      // 的不取回来。
      const allFixed = sql<boolean>`bool_and(${findingVerdict.verdict} = 'fixed')`;
      const missingCount = (reason: SQL): SQL<number> =>
        sql<number>`COUNT(*) FILTER (WHERE ${findingVerdict.missing} AND ${reason})`;
      const verdictRows = await orm
        .select({
          run_id: findingVerdict.runId,
          finding_id: findingVerdict.findingId,
          fixed: allFixed,
          // 没给结论的按由来分三档(issue #412、#413)。升级前的行没有由来这一列,归进
          // 漏复核——那正是它当初被数进去的那一档,旧轮次因此只显示一个总数。
          batch_failed: missingCount(sql`${findingVerdict.missingReason} = 'batch-failed'`),
          uncovered: missingCount(sql`${findingVerdict.missingReason} = 'no-batch'`),
          missed: missingCount(
            sql`COALESCE(${findingVerdict.missingReason}, '') NOT IN ('batch-failed', 'no-batch')`,
          ),
        })
        .from(findingVerdict)
        .innerJoin(reviewRun, eq(findingVerdict.runId, reviewRun.id))
        .where(where)
        .groupBy(findingVerdict.runId, findingVerdict.findingId)
        .having(sql`${allFixed} OR bool_or(${findingVerdict.missing})`);

      const models = new Map<number, string[]>();
      const attributions = new Map<number, RecordedFindingAttribution[]>();
      for (const row of attributionRows) {
        const id = row.finding_id;
        const list = models.get(id) ?? [];
        const model = row.model;
        // 同一模型的多条归属只算一枚(ADR 0015 修订),口径同轮次列表那份。
        if (!list.includes(model)) list.push(model);
        models.set(id, list);
        const said = attributions.get(id) ?? [];
        said.push(recordedAttribution(row));
        attributions.set(id, said);
      }

      type FindingRow = (typeof findingRows)[number];
      type StageRow = {
        id: number;
        runId: number;
        file: string;
        fp: string;
        disposition: Disposition;
        commentHtmlUrl: string | null;
        continuedFrom: string | null;
        handoffPending: boolean;
        row: FindingRow;
      };
      type Identity = { rows: StageRow[]; firstRow: StageRow };
      // 折叠键见 `identityKey`:承载它的那条 Forge 评论,没有载体的退回文件 + 指纹。
      // 同一「文件 + 指纹」下因此可以有两条 Identity(ADR 0030):同一处未改动代码上
      // 的两个不同问题各挂各的评论,各算一条。行按 id 升序,每组的最后一行就是最新那
      // 一轮的。
      const byKey = new Map<string, Identity>();
      for (const row of findingRows) {
        const entry: StageRow = {
          id: row.id,
          runId: row.run_id,
          file: row.file,
          fp: String(row.fp),
          disposition: row.disposition as Disposition,
          commentHtmlUrl: row.comment_html_url,
          continuedFrom: row.continued_from,
          handoffPending: row.handoff_pending === true,
          row,
        };
        const key = `${entry.file}\n${entry.fp}`;
        const identity = byKey.get(key);
        if (identity === undefined) byKey.set(key, { rows: [entry], firstRow: entry });
        else identity.rows.push(entry);
      }
      const identities = [...byKey.values()];

      // 延续把同一条 Finding Identity 交接到新位置(CONTEXT.md 已延续):新位置那一行
      // 记着旧评论的地址。首见轮次跟着 Identity 走,否则「活了多久」会从交接那一轮
      // 重新算。按交接发生的先后处理,链条上更早的那一段先把首见轮次传下去。
      const successors = new Map<string, Identity>();
      for (const identity of identities) {
        for (const row of identity.rows) {
          if (row.continuedFrom !== null) successors.set(row.continuedFrom, identity);
        }
      }
      const latestOf = (identity: Identity): StageRow => identity.rows.at(-1)!;
      // 交接未完成(ADR 0025)同样跟着链条走:旧行不在汇总里,标记要落到承接它的那条
      // 上;链上更早那一段没关掉的旧评论,一路传到最后可见的那条。
      const pendingHandoff = new Set<Identity>();
      for (const identity of [...identities].sort((a, b) => latestOf(a).id - latestOf(b).id)) {
        const latest = latestOf(identity);
        if (latest.disposition !== "continued" || latest.commentHtmlUrl === null) continue;
        const successor = successors.get(latest.commentHtmlUrl);
        if (successor === undefined) continue;
        if (identity.firstRow.id < successor.firstRow.id) successor.firstRow = identity.firstRow;
        if (pendingHandoff.has(identity) || identity.rows.some((row) => row.handoffPending)) {
          pendingHandoff.add(successor);
        }
      }

      // 同根因组(CONTEXT.md 同根因组,ADR 0030,issue #309):组属于轮次、每轮重新提,
      // 阶段详情因此只取最新一轮的那一批。成员记的是落库当时那一行,后面的轮次可能已经
      // 把它折叠或延续到别的位置,所以逐个映到此刻列表里的那一条;映不过去的(整条已交接
      // 而没有承接者)不进组——组是多一层视图,少一个成员不该让这一页读不出来。
      const identityOfRow = new Map<number, Identity>();
      for (const identity of identities) {
        for (const row of identity.rows) identityOfRow.set(row.id, identity);
      }
      const currentRowOf = (findingId: number): number | undefined => {
        let identity = identityOfRow.get(findingId);
        // 链长以 Identity 数为界:交接一次只把一条并到后一条,走不完即数据成环,停住。
        for (let hop = 0; identity !== undefined && hop <= identities.length; hop += 1) {
          const latest = latestOf(identity);
          if (latest.disposition !== "continued") return latest.id;
          identity =
            latest.commentHtmlUrl === null ? undefined : successors.get(latest.commentHtmlUrl);
        }
        return undefined;
      };
      const rootCauseGroups: StageRootCauseGroup[] = [];
      const rootCauseOfRow = new Map<number, StageRootCauseRef>();
      // 「最新一轮」要往前找到最近一轮完整审查、没失败、且落下过 Finding 行的:只复核那一
      // 轮不报新的、从不提组(CONTEXT.md 只复核),失败那一轮压根没走到合并,一条都没报出
      // 的那一轮走不到合并 agent、什么也没判过。拿它们当最新一轮会让整个阶段的组凭空消失
      // ——头一轮之后的安静轮次是常态,组卡不该在作者正要组级处置时消失。找到的那一轮报出
      // 过 Finding 却没有组(合并 agent 缺席)就是没有组。
      const runsWithFindings = new Set(findingRows.map((row) => row.run_id));
      const groupRun = runRows.findLast(
        (run) =>
          run.mode !== "verdict-only" &&
          Number(run.failed ?? 0) !== 1 &&
          runsWithFindings.has(run.id),
      );
      for (const group of groupRun === undefined
        ? []
        : await store().rootCauseGroups(groupRun.id)) {
        const findingIds: number[] = [];
        for (const memberId of group.findingIds) {
          const current = currentRowOf(memberId);
          // 一条 Finding 至多属于一个组(ADR 0030):两个成员折到同一行时只留头一份。
          if (current === undefined || rootCauseOfRow.has(current) || findingIds.includes(current)) {
            continue;
          }
          findingIds.push(current);
        }
        // 映完不足两条的整组不出现:同根因组没有单成员这一档(ADR 0030),剩一条时它与
        // 一条普通 Finding 没有分别,组卡只是白占一层。
        if (findingIds.length < 2) continue;
        rootCauseGroups.push({ id: group.id, reason: group.reason, findingIds });
        for (const [position, findingId] of findingIds.entries()) {
          rootCauseOfRow.set(findingId, {
            id: group.id,
            reason: group.reason,
            memberCount: findingIds.length,
            position,
          });
        }
      }

      // 哪一轮修好了哪一条:合成规则与 `run.ts` 的 `fixedFindingIds` 同源——一轮里全部结论
      // 都判已修才是已修。修好之后又被报出、再次修好的取最后那一轮。
      const fixedRunOf = new Map<Identity, number>();
      for (const row of verdictRows) {
        const identity = identityOfRow.get(row.finding_id);
        if (!row.fixed || identity === undefined) continue;
        fixedRunOf.set(identity, Math.max(fixedRunOf.get(identity) ?? row.run_id, row.run_id));
      }

      const startedAt = new Map(runRows.map((run) => [run.id, run.started_at] as const));
      const findings: StageSummaryFinding[] = identities
        .filter((identity) => latestOf(identity).disposition !== "continued")
        .map((identity) => {
          const latest = latestOf(identity);
          const row = latest.row;
          const said = attributions.get(latest.id) ?? [];
          // 代表段(issue #278):升级前落的行两列为 NULL,按同一规则从归属现算。
          const representative = representativeSegment(row, said);
          // 当前位置(issue #368):重定位过的按 placed_*,没有的退回报出它的那一行与
          // 那一轮。两格一起取——行号与它成立的那个 head 分开取就是这一票要修的病。
          const placedLine = row.placed_line;
          const placedRunId = row.placed_run_id === null ? latest.runId : row.placed_run_id;
          return {
            id: latest.id,
            file: latest.file,
            line: placedLine === null ? row.line : placedLine,
            placedRunId,
            reportedLine: row.line,
            title: representative.title,
            severity: row.severity as Severity,
            category: row.category as Category,
            description: representative.description,
            impact: representative.impact,
            suggestion: representative.suggestion,
            models: models.get(latest.id) ?? [],
            attributions: said,
            carried: carried.get(latest.id) ?? [],
            disposition: latest.disposition as Exclude<Disposition, "continued">,
            // 只认此刻仍记着「已修复」的:写 Forge 没成或人事后改回来的不算哪一轮修好的。
            fixedRunId:
              latest.disposition === "fixed" ? (fixedRunOf.get(identity) ?? null) : null,
            placement: row.placement as FindingPlacement,
            commentId: row.comment_id,
            commentHtmlUrl: latest.commentHtmlUrl,
            disposedBy: row.disposed_by,
            disposedAt: row.disposed_at,
            note: row.note,
            // 「延续自」是这条 Identity 的事实,不是某一轮的:交接只发生一次,之后的
            // 轮次折叠出来的新行不再带它,取整条上第一条带着它的那一行。
            continuedFrom:
              identity.rows.find((entry) => entry.continuedFrom !== null)?.continuedFrom ?? null,
            handoffPending: pendingHandoff.has(identity),
            // 四列同 NULL 即未判定:取最新那一轮的判定结果,每轮各算各的。
            lineAuthor:
              row.line_author_sha === null
                ? null
                : {
                    sha: row.line_author_sha,
                    name: String(row.line_author_name),
                    email: String(row.line_author_email),
                    authoredAt: String(row.line_author_at),
                    // 升级前的行与补录路径写的那些是 NULL:那时判的就是落点自己那一行。
                    adjacent: row.line_author_adjacent === true,
                  },
            assignee:
              row.assignee === null
                ? null
                : {
                    name: row.assignee,
                    assignedBy: String(row.assigned_by),
                    assignedAt: String(row.assigned_at),
                  },
            firstRunId: identity.firstRow.runId,
            firstReportedAt: startedAt.get(identity.firstRow.runId)!,
            lastRunId: latest.runId,
            lastReportedAt: startedAt.get(latest.runId)!,
            rootCause: rootCauseOfRow.get(latest.id) ?? null,
          };
        });
      // 排序在服务端定一次:待处置在前(这一页要回答「还剩什么没处置」),再按严重度,
      // 同档按文件与行号,读的人在 diff 里找得到同样的先后。
      const severityRank: Record<Severity, number> = { P0: 0, P1: 1, P2: 2 };
      const pending = (item: StageSummaryFinding): boolean =>
        item.disposition === "unknown" || item.disposition === "unresolved";
      findings.sort(
        (a, b) =>
          Number(pending(b)) - Number(pending(a)) ||
          severityRank[a.severity] - severityRank[b.severity] ||
          a.file.localeCompare(b.file) ||
          a.line - b.line ||
          a.id - b.id,
      );

      const counts = stageCounts(
        identities.map((identity) => ({ disposition: latestOf(identity).disposition, count: 1 })),
      );

      // 没开起来的一轮(ADR 0038)不算最新:它挤不掉更早那一轮的补发。
      const lastStarted = runRows.findLast((run) => run.batch_count > 0);
      const timeline = new Map<number, StageTimelineEntry>(
        runRows.map((run) => [
          run.id,
          {
            runId: run.id,
            headSha: run.head_sha,
            startedAt: run.started_at,
            finishedAt: run.finished_at,
            failed: Number(run.failed ?? 0) === 1,
            // 读取侧过同一道回落(backlog #443):写入侧收口(issue #432)之前落下的旧行可能
            // 是整篇空白。
            failure: run.failure === null ? null : runFailureText(run.failure),
            // 时间线上要分得出哪一轮是只复核:看到「新报 0」时那不是审查空跑。
            mode: run.mode === "verdict-only" ? "verdict-only" : "full",
            // 时间线上要分得出哪一轮是自己跑起来的(issue #312)。
            triggerSource: readTriggerSource(run.trigger_source),
            reported: 0,
            folded: 0,
            fixed: 0,
            continued: 0,
            missedVerdicts: 0,
            batchFailedVerdicts: 0,
            uncoveredVerdicts: 0,
            // 有草稿而没有失败原因的那一轮正在首次发布(ADR 0037),判据与 `stagePublishing`
            // 同一个。「正在补发」是进程内的事实,由 HTTP 那一层盖上。
            republish:
              run === lastStarted &&
              run.finished_at !== null &&
              run.publish_pending
                ? run.failure === null
                  ? "running"
                  : "available"
                : null,
          },
        ]),
      );
      for (const identity of identities) {
        for (const row of identity.rows) {
          const entry = timeline.get(row.runId);
          if (entry === undefined) continue;
          // 三类互斥:承接旧位置的算已延续,这条 Identity 更早出现过的算折叠,
          // 其余是本轮新报出。
          if (row.continuedFrom !== null) entry.continued += 1;
          else if (row.id !== identity.rows[0]!.id) entry.folded += 1;
          else entry.reported += 1;
        }
      }
      // 本轮的自动处置按 `fixedRunId` 数:时间线上点这个数筛出来的就是这几条。
      for (const item of findings) {
        if (item.fixedRunId !== null) timeline.get(item.fixedRunId)!.fixed += 1;
      }
      for (const row of verdictRows) {
        const entry = timeline.get(row.run_id);
        if (entry === undefined) continue;
        entry.batchFailedVerdicts += row.batch_failed;
        entry.uncoveredVerdicts += row.uncovered;
        entry.missedVerdicts += row.missed;
      }

      return { findings, counts, timeline: [...timeline.values()], rootCauseGroups };
    },

    async listStages(opts) {
      // 归并、筛选、排序与切页都在这一条查询里:回到 JS 的只有这一页的那几行。
      const pairs = scopePairs(opts);
      // 这几格筛的是 UNION 出来的 `stages` 那张子查询,不是某张表,因此只有列名。
      const conditions: SQL[] = [];
      if (opts.status !== undefined) conditions.push(sql`status = ${opts.status}`);
      if (opts.source !== undefined) conditions.push(sql`source = ${opts.source}`);
      if (opts.creator !== undefined) conditions.push(sql`creator = ${opts.creator}`);
      if (opts.pending === true) {
        conditions.push(sql`stage_id IN (
          SELECT stage_id
            FROM (${latestDispositions(repoPairFilter(pairs, reviewRun.owner, reviewRun.repo))}) latest
           WHERE disposition IN ('unknown', 'unresolved'))`);
      }
      const search = opts.search?.trim() ?? "";
      if (search !== "") {
        // `%`、`_` 与反斜杠是 LIKE 的元字符,标题里的它们按字面找。
        const title = sql`title ILIKE ${`%${search.replace(/[\\%_]/g, "\\$&")}%`}`;
        const number = /^#?(\d{1,9})$/.exec(search)?.[1];
        conditions.push(
          number === undefined
            ? title
            : sql`(${title} OR COALESCE(pull_number, range_review_id) = ${Number(number)})`,
        );
      }
      const filtered =
        conditions.length === 0 ? sql`` : sql` WHERE ${sql.join(conditions, sql` AND `)}`;
      const rows = (
        await orm.execute<StageQueryRow>(sql`
          SELECT * FROM ${stageRows(pairs)}
          ${filtered}
          -- 最近有动静的排在前面。时刻相同的按阶段标识兜底,翻页才不会漂。
          ORDER BY activity_at DESC, stage_id DESC
          LIMIT ${opts.limit} OFFSET ${opts.offset}`)
      ).rows.map(stageRowEntry);
      // 警示也只为这一页算,而且一条查询算完这几轮,不跟着行数涨(issue #421)。
      const alerts = await stageRunAlerts(
        rows.map((row) => alertRunId(row.item)).filter((id) => id !== null),
      );
      // 三个计数同样只为这一页算,也是一条查询。
      const counts = await stageCountsById(rows);
      return rows.map((row) => {
        const runId = alertRunId(row.item);
        return {
          ...row.item,
          counts: counts.get(row.item.stageId) ?? stageCounts([]),
          latestRunAlert: runId === null ? null : alerts.get(runId) ?? null,
        };
      });
    },

    async stageListFacets(opts) {
      const rows = (
        await orm.execute<{ creator: string | null }>(sql`
          SELECT DISTINCT creator FROM ${stageRows(scopePairs(opts))}`)
      ).rows;
      return {
        hasStages: rows.length > 0,
        creators: rows
          .flatMap((row) => (row.creator === null ? [] : [row.creator]))
          .sort((a, b) => a.localeCompare(b)),
      };
    },

    async stageDetail(stageId): Promise<StageDetail | undefined> {
      const row = await stageRowById(stageId);
      if (row === undefined) return undefined;
      // 一次 `stageSummary` 同时给出这一行的三个计数与它的时间线:详情页上的汇总与
      // 时间线本来就是同一个阶段的两种看法,算两遍只会让两者有机会对不上。
      const summary = await store().stageSummary(row.scope);
      const comparisons =
        row.item.rangeReviewId === null
          ? []
          : await store().listRangeReviewComparisons(row.item.rangeReviewId);
      // 阶段那一行在详情里与列表里是同一份形状,警示因此照样带上(issue #421)。
      const runId = alertRunId(row.item);
      return {
        stage: {
          ...row.item,
          counts: summary.counts,
          latestRunAlert: runId === null ? null : (await stageRunAlerts([runId])).get(runId) ?? null,
        },
        groups: groupStageRuns(summary.timeline, comparisons),
      };
    },

    async createRangeReview(record) {
      // 分支名要跟着记录一起可见:插入拿到 id 之后立刻补上,失败时整笔回滚。
      // 发起时的比较项同时进历史表:它是这个阶段审过的第一个 commit。
      return await transaction(async () => {
        const [inserted] = await orm
          .insert(rangeReview)
          .values({
            repoId: record.repoId,
            owner: record.owner,
            repo: record.repo,
            title: record.title,
            baseSha: record.baseSha,
            comparisonSha: record.comparisonSha,
            comparisonSourceKind: record.comparisonSource?.kind ?? null,
            comparisonSourceName: record.comparisonSource?.name ?? null,
            state: "in-progress",
            baseBranch: "",
            headBranch: "",
            createdBy: record.createdBy,
            createdAt: record.createdAt,
          })
          .returning({ id: rangeReview.id });
        const id = inserted!.id;
        const branches = containerBranches(id);
        await orm
          .update(rangeReview)
          .set({ baseBranch: branches.base, headBranch: branches.head })
          .where(eq(rangeReview.id, id));
        await orm.insert(rangeReviewComparison).values({
          rangeReviewId: id,
          sha: record.comparisonSha,
          recordedBy: record.createdBy,
          recordedAt: record.createdAt,
        });
        return id;
      });
    },

    async attachRangeReviewContainer(id, containerPullNumber) {
      await orm
        .update(rangeReview)
        .set({ containerPullNumber, lastForgeFailure: null })
        .where(eq(rangeReview.id, id));
    },

    async failRangeReview(id, failure) {
      await orm
        .update(rangeReview)
        .set({ state: "failed", lastForgeFailure: failure })
        .where(eq(rangeReview.id, id));
    },

    async recordRangeReviewForgeFailure(id, failure) {
      await orm
        .update(rangeReview)
        .set({ lastForgeFailure: failure })
        .where(eq(rangeReview.id, id));
    },

    async advanceRangeReview(record) {
      await transaction(async () => {
        await orm
          .update(rangeReview)
          .set({
            comparisonSha: record.comparisonSha,
            comparisonSourceKind: record.comparisonSource?.kind ?? null,
            comparisonSourceName: record.comparisonSource?.name ?? null,
            lastForgeFailure: null,
          })
          .where(eq(rangeReview.id, record.id));
        await orm.insert(rangeReviewComparison).values({
          rangeReviewId: record.id,
          sha: record.comparisonSha,
          recordedBy: record.advancedBy,
          recordedAt: record.advancedAt,
        });
      });
    },

    async completeRangeReview(record) {
      // 每日增量随阶段一起关掉(CONTEXT.md 每日增量):完成后的记录不该还写着「开着」。
      await orm
        .update(rangeReview)
        .set({
          state: "completed",
          completedBy: record.completedBy,
          completedAt: record.completedAt,
          lastForgeFailure: null,
          dailyIncrementEnabled: false,
          dailyIncrementBranch: null,
          dailyIncrementEnabledAt: null,
          scheduledCheckTime: "00:00",
          scheduledCheckMode: "verdict-only",
        })
        .where(eq(rangeReview.id, record.id));
    },

    async setRangeReviewDailyIncrement({ id, branch, time, mode, at }) {
      await orm
        .update(rangeReview)
        .set({
          dailyIncrementEnabled: branch !== null,
          dailyIncrementBranch: branch,
          dailyIncrementEnabledAt: branch === null ? null : at,
          scheduledCheckTime: branch === null ? "00:00" : time,
          scheduledCheckMode: branch === null ? "verdict-only" : mode,
        })
        .where(eq(rangeReview.id, id));
    },

    async recordRangeReviewScheduledCheck({ id, at, result }) {
      await orm
        .update(rangeReview)
        .set({ scheduledCheckAt: at, scheduledCheckResult: result })
        .where(eq(rangeReview.id, id));
    },

    async listRangeReviewComparisons(rangeReviewId) {
      return await orm
        .select({
          id: rangeReviewComparison.id,
          sha: rangeReviewComparison.sha,
          recordedBy: rangeReviewComparison.recordedBy,
          recordedAt: rangeReviewComparison.recordedAt,
        })
        .from(rangeReviewComparison)
        .where(eq(rangeReviewComparison.rangeReviewId, rangeReviewId))
        .orderBy(asc(rangeReviewComparison.id));
    },

    async getRangeReview(id) {
      const [row] = await orm.select().from(rangeReview).where(eq(rangeReview.id, id));
      return row === undefined ? undefined : rangeReviewRecord(row);
    },

    async listRangeReviews(opts) {
      const conditions: SQL[] = [];
      if (opts.owner !== undefined && opts.repo !== undefined) {
        conditions.push(eq(rangeReview.owner, opts.owner), eq(rangeReview.repo, opts.repo));
      }
      if (opts.baseSha !== undefined) conditions.push(eq(rangeReview.baseSha, opts.baseSha));
      if (opts.state !== undefined) conditions.push(eq(rangeReview.state, opts.state));
      const rows = await orm
        .select()
        .from(rangeReview)
        .where(conditions.length === 0 ? undefined : and(...conditions))
        .orderBy(sql`${rangeReview.id} DESC`);
      return rows.map(rangeReviewRecord);
    },

    async dispositionStats(from, to) {
      // 接在共同的 identity 折叠之后:labeled 给每条 Identity 取它首次报出那一行的
      // category(不进折叠键,跨轮改口不挪格,与时间窗归属同一轮)。每条 Identity 的首行
      // 一次扫完取出再接上:逐条回查 `src` 是平方级的,Finding 一多统计页就越来越慢。
      const rows = (
        await orm.execute<{
          owner: string;
          repo: string;
          category: string;
          resolved: number;
          fixed: number;
          unresolved: number;
          unknown_closed: number;
          unknown_open: number;
        }>(sql`
          ${STATS_IDENTITY_CTE},
          first_reported AS (
            SELECT owner, repo, pull_number, file, fp,
                   (array_agg(category ORDER BY started_at, id))[1] AS category
              FROM src
             GROUP BY owner, repo, pull_number, file, fp
          ),
          labeled AS (
            SELECT identity.*, first_reported.category
              FROM identity
              JOIN first_reported USING (owner, repo, pull_number, file, fp)
          )
          SELECT owner, repo, category,
                 SUM(CASE WHEN disp = 3 THEN 1 ELSE 0 END) AS resolved,
                 SUM(CASE WHEN disp = 2 THEN 1 ELSE 0 END) AS fixed,
                 SUM(CASE WHEN disp = 1 THEN 1 ELSE 0 END) AS unresolved,
                 SUM(CASE WHEN disp = 0 AND closed = 1 THEN 1 ELSE 0 END) AS unknown_closed,
                 SUM(CASE WHEN disp = 0 AND closed = 0 THEN 1 ELSE 0 END) AS unknown_open
            FROM labeled
           WHERE continued = 0 AND first_seen >= ${from} AND first_seen <= ${to}
           GROUP BY owner, repo, category
           ORDER BY owner, repo, category`)
      ).rows;
      return rows.map((row) => ({
        owner: row.owner,
        repo: row.repo,
        category: row.category,
        resolved: Number(row.resolved),
        fixed: Number(row.fixed),
        unresolved: Number(row.unresolved),
        unknownClosed: Number(row.unknown_closed),
        unknownOpen: Number(row.unknown_open),
      }));
    },

    async modelParticipation(from, to, repos) {
      // 先摊成「模型 × Identity」再去重:一条 Identity 在一个阶段里有好几行,同一个
      // 模型在其中几行上都报过也只算这条一次;不同模型报同一条则各算一次。
      const rows = (
        await orm.execute<{ model: string; findings: number }>(sql`
          ${STATS_IDENTITY_CTE}
          -- 外层查的是 participation 这张子查询,它的列同样只有名字。
          SELECT model, COUNT(*) AS findings
            FROM (
              SELECT DISTINCT ${ATTRIBUTION.model},
                     s.owner, s.repo, s.pull_number, s.file, s.fp
                FROM src s
                JOIN ${findingAttribution} ${ATTRIBUTION}
                  ON ${ATTRIBUTION.findingId} = s.id
                JOIN identity i
                  ON i.owner = s.owner AND i.repo = s.repo
                 AND i.pull_number = s.pull_number AND i.file = s.file AND i.fp = s.fp
               WHERE i.continued = 0 AND i.first_seen >= ${from} AND i.first_seen <= ${to}
                 -- src 是 CTE 不是表,它自己那几列只能写名字(见 STATS_IDENTITY_CTE)。
                 AND ${repoPairFilter(repos, sql`s.owner`, sql`s.repo`)}
            ) participation
           GROUP BY model
           ORDER BY model`)
      ).rows;
      return rows.map((row) => ({ model: row.model, findings: Number(row.findings) }));
    },

    async usageStats(from, to, repos) {
      const [row] = (
        await orm.execute<{
          usage_rows: number;
          input_tokens: number | null;
          output_tokens: number | null;
          cache_read_tokens: number | null;
          cache_write_tokens: number | null;
          total_tokens: number | null;
        }>(sql`
          SELECT COUNT(*) AS usage_rows,
                 SUM(${reviewRun.inputTokens}) AS input_tokens,
                 SUM(${reviewRun.outputTokens}) AS output_tokens,
                 SUM(${reviewRun.cacheReadTokens}) AS cache_read_tokens,
                 SUM(${reviewRun.cacheWriteTokens}) AS cache_write_tokens,
                 SUM(${reviewRun.totalTokens}) AS total_tokens
            FROM ${reviewRun}
           WHERE ${reviewRun.totalTokens} IS NOT NULL
             AND ${reviewRun.startedAt} >= ${from} AND ${reviewRun.startedAt} <= ${to}
             AND ${repoPairFilter(repos, reviewRun.owner, reviewRun.repo)}`)
      ).rows;
      const runs = Number(row!.usage_rows);
      if (runs === 0) return undefined;
      return {
        runs,
        inputTokens: Number(row!.input_tokens ?? 0),
        outputTokens: Number(row!.output_tokens ?? 0),
        cacheReadTokens: Number(row!.cache_read_tokens ?? 0),
        cacheWriteTokens: Number(row!.cache_write_tokens ?? 0),
        totalTokens: Number(row!.total_tokens ?? 0),
      };
    },

    async tableCounts() {
      // 表名从 PostgreSQL 的系统目录现问一遍,不另维护清单——清单会跟着建表漂。
      const tables = (
        await orm.execute<{ name: string }>(sql`
          SELECT table_name AS name FROM information_schema.tables
           WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
           ORDER BY table_name`)
      ).rows;
      const counts: { name: string; rows: number }[] = [];
      for (const table of tables) {
        // 逐表现数,不读 `pg_class.reltuples`:那一列是 ANALYZE 之后的估算,新库上是 -1。
        const [count] = (
          await orm.execute<{ c: number }>(sql`SELECT COUNT(*) AS c FROM ${sql.identifier(table.name)}`)
        ).rows;
        counts.push({ name: table.name, rows: Number(count!.c) });
      }
      return counts;
    },

    async databaseSize() {
      const [row] = (
        await orm.execute<{ bytes: number }>(sql`SELECT pg_database_size(current_database()) AS bytes`)
      ).rows;
      return Number(row!.bytes);
    },
  };
}
