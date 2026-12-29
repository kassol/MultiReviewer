import { readFileSync } from "node:fs";
import { join } from "node:path";

import type {
  ChangedFile,
  CloneCredentials,
  ExistingReviewComment,
  Forge,
  NewPullRequest,
  PublishedReviewComment,
  PullRequest,
  PullRequestRef,
  Reaction,
  RepoRef,
  Repository,
  ReviewDraft,
} from "../../src/forge/forge.ts";
import type {
  MergeAgent,
  MergeAgentRequest,
  MergeGroupProposal,
  RootCauseGroupProposal,
} from "../../src/review/dedupe.ts";
import type {
  Finding,
  HistoryFinding,
  ProductKnowledgeContents,
  ProjectFact,
  ReviewIntent,
  SessionKnowledgeEntries,
  SessionKnowledgeQuery,
  ReviewRange,
  ReviewRule,
  ReviewRunMode,
  Reviewer,
  ReviewerEvent,
  ReviewerOutcome,
  ReviewerUsage,
  ReviewVerdict,
  Severity,
} from "../../src/review/finding.ts";
import type { DiffRanges } from "../../src/review/position.ts";
import type { RuleAgent, RuleAgentRequest, RuleAgentResult } from "../../src/reviewer/rule-agent.ts";

export type MemoryForge = {
  forge: Forge;
  /** 可直接改写,用于模拟 PR 推送新 commit 后的下一次 Review Run。 */
  pullRequest: PullRequest;
  /** 按调用顺序记录发布的 review。 */
  createdReviews: ReviewDraft[];
  /** 本内存 Forge 为自己发出去的每条行级评论分配的 id 与链接,按发布顺序。 */
  publishedComments: PublishedReviewComment[];
  /** PR 上既有的 review 评论,可直接追加,用于预置上一轮留下的评论。 */
  existingComments: ExistingReviewComment[];
  /** PR 上既有的 review 正文,可直接追加,用于预置上一轮发出去的正文。 */
  existingReviewBodies: string[];
  resolvedIds: string[];
  unresolvedIds: string[];
  /** 容器 PR 的四个写能力,各按调用顺序记录(ADR 0012)。 */
  createdBranches: { branch: string; fromSha: string }[];
  deletedBranches: string[];
  createdPullRequests: (NewPullRequest & { number: number })[];
  /** 已关闭的 PR 序号,可直接追加,用于模拟人在平台上关掉了 PR。 */
  closedPullRequests: number[];
  /** PR 上此刻挂着的 reaction。 */
  reactions: Set<Reaction>;
  /** 全部 reaction 操作,按调用顺序,形如 `add:eyes` / `remove:+1`。 */
  reactionLog: string[];
};

export function memoryForge(init: {
  pullRequest: PullRequest;
  changedFiles: ChangedFile[];
  existingComments?: ExistingReviewComment[];
}): MemoryForge {
  const createdReviews: ReviewDraft[] = [];
  const publishedComments: PublishedReviewComment[] = [];
  const resolvedIds: string[] = [];
  const unresolvedIds: string[] = [];
  const createdBranches: { branch: string; fromSha: string }[] = [];
  const deletedBranches: string[] = [];
  const createdPullRequests: (NewPullRequest & { number: number })[] = [];
  const closedPullRequests: number[] = [];
  const existing = [...(init.existingComments ?? [])];
  const existingReviewBodies: string[] = [];
  const reactions = new Set<Reaction>();
  const reactionLog: string[] = [];
  const state = { pullRequest: { ...init.pullRequest } };

  const forge: Forge = {
    // 范围审查发起时还没有 pull request,clone 地址从仓库自己读——夹具里这两者
    // 指向同一份本地仓库。
    getRepository: async (_ref: RepoRef): Promise<Repository> => ({
      cloneUrl: state.pullRequest.cloneUrl,
      // 夹具仓库的默认分支就是 `main`(`test/support/git-fixture.ts` 的 `makeRepo`)。
      defaultBranch: "main",
    }),
    getPullRequest: async (_ref: PullRequestRef) => state.pullRequest,
    isPullRequestClosed: async (ref: PullRequestRef) => closedPullRequests.includes(ref.number),
    listChangedFiles: async (_ref: PullRequestRef) => init.changedFiles,
    createReview: async (_ref: PullRequestRef, draft: ReviewDraft) => {
      createdReviews.push(draft);
      // 真实平台在发布之后才给出评论 id 与链接,内存 Forge 照做:按发布顺序编号。
      const published = draft.comments.map((comment, index) => {
        const serial = publishedComments.length + index + 1;
        return {
          path: comment.path,
          line: comment.line,
          body: comment.body,
          id: `comment-${serial}`,
          htmlUrl: `https://forge.invalid/pulls/7/files#comment-${serial}`,
        };
      });
      publishedComments.push(...published);
      return published;
    },
    listReviewComments: async (_ref: PullRequestRef) => existing,
    listReviewBodies: async (_ref: PullRequestRef) => existingReviewBodies,
    resolveComment: async (_ref: RepoRef, commentId: string) => {
      resolvedIds.push(commentId);
    },
    unresolveComment: async (_ref: RepoRef, commentId: string) => {
      unresolvedIds.push(commentId);
    },
    createBranch: async (_ref: RepoRef, branch: string, fromSha: string) => {
      createdBranches.push({ branch, fromSha });
    },
    deleteBranch: async (_ref: RepoRef, branch: string) => {
      deletedBranches.push(branch);
    },
    createPullRequest: async (_ref: RepoRef, input: NewPullRequest) => {
      // 容器 PR 的序号与被审的 PR 分开,从 101 起,免得测试把两者看混。
      const number = 101 + createdPullRequests.length;
      createdPullRequests.push({ ...input, number });
      return number;
    },
    closePullRequest: async (ref: PullRequestRef) => {
      closedPullRequests.push(ref.number);
    },
    cloneCredentials: async (_ref: RepoRef): Promise<CloneCredentials> => ({
      username: "bot",
      password: "unused-for-local-clone",
    }),
    // 两个平台的真实端点都是幂等的:重复加不重复挂,删不存在的不报错。
    addReaction: async (_ref: PullRequestRef, reaction: Reaction) => {
      reactions.add(reaction);
      reactionLog.push(`add:${reaction}`);
    },
    removeReaction: async (_ref: PullRequestRef, reaction: Reaction) => {
      reactions.delete(reaction);
      reactionLog.push(`remove:${reaction}`);
    },
  };

  return {
    forge,
    pullRequest: state.pullRequest,
    createdReviews,
    publishedComments,
    existingComments: existing,
    existingReviewBodies,
    resolvedIds,
    unresolvedIds,
    createdBranches,
    deletedBranches,
    createdPullRequests,
    closedPullRequests,
    reactions,
    reactionLog,
  };
}

/**
 * 测试里书写 Finding 的省略形:title / impact / suggestion 与呈现有关,大多数用例
 * 不关心,省略时补空串。关心呈现的用例显式写上。
 */
type ScriptedFinding = Omit<Finding, "model" | "title" | "impact" | "suggestion"> &
  Partial<Pick<Finding, "title" | "impact" | "suggestion">>;

/** 桩记下的一次调用:全部注入项,用例据此断言编排层交了什么下去。 */
type ScriptedCall = {
  range: ReviewRange;
  worktreePath: string;
  commentable: DiffRanges;
  history: readonly HistoryFinding[];
  intent: ReviewIntent | undefined;
  rules: readonly ReviewRule[];
  facts: readonly ProjectFact[];
  directive: string | undefined;
  /** 这一轮的模式(issue #242);完整审查那一档不带,与注入边界一致。 */
  mode: ReviewRunMode | undefined;
  /** 本轮的最低报告等级(issue #271);全报那一档不带,与注入边界一致。 */
  minReportSeverity: Severity | undefined;
  /**
   * 这个仓库所属产品的产品知识目录(issue #362);仓库不在产品下、或产品一条都没写下时
   * 不带,与注入边界一致。
   */
  productKnowledge: ProductKnowledgeContents | undefined;
};

/**
 * 返回预设 Finding 的 Reviewer 桩。
 *
 * `calls` 连注入的历史、意图上下文、本批的评审规则与项目事实、可评论行区间与本轮指令
 * 一起记下来:这几份注入是这个桩唯一能观测的输入(ADR 0016、issue #201、#204、#221、
 * #224、#225)。
 * `verdicts` 给定这一轮的复核结论;不给即一条都没给,编排层按「无法判断」落库。
 * `events` 是这一轮按顺序发出的过程事件(issue #171),在返回结果之前逐条发出。
 * `reads` 是这一轮要做的几次产品知识查询(issue #362):库的句柄只在 Review Run 跑着的
 * 时候开着,查询因此只能在这里发出,结果落进 `knowledgeReads` 给用例断言。
 */
export function scriptedReviewer(
  model: string,
  findings: readonly ScriptedFinding[],
  extra?: Partial<
    Pick<
      ReviewerOutcome,
      "failure" | "anomalies" | "rejectedToolCalls" | "anchorRejections" | "usage" | "verdicts"
    >
  > & { events?: readonly ReviewerEvent[]; reads?: readonly SessionKnowledgeQuery[] },
): Reviewer & { calls: ScriptedCall[]; knowledgeReads: SessionKnowledgeEntries[] } {
  const calls: ScriptedCall[] = [];
  const knowledgeReads: SessionKnowledgeEntries[] = [];
  return {
    model,
    calls,
    knowledgeReads,
    review: async ({
      range,
      worktreePath,
      commentable,
      history,
      intent,
      rules,
      facts,
      directive,
      mode,
      minReportSeverity,
      productKnowledge,
      queryKnowledge,
      onEvent,
    }) => {
      calls.push({
        range,
        worktreePath,
        commentable,
        history,
        intent,
        rules: rules ?? [],
        facts: facts ?? [],
        directive,
        mode,
        minReportSeverity,
        productKnowledge,
      });
      for (const query of extra?.reads ?? []) {
        if (queryKnowledge !== undefined) knowledgeReads.push(await queryKnowledge(query));
      }
      for (const event of extra?.events ?? []) onEvent?.(event);
      return {
        model,
        findings: findings.map((f) => ({
          title: "",
          impact: "",
          suggestion: "",
          ...f,
          model,
        })),
        anomalies: extra?.anomalies ?? [],
        rejectedToolCalls: extra?.rejectedToolCalls ?? 0,
        anchorRejections: extra?.anchorRejections ?? 0,
        ...(extra?.verdicts === undefined ? {} : { verdicts: extra.verdicts }),
        ...(extra?.failure === undefined ? {} : { failure: extra.failure }),
        ...(extra?.usage === undefined ? {} : { usage: extra.usage }),
      };
    },
  };
}

/**
 * 在 Reviewer 跑着的时候把工作副本里某个文件读下来。
 *
 * 一次性工作树用完即删(issue #212),Review Run 返回之后那个目录已经不在了;要验
 * Reviewer 读到的是哪一版代码,只能在它手里还拿着那份副本的时候读。
 */
export function readingReviewer(
  base: Awaited<ReturnType<typeof scriptedReviewer>>,
  file: string,
): Awaited<ReturnType<typeof scriptedReviewer>> & { seen: string[] } {
  const seen: string[] = [];
  return {
    ...base,
    seen,
    review: (input) => {
      seen.push(readFileSync(join(input.worktreePath, file), "utf8"));
      return base.review(input);
    },
  };
}

/**
 * 对本轮注入的每条历史都回同一个复核结论的 Reviewer(ADR 0016)。历史 Finding 的 id
 * 由注入决定,用例因此不必猜它在库里是第几行。
 *
 * `line` 是「仍在」这一档一并给出的新位置(issue #170),给了就每条结论都带同一个行号。
 */
export function verdictReviewer(
  model: string,
  verdict: ReviewVerdict,
  findings: readonly ScriptedFinding[] = [],
  line?: number,
  extra?: Parameters<typeof scriptedReviewer>[2],
): Awaited<ReturnType<typeof scriptedReviewer>> {
  const scripted = scriptedReviewer(model, findings, extra);
  return {
    model,
    calls: scripted.calls,
    knowledgeReads: scripted.knowledgeReads,
    review: async (input) => ({
      ...(await scripted.review(input)),
      verdicts: input.history.map((entry) => ({
        findingId: entry.id,
        verdict,
        ...(line === undefined ? {} : { line }),
      })),
    }),
  };
}

/**
 * 返回预设分组方案的合并 agent 桩(issue #228),形态照 `scriptedReviewer`。
 *
 * `groups` 是这一次要提出的分组,成员编号即它收到的那份 Finding 列表的下标;给成函数时
 * 由它按收到的这次请求现算,历史成员的落库 id 因此不必在用例里硬写(issue #240)。
 * `calls` 记下每次收到的 Finding、`historyCalls` 记下每次收到的历史,`requests` 记下整份
 * 请求(位置提示这类新格子从它读,issue #307),用例据此断言编排层交下去的是哪一批。`extra.failure` 模拟跑不成(失败与超时在注入边界上是同一个形状),
 * `extra.throws` 模拟实现自己抛异常。
 */
export function scriptedMergeAgent(
  groups:
    | readonly MergeGroupProposal[]
    | ((request: MergeAgentRequest) => readonly MergeGroupProposal[]),
  extra?: {
    failure?: string;
    throws?: string;
    usage?: ReviewerUsage;
    events?: readonly ReviewerEvent[];
    /** 归组之后顺带提的同根因组(issue #308)。省略即这一轮一组都不提。 */
    rootCauses?: readonly RootCauseGroupProposal[];
  },
): MergeAgent & {
  calls: (readonly Finding[])[];
  historyCalls: (readonly HistoryFinding[])[];
  requests: MergeAgentRequest[];
} {
  const calls: (readonly Finding[])[] = [];
  const historyCalls: (readonly HistoryFinding[])[] = [];
  const requests: MergeAgentRequest[] = [];
  const agent: MergeAgent & {
    calls: (readonly Finding[])[];
    historyCalls: (readonly HistoryFinding[])[];
    requests: MergeAgentRequest[];
  } = async (request) => {
    calls.push(request.findings);
    historyCalls.push(request.history ?? []);
    requests.push(request);
    for (const event of extra?.events ?? []) request.onEvent?.(event);
    if (extra?.throws !== undefined) throw new Error(extra.throws);
    return {
      groups: (typeof groups === "function" ? groups(request) : groups).map((group) => ({
        ...group,
      })),
      ...(extra?.rootCauses === undefined ? {} : { rootCauses: extra.rootCauses }),
      ...(extra?.failure === undefined ? {} : { failure: extra.failure }),
      ...(extra?.usage === undefined ? {} : { usage: extra.usage }),
    };
  };
  agent.calls = calls;
  agent.historyCalls = historyCalls;
  agent.requests = requests;
  return agent;
}

/**
 * 脚本化规则 agent(探索、整理、人工提议三条链路共用同一个契约)。`produce` 给每次
 * 收到请求时的产出,省略 `items` 即空数组。`calls` 记下每次收到的完整请求。
 *
 * `extra.narrate` 给了就在产出前先发一条 `assistant_message`,模拟真实实现的叙述;
 * `extra.emitEvents` 开了就照真实实现的样子给每条产出发一条 `rule_proposed`——两者都经
 * 请求自带的 `onEvent` 送出,省略即不发任何事件。
 */
export function scriptedRuleAgent(
  produce: () => (Partial<Pick<RuleAgentResult, "items">> & Omit<RuleAgentResult, "items">) | Promise<Partial<Pick<RuleAgentResult, "items">> & Omit<RuleAgentResult, "items">>,
  extra?: { narrate?: string; emitEvents?: boolean },
): RuleAgent & { calls: RuleAgentRequest[] } {
  const calls: RuleAgentRequest[] = [];
  const agent = async (request: RuleAgentRequest): Promise<RuleAgentResult> => {
    calls.push(request);
    if (extra?.narrate !== undefined) {
      request.onEvent?.({ kind: "assistant_message", text: extra.narrate });
    }
    const result: RuleAgentResult = { items: [], ...(await produce()) };
    if (extra?.emitEvents === true) {
      // 真实实现每提一条就发一条事件(`runRuleAgentChild`),脚本化的照做:轨迹上那几条
      // `rule_proposed` 是被测行为的一部分。
      for (const item of result.items) request.onEvent?.({ kind: "rule_proposed", item });
    }
    return result;
  };
  return Object.assign(agent, { calls });
}
