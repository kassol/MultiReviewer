/**
 * 把一轮的 review 发出去,以及发布之后的回填、交接与轨迹(ADR 0025、ADR 0037)。
 *
 * 正常收尾与补发走的是同一段:发布之前草稿已经随轮次落库,没发完的那一份留着,补发凭它
 * 从断的地方接着做,不重跑模型。
 */
import {
  PublishError,
  PublishUncertainError,
  reviewCommentKey,
  type Forge,
  type PublishedReviewComment,
  type PullRequestRef,
  type ReviewCommentDraft,
} from "../forge/forge.ts";
import type { CarryCriterion } from "./dedupe.ts";
import {
  runFailureText,
  type ContinuationCandidate,
  type FindingCommentRef,
  type Store,
} from "./store/index.ts";
import { createTraceRecorder, type TraceRecorder } from "./trace.ts";

/** 一条待交接的延续:旧评论,以及承接它的那个合并组在轨迹上要写的位置。 */
export type PendingContinuation = {
  groupIndex: number;
  candidate: Pick<ContinuationCandidate, "findingId" | "commentId" | "commentHtmlUrl">;
  criterion: CarryCriterion;
  file: string;
  line: number;
  title: string;
};

/** 一份待发布的 review,落在 `review_run.pending_publish_json` 上,全部发完即清空。 */
export type PendingPublish = {
  body: string;
  commitSha: string;
  comments: (ReviewCommentDraft & { groupIndex: number })[];
  continuations: PendingContinuation[];
  /** 本轮的 Finding 总数,轨迹事件上带的那个数。 */
  findingCount: number;
};

/**
 * 把发布回来的评论标识对回本轮的合并组。
 *
 * 平台读不回标识(GitHub 已封存,ADR 0014)时返回空数组,那一轮的 Finding 两项留空。
 */
function commentRefs(
  comments: PendingPublish["comments"],
  published: readonly PublishedReviewComment[],
): FindingCommentRef[] {
  const byKey = new Map(published.map((comment) => [reviewCommentKey(comment), comment]));
  return comments.flatMap((draft) => {
    const comment = byKey.get(reviewCommentKey(draft));
    if (comment === undefined) return [];
    return [
      { groupIndex: draft.groupIndex, commentId: comment.id, commentHtmlUrl: comment.htmlUrl },
    ];
  });
}

/**
 * 发布没发完时写在轮次上的那句原因(ADR 0026、ADR 0037)。带上发出了几条:剩下的要补发,
 * 人先得知道 PR 上现在有多少。一条行级评论都没有的那一份没有这个数可说。
 */
function publishFailureReason(error: unknown, sent: number, total: number): string {
  const detail = error instanceof Error ? error.message : String(error);
  const uncertain = error instanceof PublishUncertainError ? ",结果不确定" : "";
  const progress = total === 0 ? "" : `,已发出 ${sent} / 共 ${total} 条`;
  return `发布 review 失败${uncertain}${progress}:${detail}`;
}

/**
 * 交接一条延续:resolve 旧评论,再落库。在新评论确认发出之后做(ADR 0025):先关旧评论再发
 * 新评论,发布一失败就留下一条在 Forge 上没有载体的未处置问题。
 *
 * resolve 失败只记日志,延续照记、带「交接未完成」:旧评论留在 Forge 上仍可处置,由下一轮
 * Review Run 收尾时重试。放弃这一条延续反而更糟——新评论正文已经写了「延续自」,同一处
 * 问题会在 Forge 上留两条打开的评论、本地却当两条 Identity。
 */
async function handOver(
  { forge, store, ref, runId, trace }: PublishContext,
  plan: PendingContinuation,
  commentId: string,
): Promise<void> {
  // 旧行此刻的处置要现读:没发完的那一轮等着补发时,人可能已经先处置了它。
  const [prior] = await store.historyPlacements([plan.candidate.findingId]);
  // 上一次交接落了库、评论标识还没写就断了:交接已经做完,不再做第二遍。
  if (prior?.disposition === "continued") return;
  const disposed = prior?.disposition === "resolved" || prior?.disposition === "fixed";
  let handoffPending = false;
  let commentResolved = false;
  try {
    // 旧行已处置即旧评论早已关掉,这时要关的是新评论:同一处问题人已经处理过了。
    await forge.resolveComment(
      { owner: ref.owner, repo: ref.repo },
      disposed ? commentId : plan.candidate.commentId,
    );
    commentResolved = disposed;
  } catch (error) {
    console.error(
      disposed
        ? "[review] 旧条已处置,承接它的新评论 resolve 失败,新的那条留在未处置:"
        : "[review] 「已延续」的旧评论 resolve 失败,记为交接未完成、下一轮重试:",
      error instanceof Error ? error.message : String(error),
    );
    handoffPending = !disposed;
  }
  // 旧行的备注、处置人与处置时刻随 Identity 抄到承接它的那一行上,旧行改记「已延续」。
  await store.recordContinuation({
    owner: ref.owner,
    repo: ref.repo,
    pullNumber: ref.number,
    runId,
    groupIndex: plan.groupIndex,
    candidate: plan.candidate,
    handoffPending,
    commentResolved,
  });
  // 判据一并记进轨迹(issue #243):一次延续是词法配对、复核结论给的位置,还是合并 agent
  // 判出来的,追查误判时要分得清。交接结果同记(ADR 0025):轨迹不声称一次没做完的交接
  // 已完成。
  trace.run("finding_continued", {
    file: plan.file,
    line: plan.line,
    title: plan.title,
    criteria: plan.criterion,
    handoff: handoffPending ? "pending" : "complete",
  });
}

type PublishContext = {
  forge: Forge;
  store: Store;
  ref: PullRequestRef;
  runId: number;
  trace: TraceRecorder;
};

/**
 * 发布一份草稿并收尾。返回没发完的原因,全部发完是 undefined。草稿由调用方事先落库。
 *
 * 只碰还没有评论标识的那些合并组:已经回填过的那几条人可能处置过了,再走一遍交接会拿旧行
 * 的备注与处置人盖掉它们。
 */
export async function publishPending(
  context: PublishContext,
  pending: PendingPublish,
  options: { resume?: boolean } = {},
): Promise<string | undefined> {
  const { forge, store, ref, runId, trace } = context;
  const total = pending.comments.length;
  const unsent = async (): Promise<PendingPublish["comments"]> => {
    const open = new Set(await store.groupsWithoutComment(runId));
    return pending.comments.filter((comment) => open.has(comment.groupIndex));
  };
  let failed: { error: unknown } | undefined;
  try {
    const comments = await unsent();
    // 有评论回填过,正文就随它那一批发出去了。
    const started = comments.length < total;
    let published: readonly PublishedReviewComment[] = [];
    if (!started || comments.length > 0) {
      try {
        published = await forge.createReview(
          ref,
          {
            body: started ? "" : pending.body,
            commitSha: pending.commitSha,
            comments: comments.map(({ path, line, body }) => ({ path, line, body })),
          },
          options,
        );
      } catch (error) {
        // 已经确认发出的那些照常往下走:人可以先处置,剩下的留给补发。
        failed = { error };
        if (error instanceof PublishError) published = error.published;
      }
    }
    const refs = new Map(
      commentRefs(comments, published).map((entry) => [entry.groupIndex, entry]),
    );
    const continued = new Set(pending.continuations.map((plan) => plan.groupIndex));
    await store.recordFindingComments(
      runId,
      [...refs.values()].filter((entry) => !continued.has(entry.groupIndex)),
    );
    if (failed === undefined) {
      trace.run("review_posted", { findingCount: pending.findingCount });
    }
    // 承接那条的评论没有读回标识就不算确认,这一条不交接:旧行留在未处置,本轮那条按新
    // Finding 算。
    const open = new Set(comments.map((comment) => comment.groupIndex));
    for (const plan of pending.continuations) {
      const entry = refs.get(plan.groupIndex);
      if (entry === undefined) {
        if (failed === undefined && open.has(plan.groupIndex)) {
          console.error(
            `[review] 承接 ${plan.file}:${plan.line} 的新评论没有读回标识,这一条不延续`,
          );
        }
        continue;
      }
      await handOver(context, plan, entry.commentId);
      // 评论标识排在交接之后写:进程死在两步之间时这一组仍算没发完,补发会再走到
      // 这里,交接没落库就重做、落了库就跳过。反过来写,那条旧评论就再没有人去关。
      await store.recordFindingComments(runId, [entry]);
    }
    if (failed === undefined) await store.finishPublish(runId);
  } catch (error) {
    // 发布本身成了而落库断在半路,同样要留下原因:轮次已有结束时间,没有原因的那一份草稿
    // 要等到下次重启才补发得了。
    failed ??= { error };
  }

  if (failed === undefined) return undefined;
  // 先定形再用(issue #436):这一句同时进 `review_run.failure` 与轨迹事件。
  const reason = runFailureText(
    publishFailureReason(failed.error, total - (await unsent()).length, total),
  );
  console.error("[review] 发布 review 没有发完,本轮结果已落库:", reason);
  await store.recordRunFailure(runId, reason);
  trace.run("run_failed", { reason });
  return reason;
}

/** 补发一轮没发完的 review(ADR 0037)。返回仍没发完的原因,全部发完是 undefined。 */
export async function republishRun(
  target: Omit<PublishContext, "trace">,
  pending: PendingPublish,
): Promise<string | undefined> {
  const trace = createTraceRecorder(target.store, target.runId);
  try {
    const failure = await publishPending({ ...target, trace }, pending, { resume: true });
    // 上一次发布断在半路,这一轮的轨迹停在失败上;发完了就补上那条正常的收束。
    if (failure === undefined) {
      trace.run("run_finished", { failed: false, findingCount: pending.findingCount });
    }
    return failure;
  } finally {
    await trace.settle();
  }
}
