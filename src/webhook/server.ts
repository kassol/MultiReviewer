/**
 * Webhook 端点。投递凭所属仓库的 key 准入(每仓库一把,没有全局 secret),通过后把
 * Gitea 与 GitHub 的 pull request 事件规范化成同一形状,再异步跑一次 Review Run。
 *
 * 审查结果只以 review 评论呈现,本工具从不调用 status / check 之类会阻断合并的接口,
 * `Forge` 接口里也没有这类方法:审查是建议,不是门禁,人保留最终判断权。
 */
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { readFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { gzip } from "node:zlib";

import {
  assertReviewerSpecs,
  GLOBAL_REVIEWERS_CONTEXT,
  modelIdentity,
  parseGlobalReviewers,
  reviewerPin,
  supportedThinkingLevels,
  type ModelServiceTarget,
  type ReviewerRuntimePlan,
  type ReviewRunReviewerPin,
  type FrozenAuxiliaryModel,
  type ReviewerSpec,
  THINKING_LEVELS,
  type ThinkingLevel,
} from "../config.ts";
import type { AgentSessionWrote } from "../contracts/agent-sessions.ts";
import type { StageListPage, StageTimelineEntry } from "../contracts/stages.ts";
import type { Drain } from "../drain.ts";
import type { ModelSpecFields, ModelSpecOverrides, ModelSpecProjection, ModelSpecMutationResponse } from "../contracts/model-specs.ts";
import { applyModelSpecOverrides, validModelSpecOverrides } from "../reviewer/model-spec-overrides.ts";
import type {
  CloneCredentials,
  Forge,
  PullRequest,
  PullRequestRef,
  RepoRef,
} from "../forge/forge.ts";
import {
  createGiteaHookManager,
  hookConverged,
  missingAdminReason,
  type GiteaHook,
  type GiteaHookManager,
} from "../forge/gitea-hooks.ts";
import type { GiteaForgeOptions } from "../forge/gitea.ts";
import { createPanelAuth, sessionHash, SESSION_TTL_MS, type PanelAuth } from "../panel/auth.ts";
import { hashPassword } from "../panel/password.ts";
import {
  effectivePanelPermissions,
  isPanelPermission,
  type PanelPermission,
} from "../panel/permissions.ts";
import {
  credentialTail,
  CREDENTIAL_MASTER_KEY_ENV,
  decryptCredential,
  encryptCredential,
} from "../panel/credential-crypto.ts";
import {
  branchHead,
  defaultBranchHead,
  effectiveDefaultBranch,
  ensureWorktree,
  listBranchCommits,
  prepareWorktree,
  listBranches,
  listTags,
  prepareRangeDiff,
  pushBranch,
  readRangeDiffFiles,
  readRangeFileDiff,
  removeWorktree,
  repoCachePath,
  resolveRange,
  resolveRepoCommit,
  type BranchCommits,
  type PreparedRange,
  type RangeDiffFile,
  type RangeDiffOptions,
  type RangeDiffRejection,
  type ResolvedRange,
  type Worktree,
} from "../git/worktree.ts";
import {
  DEFAULT_MAX_CHANGED_LINES_PER_BATCH,
  DEFAULT_MAX_FILES_PER_BATCH,
  DEFAULT_MAX_PARALLEL_BATCHES,
} from "../review/batch.ts";
import type { MergeAgent } from "../review/dedupe.ts";
import type {
  KnowledgeEntry,
  Reviewer,
  ReviewRunMode,
  ReviewTriggerSource,
  Severity,
} from "../review/finding.ts";
import {
  containerBranches,
  containerPullRequestBody,
  containerPullRequestTitle,
  isContainerBranch,
} from "../review/range-review.ts";
import {
  absentHistory,
  backfillUpdates,
  createReviewRunPlan,
  disposeAbsentHistory,
  effectiveMinReportSeverity,
  findingLineAuthors,
  meetsMinReportSeverity,
  openHistory,
  recordUnstartedRun,
  RESUME_NOT_VIABLE,
  reviewableFiles,
  runReview,
  scopePattern,
  type ReviewRunPlan,
} from "../review/run.ts";
import { republishRun, type PendingPublish } from "../review/publish.ts";
import {
  AGENT_SESSION_PURPOSES,
  CUSTOM_PROVIDER_NAME_PATTERN,
  DEFAULT_MIN_REPORT_SEVERITY,
  MIN_REPORT_SEVERITIES,
  PRODUCT_TICKET_LABELS,
  boundTargetForModel,
  modelServiceTargetFingerprint,
  modelServiceTargetSetFingerprint,
  normalizeModelServiceTargets,
  runFailureText,
  storedReviewersEmpty,
  toKnowledgeEntry,
  toPendingProposal,
  type AgentSessionEntryRecord,
  type AgentSessionBaseline,
  type AgentSessionPurpose,
  type AgentSessionRecord,
  type BatchLimitField,
  type ComparisonSource,
  type FindingAssignmentResult,
  type FindingDispositionTarget,
  type GlobalSettings,
  type InterruptedRun,
  type InterruptedRunDetail,
  type ModelReference,
  type ModelReferenceLocation,
  type ModelServiceBoundTarget,
  type ModelServiceRecord,
  type ModelServiceVersionCommit,
  type ModelSupplementSource,
  type ProductRepoRecord,
  type ProductSpecRecord,
  type ProductTicketLabel,
  type ProductTicketCommentRecord,
  type ProductTicketRecord,
  type ProductTrackerState,
  type RangeReviewRecord,
  type RepoKey,
  type RepoSummary,
  type ResolvedAuxiliaryModel,
  type ReviewRuleRecord,
  type RuleDraftItem,
  type RuleIntent,
  type RuleIntentTargetKind,
  type RuleProposal,
  type RuleProposalInput,
  type RuleProposalOrigin,
  type RuleProposalSourceInput,
  type ScheduledCheckResult,
  type StageScope,
  type Store,
} from "../review/store/index.ts";
import {
  agentSessionChannel,
  beginTrace,
  createTraceRecorder,
  ruleChannel,
  runChannel,
  startRuleTrace,
  subscribeTrace,
  type BroadcastEvent,
  type RuleTraceEvent,
  type RuleTraceRecorder,
  type TraceEvent,
} from "../review/trace.ts";
import {
  agentSessionDroppedFromContext,
  agentSessionQueue,
  agentSessionRepos,
  agentSessionSlot,
  agentSessionStatus,
  clearAgentSessionQueue,
  deleteAgentSessionSandbox,
  deliverAgentSessionMessage,
  pendingMessage,
  productSurveyIncomplete,
  queueAgentSessionMessage,
  reclaimAgentSession,
  recordAgentSessionBaselineUpdate,
  resumeAgentSession,
  stopAgentSession,
  usesAgentLoop,
  type AgentLoopConfig,
  type AgentSessionModel,
  type AgentSessionQueuedMessage,
  type AgentSessionRuntimeDeps,
} from "./agent-session.ts";
import { specMarkdown } from "./product-tracker.ts";
import {
  conflictingBuiltinProviderNames,
  listPiBuiltinProviders,
  piBuiltinProviderTargets,
  type PiBuiltinProviderTarget,
} from "../reviewer/catalog.ts";
import {
  discoverModels,
  distinctBuiltinTargets,
  resolveBuiltinModelTarget,
  validateMinimalInference,
  MODEL_RUNTIME_BASELINE,
  normalizeModelServiceBaseUrl,
  synthesizeRuntimeModel,
  type DiscoveredModel,
  type ModelOperationFailure,
  type RuntimeSynthesisResult,
  type ModelServiceCandidate,
  type TrustedModelFieldSource,
} from "../reviewer/model-service-runtime.ts";
import {
  CUSTOM_PROVIDER_APIS,
  modelCatalogStorePath,
} from "../reviewer/model-runtime.ts";
import { createPiMergeAgent } from "../reviewer/merge-agent.ts";
import { EVIDENCE_SESSION_BUDGET } from "../reviewer/evidence.ts";
import {
  AGENT_SESSION_QUESTION_ROUND_CUSTOM_TYPE,
  type AgentSessionMessageMode,
} from "../reviewer/session-protocol.ts";
import type { SilenceTimer } from "../reviewer/subprocess.ts";
import {
  agentSessionImageMimeType,
  agentSessionImageRef,
  MAX_AGENT_SESSION_IMAGES,
  removeAgentSessionImages,
  storeAgentSessionImage,
  type AgentSessionImageRef,
} from "../reviewer/session-images.ts";
import {
  AGENT_SESSION_FILE_EXTENSIONS,
  agentSessionFileExtension,
  agentSessionFileName,
  agentSessionFileRef,
  decodeAgentSessionText,
  MAX_AGENT_SESSION_FILE_BYTES,
  MAX_AGENT_SESSION_FILES,
  storeAgentSessionFile,
  stripFileAttachments,
  type AgentSessionFileRef,
} from "../reviewer/session-files.ts";
import {
  AGENT_STATEMENT_LIMIT,
  createPiRuleAgent,
  type ConsolidationProposal,
  type RuleAgent,
  type RuleAgentEvent,
  type RuleAgentItem,
  type RuleConsolidationAction,
  type RuleIntentInput,
  type RuleIntentTargetProposal,
} from "../reviewer/rule-agent.ts";

export type Platform = "github" | "gitea";

/**
 * 规范化后的 pull request 事件。两个平台的投递解析到这一个形状,除 `platform` 外逐
 * 字段相同,`runReview` 之下再也分不出投递来自哪个平台。
 */
export type NormalizedEvent = {
  platform: Platform;
  owner: string;
  repo: string;
  number: number;
  headSha: string;
  /** pull request 要合入的分支。只有投递带它,自动评审分支(ADR 0038)按它判。 */
  baseRef?: string;
  draft: boolean;
  /**
   * 前两个动作触发 Review Run;`closed` 触发对该 PR 的 disposition 全量回填
   * (ADR 0006),`reopened` 清掉关闭标记,都不跑审查。其余动作在规范化时就被滤掉。
   * `rerun` 与 `range-review` 不来自投递,是面板发起的标记——日志里要与真实投递分得开。
   */
  action: "opened" | "new-commit" | "closed" | "reopened" | "rerun" | "range-review";
};

export type WebhookServerDeps = {
  /**
   * 按来源平台索引的 Forge。某个平台没有配凭据时那一格可以缺失,缺失时记录下来
   * 并放行投递——是本服务的配置缺口,不是投递的问题。
   */
  forges: Partial<Record<Platform, Forge>>;
  cacheDir: string;
  store: Store;
  /**
   * 会话图片附件落在哪个目录(issue #336)。库换成 PostgreSQL 之后没有库文件路径可以推出
   * 它(ADR 0036),由 `MULTIREVIEWER_DATA_DIR` 给。
   */
  dataDir: string;
  /**
   * 后台 Review Run 结束时回调,`error` 有值即这次投递没跑成——平台缺 Forge 而被放掉
   * 时也走这里。不传则把结果写进 stdout、把失败写进 stderr。
   */
  onRunSettled?: (event: NormalizedEvent, error?: unknown) => void;
  /**
   * 通过签名校验的投递记一行,说明这次做了什么。不传则写 stdout。
   *
   * 没有这行记录时,这个服务在正常工作与完全收不到投递之间看起来一模一样:两种情况的
   * 日志都只有启动那一句。测试注入它来消掉噪音。
   *
   * 本服务对 pull request 的判定结果逐条记,与本服务无关的投递只记首次,见 `handle`。
   * 例外是「未注册仓库」与「代次不对」两类准入拒绝:它们发生在验签之前,是管理员排查
   * 「接入了却没反应」的唯一线索,按仓库只记首次。
   */
  onDelivery?: (message: string) => void;
  /** 「只记首次」集合的上限,默认 `LOGGED_ONCE_MAX`。只该测试注入,用来触达封顶分支。 */
  loggedOnceMax?: number;
  /** 审查轨迹 SSE 的心跳间隔(毫秒),默认 `TRACE_HEARTBEAT_MS`。只该测试注入。 */
  traceHeartbeatMs?: number;
  /**
   * 定时检查的 tick 间隔(毫秒,issue #314),默认 `SCHEDULED_CHECK_TICK_MS`。写法与
   * 审查轨迹心跳同一档,只该测试注入——测试把它拨到毫秒级,再拨 `now` 驱动「今天」。
   */
  scheduledCheckTickMs?: number;
  /**
   * Agent 会话子进程的空闲回收门槛(毫秒,issue #335),默认 `IDLE_RECLAIM_MS`(十分钟)。
   * 只该测试注入:回收后要发一条消息看它从记录重建,等十分钟没法测。
   */
  agentSessionIdleReclaimMs?: number;
  /**
   * Agent 会话静默闸的时钟(issue #399),默认真实的 `setTimeout`。判死的门槛仍是写死的
   * 五分钟,拨得动的只有钟。只该测试注入,写法与 Reviewer 子进程那一格同(issue #397)。
   */
  agentSessionSilenceTimer?: SilenceTimer;
  /** agent-loop 会话引擎与走它的账号。不给即全部会话走 Pi 引擎。 */
  agentLoop?: AgentLoopConfig;
  /**
   * 一个范围审查跑完一次定时检查(issue #314)。不传则写 stdout——凌晨发生了什么,
   * 第二天只有这行日志说得出。与工作副本准备同一条口径。
   */
  onScheduledCheck?: (rangeReviewId: number, result: ScheduledCheckResult) => void;
  /** 测试注入 bootstrap 口令;生产省略即在零用户时随机生成。 */
  bootstrapSecret?: string;
  /** 零用户启动时拿到 bootstrap 口令;生产打印,测试可观察或忽略。 */
  onBootstrap?: (secret: string) => void;
  /** 服务对外的基地址(实例根),注册仓库时用它拼 hook 的投递地址 `<基地址>/webhook?k=<代次>`。 */
  baseUrl: string;
  /** 前端构建产物目录(Vite 的 dist)。目录不在时页面路由回 503,与 404 分开。 */
  panelDist: string;
  /** Gitea 实例的地址与 bot 凭据。没配这一格时注册与移除仓库的端点不可用。 */
  gitea?: GiteaForgeOptions;
  /**
   * 从已完整物化的不可变 Reviewer 计划组装执行体。每项只含自己的凭据；失败项也建出
   * Reviewer 留痕，不从组合里过滤。
   */
  buildReviewers: (plans: readonly ReviewerRuntimePlan[]) => readonly Reviewer[];
  /**
   * 本轮合并 agent 的组装(issue #228、#304)。不传即用 Pi 子进程的真实实现,测试注入
   * 脚本化实现——收到的那份运行模型就是这一轮解析出的辅助模型。
   */
  buildMergeAgent?: typeof createPiMergeAgent;
  /**
   * 模型凭据的加密主密钥(ADR 0008),取自环境变量。缺失时凭据端点读写都拒绝并说明
   * 原因,服务其余部分照常——起不来就进不了面板,进不了面板就配不了凭据。
   */
  credentialMasterKey?: string;
  /** 时钟,默认 `Date.now`。只该测试注入,用来驱动登录退避的时间窗。 */
  now?: () => number;
  /** 目录失败的真 HTTP 测试缝；生产默认走真实 Pi 目录加载。 */
  discoverModelServiceModels?: typeof discoverModels;
  /**
   * 后台准备工作副本(issue #184)结束时回调,`failure` 有值即这一次没备成。不传则把
   * 失败写进 stderr,成功不出声。
   */
  onWorktreePrepared?: (repoId: number, failure?: string) => void;
  /**
   * 规则 agent 的注入边界(issue #205,ADR 0019)。基点探索、处置反哺与知识整理三条
   * 链路共用它;不传即用 Pi 子进程的真实实现,测试注入脚本化实现。
   */
  ruleAgent?: RuleAgent;
  /**
   * 后台跑完一次基点探索时回调,`failure` 有值即这一次没跑成。不传则把失败写进 stderr,
   * 成功不出声——与工作副本准备同一条口径。
   */
  onRuleExplorationSettled?: (repoId: number, failure?: string) => void;
  /**
   * 后台跑完一次知识整理时回调(issue #284),`failure` 有值即这一次没跑成。与基点探索
   * 同一条口径。
   */
  onRuleConsolidationSettled?: (repoId: number, failure?: string) => void;
  /**
   * 后台跑完一次处置反哺解读时回调(issue #208),`failure` 有值即这一次没解读成。
   * 不传则把失败写进 stderr,成功不出声——与基点探索同一条口径。
   */
  onDispositionFeedbackSettled?: (findingId: number, failure?: string) => void;
  /**
   * 后台跑完一次人工提议时回调(ADR 0028,issue #294),`failure` 有值即这一次没跑成。
   * 与基点探索同一条口径。
   */
  onRevisionIntentSettled?: (intentId: number, failure?: string) => void;
  /**
   * 启动时续跑一轮被中断的 Review Run 结束时回调(issue #248),`failure` 有值即续跑
   * 没成、那一轮已退回改判失败。不传则把失败写进 stderr,成功不出声——与工作副本准备
   * 和基点探索同一条口径。
   */
  onRunResumed?: (runId: number, failure?: string) => void;
  /**
   * 排空状态(issue #249)。给了它,排空期间的投递与重跑一律回 503 且不开跑,已开跑
   * 的每一轮在这里登记,`main.ts` 据此知道退出前还要等谁。不传即不受排空影响。
   */
  drain?: Drain;
};

/** 两个平台标识 pull request 事件的头值相同。 */
const PULL_REQUEST_EVENT = "pull_request";

/** 未认证的投递方能塞任意大的 body,先设上限再读进内存。 */
const MAX_BODY_BYTES = 2 * 1024 * 1024;

/** 「只记首次」集合的上限。准入拒绝的去重键含未认证方可自选的仓库 id,不设限会被写满内存。 */
const LOGGED_ONCE_MAX = 10_000;

/** 审查轨迹 SSE 的心跳间隔。要短过反代常见的 60 秒读超时,并留出余量。 */
const TRACE_HEARTBEAT_MS = 15_000;

/**
 * 定时检查的 tick 间隔(issue #314)。凌晨 00:00 是「日期翻页」的自然结果,不做精确到
 * 秒的对时,一分钟一问因此够用:错过一整天的那种情形由「今天还没检查过」自己补上。
 */
const SCHEDULED_CHECK_TICK_MS = 60_000;

/**
 * 「PR 新增 commit」两个平台拼写不同:GitHub 是 `synchronize`,Gitea 是 `synchronized`。
 *
 * 依据:go-gitea/gitea `release/v1.26` 的 `modules/structs/hook.go:377`
 * (`HookIssueSynchronized HookIssueAction = "synchronized"`,`opened` 在 :359);
 * GitHub 见 https://docs.github.com/en/webhooks/webhook-events-and-payloads 的
 * pull_request 事件 action 列表。
 */
const ACTIONS: Record<Platform, Record<string, NormalizedEvent["action"]>> = {
  // `closed` 与 `reopened` 两个平台拼写相同(Gitea 见 `modules/structs/hook.go:361,363`
  // 的 `HookIssueClosed = "closed"` 与 `HookIssueReOpened = "reopened"`),合并同样投
  // `closed`。
  github: {
    opened: "opened",
    synchronize: "new-commit",
    closed: "closed",
    reopened: "reopened",
  },
  gitea: {
    opened: "opened",
    synchronized: "new-commit",
    closed: "closed",
    reopened: "reopened",
  },
};

/**
 * 两个平台共用 `X-Hub-Signature-256`:值是 `sha256=` 加原始 body 的 HMAC-SHA256 十六
 * 进制摘要。Gitea 另发一个 `X-Gitea-Signature`(裸十六进制,无前缀),内容相同,不必
 * 再认第二个头。
 *
 * 依据:go-gitea/gitea `release/v1.26` 的 `services/webhook/deliver.go` 中
 * `addDefaultHeaders` 写下 `req.Header.Add("X-Hub-Signature-256", "sha256="+signatureSHA256)`,
 * 其中 `signatureSHA256 = hex.EncodeToString(hmac.New(sha256.New, secret).Sum(nil))`,
 * 输入是投递的原始 body;GitHub 见
 * https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries。
 */
function verifySignature(
  secret: string,
  body: Buffer,
  header: string | string[] | undefined,
): boolean {
  if (typeof header !== "string") return false;
  const expected = Buffer.from(
    `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
  );
  const provided = Buffer.from(header);
  // timingSafeEqual 在两段长度不等时抛异常,长度先短路。
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

/**
 * 认出投递来自哪个平台,并要求它是 pull request 事件。
 *
 * Gitea 为兼容 GitHub 的接收端,把 `X-GitHub-Event` 与自己的 `X-Gitea-Event` 一起发
 * (deliver.go 的 `addDefaultHeaders` 同一段代码),因此必须先认 `X-Gitea-Event`,
 * 否则 Gitea 的投递会被当成 GitHub 的解析,action 的拼写差异就会让它全被丢掉。
 */
function pullRequestSource(req: IncomingMessage): Platform | undefined {
  const gitea = req.headers["x-gitea-event"];
  if (gitea !== undefined) return gitea === PULL_REQUEST_EVENT ? "gitea" : undefined;
  const github = req.headers["x-github-event"];
  if (github !== undefined) return github === PULL_REQUEST_EVENT ? "github" : undefined;
  return undefined;
}

type RawPayload = {
  action?: unknown;
  number?: unknown;
  pull_request?: {
    draft?: unknown;
    head?: { sha?: unknown; ref?: unknown };
    base?: { ref?: unknown };
  };
  repository?: { id?: unknown; name?: unknown; owner?: { login?: unknown } };
};

/**
 * 投递里的容器 PR 分支名,不是容器 PR 时返回 undefined。
 *
 * 两个平台的 `pull_request.head.ref` / `base.ref` 都是分支名(Gitea 见
 * `modules/structs/pull.go` 的 `PRBranchInfo.Ref json:"ref"`)。两侧都看:容器 PR
 * 的两条分支都带前缀,只认一侧会在字段缺失时漏掉。
 */
function containerBranchOf(payload: unknown): string | undefined {
  const raw = payload as RawPayload | null;
  const head = raw?.pull_request?.head?.ref;
  if (isContainerBranch(head)) return head;
  const base = raw?.pull_request?.base?.ref;
  return isContainerBranch(base) ? base : undefined;
}

/**
 * 把一个平台的 pull_request payload 解析成 `NormalizedEvent`。
 *
 * 不触发审查的 action 返回 `"ignored"`;字段对不上返回 `"malformed"`——平台改了字段名
 * 时它会在投递记录里显形,静默回 200 会让服务看起来正常却一次审查都不跑。
 *
 * 字段路径两个平台逐字相同。Gitea 的依据是 `release/v1.26` 的
 * `modules/structs/hook.go:434` `PullRequestPayload`(`Index int64 \`json:"number"\``、
 * `PullRequest *PullRequest \`json:"pull_request"\``、`Repository *Repository \`json:"repository"\``)、
 * `modules/structs/pull.go` 的 `PullRequest`(`Draft bool \`json:"draft"\`` 在 :39,
 * `Head *PRBranchInfo \`json:"head"\`` 在 :78)与 `PRBranchInfo`(`Sha string \`json:"sha"\`` 在 :105)、
 * `modules/structs/repo.go:50` 的 `Repository`(`Owner *User \`json:"owner"\``、
 * `Name string \`json:"name"\``)、`modules/structs/user.go:19` 的 `User`
 * (`UserName string \`json:"login"\``);GitHub 见其 pull_request 事件文档。
 *
 * PR number 取顶层的 `number`,两个平台都在顶层给了它。
 */
export function normalizeEvent(
  platform: Platform,
  payload: unknown,
): NormalizedEvent | "ignored" | "malformed" {
  if (typeof payload !== "object" || payload === null) return "malformed";
  const raw = payload as RawPayload;

  if (typeof raw.action !== "string") return "malformed";
  const action = ACTIONS[platform][raw.action];
  if (action === undefined) return "ignored";

  const owner = raw.repository?.owner?.login;
  const repo = raw.repository?.name;
  const headSha = raw.pull_request?.head?.sha;
  const baseRef = raw.pull_request?.base?.ref;
  const draft = raw.pull_request?.draft;
  if (
    typeof owner !== "string" ||
    typeof repo !== "string" ||
    typeof raw.number !== "number" ||
    typeof headSha !== "string" ||
    typeof draft !== "boolean"
  ) {
    return "malformed";
  }

  return {
    platform,
    owner,
    repo,
    number: raw.number,
    headSha,
    ...(typeof baseRef === "string" ? { baseRef } : {}),
    draft,
    action,
  };
}

/**
 * 投递所属的 `owner/repo`,用来把「只记首次」按仓库分桶。取不到(非 JSON、无 repository
 * 字段,如 ping 事件)返回空串,退回按事件类型全局记一次——认不出仓库时也认不出该分给谁。
 */
function repoTag(payload: unknown): string {
  const raw = payload as RawPayload | null;
  const owner = raw?.repository?.owner?.login;
  const repo = raw?.repository?.name;
  return typeof owner === "string" && typeof repo === "string" ? `${owner}/${repo}` : "";
}

/** 解析成 JSON,失败返回 null。无关事件的 payload 只为抽出仓库,不值得为它抛。 */
function safeParse(body: Buffer | string): unknown {
  try {
    return JSON.parse(body.toString());
  } catch {
    return null;
  }
}

function send(res: ServerResponse, status: number): void {
  res.writeHead(status);
  res.end();
}

async function readBody(
  req: IncomingMessage,
  res: ServerResponse,
  /** 这一次的上限。省略取 `MAX_BODY_BYTES`;上传图片那一条给得更宽(issue #336)。 */
  maxBytes = MAX_BODY_BYTES,
): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) {
      send(res, 413);
      req.destroy();
      return undefined;
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * 读完请求体再解析成 JSON。返回 `undefined` 只有一个意思:体积超限,413 已经发出去了,
 * 调用方直接 return。解析失败仍是 `null`,由各处自己的 400 文案回答。
 */
async function readJson<T = unknown>(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<T | undefined> {
  const body = await readBody(req, res);
  if (body === undefined) return undefined;
  return safeParse(body) as T;
}

/** 日志里指认一次投递。head commit 取前 7 位,与 git 的短 SHA 一致。 */
function describe(event: NormalizedEvent): string {
  return `${event.platform} ${event.owner}/${event.repo}#${event.number} ${event.action} @${event.headSha.slice(0, 7)}`;
}

/** 投递日志的去处:测试注入的 `onDelivery`,缺省打到 stdout。 */
function deliveryLog(deps: WebhookServerDeps): (message: string) => void {
  return deps.onDelivery ?? ((message) => console.log(`[webhook] ${message}`));
}

function logFailure(event: NormalizedEvent, error?: unknown): void {
  const what = event.action === "closed" ? "回填" : "审查";
  if (error === undefined) {
    console.log(`[webhook] ${describe(event)} — ${what}结束`);
    return;
  }
  console.error(
    `[webhook] ${describe(event)} — ${what}失败:`,
    error instanceof Error ? error.message : String(error),
  );
}

/** 投递与面板重跑此刻正在审的那些「pull request + head commit」。键的写法只有 `claimHead` 认。 */
const headsInFlight = new WeakMap<WebhookServerDeps, Set<string>>();

/**
 * 占住这一轮要审的「pull request + head commit」,返回放手的句柄;它正在审时返回 undefined。
 *
 * 只挡正在跑的(ADR 0038):轮转 Key 时新旧两条 hook 并存,同一件事会投两次。审完之后再来
 * 的投递照常再审一轮,哪些分支自动评审由仓库配置决定。面板重跑同样在这里登记:一轮要先取
 * 代码、算差异才落库,那段时间只有登记认得出它。先登记再查库,并发的两次因此只有一次过得
 * 去;查库是为了认出重启后正在续跑的那一轮。
 */
async function claimHead(
  deps: WebhookServerDeps,
  event: Pick<NormalizedEvent, "owner" | "repo" | "number" | "headSha">,
): Promise<(() => void) | undefined> {
  const { owner, repo, number, headSha } = event;
  let inFlight = headsInFlight.get(deps);
  if (inFlight === undefined) {
    inFlight = new Set();
    headsInFlight.set(deps, inFlight);
  }
  const claims = inFlight;
  const key = JSON.stringify([owner, repo, number, headSha]);
  if (claims.has(key)) return undefined;
  claims.add(key);
  const release = (): void => void claims.delete(key);
  try {
    const running = (await deps.store.interruptedRuns()).some(
      (run) =>
        run.owner === owner &&
        run.repo === repo &&
        run.pullNumber === number &&
        run.headSha === headSha,
    );
    if (!running) return release;
  } catch (error) {
    release();
    throw error;
  }
  release();
  return undefined;
}

/** 这条目标分支在不在仓库配的自动评审分支里(ADR 0038)。没配即每条分支都算。 */
function autoReviewed(branches: readonly string[] | null, baseRef: string | undefined): boolean {
  if (branches === null) return true;
  return baseRef !== undefined && branches.some((branch) => scopePattern(branch).test(baseRef));
}

/** payload 里的数值 repo id,准入查 key 的键。取不到即无从验签。 */
function repoIdOf(payload: unknown): number | undefined {
  const id = (payload as RawPayload | null)?.repository?.id;
  return typeof id === "number" ? id : undefined;
}

/**
 * 把一段文本解析成代次。只认十进制数字(`Number()` 会把 "0x10"、"1e2" 也解析成整数,
 * 宽于代次的语义),超出安全整数的也拒绝——那样的值转回字符串会变成指数记法,写进
 * hook URL 就再也验不过了。
 */
function parseGeneration(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/**
 * hook URL `?k=` 上的代次(ADR 0007)。代次是索引不是凭证:它只决定拿哪把 key 验签,
 * 解析不出就当没有,让选 key 落空成 401。
 */
function generationOf(req: IncomingMessage): number | undefined {
  const query = (req.url ?? "").split("?")[1];
  if (query === undefined) return undefined;
  return parseGeneration(new URLSearchParams(query).get("k"));
}

/**
 * 准入拒绝的日志里指认仓库。名字来自未认证的 payload,只作提示,id 才是判据;
 * 控制字符滤掉、长度设限——这行在验签前输出,不滤等于让外人往日志里塞伪造行。
 */
function describeRepo(payload: unknown, repoId: number): string {
  const tag = repoTag(payload).replace(/\p{Cc}/gu, "").slice(0, 200);
  return tag === "" ? `id=${repoId}` : `${tag}(id=${repoId})`;
}

/** 审查策略。模型组合与分批上限与批次并发数都在库里,用时读一次。 */
async function globalSettings(deps: WebhookServerDeps): Promise<GlobalSettings & {
  reviewers: ReviewerSpec[];
}> {
  const row = await deps.store.getGlobalSettings();
  return { ...row, reviewers: parseGlobalReviewers(row.reviewersJson) };
}

/**
 * 一家模型服务此刻的目标绑定(ADR 0027)。自定义服务是它配置的那一个目标;绑了目标集合的
 * 内置版本就是那份集合;升级前的内置版本(没有集合)只能证明:当初的指纹是首项模型的单目标
 * 指纹,拿这一版自动目录各行与 Pi 当前内置表的目标逐个算指纹,恰好对上一个就是当初绑的
 * 那一个,整版延续用它;对不上或对上多个都不猜,标成需重新验证,凭据在模型调用前不解密。
 *
 * 这是所有消费者共用的一份判据:Review Run、规则 agent、合并 agent、基点探索与面板投影都从
 * 这里取目标,不各自看 Pi 的首项。
 */
type ServiceTargetBinding =
  | { kind: "bound"; targets: readonly ModelServiceBoundTarget[] }
  | { kind: "single"; target: ModelServiceBoundTarget }
  | { kind: "unverified"; reason: string };

function serviceTargetBinding(
  service: ModelServiceRecord,
  piTargets: ReadonlyMap<string, PiBuiltinProviderTarget> | undefined,
): ServiceTargetBinding {
  if (service.type === "custom") {
    if (
      service.baseUrl === null ||
      service.api === null ||
      !CUSTOM_PROVIDER_APIS.includes(service.api as (typeof CUSTOM_PROVIDER_APIS)[number])
    ) {
      return { kind: "unverified", reason: `${service.provider} 缺少可用的地址或接口协议` };
    }
    const fingerprint = modelServiceTargetFingerprint(service.baseUrl, service.api);
    if (service.targetFingerprint !== fingerprint) {
      return { kind: "unverified", reason: `${service.provider} 的目标绑定不一致` };
    }
    return { kind: "single", target: { api: service.api, baseUrl: service.baseUrl, fingerprint } };
  }
  if (service.targets !== null) return { kind: "bound", targets: service.targets };
  const candidates = normalizeModelServiceTargets([
    ...service.automaticModels.flatMap((model) =>
      typeof model.fields.api === "string" && typeof model.fields.baseUrl === "string"
        ? [{ api: model.fields.api, baseUrl: model.fields.baseUrl }]
        : [],
    ),
    ...(piTargets?.values() ?? []),
  ]);
  const proven = candidates.filter((target) => target.fingerprint === service.targetFingerprint);
  if (proven.length === 1) return { kind: "single", target: proven[0]! };
  return {
    kind: "unverified",
    reason: `${service.provider} 的调用目标无法确认（需重新验证）`,
  };
}

/** 绑定里的目标全体:面板展示、刷新时延续、补录时判「是否只有一个已确认目标」都读它。 */
function bindingTargets(binding: ServiceTargetBinding): readonly ModelServiceBoundTarget[] {
  return binding.kind === "bound"
    ? binding.targets
    : binding.kind === "single"
      ? [binding.target]
      : [];
}

/** 旧格式的内置版本只在这一版目录里没带目标时才要问 Pi 当前内置表;其余一律不问。 */
async function piTargetsForBinding(
  service: ModelServiceRecord,
): Promise<ReadonlyMap<string, PiBuiltinProviderTarget> | undefined> {
  return service.type === "builtin" && service.targets === null
    ? piBuiltinProviderTargets(service.provider)
    : undefined;
}

type ServiceModelSource =
  | { ok: true; target: ModelServiceBoundTarget; targetSource: "pi-catalog" | "service-target" }
  | { ok: false; reason: "model-source-missing" | "target-unresolved" };

/**
 * 一个模型在这家服务里的来源与调用目标(ADR 0027)。单目标绑定(自定义、旧版内置)沿用
 * 原判据:自动目录、迁移保留或指纹相符的补录即有来源,目标就是那一个;目标集合绑定按
 * `boundTargetForModel` 逐模型解——解不到的来源是「目标未经验证」,与「来源消失」分开报。
 */
function resolveServiceModelSource(
  binding: ServiceTargetBinding,
  automatic: DiscoveredModel | undefined,
  supplement: ModelServiceRecord["supplements"][number] | undefined,
): ServiceModelSource {
  if (binding.kind === "unverified") return { ok: false, reason: "target-unresolved" };
  if (binding.kind === "single") {
    const hasSource =
      automatic !== undefined ||
      supplement?.source === "migration-retention" ||
      (supplement?.source === "manual" &&
        supplement.targetFingerprint === binding.target.fingerprint);
    return hasSource
      ? { ok: true, target: binding.target, targetSource: "service-target" }
      : { ok: false, reason: "model-source-missing" };
  }
  if (automatic === undefined && supplement === undefined) {
    return { ok: false, reason: "model-source-missing" };
  }
  const bound = boundTargetForModel(binding.targets, automatic, supplement);
  return bound === undefined
    ? { ok: false, reason: "target-unresolved" }
    : { ok: true, target: bound.target, targetSource: bound.source };
}

/** 发现结果里各行自带的调用目标,去重排序后就是内置候选这次要绑定的集合。 */
function discoveredTargets(models: readonly DiscoveredModel[]): PiBuiltinProviderTarget[] {
  return distinctBuiltinTargets(
    models.flatMap((model) =>
      typeof model.fields.api === "string" && typeof model.fields.baseUrl === "string"
        ? [{ api: model.fields.api, baseUrl: model.fields.baseUrl }]
        : [],
    ),
  );
}

function modelSpecOverrides(service: ModelServiceRecord, model: string, target: ModelServiceTarget | undefined): ModelSpecOverrides {
  if (target === undefined) return {};
  const fingerprint = modelServiceTargetFingerprint(target.baseUrl, target.api);
  return service.modelSpecOverrides.find((entry) => entry.model === model && entry.targetFingerprint === fingerprint)?.overrides ?? {};
}

function validationModelWithOverrides(
  service: ModelServiceRecord | undefined,
  candidate: ModelServiceCandidate,
  model: DiscoveredModel | string,
  target: ModelServiceTarget,
): DiscoveredModel {
  const discovery = typeof model === "string"
    ? { identity: modelIdentity({ provider: candidate.provider, model }), provider: candidate.provider, id: model, fields: {} }
    : model;
  return service === undefined ? discovery : applyModelSpecOverrides(discovery, modelSpecOverrides(service, discovery.id, target));
}

function synthesisForRun(
  service: ModelServiceRecord,
  discovery: DiscoveredModel,
  target: ModelServiceTarget | undefined,
  applyOverrides = true,
): RuntimeSynthesisResult {
  if (target === undefined) {
    return {
      ok: false,
      failure: {
        code: "model-unconstructable",
        message: `模型服务 ${service.provider} 缺少可用的地址或接口协议`,
      },
    };
  }
  if (applyOverrides) {
    discovery = applyModelSpecOverrides(discovery, modelSpecOverrides(service, discovery.id, target));
  }
  if (service.type === "builtin") {
    return synthesizeRuntimeModel(
      { kind: "builtin", provider: service.provider, credential: "" },
      discovery,
      target as PiBuiltinProviderTarget,
    );
  }
  if (!CUSTOM_PROVIDER_APIS.includes(target.api as (typeof CUSTOM_PROVIDER_APIS)[number])) {
    return {
      ok: false,
      failure: {
        code: "model-unconstructable",
        message: `模型服务 ${service.provider} 缺少可用的地址或接口协议`,
      },
    };
  }
  return synthesizeRuntimeModel(
    {
      kind: "custom",
      provider: service.provider,
      baseUrl: target.baseUrl,
      api: target.api as (typeof CUSTOM_PROVIDER_APIS)[number],
      credential: "",
    },
    discovery,
  );
}

function materializedReviewerPlan(
  spec: ReviewerSpec,
  service: ModelServiceRecord | undefined,
  binding: ServiceTargetBinding | undefined,
  conflictingProviders: ReadonlySet<string>,
  credential: string | undefined,
): ReviewerRuntimePlan {
  const identity = modelIdentity(spec);
  if (service === undefined || binding === undefined) {
    return {
      spec,
      modelServiceVersion: null,
      target: null,
      runtimeModel: null,
      credential: null,
      failure: `模型服务 ${spec.provider} 不存在,${identity} 这次没跑。去模型服务页配置后重跑。`,
    };
  }

  const automatic = service.automaticModels.find((model) => model.id === spec.model);
  const supplement = service.supplements.find((entry) => entry.model === spec.model);
  const source = resolveServiceModelSource(binding, automatic, supplement);
  const target: ModelServiceTarget | undefined = source.ok
    ? { baseUrl: source.target.baseUrl, api: source.target.api }
    : undefined;
  const discovery: DiscoveredModel = automatic ?? {
    identity,
    provider: spec.provider,
    id: spec.model,
    fields: {},
  };
  const synthesis = synthesisForRun(service, discovery, target);
  const runtimeModel = synthesis.ok ? synthesis.value.runtime : null;

  let failure: string | null = null;
  if (conflictingProviders.has(spec.provider)) {
    failure =
      `自定义 provider ${spec.provider} 的名字与 Pi 内置的同名 provider 撞上了,` +
      `${identity} 这次没跑。去模型服务页原子改名或删除它。`;
  } else if (binding.kind === "unverified") {
    failure = `${binding.reason}，${identity} 这次没跑。去模型服务页重新验证后重跑。`;
  } else if (service.credential.state === "unconfigured") {
    failure =
      `没有配置 ${spec.provider} 的模型凭据,${identity} 这次没跑。` +
      "去模型服务页配好再重跑。";
  } else if (service.credential.state === "pending-reverification") {
    failure = `${spec.provider} 的模型凭据待重新验证,${identity} 这次没跑。`;
  } else if (credential === undefined || credential === "") {
    failure = `${spec.provider} 的模型凭据不可用,${identity} 这次没跑。`;
  } else if (!source.ok) {
    failure = source.reason === "model-source-missing"
      ? `模型来源不存在: ${identity},这次没跑。去模型服务页恢复来源后重跑。`
      : `${identity} 的调用目标未经验证,这次没跑。去模型服务页重新验证或补录后重跑。`;
  } else if (!synthesis.ok) {
    failure = `${synthesis.failure.message},${identity} 这次没跑。`;
  }

  return {
    spec,
    modelServiceVersion: service.version,
    target: target ?? null,
    runtimeModel,
    credential: failure === null ? credential ?? null : null,
    failure,
  };
}

/**
 * 把一批模型标识落成不可变的运行计划:地址与接口协议、运行模型、凭据各解一次。
 *
 * Review Run 与基点探索共用它(issue #205):两者要的是同一件事——「这个模型此刻跑不
 * 跑得起来,跑得起来的话用哪套运行参数与哪把凭据」,判据没有理由有两份。
 */
async function materializeReviewerPlans(
  deps: WebhookServerDeps,
  modelServices: readonly ModelServiceRecord[],
  specs: readonly ReviewerSpec[],
): Promise<readonly ReviewerRuntimePlan[]> {
  const customProviders = modelServices
    .filter((service) => service.type === "custom")
    .map((service) => service.provider);
  // 目标绑定随版本固定(ADR 0027):绑了集合的内置版本与自定义服务一概不问 Pi 当前内置表,
  // 只有旧格式的内置版本要拿它来证明当初的指纹。
  const [conflictingProviders, bindingEntries] = await Promise.all([
    conflictingBuiltinProviderNames(customProviders),
    Promise.all(
      modelServices.map(async (service) =>
        [service.provider, serviceTargetBinding(service, await piTargetsForBinding(service))] as const,
      ),
    ),
  ]);

  const services = new Map(modelServices.map((service) => [service.provider, service]));
  const bindings = new Map(bindingEntries);

  const credentials = new Map<string, string>();
  const masterKey = deps.credentialMasterKey;
  if (masterKey !== undefined && masterKey !== "") {
    for (const service of modelServices) {
      // 目标证明不了的版本在模型调用前就拒绝使用凭据:密文连解都不解。
      if (
        bindings.get(service.provider)?.kind !== "single" &&
        bindings.get(service.provider)?.kind !== "bound"
      ) continue;
      if (conflictingProviders.has(service.provider)) continue;
      const ciphertext = service.credential.apiKeyEncrypted;
      if (service.credential.state !== "verified" || ciphertext === null) continue;
      const credential = decryptCredential(masterKey, ciphertext);
      if (credential !== undefined && credential !== "") {
        credentials.set(service.provider, credential);
      }
    }
  }

  return specs.map((spec) =>
    materializedReviewerPlan(
      spec,
      services.get(spec.provider),
      bindings.get(spec.provider),
      conflictingProviders,
      credentials.get(spec.provider),
    ),
  );
}

/**
 * 自动投递与手动重跑共用的唯一启动入口。一次读事务固定生效组合、批次上限、引用
 * 服务版本及其密文；事务外只解析这份快照并各解密一次，第一批开始后不再读当前配置。
 */
async function buildRunPlan(
  deps: WebhookServerDeps,
  repoId: number,
  /**
   * 续跑那一轮开跑时冻结的辅助模型(issue #304)。给了它就不再解析:中断期间有人改了
   * 配置时,续跑的合并用的仍要是这一轮开跑时那一处。`null` 是「那一轮就没有」,与
   * 「这一次不是续跑」(省略)分开。
   */
  frozenAuxiliaryModel?: FrozenAuxiliaryModel | null,
  frozenReviewerPins?: readonly ReviewRunReviewerPin[],
): Promise<ReviewRunPlan> {
  const snapshot = await deps.store.getReviewRunSnapshot(repoId);
  if (frozenReviewerPins !== undefined && snapshot.reviewers.length > 0 &&
    !isDeepStrictEqual(snapshot.reviewers.map(modelIdentity), frozenReviewerPins.map((pin) => pin.identity))) {
    throw new Error(`${RESUME_NOT_VIABLE}:开跑时的模型组合与当前配置不符`);
  }
  const specs = frozenReviewerPins === undefined ? snapshot.reviewers : frozenReviewerPins.map((pin) => ({
    provider: pin.provider,
    model: pin.model,
    ...(pin.thinkingLevel === null ? {} : { thinkingLevel: pin.thinkingLevel }),
  }));
  const currentPlans = await materializeReviewerPlans(deps, snapshot.modelServices, specs);
  const plans = frozenReviewerPins === undefined ? currentPlans : currentPlans.map((plan, index) =>
    restoreReviewerPlan(plan, frozenReviewerPins[index]!),
  );
  // 辅助模型开跑时解析一次(CONTEXT.md 辅助模型,ADR 0029):仓库覆盖 ?? 全局 ?? 生效
  // 组合第一个,最后那一档与这一票之前的 `plans[0]` 等价。
  const auxiliaryModel: FrozenAuxiliaryModel | null =
    frozenAuxiliaryModel === undefined
      ? (await deps.store.resolveAuxiliaryModel(repoId))?.spec ?? null
      : frozenAuxiliaryModel;
  let frozenAuxiliary: FrozenAuxiliaryModel | null = auxiliaryModel;
  let mergeAgent: MergeAgent | undefined;
  if (auxiliaryModel !== null) {
    if (frozenAuxiliaryModel !== undefined) {
      // 旧轮次若辅助模型与某个 Reviewer 相同,那一份 pin 同样能证明它的原规格。
      const pin = auxiliaryModel.pin ?? frozenReviewerPins?.find((pin) =>
        pin.identity === modelIdentity(auxiliaryModel) &&
        (pin.thinkingLevel ?? "off") === (auxiliaryModel.thinkingLevel ?? "off"),
      );
      if (auxiliaryModel.pin === null) {
        mergeAgent = undefined;
      } else {
        if (pin === undefined) throw new Error(`${RESUME_NOT_VIABLE}:辅助模型缺少冻结的运行规格`);
        const [current] = await materializeReviewerPlans(deps, await deps.store.listModelServices(), [auxiliaryModel]);
        const restored = restoreReviewerPlan(current!, pin);
        if (restored.runtimeModel !== null && restored.credential !== null && restored.failure === null) {
          mergeAgent = (deps.buildMergeAgent ?? createPiMergeAgent)({
            runtimeModel: restored.runtimeModel,
            apiKey: restored.credential,
            ...(auxiliaryModel.thinkingLevel === undefined ? {} : { thinkingLevel: auxiliaryModel.thinkingLevel }),
          });
        }
      }
    } else {
      const runnable = await auxiliaryModelRunnability(deps, auxiliaryModel);
      frozenAuxiliary = { ...auxiliaryModel, pin: runnable.plan === null ? null : reviewerPin(runnable.plan) };
      if (runnable.plan !== null) mergeAgent = (deps.buildMergeAgent ?? createPiMergeAgent)({
        runtimeModel: runnable.runtimeModel,
        apiKey: runnable.credential,
        ...(auxiliaryModel.thinkingLevel === undefined ? {} : { thinkingLevel: auxiliaryModel.thinkingLevel }),
      });
    }
  }
  return createReviewRunPlan(
    repoId,
    deps.buildReviewers(plans),
    {
      maxChangedLinesPerBatch:
        snapshot.maxChangedLinesPerBatch ?? DEFAULT_MAX_CHANGED_LINES_PER_BATCH,
      maxFilesPerBatch: snapshot.maxFilesPerBatch ?? DEFAULT_MAX_FILES_PER_BATCH,
      maxParallelBatches: snapshot.maxParallelBatches ?? DEFAULT_MAX_PARALLEL_BATCHES,
      // 取证上限同一次读事务里冻结(issue #258):开跑后改设置追不上这一轮。
      maxEvidenceCallsPerBatch: snapshot.maxEvidenceCallsPerBatch ?? EVIDENCE_SESSION_BUDGET,
    },
    plans.map(reviewerPin),
    // 知识集与模型服务版本在同一次读事务里冻结(issue #204),两型一体(issue #221)。
    { version: snapshot.ruleSetVersion, rules: snapshot.rules, facts: snapshot.facts },
    mergeAgent,
    frozenAuxiliary,
  );
}

/** 续跑恢复非秘密的模型快照,凭据只从仍对应同一版本与目标的当前服务解密。 */
function restoreReviewerPlan(current: ReviewerRuntimePlan, pin: ReviewRunReviewerPin): ReviewerRuntimePlan {
  if (pin.failure === null && pin.runtimeModel !== null && (
    current.failure !== null || current.modelServiceVersion !== pin.modelServiceVersion ||
    !isDeepStrictEqual(current.target, pin.target)
  )) {
    throw new Error(`${RESUME_NOT_VIABLE}:${pin.identity} 的模型服务版本或调用目标已经变化,无法恢复冻结凭据`);
  }
  return { ...current, runtimeModel: pin.runtimeModel, target: pin.target,
    modelServiceVersion: pin.modelServiceVersion, failure: pin.failure };
}

type Admission = { keys: RepoKey[] };

async function lookupAdmission(store: Store, repoId: number): Promise<Admission> {
  return { keys: await store.listRepoKeys(repoId) };
}

/**
 * 门禁分代(issue #206):新注册的仓库在完成知识确认之前不执行 Review Run。判据是
 * 「这个仓库有没有知识集版本」——空知识集是合法状态,它与「还没确认」只有版本表分得出
 * (存量迁移把升级前注册的仓库全部写成了已确认空知识集,它们照旧放行)。
 *
 * 挡在启动运行计划之前:未确认的仓库连快照都不取,Run 根本不会开始,冻结知识集版本
 * 那一步(issue #204)因此永远读不到「没有版本」的仓库。
 */
async function ruleSetUnconfirmed(store: Store, repoId: number): Promise<boolean> {
  return ((await store.getRuleSet(repoId))?.version ?? null) === null;
}

/** 未确认知识集时拒绝发起审查的那句话。三个发起入口共用,措辞一致。 */
const RULE_SET_UNCONFIRMED = "这个仓库还没确认知识集,先在知识集里探索并确认规则,再发起审查";

/**
 * 开一轮 Review Run。调用方一律 `void` 它:这是长跑服务,后台任务的 rejection 不接住就会
 * 变成 unhandledRejection 把进程带崩,所以整段包在 try 里,失败一律经 `settled` 出去。
 */
async function startRun(
  deps: WebhookServerDeps,
  forge: Forge,
  event: NormalizedEvent,
  plan: ReviewRunPlan,
  triggeredBy?: string,
  rangeReviewId?: number,
  /** 本轮指令(CONTEXT.md,issue #225)。只有面板发起的那几条链路会带,投递不带。 */
  directive?: string,
  /**
   * 这一轮的模式(CONTEXT.md 只复核,issue #242、#250)。重跑那两种入参与增量评审会带,
   * 其余入口永远是完整审查。
   */
  mode?: ReviewRunMode,
  /**
   * 这一轮是被谁开出来的(issue #312)。缺省是投递——只有 Forge 的那条投递链路不传它,
   * 面板的四个入口各自写明 `panel`。不从 `triggeredBy` 推:定时那一档同样没有调用者。
   */
  triggerSource: ReviewTriggerSource = "delivery",
  /**
   * 这一轮收尾时放掉的那件事(重跑的阶段登记见 `claimRerunStage`,投递的见 `claimHead`)。跑成、跑败、抛错三种
   * 收场都要放,而且**必须在 `settled` 之前**:人和测试都按那一刻回调判断「这一轮结束了」,
   * 晚一步摘的话紧接着的一次重跑会被判成「还有一轮没跑完」。
   */
  releaseStageClaim?: () => void,
): Promise<void> {
  const settled = deps.onRunSettled ?? logFailure;
  // 投递那一档的「开始审查」由 `handle` 记;面板与定时开的轮次(范围审查、重跑、增量评审)
  // 在这里补上同形的一行,走同一个输出(backlog #443)。
  if (triggerSource !== "delivery") deliveryLog(deps)(`${describe(event)} — 开始审查`);
  // 排空要等的就是这一段(issue #249):这一轮到达可退出点之前进程不退出。
  const reachedExitPoint = drainTracked(deps, describe(event));
  try {
    await runReview(
      { owner: event.owner, repo: event.repo, number: event.number },
      {
        forge,
        ...plan,
        cacheDir: deps.cacheDir,
        store: deps.store,
        headSha: event.headSha,
        // 同根因组那一行链到面板(issue #308),地址与容器 PR 正文里那一句同源。
        panelBaseUrl: deps.baseUrl,
        ...(triggeredBy === undefined ? {} : { triggeredBy }),
        triggerSource,
        ...(rangeReviewId === undefined ? {} : { rangeReviewId }),
        ...(directive === undefined ? {} : { directive }),
        ...(mode === undefined ? {} : { mode }),
        ...(deps.drain === undefined ? {} : { drain: deps.drain }),
      },
    );
  } catch (error) {
    releaseStageClaim?.();
    settled(event, error);
    return;
  } finally {
    reachedExitPoint();
  }
  releaseStageClaim?.();
  settled(event);
}

/**
 * 在排空状态里登记一轮(issue #249),返回它到达可退出点时调用的句柄。没配排空状态时
 * 是个空动作。排空期间每一轮到达可退出点各记一行:退出前在等谁,只有这些行说得出。
 */
function drainTracked(deps: WebhookServerDeps, label: string): () => void {
  const done = deps.drain?.enter(label);
  return () => {
    done?.();
    if (deps.drain?.draining() === true) console.log(`[drain] ${label} — 已到可退出点`);
  };
}

/**
 * PR 关闭时的全量回填(ADR 0006):读回全部历史评论与 review 正文,把 resolve 状态
 * 覆盖到该 PR 名下的 finding 上,并给它的 Review Run 记下 pr_state——已关闭 PR 上仍然
 * unknown 的 finding 从此进统计分母。零新增 API 调用:两个读取端点与审查链路同款。
 *
 * 范围审查标记审查完成时走的也是这里:容器 PR 关闭就是那条链路的终态(ADR 0012)。
 */
async function runClosedBackfill(
  deps: WebhookServerDeps,
  forge: Forge,
  event: PullRequestRef,
): Promise<void> {
  const [comments, bodies] = await Promise.all([
    forge.listReviewComments(event),
    forge.listReviewBodies(event),
  ]);
  const updates = backfillUpdates(comments, bodies);
  await deps.store.backfillDispositions(event.owner, event.repo, event.number, updates);
  await deps.store.markPullRequestState(event.owner, event.repo, event.number, "closed");
}

/**
 * 启动时补上漏接的 closed 投递:停机与排空期间到的那些没有人受理,平台也不会重投,那个 PR
 * 会一直停在「进行中」。逐个问,一个问不到不影响其余的。
 */
async function backfillMissedCloses(deps: WebhookServerDeps): Promise<void> {
  const forge = deps.forges.gitea;
  if (forge === undefined) return;
  const report = (what: string, error: unknown): void =>
    console.error(`[startup] ${what}:`, error instanceof Error ? error.message : String(error));
  try {
    for (const ref of await deps.store.openPullRequests()) {
      const name = `${ref.owner}/${ref.repo}#${ref.number}`;
      try {
        if (!(await forge.isPullRequestClosed(ref))) continue;
        await runClosedBackfill(deps, forge, ref);
        console.log(`[startup] ${name} 已在平台上关闭,补上关闭标记`);
      } catch (error) {
        report(`${name} 的开关状态没核对成`, error);
      }
    }
  } catch (error) {
    report("没读到进行中的 pull request", error);
  }
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  loggedOnce: Set<string>,
): Promise<void> {
  const body = await readBody(req, res);
  if (body === undefined) return;

  const log = deliveryLog(deps);

  // 正在排空(issue #249):这次投递不受理。503 让平台把它记成一次失败投递,人重投或下一次 push 即可。
  if (deps.drain?.draining() === true) {
    log("服务正在排空,这次投递没有受理");
    return send(res, 503);
  }

  /**
   * 按 `key` 只记首次的行。两处在用:与本服务无关的投递(webhook 订阅通常宽于本服务
   * 要的两个 action,PR 下每条评论都投一次,逐条记会把判定结果淹掉),以及验签之前的
   * 两类准入拒绝(未注册 / 代次不对)。
   *
   * 仍记首次而不是完全不记:「投递到底有没有到」只有这行能证明,它同时是测试对
   * 「收到了但不处理」的观测点。状态只在本进程内,重启后每类再记一次——重启值得重新
   * 报一遍这个端点在收什么。准入拒绝的键含未认证方可自选的仓库 id,集合设上限,
   * 否则伪造不重复的 id 能把内存写满;满了以后新类别不再记,已记过的仍去重。
   */
  const logOnce = (key: string, message: string): void => {
    if (loggedOnce.has(key)) return;
    if (loggedOnce.size >= (deps.loggedOnceMax ?? LOGGED_ONCE_MAX)) return;
    loggedOnce.add(key);
    log(message);
  };

  // 准入先于验签(每仓库一把 key,没有全局 secret):从 payload 取仓库 id 查 key,
  // 按 `?k=` 代次选 key,再验签。此时 body 未经认证,id 只当查询索引用,验签仍决定
  // 一切。解析不出 id(含非法 JSON)就无从选 key,同样 401,且不记日志——这类请求
  // 谁都能发,归不进任何仓库的记录里。
  const payload = safeParse(body);
  const repoId = repoIdOf(payload);
  if (repoId === undefined) return send(res, 401);

  const admission = await lookupAdmission(deps.store, repoId);
  const keys = admission.keys;
  if (keys.length === 0) {
    logOnce(`unregistered:${repoId}`, `仓库 ${describeRepo(payload, repoId)} 未注册,回 401`);
    return send(res, 401);
  }

  const generation = generationOf(req);
  const key = keys.find((candidate) => candidate.generation === generation);
  if (key === undefined) {
    logOnce(
      `generation:${repoId}`,
      `仓库 ${describeRepo(payload, repoId)} 的投递代次不对(已废弃或缺失),回 401`,
    );
    return send(res, 401);
  }

  if (!verifySignature(key.key, body, req.headers["x-hub-signature-256"])) {
    return send(res, 401);
  }

  // 不关心的事件类型不是错误,投递本身是成功的,只是没有活要干。
  const platform = pullRequestSource(req);
  if (platform === undefined) {
    const name = req.headers["x-gitea-event"] ?? req.headers["x-github-event"] ?? "(无)";
    // 「只记首次」按仓库分桶:一份实例服务多个仓库,不分桶时一个仓库的 push 会把
    // 其余仓库的同类投递日志全吞掉。
    logOnce(
      `event:${repoTag(payload)}:${String(name)}`,
      `收到 ${String(name)} 事件,只有 pull request 会触发审查`,
    );
    return send(res, 200);
  }

  // 容器 PR 是本服务自己开的,它的事件一律丢弃(ADR 0012):增量评审要推 head 分支,
  // 那一推会投一次 synchronized,受理它就是同一次推进跑两轮。
  const containerBranch = containerBranchOf(payload);
  if (containerBranch !== undefined) {
    log(`${describeRepo(payload, repoId)} 的容器 PR 分支 ${containerBranch} — 不触发审查`);
    return send(res, 200);
  }

  const event = normalizeEvent(platform, payload);
  if (event === "ignored") {
    const action = String((payload as RawPayload).action);
    logOnce(
      `action:${platform}:${repoTag(payload)}:${action}`,
      `${platform} 的 ${action} 动作不触发审查`,
    );
    return send(res, 200);
  }
  if (event === "malformed") {
    log(`${platform} 的 payload 缺必需字段,回 400`);
    return send(res, 400);
  }

  // PR 重开:关闭标记清掉,unknown 的 finding 回到「还在流程中」的档(ADR 0006 的
  // 「unknown 按 PR 状态区分」隐含状态要跟随 PR)。
  if (event.action === "reopened") {
    log(`${describe(event)} — PR 重新打开,清掉关闭标记`);
    await deps.store.markPullRequestState(event.owner, event.repo, event.number, null);
    return send(res, 200);
  }

  // PR 关闭:不跑审查,对它做一次 disposition 全量回填并落 PR 状态(ADR 0006)。
  // 放在草稿拦截之前——评审记录可能来自 PR 转草稿之前。
  if (event.action === "closed") {
    const forge = deps.forges[platform];
    if (forge === undefined) {
      (deps.onRunSettled ?? logFailure)(
        event,
        new Error(`${platform} 没有配置 Forge,这次投递没有跑回填`),
      );
      return send(res, 200);
    }
    log(`${describe(event)} — PR 已关闭,回填处置状态`);
    send(res, 200);
    const settled = deps.onRunSettled ?? logFailure;
    void runClosedBackfill(deps, forge, event).then(
      () => settled(event),
      (error: unknown) => settled(event, error),
    );
    return;
  }

  // 草稿 PR 在触发层就挡掉,不进 runReview:作者还没打算让人看这份代码。
  if (event.draft) {
    log(`${describe(event)} — 草稿,不审`);
    return send(res, 200);
  }

  if (!autoReviewed((await deps.store.getRepo(repoId))?.autoReviewBranches ?? null, event.baseRef)) {
    log(`${describe(event)} — 目标分支 ${event.baseRef ?? "未知"} 不在自动评审分支里,不审`);
    return send(res, 200);
  }

  // 门禁分代(issue #206):投递照常受理(验签、记录),只是不跑 Run。知识确认一完成
  // 下一次投递即放行,不需要重启。
  if (await ruleSetUnconfirmed(deps.store, repoId)) {
    log(`${describe(event)} — 知识集还没确认,只记录不审`);
    return send(res, 200);
  }

  const forge = deps.forges[platform];
  if (forge === undefined) {
    // 是本服务的配置缺口,不是投递的问题,因此照样回 200 而不是 500。
    (deps.onRunSettled ?? logFailure)(
      event,
      new Error(`${platform} 没有配置 Forge,这次投递没有跑 Review Run`),
    );
    return send(res, 200);
  }

  // 唯一一次启动快照:返回后当前设置、服务与凭据切版只影响下一轮。
  let plan: ReviewRunPlan;
  try {
    plan = await buildRunPlan(deps, repoId);
  } catch (error) {
    await recordUnstartedRun(
      deps.store,
      {
        owner: event.owner,
        repo: event.repo,
        pullNumber: event.number,
        headSha: event.headSha,
        startedAt: new Date().toISOString(),
        changedFiles: 0,
      },
      error,
    );
    (deps.onRunSettled ?? logFailure)(event, error);
    return send(res, 200);
  }

  const release = await claimHead(deps, event);
  if (release === undefined) {
    log(`${describe(event)} — 这个 head commit 正在审,跳过`);
    return send(res, 200);
  }

  log(`${describe(event)} — 开始审查`);
  // 先回 200 再开跑:一次审查可能要跑很久,平台等不到那时候就会判超时。
  send(res, 200);
  void startRun(
    deps,
    forge,
    event,
    plan,
    undefined,
    undefined,
    undefined,
    undefined,
    "delivery",
    release,
  );
}

/** 请求路径,不含查询串。hook URL 会带 `?k=<代次>`(ADR 0007),匹配只看路径。 */
function pathname(req: IncomingMessage): string {
  return (req.url ?? "").split("?", 1)[0]!;
}

const SESSION_COOKIE = "multireviewer_session";

/** 正文到这个字节数才压缩。再小的一份压完省不下一个网络包,白排一次线程池。 */
const GZIP_MIN_BYTES = 1024;

/**
 * 压缩级别。默认的 6 让几 MB 的响应首字节明显变晚;按线上录的响应量,3 比 6 省四成半耗时,
 * 体积只多一成上下。再往下到 1,耗时只再省几个百分点,体积却多到两成。
 */
const GZIP_LEVEL = 3;

/**
 * 排空最多为一份压缩响应等多久。客户端停在半路不收时,这份响应永远写不完,不能让它把
 * 发版拖到排空上限(默认 900 秒)。
 */
const RESPONSE_DRAIN_MS = 10_000;

/** 正文正在压缩、响应头还没发出去的那些响应。`headersSent` 此刻仍是假,认不出「已经答过」。 */
const compressing = new WeakSet<ServerResponse>();

/** 面板 API 的响应归哪个排空状态管。`sendJson` 只拿得到 `res`,进门时登记在这里。 */
const responseDrains = new WeakMap<ServerResponse, Drain>();

/** 客户端收不收 gzip。`q=0` 是明说不收;单独写了 gzip 时以它为准,没写才看 `*`。 */
function acceptsGzip(req: IncomingMessage): boolean {
  const weights = new Map<string, number>();
  for (const entry of String(req.headers["accept-encoding"] ?? "").split(",")) {
    const [coding, ...params] = entry.split(";").map((part) => part.trim().toLowerCase());
    const q = params.find((param) => param.startsWith("q="));
    weights.set(coding!, q === undefined ? 1 : Number(q.slice(2)));
  }
  return (weights.get("gzip") ?? weights.get("*") ?? 0) > 0;
}

/**
 * 面板 API 的 JSON 响应。够大而客户端收 gzip 时压缩后再发:压缩走异步那一份,在线程池里
 * 跑,十几 MB 的轨迹也不会堵住别的请求。响应头因此要等压完才发——压缩出错时还退得回原文。
 */
function sendJson(res: ServerResponse, status: number, body: unknown): void {
  // 先答的那一次算数:压缩途中再来一次,抢先发出去的就成了后来的那份。
  if (compressing.has(res)) return;
  const raw = Buffer.from(JSON.stringify(body));
  const write = (content: Buffer, encoding: { "content-encoding"?: string }): void => {
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": content.length,
      vary: "Accept-Encoding",
      ...encoding,
    });
    res.end(content);
  };
  if (raw.length < GZIP_MIN_BYTES || !acceptsGzip(res.req)) return write(raw, {});

  compressing.add(res);
  // 排空要等这一份写完:压缩把「处理完」与「发出去」拆成了两步,进程在中间退出的话客户端
  // 什么都收不到。
  const delivered = responseDrains.get(res)?.enter(`响应 ${res.req.method} ${pathname(res.req)}`);
  if (delivered !== undefined) {
    const timer = setTimeout(delivered, RESPONSE_DRAIN_MS).unref();
    res.once("close", () => {
      clearTimeout(timer);
      delivered();
    });
  }
  gzip(raw, { level: GZIP_LEVEL }, (error, compressed) => {
    compressing.delete(res);
    // 压缩期间客户端走了,或别处已经答过。这里在回调里,抛出去没有人接。
    if (res.destroyed || res.headersSent) return;
    if (error === null) return write(compressed, { "content-encoding": "gzip" });
    console.error("[panel] 响应压缩失败,按原文发:", error);
    write(raw, {});
  });
}

/**
 * 乐观并发的版本冲突。面板拿的版本号与库里当前的对不上就走这里,回的两个版本号让面板
 * 知道该重新载入哪一份。`error` 按各端点的措辞传入——文案说的是「重新打开配置」还是
 * 「重新载入后再补录」,取决于面板下一步该做什么。
 */
function versionConflict(
  res: ServerResponse,
  expectedVersion: number | null,
  actualVersion: number | null,
  error = "模型服务版本已变化，请重新打开配置",
): void {
  sendJson(res, 409, { error, expectedVersion, actualVersion });
}

/**
 * 写没成之后的版本冲突。写不进去只有一个原因:期间有人把这家服务的版本推进了,此时读一次
 * 当前版本号一并回给面板。八条写路径(三条提交、模型状态、刷新、两处补录、删除与改名)
 * 都在这里读那一次,措辞各自传入。
 */
async function staleVersionConflict(
  res: ServerResponse,
  deps: WebhookServerDeps,
  provider: string,
  expectedVersion: number | null,
  error?: string,
): Promise<void> {
  const actualVersion = (await deps.store.getModelService(provider))?.version ?? null;
  return versionConflict(res, expectedVersion, actualVersion, error);
}

/** Cookie 头里 `name` 的值。只认第一个匹配,面板只发这一个 cookie。 */
function cookieValue(header: string | undefined, name: string): string | undefined {
  if (header === undefined) return undefined;
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return undefined;
}

/**
 * 会话 cookie 的 Set-Cookie 头。登录与登出共用一个拼装点:清除用的属性必须与写入时
 * 逐字一致,Path 差一个字浏览器就不删,旧 cookie 会留在浏览器里。
 */
function sessionCookieHeader(value: string, maxAgeSeconds: number): string {
  return (
    `${SESSION_COOKIE}=${value}; HttpOnly; Secure; SameSite=Strict; ` +
    `Path=/; Max-Age=${maxAgeSeconds}`
  );
}

// `access` 在 `PanelRoute` 上必填:新增端点时必须同时声明门禁。复合要求写明 anyOf/allOf。
// 角色存储的权限先统一展开为有效权限，路由声明只表达端点自身要求。
export type PanelAccess =
  | PanelPermission
  | "public"
  | "authenticated-only"
  | "system-admin-only"
  | { anyOf: readonly PanelPermission[] }
  | { allOf: readonly PanelPermission[] };
type PanelRouteContext = {
  req: IncomingMessage;
  res: ServerResponse;
  deps: WebhookServerDeps;
  auth: PanelAuth;
  hookManager: GiteaHookManager | undefined;
  bootstrapSecret: () => string | undefined;
  clearBootstrap: () => void;
  caller?: { username: string; isSystemAdmin: boolean; permissions: readonly PanelPermission[] };
  /** 账号可见的仓库。鉴权之后解析一次,读写接口共用,见 `repoAssignment`。 */
  assignment?: RepoAssignment;
};
type PanelRouteHandler = (
  context: PanelRouteContext,
  match: RegExpMatchArray | undefined,
) => void | Promise<void>;
type PanelRoute = {
  method: "GET" | "POST" | "PUT" | "DELETE";
  pattern: string | RegExp;
  access: PanelAccess;
  allowedWhilePasswordExpired?: true;
  /**
   * 这个端点的目标仓库从哪里认。声明了就在鉴权之后统一判仓库分配,分配外一律 404。
   * 目标从请求体里来的端点(重跑、发起范围审查)在 handler 里自己判:过滤层读不了
   * 请求体,读了 handler 就没得读。列表类端点也不声明,它们按分配收窄而不是拒绝。
   */
  assignment?: PanelAssignmentTarget;
  handler: PanelRouteHandler;
};

/**
 * 账号可见的仓库(CONTEXT.md 仓库分配)。系统管理员不受限:`refs` 是 undefined,
 * 两个判定一律放行。
 */
type RepoAssignment = {
  /** 分配内的 owner/repo 对,列表接口据此收窄;不受限时 undefined。 */
  refs: readonly RepoRef[] | undefined;
  allowsId(repoId: number): boolean;
  allows(owner: string, repo: string): boolean;
};

/** 端点的目标仓库怎么认:路径里第 `group` 个捕获组是哪种标识,或者从查询串上认。 */
type PanelAssignmentTarget =
  | { by: "repo" | "run" | "range-review" | "finding" | "product"; group: number }
  | { by: "query" };

const ASSIGNMENT_UNRESTRICTED: RepoAssignment = {
  refs: undefined,
  allowsId: () => true,
  allows: () => true,
};

/**
 * 这个账号可见的仓库。`repoIds` 为 null 即系统管理员,不受限。
 *
 * 分配挂在 repo id 上,而评审记录只记 owner/repo:注册表是两者之间唯一的对照表,
 * 因此这里一次把两种形式都取好。仓库移除后它的历史评审记录不再可见——注册表里
 * 没有行,分配也随之级联删掉了。
 */
async function repoAssignment(deps: WebhookServerDeps, repoIds: readonly number[] | null): Promise<RepoAssignment> {
  if (repoIds === null) return ASSIGNMENT_UNRESTRICTED;
  const ids = new Set(repoIds);
  // 按 id 逐行取,不走 `listRepos`:那一份带着每个仓库的累计量,而这里只要名字。
  const refs: RepoRef[] = [];
  for (const repoId of repoIds) {
    const row = await deps.store.getRepo(repoId);
    if (row !== undefined) refs.push({ owner: row.owner, repo: row.repo });
  }
  return {
    refs,
    allowsId: (repoId) => ids.has(repoId),
    allows: (owner, repo) => refs.some((ref) => ref.owner === owner && ref.repo === repo),
  };
}

/** 库里那一行的仓库在不在分配内。查不到就放行,那一档由 handler 回它自己的 404。 */
async function rowAllowed(
  deps: WebhookServerDeps,
  assignment: RepoAssignment,
  read: (store: Store) => Promise<{ owner: string; repo: string } | undefined>,
): Promise<boolean> {
  const row = await read(deps.store);
  return row === undefined || assignment.allows(row.owner, row.repo);
}

/**
 * 产品不存在,与产品里一个仓库都不在调用方分配内:两档同形回这一句 404(CONTEXT.md
 * 产品)。过滤层与 handler 共用它,措辞不会漂。
 */
const NO_SUCH_PRODUCT = "没有这个产品";

/**
 * 每种目标形式怎么认它的仓库、认不到时说哪一句。两件事写在同一条上:分开写就会有
 * 端点的 404 措辞与 handler 自己那句对不上,而分配外与不存在必须同形。
 */
const ASSIGNMENT_TARGETS: {
  [Kind in PanelAssignmentTarget["by"]]: {
    allows(
      deps: WebhookServerDeps,
      assignment: RepoAssignment,
      id: number,
      req: IncomingMessage,
    ): boolean | Promise<boolean>;
    missText(id: number): string;
  };
} = {
  repo: {
    allows: (_deps, assignment, id) => assignment.allowsId(id),
    missText: (id) => `没有 repo id 为 ${id} 的注册仓库`,
  },
  run: {
    allows: async (deps, assignment, id) => await rowAllowed(deps, assignment, async (store) => await store.getRunRange(id)),
    missText: () => "没有这一轮 Review Run",
  },
  "range-review": {
    allows: async (deps, assignment, id) =>
      await rowAllowed(deps, assignment, async (store) => await store.getRangeReview(id)),
    missText: () => "没有这个范围审查",
  },
  finding: {
    allows: async (deps, assignment, id) => await rowAllowed(deps, assignment, async (store) => await store.getFinding(id)),
    missText: () => "没有这条 Finding",
  },
  // 产品的可见性:对产品内至少一个仓库有仓库分配即可读(CONTEXT.md 产品,与 ADR 0018
  // 同律)。一个仓库都没分到的人因此读不到任何产品;产品本身不存在时照旧放行,那一档
  // 由 handler 回它自己的 404。
  product: {
    allows: async (deps, assignment, id) => {
      const product = await deps.store.getProduct(id);
      return (
        product === undefined ||
        product.repos.some((row) => assignment.allows(row.owner, row.repo))
      );
    },
    missText: () => NO_SUCH_PRODUCT,
  },
  query: {
    // 查询串上的两种目标形式:成对的 owner + repo,或者一个范围审查标识。
    allows: (deps, assignment, _id, req) => {
      const query = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
      const owner = query.get("owner");
      const repo = query.get("repo");
      if (owner !== null && repo !== null && !assignment.allows(owner, repo)) return false;
      const rangeReviewRaw = query.get("rangeReviewId");
      if (rangeReviewRaw === null) return true;
      const rangeReviewId = Number(rangeReviewRaw);
      return rowAllowed(deps, assignment, async (store) => await store.getRangeReview(rangeReviewId));
    },
    missText: () => "没有这个仓库",
  },
};

/** 路径捕获组里的目标标识。`by: "query"` 的目标不在路径上,那两个函数都不看它。 */
function targetId(target: PanelAssignmentTarget, match: RegExpMatchArray | undefined): number {
  return target.by === "query" ? Number.NaN : Number(match![target.group]);
}

/**
 * 这个请求的目标是不是在分配内。目标本身不存在时放行:那一档由 handler 回它自己的
 * 404,过滤层不替它判「不存在」。
 */
async function assignmentAllowsTarget(
  deps: WebhookServerDeps,
  assignment: RepoAssignment,
  target: PanelAssignmentTarget,
  req: IncomingMessage,
  match: RegExpMatchArray | undefined,
): Promise<boolean> {
  if (assignment.refs === undefined) return true;
  return await ASSIGNMENT_TARGETS[target.by].allows(deps, assignment, targetId(target, match), req);
}

/** 分配外的目标与不存在同形:404 的措辞跟着 handler 自己那一句。 */
function assignmentMissText(
  target: PanelAssignmentTarget,
  match: RegExpMatchArray | undefined,
): string {
  return ASSIGNMENT_TARGETS[target.by].missText(targetId(target, match));
}

function panelPermissionGranted(
  access: PanelAccess,
  permissions: readonly PanelPermission[],
): boolean {
  if (typeof access === "string") {
    return isPanelPermission(access) && permissions.includes(access);
  }
  if ("anyOf" in access) {
    return access.anyOf.some((permission) => permissions.includes(permission));
  }
  return access.allOf.every((permission) => permissions.includes(permission));
}
/** 自定义模型服务名与删除路由共用的字符和长度边界。 */
const CUSTOM_PROVIDER_NAME = CUSTOM_PROVIDER_NAME_PATTERN;

async function listRepos(res: ServerResponse, deps: WebhookServerDeps, assignment: RepoAssignment): Promise<void> {
  const repos = await deps.store.listRepos();
  const global = (await deps.store.getGlobalSettings()).minReportSeverity ?? DEFAULT_MIN_REPORT_SEVERITY;
  const rows = repos.filter((row) => assignment.allowsId(row.repoId));
  return sendJson(
    res,
    200,
    rows.map(({ reviewersJson, auxiliaryModelJson, ...row }) => ({
      ...row,
      // 覆盖以解析后的形状交给前端,编辑时原样回传 PUT。坏 JSON(直接写库的遗留)
      // 按 null 透出——一行坏数据不该把整个列表拖成 500,投递链对同一列也是这个态度。
      reviewers: reviewersJson === null ? null : safeParse(reviewersJson),
      // 辅助模型覆盖(issue #303)同形:null 即跟随全局。
      auxiliaryModel: auxiliaryModelJson === null ? null : safeParse(auxiliaryModelJson),
      // 全局那一档跟着每一行一起给(issue #273):配置弹窗要显示「跟随全局」跟的是什么,
      // 而看得到仓库的人不一定读得到审查策略,让它自己再请求一次会撞权限。
      globalMinReportSeverity: global,
    })),
  );
}
const PANEL_USERNAME = /^[a-z0-9._-]{1,32}$/;
const bootstrapFailures = new Map<string, { count: number; nextAttemptAt: number }>();

function secretMatches(expected: string, provided: string): boolean {
  const a = createHash("sha256").update(expected).digest();
  const b = createHash("sha256").update(provided).digest();
  return timingSafeEqual(a, b);
}

async function handleLogin(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  auth: PanelAuth,
): Promise<void> {
  const payload = await readJson<{ username?: unknown; password?: unknown } | null>(req, res);
  if (payload === undefined) return;
  if (
    payload === null ||
    typeof payload.username !== "string" ||
    typeof payload.password !== "string"
  ) {
    return sendJson(res, 400, { error: 'body 要是 {"username":"...","password":"..."} 形状的 JSON' });
  }
  const username = payload.username;
  const password = payload.password;
  const user = await deps.store.getPanelUser(username);
  const outcome = await auth(
    user === undefined ? { username } : { username: user.username, passwordHash: user.passwordHash },
    password,
    req.socket.remoteAddress ?? "",
  );
  if (!outcome.ok) {
    if (outcome.status === 429) res.setHeader("retry-after", String(outcome.retryAfter));
    return sendJson(res, outcome.status, {
      error: outcome.status === 429 ? `太快了,${outcome.retryAfter} 秒后再试` : "用户名或密码不对",
    });
  }
  const raw = randomBytes(32).toString("hex");
  const now = deps.now ?? Date.now;
  const createdAt = new Date(now()).toISOString();
  await deps.store.createPanelSession({
    sessionHash: sessionHash(raw),
    username,
    createdAt,
    expiresAt: new Date(now() + SESSION_TTL_MS).toISOString(),
  });
  res.writeHead(204, {
    "set-cookie": sessionCookieHeader(raw, Math.floor(SESSION_TTL_MS / 1000)),
  });
  res.end();
}

async function handleBootstrapRegister(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  bootstrapSecret: () => string | undefined,
  clearBootstrap: () => void,
): Promise<void> {
  if (await deps.store.countPanelUsers() !== 0) {
    return sendJson(res, 409, { error: "实例已初始化,找管理员建号" });
  }
  const ip = req.socket.remoteAddress ?? "";
  const nowMs = (deps.now ?? Date.now)();
  const failure = bootstrapFailures.get(ip);
  if (failure !== undefined && failure.nextAttemptAt > nowMs) {
    const retryAfter = Math.max(1, Math.ceil((failure.nextAttemptAt - nowMs) / 1_000));
    res.setHeader("retry-after", String(retryAfter));
    return sendJson(res, 429, { error: `太快了,${retryAfter} 秒后再试` });
  }
  const payload = await readJson<{
    bootstrap?: unknown;
    username?: unknown;
    password?: unknown;
  } | null>(req, res);
  if (payload === undefined) return;
  if (
    payload === null ||
    typeof payload.bootstrap !== "string" ||
    typeof payload.username !== "string" ||
    typeof payload.password !== "string" ||
    !PANEL_USERNAME.test(payload.username)
  ) {
    return sendJson(res, 400, { error: "body 要带 bootstrap、合法 username 与 password" });
  }
  const username = payload.username;
  const password = payload.password;
  const expected = bootstrapSecret();
  if (expected === undefined || !secretMatches(expected, payload.bootstrap)) {
    const count = (failure?.count ?? 0) + 1;
    const nextAttemptAt =
      count <= 3 ? 0 : nowMs + Math.min(1_000 * 2 ** (count - 4), 30_000);
    bootstrapFailures.set(ip, { count, nextAttemptAt });
    if (nextAttemptAt > 0) console.warn(`登录节流:账号 bootstrap,来源 ${ip},已失败 ${count} 次`);
    return sendJson(res, 401, { error: "bootstrap 口令不对" });
  }
  bootstrapFailures.delete(ip);
  const now = new Date((deps.now ?? Date.now)()).toISOString();
  const passwordHash = await hashPassword(password);
  const created = await deps.store.registerFirstPanelUser({
    username,
    displayName: null,
    passwordHash,
    mustChangePassword: false,
    createdAt: now,
    isSystemAdmin: true,
    roleId: null,
  });
  if (!created) return sendJson(res, 409, { error: "实例已初始化,找管理员建号" });
  clearBootstrap();
  return sendJson(res, 201, { username, isSystemAdmin: true });
}

async function panelSession(req: IncomingMessage, deps: WebhookServerDeps) {
  const raw = cookieValue(req.headers.cookie, SESSION_COOKIE);
  if (raw === undefined) return undefined;
  const hash = sessionHash(raw);
  const session = await deps.store.getPanelSession(hash);
  if (session === undefined) return undefined;
  const now = (deps.now ?? Date.now)();
  const expiry = Date.parse(session.expiresAt);
  if (expiry <= now) {
    await deps.store.removePanelSession(hash);
    return undefined;
  }
  let renewed = false;
  if (expiry - now < SESSION_TTL_MS / 2) {
    await deps.store.renewPanelSession(hash, new Date(now + SESSION_TTL_MS).toISOString());
    renewed = true;
  }
  const storedPermissions =
    session.roleId === null
      ? []
      : ((await deps.store.listPanelRoles()).find((role) => role.id === session.roleId)?.permissions ?? []);
  const permissions = effectivePanelPermissions(storedPermissions);
  const users = await deps.store.listPanelUsers();
  const systemAdmins = users
    .filter((user) => user.isSystemAdmin)
    .map((user) => user.displayName ?? user.username);
  // 仓库分配挂在用户上;系统管理员不受限,对外就是 null。
  const repoIds = session.isSystemAdmin
    ? null
    : (users.find((user) => user.username === session.username)?.repoIds ?? []);
  return { ...session, permissions, systemAdmins, repoIds, hash, raw, renewed };
}
/**
 * 请求体里的仓库分配。缺省与 null 都表示这次不改,数组是整组覆盖(空数组即清空);
 * 形状不对回 `"invalid"`,由调用方翻成 400。
 */
function parseRepoIds(value: unknown): number[] | null | "invalid" {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.some((repoId) => !Number.isSafeInteger(repoId))) {
    return "invalid";
  }
  return value as number[];
}

/** 写用户失败之后回头看:是不是指向了一个已经不在的角色。 */
async function panelRoleMissing(deps: WebhookServerDeps, roleId: number | null): Promise<boolean> {
  return roleId !== null && !(await deps.store.listPanelRoles()).some((role) => role.id === roleId);
}

/** 同上,看的是仓库分配:里面有没有已经从注册表移除的仓库。 */
async function assignedRepoMissing(
  deps: WebhookServerDeps,
  repoIds: readonly number[] | null,
): Promise<boolean> {
  if (repoIds === null || repoIds.length === 0) return false;
  const registered = new Set((await deps.store.listRepos()).map((repo) => repo.repoId));
  return repoIds.some((repoId) => !registered.has(repoId));
}

async function handlePanelUsers(req: IncomingMessage, res: ServerResponse, deps: WebhookServerDeps) {
  if (req.method === "GET") {
    return sendJson(res, 200, {
      users: (await deps.store.listPanelUsers()).map(({ passwordHash: _passwordHash, ...user }) => user),
    });
  }
  const value = await readJson<{
    username?: unknown;
    password?: unknown;
    displayName?: unknown;
    roleId?: unknown;
    repoIds?: unknown;
  } | null>(req, res);
  if (value === undefined) return;
  if (
    value === null ||
    typeof value.username !== "string" ||
    typeof value.password !== "string" ||
    !PANEL_USERNAME.test(value.username) ||
    (value.displayName !== undefined && typeof value.displayName !== "string")
  ) return sendJson(res, 400, { error: "用户名或密码形状不对" });
  // 缺省与 null 同义:不分配角色。
  const roleId = value.roleId ?? null;
  if (roleId !== null && (typeof roleId !== "number" || !Number.isSafeInteger(roleId))) {
    return sendJson(res, 400, { error: "roleId 要是整型或 null" });
  }
  const repoIds = parseRepoIds(value.repoIds);
  if (repoIds === "invalid") return sendJson(res, 400, { error: "repoIds 要是整型数组" });
  const displayName = value.displayName === undefined ? null : value.displayName;
  const password = value.password;
  const username = value.username;
  const existsInHistory = await deps.store.hasHistoricalRunTrigger(username);
  if (existsInHistory) return sendJson(res, 409, { error: "这个用户名在评审记录里出现过,换一个" });
  const passwordHash = await hashPassword(password);
  try {
    await deps.store.createPanelUser({
      username,
      displayName,
      passwordHash,
      mustChangePassword: true,
      createdAt: new Date((deps.now ?? Date.now)()).toISOString(),
      isSystemAdmin: false,
      roleId,
    }, repoIds ?? undefined);
  } catch (error) {
    // 角色与仓库在不在由外键判,不先查再插:选好之后、提交之前可能刚被别人删掉。
    // 写不进去才回头看是哪一样没了,还是重名;整笔已经回滚,查到这个用户就是重名。
    if (await panelRoleMissing(deps, roleId)) {
      return sendJson(res, 404, { error: "角色不存在" });
    }
    if ((await deps.store.getPanelUser(username)) !== undefined) {
      return sendJson(res, 409, { error: "用户名已存在" });
    }
    if (await assignedRepoMissing(deps, repoIds)) {
      return sendJson(res, 404, { error: "仓库不存在" });
    }
    throw error;
  }
  return sendJson(res, 201, { username });
}
async function handlePanelUser(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  username: string,
) {
  if (req.method === "DELETE") {
    const prior = await deps.store.getPanelUser(username);
    if (prior === undefined) return sendJson(res, 404, { error: "用户不存在" });
    if (prior.isSystemAdmin && (await deps.store.listPanelUsers()).filter((user) => user.isSystemAdmin).length === 1) {
      return sendJson(res, 409, { error: "不能删除最后一个系统管理员" });
    }
    await deps.store.removePanelUser(username);
    return send(res, 204);
  }
  const value = await readJson<{
    displayName?: unknown;
    roleId?: unknown;
    isSystemAdmin?: unknown;
    repoIds?: unknown;
  } | null>(req, res);
  if (value === undefined) return;
  if (
    value === null ||
    (value.displayName !== null && typeof value.displayName !== "string") ||
    (value.roleId !== null && (typeof value.roleId !== "number" || !Number.isSafeInteger(value.roleId))) ||
    typeof value.isSystemAdmin !== "boolean"
  ) return sendJson(res, 400, { error: "用户更新形状不对" });
  const repoIds = parseRepoIds(value.repoIds);
  if (repoIds === "invalid") return sendJson(res, 400, { error: "repoIds 要是整型数组" });
  const displayName = value.displayName;
  const roleId = value.roleId;
  const isSystemAdmin = value.isSystemAdmin;
  let result: Awaited<ReturnType<typeof deps.store.updatePanelUser>>;
  try {
    result = await deps.store.updatePanelUser(
      username,
      { displayName, roleId, isSystemAdmin },
      repoIds ?? undefined,
    );
  } catch (error) {
    // 与建用户同一判法:外键拦下之后才看是角色还是仓库没了,别的错照旧往外抛。
    if (await panelRoleMissing(deps, roleId)) return sendJson(res, 404, { error: "角色不存在" });
    if (await assignedRepoMissing(deps, repoIds)) return sendJson(res, 404, { error: "仓库不存在" });
    throw error;
  }
  if (result === "missing") return sendJson(res, 404, { error: "用户不存在" });
  if (result === "last-system-admin") return sendJson(res, 409, { error: "不能降级最后一个系统管理员" });
  return send(res, 204);
}

async function handleResetPanelPassword(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  username: string,
) {
  const value = await readJson<{ password?: unknown } | null>(req, res);
  if (value === undefined) return;
  if (value === null || typeof value.password !== "string") return sendJson(res, 400, { error: "密码形状不对" });
  const passwordHash = await hashPassword(value.password);
  const updated = await deps.store.resetPanelPassword(username, passwordHash);
  return updated ? send(res, 204) : sendJson(res, 404, { error: "用户不存在" });
}

async function handleSelfPassword(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  caller: { username: string },
) {
  const value = await readJson<{ password?: unknown } | null>(req, res);
  if (value === undefined) return;
  if (value === null || typeof value.password !== "string") return sendJson(res, 400, { error: "密码形状不对" });
  const passwordHash = await hashPassword(value.password);
  const raw = cookieValue(req.headers.cookie, SESSION_COOKIE)!;
  const current = sessionHash(raw);
  await deps.store.updatePanelPassword(caller.username, passwordHash, false);
  await deps.store.removePanelSessions(caller.username, current);
  return send(res, 204);
}
async function handlePanelRoles(req: IncomingMessage, res: ServerResponse, deps: WebhookServerDeps) {
  if (req.method === "GET") {
    return sendJson(res, 200, { roles: await deps.store.listPanelRoles() });
  }
  const value = await readJson<{ name?: unknown; permissions?: unknown } | null>(req, res);
  if (value === undefined) return;
  if (value === null || typeof value.name !== "string" || !Array.isArray(value.permissions)) {
    return sendJson(res, 400, { error: "角色形状不对" });
  }
  const permissions = value.permissions.filter(
    (permission): permission is string => typeof permission === "string",
  );
  if (permissions.length !== value.permissions.length || !permissions.every(isPanelPermission)) {
    return sendJson(res, 400, { error: "有认不出的权限格" });
  }
  const name = value.name;
  try {
    const role = await deps.store.createPanelRole({ name, permissions, createdAt: new Date((deps.now ?? Date.now)()).toISOString() });
    return sendJson(res, 201, role);
  } catch {
    return sendJson(res, 409, { error: "角色名已存在" });
  }
}

async function handlePanelRole(req: IncomingMessage, res: ServerResponse, deps: WebhookServerDeps, id: number) {
  if (req.method === "DELETE") {
    const result = await deps.store.removePanelRole(id);
    if (result.usernames.length > 0) return sendJson(res, 409, { error: "角色仍在使用", usernames: result.usernames });
    return result.removed ? send(res, 204) : sendJson(res, 404, { error: "角色不存在" });
  }
  const value = await readJson<{ name?: unknown; permissions?: unknown } | null>(req, res);
  if (value === undefined) return;
  if (value === null || typeof value.name !== "string" || !Array.isArray(value.permissions)) return sendJson(res, 400, { error: "角色形状不对" });
  const permissions = value.permissions.filter((permission): permission is string => typeof permission === "string");
  if (permissions.length !== value.permissions.length || !permissions.every(isPanelPermission)) return sendJson(res, 400, { error: "有认不出的权限格" });
  const name = value.name;
  const role = await deps.store.updatePanelRole(id, { name, permissions });
  return role === undefined ? sendJson(res, 404, { error: "角色不存在" }) : sendJson(res, 200, role);
}

async function handleLogout(req: IncomingMessage, res: ServerResponse, deps: WebhookServerDeps): Promise<void> {
  const raw = cookieValue(req.headers.cookie, SESSION_COOKIE);
  if (raw !== undefined) {
    await deps.store.removePanelSession(sessionHash(raw));
  }
  res.writeHead(204, { "set-cookie": sessionCookieHeader("", 0) });
  res.end();
}

/** 产品名的长度上限。左栏一行装得下,也挡住「把整段需求当名字」那种输入。 */
const PRODUCT_NAME_MAX = 64;

/** 请求体里的产品名。空白不算名字,两头的空白不进库。认不出即 undefined。 */
function productName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.trim();
  return name.length === 0 || name.length > PRODUCT_NAME_MAX ? undefined : name;
}

/** 建与改名共用的两句回应:形状不对与重名。重名由 `product.name` 的 UNIQUE 判。 */
const PRODUCT_NAME_SHAPE = `产品名要是 1 到 ${PRODUCT_NAME_MAX} 个字符`;
const PRODUCT_NAME_TAKEN = "已经有同名产品";

/** 仓库职责超长(issue #341)。上限与产品名同一个数:两边都是左栏一行装得下的一句话。 */
const PRODUCT_ROLE_SHAPE = `仓库职责要是最多 ${PRODUCT_NAME_MAX} 个字符的文本`;

/**
 * 产品列表(CONTEXT.md 产品)。按仓库分配收窄而不是拒绝:产品内至少有一个仓库在分配里
 * 才出现在这一份里,一个仓库都没分到的人拿到的是空列表。系统管理员不受限。
 */
async function handleListProducts(
  res: ServerResponse,
  deps: WebhookServerDeps,
  assignment: RepoAssignment,
): Promise<void> {
  const products = await deps.store.listProducts();
  return sendJson(res, 200, {
    products: products.filter(
      (product) =>
        assignment.refs === undefined ||
        product.repos.some((row) => assignment.allows(row.owner, row.repo)),
    ),
  });
}

/**
 * 一个产品、它的仓库与它的产品知识(CONTEXT.md 产品知识,issue #343、#360)。分配外的产品
 * 已经被路由上的 `product` 目标判成 404。产品知识另成一格而不是塞进 `product`:产品列表那
 * 一份不带它,两处同构才不会让人以为列表里也有。
 *
 * 三种条目在同一个数组里,`kind` 说是哪一种,分组交给面板:术语按主题分组、关系一段、决策
 * 一张带状态的列表,都是同一份条目的不同排法。出处附注一起给——它在产品页上展开可见,只是
 * 不进任何提示(ADR 0035)。
 */
async function handleProduct(res: ServerResponse, deps: WebhookServerDeps, productId: number): Promise<void> {
  const product = await deps.store.getProduct(productId);
  const read = product === undefined
    ? undefined
    : {
        product,
        knowledge: await deps.store.listProductKnowledge(productId),
        specs: await deps.store.listProductSpecs(productId),
        tickets: await deps.store.listProductTickets(productId),
      };
  return read === undefined
    ? sendJson(res, 404, { error: NO_SUCH_PRODUCT })
    : sendJson(res, 200, {
        product: read.product,
        knowledge: read.knowledge.map((entry) => ({
          id: entry.id,
          kind: entry.kind,
          name: entry.name,
          body: entry.body,
          topic: entry.topic,
          avoided: entry.avoided,
          options: entry.options,
          consequences: entry.consequences,
          supersededBy: entry.supersededBy,
          annotations: entry.annotations,
          writtenAt: entry.writtenAt,
        })),
        // 产品 tracker(CONTEXT.md 产品 tracker,issue #361):spec 连它的票,只给列表要显示的
        // 那几格。正文另有一个端点——一页产品详情不该驮着几屏 Markdown。
        tracker: {
          specs: read.specs.map((spec) => ({
            id: spec.id,
            title: spec.title,
            state: spec.state,
            tickets: read.tickets
              .filter((ticket) => ticket.specId === spec.id)
              .map((ticket) => ({
                id: ticket.id,
                title: ticket.title,
                label: ticket.label,
                state: ticket.state,
                claimedBy: ticket.claimedBy,
                blockedBy: ticket.blockedBy,
              })),
          })),
        },
      });
}

/** 这条 spec 不在这个产品下,与根本没有这一条:两档同形回这一句 404。 */
const NO_SUCH_PRODUCT_SPEC = "没有这条 spec";

/** 一条 spec 连同它的票,都带正文。产品下没有这一条即 undefined。 */
async function readProductSpec(
  deps: WebhookServerDeps,
  productId: number,
  specId: number,
): Promise<{ spec: ProductSpecRecord; tickets: ProductTicketRecord[] } | undefined> {
  const spec = await deps.store.getProductSpec(specId);
  if (spec === undefined || spec.productId !== productId) return undefined;
  const tickets = (await deps.store.listProductTickets(productId)).filter((one) => one.specId === specId);
  return { spec, tickets };
}

/**
 * 一条 spec 的全文与它那几张票的全文(CONTEXT.md spec,issue #361)。票带评论:一张票要看的
 * 就是这些。可见性随产品,分配外的产品已经被路由上的 `product` 目标判成 404。
 */
async function handleProductSpec(
  res: ServerResponse,
  deps: WebhookServerDeps,
  productId: number,
  specId: number,
): Promise<void> {
  const read = await readProductSpec(deps, productId, specId);
  if (read === undefined) return sendJson(res, 404, { error: NO_SUCH_PRODUCT_SPEC });
  // 逐条按票的次序取:下面的 `comments[index]` 靠这个次序与票对齐。
  const comments: (readonly ProductTicketCommentRecord[])[] = [];
  for (const ticket of read.tickets) {
    comments.push(await deps.store.listProductTicketComments(ticket.id));
  }
  return sendJson(res, 200, {
    spec: {
      id: read.spec.id,
      title: read.spec.title,
      body: read.spec.body,
      state: read.spec.state,
      createdAt: read.spec.createdAt,
    },
    tickets: read.tickets.map((ticket, index) => ({
      id: ticket.id,
      title: ticket.title,
      body: ticket.body,
      label: ticket.label,
      state: ticket.state,
      claimedBy: ticket.claimedBy,
      blockedBy: ticket.blockedBy,
      createdAt: ticket.createdAt,
      comments: comments[index] ?? [],
    })),
  });
}

/**
 * 一条 spec 连它的票导出成一份 Markdown(US 27)。票按依赖顺序:拿到手上从第一张往下做。
 * 回的是 `text/markdown`,人在浏览器里另存即可。
 */
async function handleExportProductSpec(
  res: ServerResponse,
  deps: WebhookServerDeps,
  productId: number,
  specId: number,
): Promise<void> {
  const read = await readProductSpec(deps, productId, specId);
  if (read === undefined) return sendJson(res, 404, { error: NO_SUCH_PRODUCT_SPEC });
  res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
  res.end(specMarkdown(read.spec, read.tickets));
}

/** 这张票不在这个产品下,与根本没有这一张:两档同形回这一句 404。 */
const NO_SUCH_PRODUCT_TICKET = "没有这张票";

/**
 * 正文与标题只由会话经工具写(ADR 0035),人的那几个动作碰不到它们。带着这两格来的请求
 * 当场回这一句,不静默丢掉——静默丢掉会让人以为改进去了。
 */
const TRACKER_BODY_IS_SESSION_WRITTEN = "spec 与票的正文与标题只由会话写";

/** 一条评论的长度上限。一条评论是几句话,几屏的东西属于正文。 */
const TICKET_COMMENT_MAX = 4000;

/** 开或关。别的值一律打回——状态只有这两个。 */
function trackerState(value: unknown): ProductTrackerState | undefined {
  return value === "open" || value === "closed" ? value : undefined;
}

/**
 * 人的动作里带了正文或标题时的那一判。两个写端点共用:措辞不会漂。
 */
function rejectsBodyWrite(res: ServerResponse, payload: object | null): boolean {
  if (payload === null || !("body" in payload || "title" in payload)) return false;
  sendJson(res, 400, { error: TRACKER_BODY_IS_SESSION_WRITTEN });
  return true;
}

/**
 * 人开或关一条 spec(CONTEXT.md spec,issue #363)。正文不在这里:改正文没有端点。
 */
async function handleSetProductSpecState(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  productId: number,
  specId: number,
): Promise<void> {
  const payload = await readJson<{ state?: unknown } | null>(req, res);
  if (payload === undefined) return;
  if (rejectsBodyWrite(res, payload)) return;
  const state = trackerState(payload?.state);
  if (state === undefined) {
    return sendJson(res, 400, { error: 'body 要是 {"state": "open" | "closed"} 形状的 JSON' });
  }
  const at = new Date((deps.now ?? Date.now)()).toISOString();
  const row = await deps.store.getProductSpec(specId);
  if (row === undefined || row.productId !== productId) {
    return sendJson(res, 404, { error: NO_SUCH_PRODUCT_SPEC });
  }
  await deps.store.setProductSpecState(specId, state, at);
  const spec = (await deps.store.getProductSpec(specId))!;
  return sendJson(res, 200, { spec: { id: spec.id, title: spec.title, state: spec.state } });
}

/** 写端点回给面板的那一张票:与产品详情里的那几格同形。 */
function trackerTicketView(ticket: ProductTicketRecord): {
  id: number;
  title: string;
  label: ProductTicketLabel;
  state: ProductTrackerState;
  claimedBy: string | null;
  blockedBy: number[];
} {
  return {
    id: ticket.id,
    title: ticket.title,
    label: ticket.label,
    state: ticket.state,
    claimedBy: ticket.claimedBy,
    blockedBy: ticket.blockedBy,
  };
}

/**
 * 人对一张票做的动作(CONTEXT.md 认领、票,issue #363):认领与取消认领、改标签、开与关。
 * 三格在一个请求里,给了哪几格就动哪几格——面板上它们是三个控件,一次点一个。
 *
 * 认领落的是调用方自己的名字:替别人认领这件事不该有入口。别人认领着的票认不动,回 409;
 * **取消认领同律**(评审复核):只有认领人自己与系统管理员放得下那一格,不然一块共用的板子
 * 上谁都能把别人手里的活随手收走。系统管理员那一档留着,是为了收回走了的人占住的票。
 */
async function handleUpdateProductTicket(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  productId: number,
  ticketId: number,
  caller: PanelCaller,
): Promise<void> {
  const payload = await readJson<{ claimed?: unknown; label?: unknown; state?: unknown } | null>(
    req,
    res,
  );
  if (payload === undefined) return;
  if (rejectsBodyWrite(res, payload)) return;
  const wantsClaim = payload !== null && "claimed" in payload;
  if (wantsClaim && typeof payload.claimed !== "boolean") {
    return sendJson(res, 400, { error: "claimed 要是 true(认领)或 false(取消认领)" });
  }
  const wantsLabel = payload !== null && "label" in payload;
  const label = payload?.label as ProductTicketLabel;
  if (wantsLabel && !PRODUCT_TICKET_LABELS.includes(label)) {
    return sendJson(res, 400, {
      error: `标签只有这五个:${PRODUCT_TICKET_LABELS.join("、")}`,
    });
  }
  const wantsState = payload !== null && "state" in payload;
  const state = trackerState(payload?.state);
  if (wantsState && state === undefined) {
    return sendJson(res, 400, { error: 'state 要是 "open" 或 "closed"' });
  }

  const at = new Date((deps.now ?? Date.now)()).toISOString();
  const row = await deps.store.getProductTicket(ticketId);
  if (row === undefined || row.productId !== productId) return sendJson(res, 404, { error: NO_SUCH_PRODUCT_TICKET });
  const claimant = payload?.claimed === true ? caller.username : null;
  // 动手的是谁:这一格空着或正是他自己才改得动。系统管理员**取消认领**时把「他自己」换成
  // 此刻的认领人;抢认领那一档他与别人同律——替别人认领这件事谁都没有入口。
  const by =
    caller.isSystemAdmin && claimant === null
      ? (row.claimedBy ?? caller.username)
      : caller.username;
  if (wantsClaim && !await deps.store.setProductTicketClaim(ticketId, claimant, by)) {
    return sendJson(res, 409, {
      error:
        payload?.claimed === true
          ? "这张票已经有人认领了"
          : "这张票是别人认领的,只有认领人自己或系统管理员取消得了",
    });
  }
  if (wantsLabel) await deps.store.setProductTicketLabel(ticketId, label);
  if (wantsState) await deps.store.setProductTicketState(ticketId, state!, at);
  const done = (await deps.store.getProductTicket(ticketId))!;
  return sendJson(res, 200, { ticket: trackerTicketView(done) });
}

/**
 * 人在一张票上写一条评论(CONTEXT.md 票,issue #363)。作者是调用方;会话写下的那几条
 * 作者为空,读的时候两者分得开。
 */
async function handleCommentProductTicket(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  productId: number,
  ticketId: number,
  caller: string,
): Promise<void> {
  const payload = await readJson<{ text?: unknown } | null>(req, res);
  if (payload === undefined) return;
  const text = typeof payload?.text === "string" ? payload.text.trim() : "";
  if (text === "") {
    return sendJson(res, 400, { error: 'body 要是 {"text": "…"} 形状的 JSON,评论不能为空' });
  }
  if (text.length > TICKET_COMMENT_MAX) {
    return sendJson(res, 400, { error: `一条评论不能超过 ${TICKET_COMMENT_MAX} 字` });
  }
  const at = new Date((deps.now ?? Date.now)()).toISOString();
  const row = await deps.store.getProductTicket(ticketId);
  if (row === undefined || row.productId !== productId) return sendJson(res, 404, { error: NO_SUCH_PRODUCT_TICKET });
  const comment = await deps.store.addProductTicketComment({
    ticketId,
    author: caller,
    sessionId: null,
    body: text,
    at,
  });
  return sendJson(res, 201, { comment });
}

async function handleCreateProduct(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
): Promise<void> {
  const payload = await readJson<{ name?: unknown } | null>(req, res);
  if (payload === undefined) return;
  const name = productName(payload?.name);
  if (name === undefined) return sendJson(res, 400, { error: PRODUCT_NAME_SHAPE });
  try {
    const product = await deps.store.createProduct({ name, createdAt: new Date((deps.now ?? Date.now)()).toISOString() });
    return sendJson(res, 201, { product });
  } catch {
    return sendJson(res, 409, { error: PRODUCT_NAME_TAKEN });
  }
}

async function handleRenameProduct(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  productId: number,
): Promise<void> {
  const payload = await readJson<{ name?: unknown } | null>(req, res);
  if (payload === undefined) return;
  const name = productName(payload?.name);
  if (name === undefined) return sendJson(res, 400, { error: PRODUCT_NAME_SHAPE });
  try {
    const renamed = await deps.store.renameProduct(productId, name);
    return renamed ? send(res, 204) : sendJson(res, 404, { error: NO_SUCH_PRODUCT });
  } catch {
    return sendJson(res, 409, { error: PRODUCT_NAME_TAKEN });
  }
}

/**
 * 删产品。回应带级联条数:产品下的 Agent 会话连记录、产出与图片一并硬删(spec #329),
 * 面板的确认框照这个字段写。记录、产出与图片那几张表随后面的票建起来,各自跟着会话行走。
 */
async function handleDeleteProduct(
  res: ServerResponse,
  deps: WebhookServerDeps,
  productId: number,
): Promise<void> {
  // 删之前把会话 id 记下来:级联删完就查不到它们了,而图片文件要按 id 删(issue #336)。
  const sessions = await deps.store.listAgentSessions(productId, null);
  // 每个会话的常驻子进程先收掉(评审复核),理由与删会话那一处相同。
  for (const session of sessions) {
    await reclaimAgentSession(session.id);
    void deleteAgentSessionSandbox(deps.agentLoop, session);
  }
  const cascade = await deps.store.deleteProduct(productId);
  if (cascade !== undefined) {
    for (const session of sessions) removeAgentSessionImages(deps.dataDir, session.id);
  }
  return cascade === undefined
    ? sendJson(res, 404, { error: NO_SUCH_PRODUCT })
    : sendJson(res, 200, { cascade });
}

/**
 * 归入仓库。一个仓库归入第二个产品时回 409,判据是 `product_repo` 的主键。
 *
 * 请求体里的仓库职责(CONTEXT.md 仓库职责,issue #341)可有可无:**已经归属的那一次就是改
 * 职责**,不另开端点——归入与改职责在面板上是同一格的前后两下。整格覆盖:不带这一格即没有
 * 职责,只有空白同样是没有。
 */
async function handleAttachProductRepo(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  productId: number,
  repoId: number,
): Promise<void> {
  const payload = await readJson<{ role?: unknown } | null>(req, res);
  if (payload === undefined) return;
  // 与产品名同一条校验律:给了就得是字符串,不是字符串回 400 而不是悄悄当成没有。
  if (payload?.role !== undefined && typeof payload.role !== "string") {
    return sendJson(res, 400, { error: PRODUCT_ROLE_SHAPE });
  }
  const role = payload?.role?.trim() ?? "";
  if (role.length > PRODUCT_NAME_MAX) return sendJson(res, 400, { error: PRODUCT_ROLE_SHAPE });
  const at = new Date((deps.now ?? Date.now)()).toISOString();
  const result = await deps.store.attachProductRepo(productId, repoId, at, role === "" ? null : role);
  switch (result) {
    // 归入与改职责回同一句:仓库集变动不再开梳理(CONTEXT.md 产品梳理,issue #365)——梳理
    // 是一场访谈,开一场就等着一个人来答题,而归入一个仓库的那个人未必是要谈这件事的人。
    case "attached":
    case "role-updated":
      return send(res, 204);
    case "missing-product":
      return sendJson(res, 404, { error: NO_SUCH_PRODUCT });
    case "missing-repo":
      return sendJson(res, 404, { error: `没有 repo id 为 ${repoId} 的注册仓库` });
    case "other-product":
      return sendJson(res, 409, { error: "这个仓库已经归在别的产品下" });
  }
}

/**
 * 移出仓库。
 *
 * 产品知识不跟着仓库退役(issue #360):条目说的是这个产品是什么、它的仓库之间怎么协作,
 * 不按仓库集合成立,少一个仓库并不让某一条当场不成立。说的正是那个仓库的那几条由下一场
 * 梳理改写或撤回,而那一场由人开(issue #365)。
 */
async function handleDetachProductRepo(
  res: ServerResponse,
  deps: WebhookServerDeps,
  productId: number,
  repoId: number,
): Promise<void> {
  const detached = await deps.store.detachProductRepo(productId, repoId);
  if (!detached) return sendJson(res, 404, { error: "这个产品下没有这个仓库" });
  return send(res, 204);
}

/**
 * 开梳理的两句回绝(CONTEXT.md 产品梳理,issue #365)。仓库不足两个时梳理无从谈起——产品
 * 知识说的是这个产品整体是什么、它的仓库之间怎么协作;同一个产品的下一场要等上一场谈完,
 * 两场并行只会把同一批问题问两遍、把同一批条目写两遍。
 */
const PRODUCT_SURVEY_TOO_FEW_REPOS = "产品梳理要这个产品有两个以上仓库,先把第二个仓库归入它";
const PRODUCT_SURVEY_INCOMPLETE = "这个产品还有一场没谈完的产品梳理,先把它谈完";

/**
 * 产品梳理会话收到的那一条种子消息(CONTEXT.md 产品梳理,issue #365)。开场的任务交代,人
 * 接着在同一个会话里答题;英文写,与系统提示同一风格。
 *
 * 两句话两件事:先派子代理读出候选,再抛第一轮题。拆几趟、每趟读哪几个仓库由 agent 自己定
 * ——它看得到仓库清单与职责,这里替它拆只会拆错。
 */
const PRODUCT_SURVEY_SEED = [
  "Survey this product with me.",
  "",
  "Draft first: send subagents into the repositories under the session root and have them bring back candidates — the words this code already uses, how the repositories ask things of each other, the decisions somebody clearly made, and every place where what this product has written down no longer matches the code. Split the work across them as you see fit.",
  "",
  "Then put your first round of questions to me.",
].join("\n");

/**
 * 开一场产品梳理(CONTEXT.md 产品梳理,issue #365):建会话、凑开跑要的那几样、投一条种子
 * 消息。开不开的判据两条:仓库够两个、这个产品没有一场没谈完的梳理。门禁(`knowledge:write`
 * 加这个产品里的一个仓库分配)在路由上。
 *
 * 创建者是点下「梳理」的那个人(issue #365):看得到这个产品的人都读得到这一场,只有他发得
 * 了消息——访谈的另一头是一个具体的人,不是「谁路过谁答」。
 *
 * 会话先落行再凑开跑要的那几样:凑不齐就把这一行收掉——一个永远不会开跑的会话留在列表里
 * 只会让人等它,而它那一格未完成还会挡住下一场。
 *
 * `chosen` 是人在弹窗里按仓库选过的那几行(issue #353),仓库范围是产品的全部仓库——梳理
 * 读的正是这一份。没动过的行备树时读生效默认分支的最新提交。
 */
async function openProductSurvey(
  deps: WebhookServerDeps,
  productId: number,
  createdBy: string,
  chosen: readonly SessionBaselineInput[] | undefined,
): Promise<{ opened: AgentSessionRecord } | { refusal: { status: number; error: string } }> {
  const product = await deps.store.getProduct(productId);
  if (product === undefined) return { refusal: { status: 404, error: NO_SUCH_PRODUCT } };
  if (product.repos.length < 2) {
    return { refusal: { status: 409, error: PRODUCT_SURVEY_TOO_FEW_REPOS } };
  }
  if (await productSurveyIncomplete(deps.store, productId)) {
    return { refusal: { status: 409, error: PRODUCT_SURVEY_INCOMPLETE } };
  }
  // 定基点在落行之前:选错了一条会话也不该落下,面板上人看到的就是「没梳起来 + 哪个仓库」。
  let baselines: AgentSessionBaseline[] | undefined;
  if (chosen !== undefined) {
    const resolved = await resolveSessionBaselines(deps, product.repos, chosen);
    if (!resolved.ok) return { refusal: { status: resolved.status, error: resolved.error } };
    baselines = resolved.baselines;
  }
  const session = await deps.store.createAgentSession({
    productId,
    createdBy,
    purpose: "product-survey",
    createdAt: new Date((deps.now ?? Date.now)()).toISOString(),
    ...(baselines === undefined ? {} : { baselines }),
  });
  const plan = await agentSessionRunPlan(deps, session);
  if ("refusal" in plan) {
    await deps.store.deleteAgentSession(session.id);
    return { refusal: plan.refusal };
  }
  const seed = { id: randomUUID(), mode: "followUp", text: PRODUCT_SURVEY_SEED } as const;
  await deps.store.acceptAgentSessionMessage(session.id, seed.id, session.createdAt, seed);
  deliverAgentSessionMessage(
    agentSessionRuntimeDeps(deps, plan.forge),
    session,
    seed,
    plan.model,
    plan.repos,
  );
  return { opened: session };
}

/**
 * 开梳理(CONTEXT.md 产品梳理)。门禁在路由上(`knowledge:write` 加这个产品里的一个仓库
 * 分配),与写产品知识同一道;开不起来的那几句回绝原样回给人。
 *
 * 请求体里那一份按仓库基点与建会话同形、同校验(issue #353):人在弹窗里动过的行才进来,
 * 一行都没动(或整个体都不带)即每个仓库都读生效默认分支此刻的最新提交。
 */
async function handleProductSurvey(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  productId: number,
  caller: PanelCaller,
): Promise<void> {
  const payload = await readJson<{ baselines?: unknown } | null>(req, res);
  if (payload === undefined) return;
  const chosen = agentSessionBaselineInput(payload?.baselines);
  if (chosen === null) return sendJson(res, 400, { error: AGENT_SESSION_BASELINE_SHAPE });
  const opening = await openProductSurvey(deps, productId, caller.username, chosen);
  if ("refusal" in opening) {
    return sendJson(res, opening.refusal.status, { error: opening.refusal.error });
  }
  return sendJson(res, 201, { session: withRuntimeStatus(opening.opened) });
}

/** 会话不存在,与别人的会话:两档同形回这一句 404(CONTEXT.md Agent 会话)。 */
const NO_SUCH_AGENT_SESSION = "没有这个 Agent 会话";

/** 只有创建者续得了、删得了自己的会话。系统管理员读得到它,动不了它(spec #329)。 */
const NOT_AGENT_SESSION_CREATOR = "只有会话的创建者能做";

/** 会话用途必填且只认这两个值,说哪两个值比说「形状不对」有用。 */
const AGENT_SESSION_PURPOSE_SHAPE = "会话用途必填,只能是需求拆分或开放对话";

/** 发消息的请求体形状(issue #333)。两样都必填,说清哪两样比说「形状不对」有用。 */
const AGENT_SESSION_MESSAGE_SHAPE = "发消息要带 clientMessageId 与非空的 text";

/** 发消息的模式认不出来(issue #334)。缺省是排队,写错了要当场说,不能默默换一个。 */
const AGENT_SESSION_MODE_SHAPE = "发消息的 mode 只能是 followUp(排队)或 steer(插话)";

/** 会话根里一个仓库都没有,agent 读不到任何代码,开不起来。 */
const AGENT_SESSION_NO_REPOS = "这个产品下没有你有仓库分配的仓库";

/**
 * 当前辅助模型看不了图(spec #329 的 US 23,issue #336)。上传接口据它回绝,面板据读会话回的
 * `imageInput` 置灰按钮——说得出下一步去改什么,比只说「不支持」有用。
 */
const AGENT_SESSION_NO_IMAGE_INPUT = "当前辅助模型不支持图片,换一个支持图片的辅助模型";

/** 上传的不是收得下的图片类型。 */
const AGENT_SESSION_IMAGE_TYPE = "图片只收 image/png、image/jpeg、image/webp 与 image/gif";

/** 这张图缩不到模型收得下的尺寸内。 */
const AGENT_SESSION_IMAGE_UNREADABLE = "这张图处理不了:解不开,或者怎么缩都超过 4.5MB";

/** 发消息带的图片不对:张数超限,或者某个 id 不是这个会话上传过的。 */
const AGENT_SESSION_IMAGES_SHAPE =
  `images 是这个会话上传过的图片 id,最多 ${MAX_AGENT_SESSION_IMAGES} 张`;

/**
 * 一次图片上传的体积上限(issue #336)。比缩放阈值宽得多:人贴的是截图与原型图,缩放要先
 * 收得下才缩得动。仍要有个上限——未经压缩的一张大图能把内存占满。
 */
const MAX_IMAGE_UPLOAD_BYTES = 20 * 1024 * 1024;

/** 上传的文本附件扩展名不在白名单里。 */
const AGENT_SESSION_FILE_TYPE = `文本附件只收 ${AGENT_SESSION_FILE_EXTENSIONS}`;

/**
 * 扩展名对得上,内容却不是 UTF-8 文本(issue #336 的文本那一半)。准入按扩展名走,而扩展名
 * 是文件名里写着的一句话;真能解成文字才收,解不开或含 NUL 字节的一律回绝。
 */
const AGENT_SESSION_FILE_NOT_TEXT = "这个文件不是 UTF-8 文本:解不开,或者含 NUL 字节";

/** 上传的文件名缺失或形状不对:它要进消息正文与下载的文件名。 */
const AGENT_SESSION_FILE_NAME_MISSING = "上传文本附件要在查询参数里带文件名:?name=文件名";

/** 文件处理不了(落不了盘)。 */
const AGENT_SESSION_FILE_UNREADABLE = "这个文件处理不了:落不了盘";

/** 发消息带的附件不对:个数超限,或者某个 id 不是这个会话上传过的。 */
const AGENT_SESSION_FILES_SHAPE =
  `files 是这个会话上传过的附件 id,最多 ${MAX_AGENT_SESSION_FILES} 个`;

/** 取一个不存在的附件。 */
const NO_SUCH_AGENT_SESSION_FILE = "没有这个附件";

/**
 * 这个会话此刻的辅助模型看不看得了图(issue #336)。
 *
 * 判据取**目录里的输入能力**,解析走辅助模型那一处(ADR 0029):上传门禁与面板的置灰因此
 * 是同一个结论,面板让点的那一次上传就一定收得下。会话根里没有仓库、或者辅助模型此刻跑不
 * 起来时回 false——那两种情形下这条消息本来也发不出去。
 */
async function agentSessionImageInput(
  deps: WebhookServerDeps,
  session: AgentSessionRecord,
): Promise<boolean> {
  const first = (await agentSessionRepos(deps.store, session))[0];
  if (first === undefined) return false;
  const auxiliary = await resolveAuxiliaryModelPlan(deps, first.repoId);
  return auxiliary?.plan?.runtimeModel?.input.includes("image") ?? false;
}

/**
 * 常驻子进程的名额占满了(issue #335)。满 = 上限那几个全都在跑;有空闲的那一个会被回收
 * 腾位置,人感觉不到。文案说清「是系统忙,不是你的会话坏了」(spec #329 的 US 24)。
 */
const AGENT_SESSION_NO_SLOT = "名额已满,稍后再发";

/** 服务正在排空(issue #335):这一刻起不了新的子进程,已经在跑的那些正被中止。 */
const AGENT_SESSION_DRAINING = "服务正在排空,等它起回来再发";

/**
 * 会话加上它此刻的状态(issue #333)。「在跑」是进程内的事实,库里那一列恒为空闲——存一个
 * 「在跑」下来,崩溃重启之后它就永远卡在在跑上。读接口因此一律经这一处覆盖。
 */
function withRuntimeStatus(session: AgentSessionRecord): AgentSessionRecord {
  return { ...session, status: agentSessionStatus(session.id) };
}

/**
 * 请求体里的会话用途。认不出即 undefined;建时必填、之后不变,因此只有这一处收它。
 *
 * 产品梳理不在这一份里(issue #365):那一种从产品页上的「梳理」开,它要先判仓库数与有没有
 * 一场没谈完的。
 */
function agentSessionPurpose(value: unknown): AgentSessionPurpose | undefined {
  return AGENT_SESSION_PURPOSES.filter((purpose) => purpose !== "product-survey").find(
    (purpose) => purpose === value,
  );
}

/**
 * 一个会话加上「这个调用方看不看得到它」这一判。创建者看得到自己的,系统管理员看得到
 * 所有人的,其他人与会话不存在同形——从响应上分不出「没有」与「不是我的」。
 */
async function visibleAgentSession(
  deps: WebhookServerDeps,
  sessionId: number,
  caller: PanelCaller,
): Promise<AgentSessionRecord | undefined> {
  const session = await deps.store.getAgentSession(sessionId);
  if (session === undefined) return undefined;
  if (caller.isSystemAdmin || session.createdBy === caller.username) return session;
  // 产品梳理看得到产品的人都读得到(CONTEXT.md 产品梳理):这一场谈的是整个产品是什么。
  return session.purpose === "product-survey" && await seesProduct(deps, session.productId, caller)
    ? session
    : undefined;
}

/**
 * 这个调用方看不看得到这个产品(CONTEXT.md 产品,ADR 0018):产品里至少有一个仓库在他的
 * 仓库分配里。路由上的 `product` 目标判的是同一件事,这一处给按会话 id 寻址的那几个端点用
 * ——它们的路径上没有产品。
 */
async function seesProduct(
  deps: WebhookServerDeps,
  productId: number,
  caller: PanelCaller,
): Promise<boolean> {
  if (caller.isSystemAdmin) return true;
  const user = (await deps.store.listPanelUsers()).find((row) => row.username === caller.username);
  const product = await deps.store.getProduct(productId);
  if (user === undefined || product === undefined) return false;
  const assigned = new Set(user.repoIds);
  return product.repos.some((row) => assigned.has(row.repoId));
}

/**
 * 会话 + 只有创建者这一道门禁(spec #329)。六个写动作的开头逐字相同,收在这一处。
 *
 * 回 undefined 即已经回过了:读不到回 404,读得到但不是自己建的回 403——系统管理员已经知道
 * 这一条在,再回 404 只会让人以为动作做成了。调用方拿到 undefined 直接 return。
 *
 * `options.refuse` 让上传图片那一条路换一种回法:一张图有几 MB,回绝之后要把剩下的请求体
 * 排掉,不然这一句话可能随连接一起被丢掉。
 *
 * `options.systemAdminMayActOnSurvey` 是停止与删除那两个动作的例外(评审复核):产品梳理
 * 看得到产品的人都读得到,升级前由系统开的那几场没有一个人类创建者,全档只认创建者的话
 * 它们谁都停不掉、删不掉。发消息、传图、清队列仍一律只认创建者——访谈的另一头是开这一场
 * 的那个具体的人。
 */
async function agentSessionForCreator(
  res: ServerResponse,
  deps: WebhookServerDeps,
  sessionId: number,
  caller: PanelCaller,
  options: {
    refuse?: (status: number, error: string) => void;
    systemAdminMayActOnSurvey?: boolean;
  } = {},
): Promise<AgentSessionRecord | undefined> {
  const refuse =
    options.refuse ?? ((status: number, error: string) => sendJson(res, status, { error }));
  const session = await visibleAgentSession(deps, sessionId, caller);
  if (session === undefined) {
    refuse(404, NO_SUCH_AGENT_SESSION);
    return undefined;
  }
  // 产品梳理也在这一道里(issue #365):看得到产品的人都读得到它,只有开这一场的那个人
  // 答得了题、续得了谈——访谈的另一头是一个具体的人。
  const systemAdminOnSurvey =
    options.systemAdminMayActOnSurvey === true &&
    caller.isSystemAdmin &&
    session.purpose === "product-survey";
  if (session.createdBy !== caller.username && !systemAdminOnSurvey) {
    refuse(403, NOT_AGENT_SESSION_CREATOR);
    return undefined;
  }
  return session;
}

/**
 * 产品下「我的会话」。只有创建者续得了一个会话,所以这一份只回自己建的;系统管理员读这个
 * 产品下的全部(spec #329 的审计与查费用)。产品的可见性已由路由上的 `product` 目标判过,
 * 这里只补「产品不存在」那一档。
 */
async function handleListAgentSessions(
  res: ServerResponse,
  deps: WebhookServerDeps,
  productId: number,
  caller: PanelCaller,
): Promise<void> {
  const sessions = await deps.store.getProduct(productId) === undefined
    ? undefined
    : (await deps.store
        .listAgentSessions(productId, null))
        // 产品梳理看得到产品的人都看得到(CONTEXT.md 产品梳理):谈的是整个产品是什么。
        .filter(
          (session) =>
            caller.isSystemAdmin ||
            session.createdBy === caller.username ||
            session.purpose === "product-survey",
        );
  return sessions === undefined
    ? sendJson(res, 404, { error: NO_SUCH_PRODUCT })
    : sendJson(res, 200, { sessions: sessions.map(withRuntimeStatus) });
}

/**
 * 建会话请求里那一份按仓库基点(issue #352)。`branch` 是人在选择器里浏览的那条分支或那个 Tag
 * 的名字,`kind` 说它是哪一种(issue #355)。
 */
type SessionBaselineInput = {
  owner: string;
  repo: string;
  sha: string;
  branch?: string;
  kind?: AgentSessionBaseline["kind"];
};

/** 基点列表的形状不对。说清要什么比说「形状不对」有用。 */
const AGENT_SESSION_BASELINE_SHAPE =
  "baselines 要是一串 { owner, repo, sha },branch 可选";

/**
 * 请求体里那一份按仓库基点(issue #352)。不给即每个仓库都跟随生效的默认分支;形状不对
 * 回 null,让调用方当场回绝——默默忽略会让人以为选的那个 commit 生效了。
 */
function agentSessionBaselineInput(value: unknown): SessionBaselineInput[] | null | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) return null;
  const parsed: SessionBaselineInput[] = [];
  for (const one of value) {
    if (typeof one !== "object" || one === null) return null;
    const row = one as Record<string, unknown>;
    const { owner, repo, sha, branch, kind } = row;
    if (typeof owner !== "string" || owner === "") return null;
    if (typeof repo !== "string" || repo === "") return null;
    if (typeof sha !== "string" || sha === "") return null;
    if (branch !== undefined && (typeof branch !== "string" || branch === "")) return null;
    if (kind !== undefined && kind !== "branch" && kind !== "tag") return null;
    parsed.push({
      owner,
      repo,
      sha,
      ...(branch === undefined ? {} : { branch }),
      ...(kind === undefined ? {} : { kind }),
    });
  }
  return parsed;
}

/**
 * 定下这个会话每个仓库开在哪个 commit(issue #352)。
 *
 * 人选过的那一行按它选的 sha,在这个仓库的缓存 clone 里解析得出才算——解析不出来就是选错
 * 了,当场回绝而不是建一个悄悄读别处代码的会话(spec #349 的 US 19)。没选过的仓库回落到
 * 生效的默认分支当前 head(issue #350 那唯一一处读法,ADR 0033)。
 *
 * 整份定完才建会话:任一行不成立即一条也不落,面板上人看到的就是「没建出来 + 哪个仓库」。
 */
async function resolveSessionBaselines(
  deps: WebhookServerDeps,
  repos: readonly ProductRepoRecord[],
  chosen: readonly SessionBaselineInput[],
): Promise<{ ok: true; baselines: AgentSessionBaseline[] } | { ok: false; status: number; error: string }> {
  const inProduct = new Set(repos.map((repo) => `${repo.owner}/${repo.repo}`));
  // 产品之外(或调用方没有仓库分配)的仓库先挡掉:它一个 commit 也不该被这个会话读到。
  const foreign = chosen.find((one) => !inProduct.has(`${one.owner}/${one.repo}`));
  if (foreign !== undefined) {
    return {
      ok: false,
      status: 400,
      error: `选不了 ${foreign.owner}/${foreign.repo} 的基点:它不在这个产品里`,
    };
  }
  if (repos.length === 0) return { ok: true, baselines: [] };
  const forge = deps.forges.gitea;
  if (forge === undefined) {
    return { ok: false, status: 503, error: "gitea 没有配置 Forge,定不下会话的基点" };
  }
  const baselines: AgentSessionBaseline[] = [];
  for (const repo of repos) {
    const ref = { owner: repo.owner, repo: repo.repo };
    const configured = (await deps.store.getRepo(repo.repoId))?.defaultBranch ?? null;
    let target: Awaited<ReturnType<typeof repoGitTarget>>;
    try {
      target = await repoGitTarget(forge, ref);
    } catch (error) {
      return {
        ok: false,
        status: 502,
        error: `读不到 ${repo.owner}/${repo.repo} 或取不回代码:${failureText(error)}`,
      };
    }
    const clone = { cacheDir: deps.cacheDir, ...target };
    const picked = chosen.find((one) => one.owner === repo.owner && one.repo === repo.repo);
    if (picked !== undefined) {
      const sha = await resolveRepoCommit(clone, picked.sha);
      if (sha === undefined) {
        return {
          ok: false,
          status: 400,
          error: `${repo.owner}/${repo.repo} 里没有 ${picked.sha} 这个提交`,
        };
      }
      // 分支名是人在选择器里浏览的那一条;没带就记生效的默认分支(他没换过分支)。来源种类
      // 同理:没带即分支——只给 sha 的那一行读的就是生效的默认分支。
      baselines.push({
        ...ref,
        sha,
        branch: picked.branch ?? effectiveDefaultBranch(target, configured),
        kind: picked.kind ?? "branch",
      });
      continue;
    }
    try {
      const { branch, sha } = await defaultBranchHead(clone, target, configured);
      baselines.push({ ...ref, sha, branch, kind: "branch" });
    } catch (error) {
      // 设过的那条分支在远端没了(spec #349 的 US 6):当场说是哪个仓库,别开一个读不到
      // 代码的会话。
      return { ok: false, status: 400, error: failureText(error) };
    }
  }
  return { ok: true, baselines };
}

/**
 * 建会话。用途必填且只认那两个值;创建者就是调用方,建完它只属于这个人。
 *
 * 每个仓库开在哪个 commit 在这一步就定下来并记到会话上(issue #352):人在弹窗里按仓库选过
 * 基点的行按他选的,没动过的行跟随生效的默认分支当前 head。定在建时而不是首次备树时,空闲
 * 回收后重备才停得在同一个 commit 上,会话头部显示的与 agent 实际读的因此是同一份。
 */
async function handleCreateAgentSession(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  productId: number,
  caller: PanelCaller,
): Promise<void> {
  const payload = await readJson<{ purpose?: unknown; baselines?: unknown } | null>(req, res);
  if (payload === undefined) return;
  const purpose = agentSessionPurpose(payload?.purpose);
  if (purpose === undefined) return sendJson(res, 400, { error: AGENT_SESSION_PURPOSE_SHAPE });
  const chosen = agentSessionBaselineInput(payload?.baselines);
  if (chosen === null) return sendJson(res, 400, { error: AGENT_SESSION_BASELINE_SHAPE });
  if (await deps.store.getProduct(productId) === undefined) {
    return sendJson(res, 404, { error: NO_SUCH_PRODUCT });
  }
  // agent 读得到的那一份仓库集(产品 ∩ 创建者的仓库分配):基点只在它里面选得出,备树时
  // 挂的也正是这几棵。
  const repos = await agentSessionRepos(deps.store, {
    productId,
    createdBy: caller.username,
    purpose,
  });
  const resolved = await resolveSessionBaselines(deps, repos, chosen ?? []);
  if (!resolved.ok) return sendJson(res, resolved.status, { error: resolved.error });
  const session = await deps.store.getProduct(productId) === undefined
    ? undefined
    : await deps.store.createAgentSession({
        productId,
        createdBy: caller.username,
        purpose,
        createdAt: new Date((deps.now ?? Date.now)()).toISOString(),
        baselines: resolved.baselines,
      });
  return session === undefined
    ? sendJson(res, 404, { error: NO_SUCH_PRODUCT })
    : sendJson(res, 201, { session });
}

/**
 * 排队列表回给面板的那一份(issue #334、#336):只有模式与人写的那几句。图片引用是服务端的事——
 * 路径不出这台机器;附件段是给模型看的。
 */
async function visibleQueue(
  deps: WebhookServerDeps,
  sessionId: number,
): Promise<{ mode: AgentSessionMessageMode; text: string }[]> {
  return (await agentSessionQueue(deps.store, sessionId)).map(({ mode, text }) => ({
    mode,
    text: stripFileAttachments(text),
  }));
}

/**
 * 这个会话写进产品 tracker 的 spec 与票(CONTEXT.md 产品 tracker,issue #366)。会话页右栏
 * 按它列出「本会话写的」,点一条跳产品页读全文。
 *
 * 按 `sessionId` 过产品那两份清单,不另开索引:一个产品的 spec 与票是几十行的量级,而多一条
 * 按会话查的路径就多一处要与可见性对齐的地方。正文不回——右栏只列标题。
 */
async function agentSessionWrote(
  deps: WebhookServerDeps,
  productId: number,
  sessionId: number,
): Promise<AgentSessionWrote> {
  return {
    specs: (await deps.store
      .listProductSpecs(productId))
      .filter((spec) => spec.sessionId === sessionId)
      .map((spec) => ({ id: spec.id, title: spec.title })),
    tickets: (await deps.store
      .listProductTickets(productId))
      .filter((ticket) => ticket.sessionId === sessionId)
      .map((ticket) => ({ id: ticket.id, title: ticket.title, specId: ticket.specId })),
  };
}

/**
 * 读一个会话。排队列表(issue #334)跟着它一起回:面板在跑时每两秒续查这一份,排队块因此
 * 不必另开一个端点。队列与「在跑」同律是进程内的事实,不落库。
 *
 * `imageInput` 是「当前辅助模型看不看得了图」(issue #336):面板据它置灰上传按钮。跟着读会话
 * 回而不另开端点——面板本来就在续查这一份,模型换了下一次续查就跟上。
 *
 * `wrote` 是这个会话写进产品 tracker 的那些 spec 与票(issue #366):右栏按它列,spec 或票
 * 一落地,面板下一次续查就跟上。
 *
 * `droppedFromContext` 是「重建之后前几条进不了模型上下文」(ADR 0031,issue #335):**算出来
 * 的,不存一列**——它是记录本身的性质(`parentId` 链断没断、compaction 的引用指不指得到),
 * 存一格就有「库里写着 3、记录早就补回来了」这种不一致。面板按它在会话顶部给一道横幅。
 */
async function handleAgentSession(
  res: ServerResponse,
  deps: WebhookServerDeps,
  sessionId: number,
  caller: PanelCaller,
): Promise<void> {
  const session = await visibleAgentSession(deps, sessionId, caller);
  return session === undefined
    ? sendJson(res, 404, { error: NO_SUCH_AGENT_SESSION })
    : sendJson(res, 200, {
        session: withRuntimeStatus(session),
        queue: await visibleQueue(deps, sessionId),
        imageInput: await agentSessionImageInput(deps, session),
        droppedFromContext: await agentSessionDroppedFromContext(deps.store, sessionId),
        wrote: await agentSessionWrote(deps, session.productId, sessionId),
      });
}

/** 一页会话记录有多少条(spec #329 的 US 12)。`?limit=` 不给就是这个数。 */
const AGENT_SESSION_RECORD_PAGE = 200;

/**
 * 一个会话的落库记录(ADR 0031,issue #333),按 seq 升序。面板打开时读它补历史,再拿最后
 * 那个 seq 接流——与审查轨迹的 `/trace` + `/trace/stream` 同一套路。可见性与读会话同律。
 *
 * **分页**(spec #329 的 US 12):缺省回最后一页,`?before=<seq>` 回那个 seq 之前的一页,
 * `?limit=<n>` 换页大小。`hasMore` 说这一页之前还有没有更早的条目,面板按它显隐「加载更早」。
 * 跨天的长会话打开时不必把整段历史搬一遍。
 */
async function handleAgentSessionRecords(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  sessionId: number,
  caller: PanelCaller,
): Promise<void> {
  const session = await visibleAgentSession(deps, sessionId, caller);
  if (session === undefined) return sendJson(res, 404, { error: NO_SUCH_AGENT_SESSION });
  const query = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
  const before = Number(query.get("before"));
  const limit = Number(query.get("limit"));
  const page = await deps.store.agentSessionEntryPage(
    sessionId,
    Number.isInteger(before) && before > 0 ? before : undefined,
    Number.isInteger(limit) && limit > 0 && limit <= AGENT_SESSION_RECORD_PAGE
      ? limit
      : AGENT_SESSION_RECORD_PAGE,
  );
  return sendJson(res, 200, { records: page.records, hasMore: page.hasMore });
}

/**
 * 一个会话记录的实时推送(issue #333)。复用审查轨迹那一套管道:落库的记录行带 seq 作帧
 * id,`?after=seq` 只补落库条目,心跳与反代头照旧。
 *
 * 频道由这里开:会话没有「结束」那一刻,空闲着仍然续得上,页面该一直挂着等下一条。
 */
async function handleAgentSessionStream(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  sessionId: number,
  caller: PanelCaller,
): Promise<void> {
  const session = await visibleAgentSession(deps, sessionId, caller);
  if (session === undefined) return sendJson(res, 404, { error: NO_SUCH_AGENT_SESSION });
  beginTrace(agentSessionChannel(sessionId));
  return streamTrace(req, res, deps, agentSessionChannel(sessionId), async (afterSeq) =>
    await deps.store.listAgentSessionEntries(sessionId, afterSeq),
  );
}

/**
 * 删会话。只有创建者删得了:系统管理员读得到别人的会话,删它会回 403 而不是 404——他已经
 * 知道这一条在,再回 404 只会让人以为删成功了。产品梳理与别的用途同律(issue #365):它
 * 也有一个具体的创建者;升级前由系统开的那几场没有,系统管理员因此删得掉它们(评审复核)。
 */
async function handleDeleteAgentSession(
  res: ServerResponse,
  deps: WebhookServerDeps,
  sessionId: number,
  caller: PanelCaller,
): Promise<void> {
  const allowed = await agentSessionForCreator(res, deps, sessionId, caller, {
    systemAdminMayActOnSurvey: true,
  });
  if (allowed === undefined) return;
  // 常驻子进程先收掉(评审复核):只删库里的行会留下一个挂着工作树、还在计时的子进程。
  await reclaimAgentSession(sessionId);
  void deleteAgentSessionSandbox(deps.agentLoop, allowed);
  await deps.store.deleteAgentSession(sessionId);
  // 记录、产出、图片与文本附件一并消失(spec #329 的 US 25):库里的行在上一句,文件目录在
  // 这一句——图片与附件落在同一个会话目录下,删目录即两样都清掉。
  removeAgentSessionImages(deps.dataDir, sessionId);
  return send(res, 204);
}

/** 认不出这个图片 id,或者它的文件不在了。 */
const NO_SUCH_AGENT_SESSION_IMAGE = "没有这张图片";

/**
 * 上传一张图(spec #329,issue #336)。body 就是图片本身,类型看 `content-type`:一次一张,
 * 不做 multipart——本项目不加依赖,而 multipart 的边界解析自己写一份不如让前端多发几次请求。
 *
 * 门禁与发消息同律:只有创建者传得了自己的会话。当前辅助模型看不了图时在这里回绝,
 * 面板那一侧按读会话回的 `imageInput` 已经把按钮置灰,这一道是接口自己的底。
 *
 * 超过 4.5MB 或 2000px 的按 Pi 的缩放默认缩到阈值内再落盘:存原图只会把「模型收不下」推到
 * 发消息那一刻才显形。
 */
async function handleUploadAgentSessionImage(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  sessionId: number,
  caller: PanelCaller,
): Promise<void> {
  // 回绝在读 body 之前:一张图有几 MB,没必要为了回一句话先收完它。收下之前回的响应要把
  // 剩下的请求体排掉(`req.resume()`),否则这一句话可能随连接一起被丢掉。
  const refuse = (status: number, error: string): void => {
    sendJson(res, status, { error });
    req.resume();
  };
  const session = await agentSessionForCreator(res, deps, sessionId, caller, { refuse });
  if (session === undefined) return;
  const mimeType = agentSessionImageMimeType(req.headers["content-type"]);
  if (mimeType === undefined) return refuse(415, AGENT_SESSION_IMAGE_TYPE);
  if (!(await agentSessionImageInput(deps, session))) {
    return refuse(409, AGENT_SESSION_NO_IMAGE_INPUT);
  }
  const body = await readBody(req, res, MAX_IMAGE_UPLOAD_BYTES);
  if (body === undefined) return;
  const stored = await storeAgentSessionImage(deps.dataDir, sessionId, body, mimeType);
  if (stored === undefined) return sendJson(res, 400, { error: AGENT_SESSION_IMAGE_UNREADABLE });
  await deps.store.addAgentSessionImage({
    sessionId,
    imageId: stored.imageId,
    path: stored.path,
    mimeType: stored.mimeType,
    createdAt: new Date((deps.now ?? Date.now)()).toISOString(),
  });
  // 宽高回给上传方:缩过的那一张人要看得出缩成了多少。库里不存它们——没有第二个读者。
  return sendJson(res, 201, {
    image: {
      imageId: stored.imageId,
      mimeType: stored.mimeType,
      width: stored.width,
      height: stored.height,
    },
  });
}

/**
 * 取一张图的文件(issue #336)。对话流里的缩略图与输入区的预览都走它;可见性与读会话同律
 * ——看得到这个会话的人就看得到它里面的图。文件被手动删掉时 404。
 */
async function handleAgentSessionImage(
  res: ServerResponse,
  deps: WebhookServerDeps,
  sessionId: number,
  imageId: string,
  caller: PanelCaller,
): Promise<void> {
  const session = await visibleAgentSession(deps, sessionId, caller);
  if (session === undefined) return sendJson(res, 404, { error: NO_SUCH_AGENT_SESSION });
  const image = await deps.store.getAgentSessionImage(sessionId, imageId);
  if (image === undefined) return sendJson(res, 404, { error: NO_SUCH_AGENT_SESSION_IMAGE });
  let content: Buffer;
  try {
    content = await readFile(image.path);
  } catch {
    return sendJson(res, 404, { error: NO_SUCH_AGENT_SESSION_IMAGE });
  }
  res.writeHead(200, { "content-type": image.mimeType });
  res.end(content);
}

/**
 * 上传一个文本附件(issue #336 的文本那一半)。body 就是文件本身,原文件名走查询参数
 * `?name=<文件名>`:接口不收 multipart,与图片同律;扩展名要从文件名看,而 content-type 只
 * 给得出 `text/plain` 这种大类。
 *
 * 门禁与发图完全一致:只有创建者传得了自己的会话,`agent:chat`。文本附件不受辅助模型的
 * `imageInput` 限制——那是图片自己的事。
 *
 * 两道校验:扩展名在白名单里,内容解得成 UTF-8 文本。扩展名是文件名里写着的一句话,内容
 * 才是这件事的真相。
 */
async function handleUploadAgentSessionFile(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  sessionId: number,
  caller: PanelCaller,
): Promise<void> {
  // 与发图同律:回绝要在读 body 之前,回完把剩下的请求体排掉。
  const refuse = (status: number, error: string): void => {
    sendJson(res, status, { error });
    req.resume();
  };
  const session = await agentSessionForCreator(res, deps, sessionId, caller, { refuse });
  if (session === undefined) return;
  const raw = new URL(req.url ?? "/", "http://localhost").searchParams.get("name") ?? "";
  const name = agentSessionFileName(raw);
  if (name === undefined) return refuse(400, AGENT_SESSION_FILE_NAME_MISSING);
  if (agentSessionFileExtension(name) === undefined) return refuse(415, AGENT_SESSION_FILE_TYPE);
  const body = await readBody(req, res, MAX_AGENT_SESSION_FILE_BYTES);
  if (body === undefined) return;
  const decoded = decodeAgentSessionText(body);
  if (decoded === undefined) return sendJson(res, 400, { error: AGENT_SESSION_FILE_NOT_TEXT });
  const stored = storeAgentSessionFile(deps.dataDir, sessionId, name, decoded);
  if (stored === undefined) return sendJson(res, 400, { error: AGENT_SESSION_FILE_UNREADABLE });
  await deps.store.addAgentSessionFile({
    sessionId,
    fileId: stored.fileId,
    name: stored.name,
    path: stored.path,
    bytes: stored.bytes,
    lines: stored.lines,
    createdAt: new Date((deps.now ?? Date.now)()).toISOString(),
  });
  return sendJson(res, 201, {
    file: {
      fileId: stored.fileId,
      name: stored.name,
      bytes: stored.bytes,
      lines: stored.lines,
    },
  });
}

/**
 * 取一个附件的文件。对话流里的文件卡与输入区的预览都走它;可见性与读会话同律。文件被手动
 * 删掉时 404。内容类型按扩展名给——落盘时没有记它,文本附件也就那几种。
 */
async function handleAgentSessionFile(
  res: ServerResponse,
  deps: WebhookServerDeps,
  sessionId: number,
  fileId: string,
  caller: PanelCaller,
): Promise<void> {
  const session = await visibleAgentSession(deps, sessionId, caller);
  if (session === undefined) return sendJson(res, 404, { error: NO_SUCH_AGENT_SESSION });
  const file = await deps.store.getAgentSessionFile(sessionId, fileId);
  if (file === undefined) return sendJson(res, 404, { error: NO_SUCH_AGENT_SESSION_FILE });
  let content: Buffer;
  try {
    content = await readFile(file.path);
  } catch {
    return sendJson(res, 404, { error: NO_SUCH_AGENT_SESSION_FILE });
  }
  res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
  res.end(content);
}

/**
 * 发消息带的那几个文本附件:body 里是这个会话上传过的附件 id。超过四个、不是字符串数组、
 * 认不出某个 id 都回 undefined,由调用处回 400——与图片那一条同一个口径。
 *
 * 与图片分开判:两样各自计数,一条消息可以带四张图与四个文件。
 */
async function agentSessionMessageFiles(
  deps: WebhookServerDeps,
  sessionId: number,
  value: unknown,
): Promise<readonly AgentSessionFileRef[] | undefined> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_AGENT_SESSION_FILES) return undefined;
  const refs: AgentSessionFileRef[] = [];
  for (const fileId of value) {
    if (typeof fileId !== "string") return undefined;
    const file = await deps.store.getAgentSessionFile(sessionId, fileId);
    if (file === undefined) return undefined;
    refs.push(agentSessionFileRef(file));
  }
  return refs;
}

/**
 * 发消息带的那几张图(issue #336):body 里是这个会话上传过的图片 id。超过四张、不是字符串
 * 数组、认不出某个 id 都回 undefined,由调用处回 400——「带了图却没带上」比默默少一张好。
 */
async function agentSessionMessageImages(
  deps: WebhookServerDeps,
  sessionId: number,
  value: unknown,
): Promise<readonly AgentSessionImageRef[] | undefined> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_AGENT_SESSION_IMAGES) return undefined;
  const refs: AgentSessionImageRef[] = [];
  for (const imageId of value) {
    if (typeof imageId !== "string") return undefined;
    const image = await deps.store.getAgentSessionImage(sessionId, imageId);
    if (image === undefined) return undefined;
    refs.push(agentSessionImageRef(image));
  }
  return refs;
}

/** 请求体里的发消息模式(issue #334)。缺席即排队;认不出来即 undefined,由调用处回 400。 */
function agentSessionMessageMode(value: unknown): AgentSessionMessageMode | undefined {
  if (value === undefined || value === null) return "followUp";
  return value === "followUp" || value === "steer" ? value : undefined;
}

/**
 * 这条消息是不是**还等着人答的**那一轮提问的答案(issue #406)。`answersRound` 是面板给的那条
 * 提问轮次条目的 seq:成立的判据只有两条——那一格上落的确实是一轮提问,而且它后面还没有别的
 * 用户消息(没人答过、也没被另一句话顶掉)。
 *
 * 不成立即按普通消息处理,顺序一格不变:这个标记是面板说的一句话,认不出来时该照常把消息
 * 发出去,而不是回绝。
 */
async function answersPendingQuestionRound(
  store: Store,
  sessionId: number,
  value: unknown,
): Promise<boolean> {
  if (typeof value !== "number" || !Number.isInteger(value)) return false;
  const since = await store.listAgentSessionEntries(sessionId, value - 1);
  const round = since[0];
  if (round?.seq !== value || round.type !== "custom") return false;
  if (
    (round.entry as { customType?: unknown } | null)?.customType !==
    AGENT_SESSION_QUESTION_ROUND_CUSTOM_TYPE
  ) {
    return false;
  }
  return !since.slice(1).some((record) => {
    if (record.type !== "message") return false;
    const message = (record.entry as { message?: { role?: unknown } } | null)?.message;
    return message?.role === "user";
  });
}

/**
 * 发消息(issue #333,排队与插话在 issue #334)。门禁照旧:非创建者(系统管理员也算)一律
 * 动不了别人的会话。
 *
 * 受理即回 202,结果走记录流。去重按客户端消息 id:同一个 id 重发回第一次的受理结果而不再
 * 投递一次——人点两次发送、或者网络重试,都只跑一个回合。**去重判在「在不在跑」之前**:
 * 重发的那一条正是在跑的这一条,再投一次就是多跑一个回合。
 *
 * 带 `answersRound` 的那一条是提问轮次的答案(issue #406):它指的那一轮还等着人答时,这一条
 * 排在留存的排队消息**前面**投出去——不然那几条会先把这张提问卡顶成过期,而答案随后照样送达。
 *
 * 空闲时两种模式都等同直接开跑,执行中按模式进 Pi 的插话 / 排队队列。**入队那一档不解析
 * 仓库与辅助模型**:子进程已经开着,那两样是开跑时取的值;产品的仓库在这一轮里被移走,
 * 不该让人连插一句话都做不到。
 */
async function handleAgentSessionMessage(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  sessionId: number,
  caller: PanelCaller,
): Promise<void> {
  const session = await agentSessionForCreator(res, deps, sessionId, caller);
  if (session === undefined) return;
  const payload = await readJson<{
    clientMessageId?: unknown;
    text?: unknown;
    mode?: unknown;
    images?: unknown;
    files?: unknown;
    answersRound?: unknown;
  } | null>(req, res);
  if (payload === undefined) return;
  const clientMessageId =
    typeof payload?.clientMessageId === "string" ? payload.clientMessageId.trim() : "";
  const text = typeof payload?.text === "string" ? payload.text.trim() : "";
  if (clientMessageId === "" || clientMessageId.length > 200 || text === "") {
    return sendJson(res, 400, { error: AGENT_SESSION_MESSAGE_SHAPE });
  }
  const mode = agentSessionMessageMode(payload?.mode);
  if (mode === undefined) return sendJson(res, 400, { error: AGENT_SESSION_MODE_SHAPE });
  // 图片的张数与归属在这里判(issue #336)。上传那一步已经判过辅助模型看不看得了图,这里不再
  // 判一遍:图已经在库里,而这一条消息用的是此刻的辅助模型。
  const images = await agentSessionMessageImages(deps, sessionId, payload?.images);
  if (images === undefined) return sendJson(res, 400, { error: AGENT_SESSION_IMAGES_SHAPE });
  // 文本附件另算一份(与图片各自计数),认领与张数在这里判。
  const files = await agentSessionMessageFiles(deps, sessionId, payload?.files);
  if (files === undefined) return sendJson(res, 400, { error: AGENT_SESSION_FILES_SHAPE });

  const at = () => new Date((deps.now ?? Date.now)()).toISOString();
  const accepted = (acceptedAt: string): void =>
    sendJson(res, 202, { accepted: { clientMessageId, acceptedAt } });
  const message: AgentSessionQueuedMessage = {
    id: randomUUID(),
    mode,
    text,
    ...(images.length === 0 ? {} : { images }),
    ...(files.length === 0 ? {} : { files }),
  };
  const accept = async (front = false): Promise<{ fresh: boolean; acceptedAt: string }> =>
    await deps.store.acceptAgentSessionMessage(
      sessionId,
      clientMessageId,
      at(),
      pendingMessage(message),
      front,
    );
  const seen = await deps.store.acceptedAgentSessionMessage(sessionId, clientMessageId);
  if (seen !== undefined) return accepted(seen);

  // 执行中这一档不看 `answersRound`(issue #406):提问卡推到面板与这个回合真正停下之间隔着
  // 一次 abort,人赶在那一下之前交答案就落在这里,答案按所选模式进队尾。窗口只有 abort 那几
  // 十毫秒,为它在 Pi 的队列里插队不值当;落在这一档的答案仍会送达,只是排在留存消息之后。
  if (agentSessionStatus(sessionId) === "running") {
    const queued = await accept();
    // 并发两次同 id 的提交:主键只让一次插得进去,另一次回那一次的受理结果。
    if (queued.fresh) {
      const now = (deps.now ?? Date.now)();
      await queueAgentSessionMessage(sessionId, message, now);
    }
    return accepted(queued.acceptedAt);
  }
  const plan = await agentSessionRunPlan(deps, session);
  if ("refusal" in plan) return sendJson(res, plan.refusal.status, { error: plan.refusal.error });

  const first = await answersPendingQuestionRound(deps.store, sessionId, payload?.answersRound);
  const acceptance = await accept(first);
  // 并发两次同 id 的提交:主键只让一次插得进去,另一次回那一次的受理结果。
  if (!acceptance.fresh) return accepted(acceptance.acceptedAt);
  deliverAgentSessionMessage(
    agentSessionRuntimeDeps(deps, plan.forge),
    session,
    message,
    plan.model,
    plan.repos,
    first,
  );
  return accepted(acceptance.acceptedAt);
}

/**
 * 开跑一个会话之前要凑齐的那几样(issue #333;开梳理复用它):服务没在排空、Forge 配着、
 * 会话根里有仓库、辅助模型跑得起来、常驻名额腾得出来。凑不齐即回一句回绝,发消息与开梳理
 * 因此说同一句话。
 *
 * 名额判在受理之前(issue #335):这一条没被投递,人过几分钟重发的该是同一条消息。
 */
async function agentSessionRunPlan(
  deps: WebhookServerDeps,
  session: AgentSessionRecord,
): Promise<
  | { forge: Forge; repos: readonly ProductRepoRecord[]; model: AgentSessionModel }
  | { refusal: { status: number; error: string } }
> {
  // 正在排空(issue #335):在跑的会话此刻正被中止,再起一个子进程只会被当场收掉。入队那一档
  // 不挡——它走不到这里,而一个还在跑的会话收下一条插话不占新名额。
  if (deps.drain?.draining() === true) {
    return { refusal: { status: 503, error: AGENT_SESSION_DRAINING } };
  }
  const forge = deps.forges.gitea;
  if (forge === undefined) {
    return { refusal: { status: 503, error: "gitea 没有配置 Forge,取不回代码" } };
  }
  // 会话根里挂哪几棵工作树:产品当前仓库 ∩ 创建者当前仓库分配(spec #329);产品梳理是产品的
  // 全部仓库(issue #345)。
  const repos = await agentSessionRepos(deps.store, session);
  const first = repos[0];
  if (first === undefined) return { refusal: { status: 409, error: AGENT_SESSION_NO_REPOS } };
  // 辅助模型按会话根里第一个仓库解析(ADR 0029):解析那一处是按仓库问的,而一个会话跨着
  // 几个仓库。跑不跑得起来的判据与四条发起链路同一份,面板说得动的那一次就一定收得下。
  const auxiliary = await resolveAuxiliaryModelPlan(deps, first.repoId);
  const plan = auxiliary?.plan ?? undefined;
  if (plan === undefined || plan.runtimeModel === null || plan.credential === null) {
    return { refusal: { status: 409, error: auxiliary?.reason ?? NO_AUXILIARY_MODEL } };
  }
  if (!(await agentSessionSlot(session.id))) {
    return { refusal: { status: 409, error: AGENT_SESSION_NO_SLOT } };
  }
  return {
    forge,
    repos,
    model: {
      runtimeModel: plan.runtimeModel,
      credential: plan.credential,
      ...(plan.spec.thinkingLevel === undefined
        ? {}
        : { thinkingLevel: plan.spec.thinkingLevel }),
    },
  };
}

/**
 * 整队清空排队的消息(issue #334)。Pi 不支持单条撤回,接口因此只有这一个动作。门禁与发消息
 * 同律:只有创建者动得了自己的会话。清完回当前的排队列表——空数组,让调用方不必再取一次。
 */
async function handleClearAgentSessionQueue(
  res: ServerResponse,
  deps: WebhookServerDeps,
  sessionId: number,
  caller: PanelCaller,
): Promise<void> {
  if ((await agentSessionForCreator(res, deps, sessionId, caller)) === undefined) return;
  await clearAgentSessionQueue(deps.store, sessionId);
  return sendJson(res, 200, { queue: await visibleQueue(deps, sessionId) });
}

/**
 * 停止(issue #334):中止当前这一步,排队消息保留。**空闲时是空操作**,回 200 带
 * `stopped: false` 而不是报错——人看到的「在跑」可能已经跑完了,为这一拍回个错误只是噪音。
 */
async function handleStopAgentSession(
  res: ServerResponse,
  deps: WebhookServerDeps,
  sessionId: number,
  caller: PanelCaller,
): Promise<void> {
  // 删会话同律(评审复核):系统管理员停得下升级前由系统开的那几场梳理。
  const allowed = await agentSessionForCreator(res, deps, sessionId, caller, {
    systemAdminMayActOnSurvey: true,
  });
  if (allowed === undefined) return;
  const stopped = await stopAgentSession(sessionId);
  return sendJson(res, 200, { stopped, queue: await visibleQueue(deps, sessionId) });
}

/** 在跑或排着消息的会话不更新基点(ADR 0034):子进程正在读的工作区不能换。 */
const AGENT_SESSION_BASELINE_BUSY = "会话在跑或还有排队的消息,等它空闲再更新基点";

/** 会话在跑,或者有排队的消息。更新基点的闸在拿分支 head 前后各判一次。 */
async function agentSessionBusy(deps: WebhookServerDeps, sessionId: number): Promise<boolean> {
  return (
    agentSessionStatus(sessionId) === "running" ||
    (await agentSessionQueue(deps.store, sessionId)).length > 0
  );
}

/**
 * 更新基点(CONTEXT.md 更新基点,ADR 0034,issue #356):把一个仓库的会话基点换成它记下的那条
 * 分支此刻的 head。门禁与发消息同律:能对这个会话说话的人才能让它读新代码。
 *
 * 闸按序判:会话可见且是创建者、这个仓库在会话基点里、来源是分支、会话空闲且无排队、服务没在
 * 排空。分支 head 经 `branchHead` 解析(先同步远端,分支没了抛 ADR 0033 那句),任何一步不成立
 * 基点、记录与子进程都不动。
 *
 * 取 head 要走一次远端同步,这段时间里人可能已经发出一条消息;写之前因此再判一次空闲——否则
 * 刚起来的那个子进程会被当场收掉,它按旧基点备的工作树也和会话上记的对不上。
 *
 * 更新时不碰工作树:基点换掉、落一条基点更新、回收子进程,下一条消息走空闲回收之后那条惰性
 * 重建,按记录的基点检出新 commit。
 */
async function handleUpdateAgentSessionBaseline(
  res: ServerResponse,
  deps: WebhookServerDeps,
  sessionId: number,
  rawOwner: string,
  rawRepo: string,
  caller: PanelCaller,
): Promise<void> {
  const session = await agentSessionForCreator(res, deps, sessionId, caller);
  if (session === undefined) return;
  // 路径段是前端 encode 过的(与审查阶段 id 同一读法);解不开的当作没有这个仓库。
  let owner: string;
  let repo: string;
  try {
    owner = decodeURIComponent(rawOwner);
    repo = decodeURIComponent(rawRepo);
  } catch {
    return sendJson(res, 404, { error: `这个会话没有 ${rawOwner}/${rawRepo} 的会话基点` });
  }
  const baseline = session.baselines.find((one) => one.owner === owner && one.repo === repo);
  if (baseline === undefined) {
    return sendJson(res, 404, { error: `这个会话没有 ${owner}/${repo} 的会话基点` });
  }
  if (baseline.kind === "tag") {
    return sendJson(res, 409, {
      error: `${owner}/${repo} 的会话基点来自 Tag ${baseline.branch},没有最新可更新`,
    });
  }
  if (await agentSessionBusy(deps, sessionId)) {
    return sendJson(res, 409, { error: AGENT_SESSION_BASELINE_BUSY });
  }
  if (deps.drain?.draining() === true) {
    return sendJson(res, 503, { error: AGENT_SESSION_DRAINING });
  }
  const forge = deps.forges.gitea;
  if (forge === undefined) {
    return sendJson(res, 503, { error: "gitea 没有配置 Forge,更新不了会话基点" });
  }
  const ref = { owner, repo };
  let target: Awaited<ReturnType<typeof repoGitTarget>>;
  try {
    target = await repoGitTarget(forge, ref);
  } catch (error) {
    return sendJson(res, 502, { error: `读不到 ${owner}/${repo} 或取不回代码:${failureText(error)}` });
  }
  let head: string;
  try {
    head = await branchHead({ cacheDir: deps.cacheDir, ...target }, baseline.branch);
  } catch (error) {
    return sendJson(res, 400, { error: failureText(error) });
  }
  const answer = { owner, repo, branch: baseline.branch, from: baseline.sha, to: head };
  if (head === baseline.sha) return sendJson(res, 200, { changed: false, ...answer });
  if (await agentSessionBusy(deps, sessionId)) {
    return sendJson(res, 409, { error: AGENT_SESSION_BASELINE_BUSY });
  }
  // 基点整列从库里重读再换这一行:取 head 那段时间里别的仓库的基点不该被这份旧快照盖回去。
  const current = (await deps.store.getAgentSession(sessionId))?.baselines ?? [];
  // 沙箱的名字跟着 commit 走:换掉之后就再也找不到旧的那台了。
  void deleteAgentSessionSandbox(deps.agentLoop, session);
  await deps.store.setAgentSessionBaselines(
    sessionId,
    current.map((one) =>
      one.owner === owner && one.repo === repo ? { ...one, sha: head } : one,
    ),
  );
  await recordAgentSessionBaselineUpdate({ store: deps.store, now: deps.now ?? Date.now }, sessionId, answer);
  return sendJson(res, 200, { changed: true, ...answer });
}

/** 会话运行时要的那几样,从服务依赖里取。 */
function agentSessionRuntimeDeps(
  deps: WebhookServerDeps,
  forge: Forge,
): AgentSessionRuntimeDeps {
  return {
    store: deps.store,
    cacheDir: deps.cacheDir,
    forge,
    now: deps.now ?? Date.now,
    ...(deps.agentSessionIdleReclaimMs === undefined
      ? {}
      : { idleReclaimMs: deps.agentSessionIdleReclaimMs }),
    ...(deps.agentSessionSilenceTimer === undefined
      ? {}
      : { silenceTimer: deps.agentSessionSilenceTimer }),
    ...(deps.agentLoop === undefined ? {} : { agentLoop: deps.agentLoop }),
  };
}

export const PANEL_ROUTES: readonly PanelRoute[] = [
  { method: "POST", pattern: "/session", access: "public", handler: ({ req, res, deps, auth }) => handleLogin(req, res, deps, auth) },
  { method: "POST", pattern: "/users/bootstrap", access: "public", handler: ({ req, res, deps, bootstrapSecret, clearBootstrap }) => handleBootstrapRegister(req, res, deps, bootstrapSecret, clearBootstrap) },
  {
    method: "GET",
    pattern: "/session",
    access: "authenticated-only",
    allowedWhilePasswordExpired: true,
    handler: async ({ req, res, deps }) => {
      const session = (await panelSession(req, deps))!;
      return sendJson(res, 200, {
        username: session.username,
        displayName: session.displayName,
        permissions: session.permissions,
        isSystemAdmin: session.isSystemAdmin,
        systemAdmins: session.systemAdmins,
        repoIds: session.repoIds,
        mustChangePassword: session.mustChangePassword,
        // Forge 的 web 基址。处置只发生在 Forge 的 pull request 上,面板自己做不了;
        // 不给出这个值,面板就只能报出「还有多少条没处置」,而人点不过去。
        giteaUrl: deps.gitea === undefined ? null : deps.gitea.baseUrl.replace(/\/+$/, ""),
      });
    },
  },
  { method: "GET", pattern: "/users", access: "system-admin-only", handler: ({ req, res, deps }) => handlePanelUsers(req, res, deps) },
  { method: "POST", pattern: "/users", access: "system-admin-only", handler: ({ req, res, deps }) => handlePanelUsers(req, res, deps) },
  { method: "PUT", pattern: /^\/users\/([a-z0-9._-]{1,32})$/, access: "system-admin-only", handler: ({ req, res, deps }, match) => handlePanelUser(req, res, deps, match![1]!) },
  { method: "DELETE", pattern: /^\/users\/([a-z0-9._-]{1,32})$/, access: "system-admin-only", handler: ({ req, res, deps }, match) => handlePanelUser(req, res, deps, match![1]!) },
  { method: "POST", pattern: /^\/users\/([a-z0-9._-]{1,32})\/reset-password$/, access: "system-admin-only", handler: ({ req, res, deps }, match) => handleResetPanelPassword(req, res, deps, match![1]!) },
  { method: "PUT", pattern: "/session/password", access: "authenticated-only", allowedWhilePasswordExpired: true, handler: ({ req, res, deps, caller }) => handleSelfPassword(req, res, deps, caller!) },
  { method: "GET", pattern: "/roles", access: "system-admin-only", handler: ({ req, res, deps }) => handlePanelRoles(req, res, deps) },
  { method: "POST", pattern: "/roles", access: "system-admin-only", handler: ({ req, res, deps }) => handlePanelRoles(req, res, deps) },
  { method: "PUT", pattern: /^\/roles\/(\d+)$/, access: "system-admin-only", handler: ({ req, res, deps }, match) => handlePanelRole(req, res, deps, Number(match![1])) },
  { method: "DELETE", pattern: /^\/roles\/(\d+)$/, access: "system-admin-only", handler: ({ req, res, deps }, match) => handlePanelRole(req, res, deps, Number(match![1])) },
  { method: "DELETE", pattern: "/session", access: "authenticated-only", allowedWhilePasswordExpired: true, handler: ({ req, res, deps }) => handleLogout(req, res, deps) },
  { method: "GET", pattern: "/setup-status", access: "authenticated-only", handler: async ({ res, deps }) => sendJson(res, 200, await setupStatus(deps)) },
  { method: "GET", pattern: "/settings", access: "model:read", handler: ({ res, deps }) => handleGetSettings(res, deps) },
  { method: "PUT", pattern: "/settings", access: "model:write", handler: ({ req, res, deps }) => handlePutSettings(req, res, deps) },
  { method: "GET", pattern: "/stats", access: "authenticated-only", handler: ({ req, res, deps, assignment, caller }) => handleStats(req, res, deps, assignment!, caller!) },
  { method: "GET", pattern: "/runs", access: "authenticated-only", handler: ({ req, res, deps, assignment }) => handleRuns(req, res, deps, assignment!) },
  { method: "GET", pattern: "/stages", access: "authenticated-only", handler: ({ req, res, deps, assignment }) => handleStages(req, res, deps, assignment!) },
  // 阶段标识里有斜杠(`pr:<owner>/<repo>/<number>`),在地址里编码成一段,这里整段收。
  { method: "GET", pattern: /^\/stages\/(.+)$/, access: "authenticated-only", handler: ({ res, deps, assignment }, match) => handleStageDetail(res, deps, match![1]!, assignment!) },
  { method: "GET", pattern: /^\/runs\/(\d+)$/, access: "authenticated-only", assignment: { by: "run", group: 1 }, handler: ({ res, deps }, match) => handleRun(res, deps, Number(match![1])) },
  { method: "GET", pattern: /^\/runs\/(\d+)\/diff$/, access: "authenticated-only", assignment: { by: "run", group: 1 }, handler: ({ req, res, deps }, match) => handleRunDiff(req, res, deps, Number(match![1])) },
  { method: "GET", pattern: /^\/runs\/(\d+)\/trace$/, access: "authenticated-only", assignment: { by: "run", group: 1 }, handler: ({ res, deps }, match) => handleRunTrace(res, deps, Number(match![1])) },
  { method: "GET", pattern: /^\/runs\/(\d+)\/trace\/stream$/, access: "authenticated-only", assignment: { by: "run", group: 1 }, handler: ({ req, res, deps }, match) => handleRunTraceStream(req, res, deps, Number(match![1])) },
  { method: "GET", pattern: "/stage-summary", access: "authenticated-only", assignment: { by: "query" }, handler: ({ req, res, deps }) => handleStageSummary(req, res, deps) },
  { method: "POST", pattern: "/rerun", access: "review:rerun", handler: ({ req, res, deps, caller, assignment }) => handleRerun(req, res, deps, caller!.username, assignment!) },
  { method: "POST", pattern: /^\/runs\/(\d+)\/republish$/, access: "review:rerun", assignment: { by: "run", group: 1 }, handler: ({ res, deps }, match) => handleRepublish(res, deps, Number(match![1])) },
  { method: "POST", pattern: /^\/findings\/(\d+)\/resolve$/, access: "finding:dispose", assignment: { by: "finding", group: 1 }, handler: ({ req, res, deps, caller }, match) => handleDispose(req, res, deps, Number(match![1]), "resolved", caller!.username) },
  { method: "POST", pattern: /^\/findings\/(\d+)\/unresolve$/, access: "finding:dispose", assignment: { by: "finding", group: 1 }, handler: ({ req, res, deps, caller }, match) => handleDispose(req, res, deps, Number(match![1]), "unresolved", caller!.username) },
  { method: "PUT", pattern: /^\/findings\/(\d+)\/assignee$/, access: "finding:assign", assignment: { by: "finding", group: 1 }, handler: ({ req, res, deps, caller }, match) => handleAssignFinding(req, res, deps, Number(match![1]), caller!.username) },
  // 阶段标识里有斜杠,在地址里编码成一段;可见范围与阶段详情一致,在处理里按分配判。
  { method: "POST", pattern: /^\/stages\/(.+)\/findings\/dispose-below-threshold$/, access: "finding:dispose-batch", handler: ({ req, res, deps, caller, assignment }, match) => handleDisposeBelowThreshold(req, res, deps, match![1]!, caller!.username, assignment!) },
  // 组级处置沿用批量处置那一格(ADR 0030,issue #309):权限模型不为它多一格。
  { method: "POST", pattern: /^\/stages\/(.+)\/root-cause-groups\/(\d+)\/dispose$/, access: "finding:dispose-batch", handler: ({ req, res, deps, caller, assignment }, match) => handleDisposeRootCauseGroup(req, res, deps, match![1]!, Number(match![2]), caller!.username, assignment!) },
  { method: "POST", pattern: "/range-reviews", access: "review:create", handler: ({ req, res, deps, caller, assignment }) => handleCreateRangeReview(req, res, deps, caller!.username, assignment!) },
  { method: "GET", pattern: "/range-reviews/prefill", access: "review:create", assignment: { by: "query" }, handler: ({ req, res, deps }) => handleRangeReviewPrefill(req, res, deps) },
  { method: "POST", pattern: /^\/range-reviews\/(\d+)\/advance$/, access: "review:advance", assignment: { by: "range-review", group: 1 }, handler: ({ req, res, deps, caller }, match) => handleAdvanceRangeReview(req, res, deps, Number(match![1]), caller!.username) },
  { method: "POST", pattern: /^\/range-reviews\/(\d+)\/complete$/, access: "review:complete", assignment: { by: "range-review", group: 1 }, handler: ({ res, deps, caller }, match) => handleCompleteRangeReview(res, deps, Number(match![1]), caller!.username) },
  // 每日增量的开关与人工推进同一格(issue #313):定时推进与人工推进的权限一致。
  { method: "PUT", pattern: /^\/range-reviews\/(\d+)\/daily-increment$/, access: "review:advance", assignment: { by: "range-review", group: 1 }, handler: ({ req, res, deps }, match) => handleSetDailyIncrement(req, res, deps, Number(match![1])) },
  // 发起范围审查与发起基点探索都从这里选 commit(issue #205),两格任一即可读。分支列表另给
  // `repo:write`(issue #350):设这个仓库默认分支的人要在配置弹窗里选得出一条真分支。三个
  // 接口都另给 `agent:chat`(issue #352):建会话的人要在弹窗里按仓库选基点,而建会话就是
  // 这一格——多认一格不是多一道权限,读的仍只有他有分配的仓库。
  { method: "GET", pattern: "/repo-branches", access: { anyOf: ["review:create", "knowledge:write", "repo:write", "agent:chat"] }, assignment: { by: "query" }, handler: ({ req, res, deps }) => handleRepoBranches(req, res, deps) },
  { method: "GET", pattern: "/repo-commits", access: { anyOf: ["review:create", "knowledge:write", "agent:chat"] }, assignment: { by: "query" }, handler: ({ req, res, deps }) => handleRepoCommits(req, res, deps) },
  { method: "GET", pattern: "/repo-tags", access: { anyOf: ["review:create", "knowledge:write", "agent:chat"] }, assignment: { by: "query" }, handler: ({ req, res, deps }) => handleRepoTags(req, res, deps) },
  { method: "GET", pattern: "/repos/search", access: "repo:write", handler: ({ req, res, deps, hookManager }) => handleRepoSearch(req, res, deps, hookManager) },
  { method: "GET", pattern: "/repos", access: "authenticated-only", handler: ({ res, deps, assignment }) => listRepos(res, deps, assignment!) },
  { method: "POST", pattern: "/repos", access: "repo:write", handler: ({ req, res, deps, hookManager, caller }) => handleRegister(req, res, deps, hookManager, caller!) },
  { method: "DELETE", pattern: /^\/repos\/(\d+)$/, access: "repo:write", assignment: { by: "repo", group: 1 }, handler: ({ res, deps, hookManager }, match) => handleRemove(res, deps, hookManager, Number(match![1])) },
  { method: "POST", pattern: /^\/repos\/(\d+)\/worktree$/, access: "repo:write", assignment: { by: "repo", group: 1 }, handler: ({ res, deps }, match) => handlePrepareWorktree(res, deps, Number(match![1])) },
  { method: "PUT", pattern: /^\/repos\/(\d+)\/settings$/, access: "repo:write", assignment: { by: "repo", group: 1 }, handler: ({ req, res, deps }, match) => handleSetRepoSettings(req, res, deps, Number(match![1])) },
  { method: "POST", pattern: /^\/repos\/(\d+)\/rotate$/, access: "repo:write", assignment: { by: "repo", group: 1 }, handler: ({ res, deps, hookManager }, match) => handleRotate(res, deps, hookManager, Number(match![1])) },
  { method: "GET", pattern: /^\/repos\/(\d+)\/hooks$/, access: "authenticated-only", assignment: { by: "repo", group: 1 }, handler: ({ res, deps, hookManager }, match) => handleHookCheck(res, deps, hookManager, Number(match![1])) },
  // 知识集读侧不挂权限格(ADR 0019):登录加仓库分配即可读,分配外由过滤层判 404。
  { method: "GET", pattern: /^\/repos\/(\d+)\/rules$/, access: "authenticated-only", assignment: { by: "repo", group: 1 }, handler: ({ res, deps }, match) => handleRuleSet(res, deps, Number(match![1])) },
  // 生效辅助模型的只读投影(issue #303)与知识集读侧同一格:看得到这个仓库知识任务的
  // 人就该看得到它将用哪一处模型。
  { method: "GET", pattern: /^\/repos\/(\d+)\/auxiliary-model$/, access: "authenticated-only", assignment: { by: "repo", group: 1 }, handler: ({ res, deps }, match) => handleAuxiliaryModel(res, deps, Number(match![1])) },
  // 知识轨迹(issue #214)与知识集读侧同一格:能看这个仓库的知识集就能看它是怎么来的。
  { method: "GET", pattern: /^\/repos\/(\d+)\/rule-traces\/(\d+)$/, access: "authenticated-only", assignment: { by: "repo", group: 1 }, handler: ({ res, deps }, match) => handleRuleTrace(res, deps, Number(match![1]), Number(match![2])) },
  { method: "GET", pattern: /^\/repos\/(\d+)\/rule-traces\/(\d+)\/stream$/, access: "authenticated-only", assignment: { by: "repo", group: 1 }, handler: ({ req, res, deps }, match) => handleRuleTraceStream(req, res, deps, Number(match![1]), Number(match![2])) },
  // 直接废止一条条目(issue #203)由 `knowledge:write` 这一格拦下,读侧不受它影响。
  // 手写条目那两条端点已经撤掉(issue #299,ADR 0028):写内容一律经修订意图。
  { method: "DELETE", pattern: /^\/repos\/(\d+)\/rules\/(\d+)$/, access: "knowledge:write", assignment: { by: "repo", group: 1 }, handler: ({ res, deps }, match) => handleRetireRule(res, deps, Number(match![1]), Number(match![2])) },
  // 基点探索的发起(issue #205)。与知识确认同一格:两者都是「谁定这个仓库的标准」。
  { method: "POST", pattern: /^\/repos\/(\d+)\/rule-exploration$/, access: "knowledge:write", assignment: { by: "repo", group: 1 }, handler: ({ req, res, deps }, match) => handleStartRuleExploration(req, res, deps, Number(match![1])) },
  // 知识整理的发起(issue #284)。与基点探索同一格:两者都改这个仓库要人裁决的那一份。
  { method: "POST", pattern: /^\/repos\/(\d+)\/rule-consolidation$/, access: "knowledge:write", assignment: { by: "repo", group: 1 }, handler: ({ req, res, deps }, match) => handleStartRuleConsolidation(req, res, deps, Number(match![1])) },
  // 提交与删除修订意图(ADR 0028,issue #294)。与裁决同一格:意图是「谁定这个仓库的
  // 标准」的入口,只是由 agent 代笔。
  { method: "POST", pattern: /^\/repos\/(\d+)\/revision-intents$/, access: "knowledge:write", assignment: { by: "repo", group: 1 }, handler: ({ req, res, deps, caller }, match) => handleSubmitRevisionIntent(req, res, deps, Number(match![1]), caller!.username) },
  { method: "DELETE", pattern: /^\/repos\/(\d+)\/revision-intents\/(\d+)$/, access: "knowledge:write", assignment: { by: "repo", group: 1 }, handler: ({ res, deps }, match) => handleDeleteRevisionIntent(res, deps, Number(match![1]), Number(match![2])) },
  { method: "POST", pattern: /^\/repos\/(\d+)\/revision-intents\/(\d+)\/retry$/, access: "knowledge:write", assignment: { by: "repo", group: 1 }, handler: ({ res, deps }, match) => handleRetryRevisionIntent(res, deps, Number(match![1]), Number(match![2])) },
  // 草案的手填新增与逐条修改已经撤掉(issue #299):草案由探索产出、由修订意图改写,
  // 人只勾选、确认与删除。
  { method: "POST", pattern: /^\/repos\/(\d+)\/rule-draft\/confirm$/, access: "knowledge:write", assignment: { by: "repo", group: 1 }, handler: ({ req, res, deps }, match) => handleConfirmRuleDraft(req, res, deps, Number(match![1])) },
  { method: "DELETE", pattern: /^\/repos\/(\d+)\/rule-draft\/(\d+)$/, access: "knowledge:write", assignment: { by: "repo", group: 1 }, handler: ({ res, deps }, match) => handleDeleteDraftItem(res, deps, Number(match![1]), Number(match![2])) },
  // 裁决(issue #207)与知识确认同一格:两者都是「谁定这个仓库的标准」。
  { method: "POST", pattern: /^\/repos\/(\d+)\/rule-proposals\/(\d+)\/accept$/, access: "knowledge:write", assignment: { by: "repo", group: 1 }, handler: ({ res, deps }, match) => handleAcceptRuleProposal(res, deps, Number(match![1]), Number(match![2])) },
  { method: "POST", pattern: /^\/repos\/(\d+)\/rule-proposals\/(\d+)\/reject$/, access: "knowledge:write", assignment: { by: "repo", group: 1 }, handler: ({ res, deps }, match) => handleRejectRuleProposal(res, deps, Number(match![1]), Number(match![2])) },
  // 批量裁决(issue #223)。与逐条那两条并列而不是取代它们:一次采纳一组只推进一个
  // 知识集版本,而逐条采纳一次推一版。
  { method: "POST", pattern: /^\/repos\/(\d+)\/rule-proposals\/accept$/, access: "knowledge:write", assignment: { by: "repo", group: 1 }, handler: ({ req, res, deps }, match) => handleDecideRuleProposals(req, res, deps, Number(match![1]), true) },
  { method: "POST", pattern: /^\/repos\/(\d+)\/rule-proposals\/reject$/, access: "knowledge:write", assignment: { by: "repo", group: 1 }, handler: ({ req, res, deps }, match) => handleDecideRuleProposals(req, res, deps, Number(match![1]), false) },
  // 产品(CONTEXT.md 产品,issue #331)。读按仓库分配:列表收窄,单个产品由 `product`
  // 目标判分配外的 404。建、改名、归属与删都只按 `repo:write`——产品是注册表上的一层
  // 结构,管它的人就是管仓库注册的人;归入与移出的那个仓库仍按分配判(`repo:2`)。
  { method: "GET", pattern: "/products", access: "authenticated-only", handler: ({ res, deps, assignment }) => handleListProducts(res, deps, assignment!) },
  { method: "POST", pattern: "/products", access: "repo:write", handler: ({ req, res, deps }) => handleCreateProduct(req, res, deps) },
  { method: "GET", pattern: /^\/products\/(\d+)$/, access: "authenticated-only", assignment: { by: "product", group: 1 }, handler: ({ res, deps }, match) => handleProduct(res, deps, Number(match![1])) },
  { method: "PUT", pattern: /^\/products\/(\d+)$/, access: "repo:write", handler: ({ req, res, deps }, match) => handleRenameProduct(req, res, deps, Number(match![1])) },
  { method: "DELETE", pattern: /^\/products\/(\d+)$/, access: "repo:write", handler: ({ res, deps }, match) => handleDeleteProduct(res, deps, Number(match![1])) },
  { method: "PUT", pattern: /^\/products\/(\d+)\/repos\/(\d+)$/, access: "repo:write", assignment: { by: "repo", group: 2 }, handler: ({ req, res, deps }, match) => handleAttachProductRepo(req, res, deps, Number(match![1]), Number(match![2])) },
  { method: "DELETE", pattern: /^\/products\/(\d+)\/repos\/(\d+)$/, access: "repo:write", assignment: { by: "repo", group: 2 }, handler: ({ res, deps }, match) => handleDetachProductRepo(res, deps, Number(match![1]), Number(match![2])) },

  // 产品知识(CONTEXT.md 产品知识,issue #360)。读随产品详情一起回,**没有写端点**:条目由
  // 会话经知识工具写下,人不手写、不确认也不驳回(ADR 0035)。

  // 产品 tracker(CONTEXT.md 产品 tracker,issue #361)。**读随产品可见性**:与产品详情同一道
  // 门禁,登录加这个产品里的一个仓库分配即可。
  { method: "GET", pattern: /^\/products\/(\d+)\/specs\/(\d+)$/, access: "authenticated-only", assignment: { by: "product", group: 1 }, handler: ({ res, deps }, match) => handleProductSpec(res, deps, Number(match![1]), Number(match![2])) },
  { method: "GET", pattern: /^\/products\/(\d+)\/specs\/(\d+)\/export$/, access: "authenticated-only", assignment: { by: "product", group: 1 }, handler: ({ res, deps }, match) => handleExportProductSpec(res, deps, Number(match![1]), Number(match![2])) },
  // 人对 tracker 的动作(CONTEXT.md 认领,issue #363):开关一条 spec,认领、改标签、开关
  // 一张票,在一张票上评论。门禁是 `agent:chat` 加这个产品里的一个仓库分配,与建会话同一
  // 格:在这个产品上说得上话的人就动得了它的活。**正文与标题没有写端点**——它们只由会话
  // 经工具写(ADR 0035),带着这两格来的请求回 400。
  { method: "PUT", pattern: /^\/products\/(\d+)\/specs\/(\d+)$/, access: "agent:chat", assignment: { by: "product", group: 1 }, handler: ({ req, res, deps }, match) => handleSetProductSpecState(req, res, deps, Number(match![1]), Number(match![2])) },
  { method: "PUT", pattern: /^\/products\/(\d+)\/tickets\/(\d+)$/, access: "agent:chat", assignment: { by: "product", group: 1 }, handler: ({ req, res, deps, caller }, match) => handleUpdateProductTicket(req, res, deps, Number(match![1]), Number(match![2]), caller!) },
  { method: "POST", pattern: /^\/products\/(\d+)\/tickets\/(\d+)\/comments$/, access: "agent:chat", assignment: { by: "product", group: 1 }, handler: ({ req, res, deps, caller }, match) => handleCommentProductTicket(req, res, deps, Number(match![1]), Number(match![2]), caller!.username) },
  // 开梳理(CONTEXT.md 产品梳理,issue #365)。门禁是 `knowledge:write` 加这个产品里的一个仓库
  // 分配——后半句正是 `product` 这个目标本身。创建者就是点下它的那个人:访谈的另一头是他。
  { method: "POST", pattern: /^\/products\/(\d+)\/survey$/, access: "knowledge:write", assignment: { by: "product", group: 1 }, handler: ({ req, res, deps, caller }, match) => handleProductSurvey(req, res, deps, Number(match![1]), caller!) },
  // Agent 会话(CONTEXT.md Agent 会话,issue #332)。建与发消息按 `agent:chat`,列表与
  // 读登录即可:一个会话只有创建者与系统管理员读得到,这一判按创建者在 handler 里做,
  // 不是仓库分配能表达的事。产品下的两个端点仍声明 `product` 目标,看不到产品的人连
  // 「这个产品有没有会话」都问不到。删会话也在 `agent:chat` 里,且只有创建者删得了。
  { method: "GET", pattern: /^\/products\/(\d+)\/sessions$/, access: "authenticated-only", assignment: { by: "product", group: 1 }, handler: ({ res, deps, caller }, match) => handleListAgentSessions(res, deps, Number(match![1]), caller!) },
  { method: "POST", pattern: /^\/products\/(\d+)\/sessions$/, access: "agent:chat", assignment: { by: "product", group: 1 }, handler: ({ req, res, deps, caller }, match) => handleCreateAgentSession(req, res, deps, Number(match![1]), caller!) },
  { method: "GET", pattern: /^\/agent-sessions\/(\d+)$/, access: "authenticated-only", handler: ({ res, deps, caller }, match) => handleAgentSession(res, deps, Number(match![1]), caller!) },
  { method: "DELETE", pattern: /^\/agent-sessions\/(\d+)$/, access: "agent:chat", handler: ({ res, deps, caller }, match) => handleDeleteAgentSession(res, deps, Number(match![1]), caller!) },
  { method: "POST", pattern: /^\/agent-sessions\/(\d+)\/messages$/, access: "agent:chat", handler: ({ req, res, deps, caller }, match) => handleAgentSessionMessage(req, res, deps, Number(match![1]), caller!) },
  { method: "DELETE", pattern: /^\/agent-sessions\/(\d+)\/queue$/, access: "agent:chat", handler: ({ res, deps, caller }, match) => handleClearAgentSessionQueue(res, deps, Number(match![1]), caller!) },
  { method: "POST", pattern: /^\/agent-sessions\/(\d+)\/stop$/, access: "agent:chat", handler: ({ res, deps, caller }, match) => handleStopAgentSession(res, deps, Number(match![1]), caller!) },
  { method: "POST", pattern: /^\/agent-sessions\/(\d+)\/baselines\/([^/]+)\/([^/]+)\/update$/, access: "agent:chat", handler: ({ res, deps, caller }, match) => handleUpdateAgentSessionBaseline(res, deps, Number(match![1]), match![2]!, match![3]!, caller!) },
  // 图片附件(issue #336)。传图按 `agent:chat` 且只有创建者传得了:它花的是模型费。取图与
  // 读会话同一判,登录即可——看得到这个会话的人就看得到它里面的图。
  { method: "POST", pattern: /^\/agent-sessions\/(\d+)\/images$/, access: "agent:chat", handler: ({ req, res, deps, caller }, match) => handleUploadAgentSessionImage(req, res, deps, Number(match![1]), caller!) },
  { method: "GET", pattern: /^\/agent-sessions\/(\d+)\/images\/([0-9a-f-]{36})$/, access: "authenticated-only", handler: ({ res, deps, caller }, match) => handleAgentSessionImage(res, deps, Number(match![1]), match![2]!, caller!) },
  // 文本附件。门禁与图片逐条同律:传按 `agent:chat` 且只有创建者传得了,取与读会话同一判。
  // 与图片分开两张表、两个端点:它们的准入、上限与交给模型的方式都不一样。
  { method: "POST", pattern: /^\/agent-sessions\/(\d+)\/files$/, access: "agent:chat", handler: ({ req, res, deps, caller }, match) => handleUploadAgentSessionFile(req, res, deps, Number(match![1]), caller!) },
  { method: "GET", pattern: /^\/agent-sessions\/(\d+)\/files\/([0-9a-f-]{36})$/, access: "authenticated-only", handler: ({ res, deps, caller }, match) => handleAgentSessionFile(res, deps, Number(match![1]), match![2]!, caller!) },
  // 记录与它的实时流(ADR 0031,issue #333)。读登录即可,可见性与读会话同一判。
  { method: "GET", pattern: /^\/agent-sessions\/(\d+)\/records$/, access: "authenticated-only", handler: ({ req, res, deps, caller }, match) => handleAgentSessionRecords(req, res, deps, Number(match![1]), caller!) },
  { method: "GET", pattern: /^\/agent-sessions\/(\d+)\/stream$/, access: "authenticated-only", handler: ({ req, res, deps, caller }, match) => handleAgentSessionStream(req, res, deps, Number(match![1]), caller!) },
  { method: "GET", pattern: "/model-services", access: { anyOf: ["model:read", "credential:read"] }, handler: ({ res, deps, caller }) => handleListModelServices(res, deps, caller!) },
  { method: "GET", pattern: "/model-services/providers", access: { anyOf: ["model:read", "model:write", "credential:read", "credential:write"] }, handler: ({ req, res, deps }) => handleBuiltinProviderSearch(req, res, deps) },
  { method: "POST", pattern: /^\/model-services\/builtin\/preview$/, access: "credential:write", handler: ({ req, res, deps }) => handlePreviewBuiltinModelService(req, res, deps) },
  { method: "POST", pattern: /^\/model-services\/builtin\/commit$/, access: "credential:write", handler: ({ req, res, deps }) => handleCommitBuiltinModelService(req, res, deps) },
  { method: "POST", pattern: /^\/model-services\/custom\/preview$/, access: { allOf: ["model:write", "credential:write"] }, handler: ({ req, res, deps }) => handlePreviewCustomModelService(req, res, deps) },
  { method: "POST", pattern: /^\/model-services\/custom\/commit$/, access: { allOf: ["model:write", "credential:write"] }, handler: ({ req, res, deps }) => handleCommitCustomModelService(req, res, deps) },
  { method: "DELETE", pattern: /^\/model-services\/custom\/([a-z0-9-]{1,64})$/, access: { allOf: ["model:write", "credential:write"] }, handler: ({ req, res, deps }, match) => handleDeleteCustomModelService(req, res, deps, match![1]!) },
  { method: "POST", pattern: /^\/model-services\/custom\/([a-z0-9-]{1,64})\/rename$/, access: { allOf: ["model:write", "credential:write"] }, handler: ({ req, res, deps }, match) => handleRenameConflictingCustomModelService(req, res, deps, match![1]!) },
  { method: "POST", pattern: /^\/model-services\/([A-Za-z0-9_-]+)\/reverify$/, access: "credential:write", handler: ({ req, res, deps }, match) => handleReverifyModelService(req, res, deps, match![1]!) },
  { method: "DELETE", pattern: /^\/model-services\/([A-Za-z0-9_-]+)\/credential$/, access: "credential:write", handler: ({ req, res, deps }, match) => handleDeleteModelServiceCredential(req, res, deps, match![1]!) },
  { method: "POST", pattern: /^\/model-services\/([A-Za-z0-9_-]+)\/refresh$/, access: "model:write", handler: ({ req, res, deps }, match) => handleRefreshModelService(req, res, deps, match![1]!) },
  { method: "PUT", pattern: /^\/model-services\/([A-Za-z0-9_-]+)\/model-states$/, access: "model:write", handler: ({ req, res, deps }, match) => handleUpdateModelServiceModelStates(req, res, deps, match![1]!) },
  { method: "PUT", pattern: /^\/model-services\/([A-Za-z0-9_-]+)\/models\/([^/]+)\/overrides$/, access: "model:write", handler: ({ req, res, deps }, match) => handleModelSpecOverrides(req, res, deps, match![1]!, match![2]!) },
  { method: "POST", pattern: /^\/model-services\/([A-Za-z0-9_-]+)\/supplements$/, access: "model:write", handler: ({ req, res, deps }, match) => handleAddModelSupplement(req, res, deps, match![1]!) },
  { method: "DELETE", pattern: /^\/model-services\/([A-Za-z0-9_-]+)\/supplements$/, access: "model:write", handler: ({ req, res, deps }, match) => handleDeleteModelSupplement(req, res, deps, match![1]!) },
];

function matchPanelRoute(
  route: PanelRoute,
  method: string | undefined,
  sub: string,
): { route: PanelRoute; match: RegExpMatchArray | undefined } | undefined {
  if (route.method !== method) return undefined;
  if (typeof route.pattern === "string") {
    return route.pattern === sub ? { route, match: undefined } : undefined;
  }
  const match = route.pattern.exec(sub);
  return match === null ? undefined : { route, match };
}

function findPanelRoute(
  method: string | undefined,
  sub: string,
): { route: PanelRoute; match: RegExpMatchArray | undefined } | undefined {
  for (const route of PANEL_ROUTES) {
    const matched = matchPanelRoute(route, method, sub);
    if (matched !== undefined) return matched;
  }
  return undefined;
}

/**
 * 面板 API。登录是唯一免认证的端点,其余一律先验 session——端点存在与否都回 401,
 * 枚举 API 面也要先过认证。API 下的未知路径回 JSON 404,与页面的裸 404 分开:调用方
 * 是程序,它要能把「端点不存在」从「前缀不对」里区分出来。
 */
async function handlePanelApi(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  auth: PanelAuth,
  hookManager: GiteaHookManager | undefined,
  bootstrapSecret: () => string | undefined,
  clearBootstrap: () => void,
): Promise<void> {
  const sub = pathname(req).slice("/api".length) || "/";
  const matched = findPanelRoute(req.method, sub);
  const context: PanelRouteContext = {
    req,
    res,
    deps,
    auth,
    hookManager,
    bootstrapSecret,
    clearBootstrap,
  };
  if (matched?.route.access === "public") {
    return matched.route.handler(context, matched.match);
  }
  const session = await panelSession(req, deps);
  // 未匹配也先过门禁:不登录不能借 404 枚举 API 面。
  if (session === undefined) {
    const bootstrap = await deps.store.countPanelUsers() === 0;
    return sendJson(res, 401, { error: "未登录", ...(bootstrap ? { bootstrap: true } : {}) });
  }
  if (session.renewed) {
    res.setHeader(
      "set-cookie",
      sessionCookieHeader(session.raw, Math.floor(SESSION_TTL_MS / 1000)),
    );
  }
  if (matched === undefined) return sendJson(res, 404, { error: "没有这个端点" });
  if (session.mustChangePassword && matched.route.allowedWhilePasswordExpired !== true) {
    return sendJson(res, 403, { error: "先改密码" });
  }
  if (
    matched.route.access === "system-admin-only" &&
    !session.isSystemAdmin
  ) {
    return sendJson(res, 403, { error: "只有系统管理员能做" });
  }
  if (
    matched.route.access !== "authenticated-only" &&
    matched.route.access !== "system-admin-only" &&
    !session.isSystemAdmin &&
    !panelPermissionGranted(matched.route.access, session.permissions)
  ) {
    return sendJson(res, 403, { error: "没有这一格权限" });
  }
  // 权限格在前、仓库分配在后:没有这一格的人对每个仓库都是 403,先判它不泄露任何
  // 「这个仓库存在」的信息;有这一格的人才会看到分配决定的 404。
  const assignment = await repoAssignment(deps, session.repoIds);
  const target = matched.route.assignment;
  if (target !== undefined && !(await assignmentAllowsTarget(deps, assignment, target, req, matched.match))) {
    return sendJson(res, 404, { error: assignmentMissText(target, matched.match) });
  }
  return matched.route.handler(
    {
      ...context,
      assignment: assignment,
      caller: {
        username: session.username,
        isSystemAdmin: session.isSystemAdmin,
        permissions: session.permissions,
      },
    },
    matched.match,
  );
}

/**
 * 分批上限、批次并发数(issue #230)与每批每模型取证上限(issue #258)各自的系统默认值。
 * 缺自定义值时读接口回它。
 */
const BATCH_LIMIT_DEFAULTS: Record<BatchLimitField, number> = {
  maxChangedLinesPerBatch: DEFAULT_MAX_CHANGED_LINES_PER_BATCH,
  maxParallelBatches: DEFAULT_MAX_PARALLEL_BATCHES,
  maxFilesPerBatch: DEFAULT_MAX_FILES_PER_BATCH,
  maxEvidenceCallsPerBatch: EVIDENCE_SESSION_BUDGET,
};

const BATCH_LIMIT_FIELDS = Object.keys(BATCH_LIMIT_DEFAULTS) as BatchLimitField[];

/** 最低报告等级那一格(issue #271)。与四项上限并列独立读写,取值是严重度。 */
const MIN_REPORT_SEVERITY_FIELD = "minReportSeverity";

/** 仓库配置里默认分支那一格(CONTEXT.md 默认分支,issue #350)。取值是分支名或 null。 */
const DEFAULT_BRANCH_FIELD = "defaultBranch";
const AUTO_REVIEW_BRANCHES_FIELD = "autoReviewBranches";
/** 自动评审分支一条的长度与一个仓库的条数上限。 */
const AUTO_REVIEW_BRANCH_CHARS = 255;
const AUTO_REVIEW_BRANCH_COUNT = 50;

/**
 * 审查策略读回来的整份对象(issue #301):模型组合、辅助模型、四项上限、最低报告等级与
 * 整页那一个版本号。上限与等级没配即回 null——「跟随系统默认」这件事由值是不是空来表达,
 * 不再另存一份来源标记;默认值随 `defaults` 一起给,面板拿它当占位符。辅助模型没配同样
 * 回 null,面板据此显示「跟随模型组合第一个」(issue #303)。
 */
async function settingsBody(deps: WebhookServerDeps): Promise<Record<string, unknown>> {
  const settings = await globalSettings(deps);
  return {
    reviewers: settings.reviewers,
    auxiliaryModel:
      settings.auxiliaryModelJson === null ? null : safeParse(settings.auxiliaryModelJson),
    ...Object.fromEntries(BATCH_LIMIT_FIELDS.map((field) => [field, settings[field]])),
    minReportSeverity: settings.minReportSeverity,
    version: settings.version,
    defaults: {
      ...BATCH_LIMIT_DEFAULTS,
      [MIN_REPORT_SEVERITY_FIELD]: DEFAULT_MIN_REPORT_SEVERITY,
    },
  };
}

/** 审查策略。仓库详情用它展示「跟随全局」跟的是什么。 */
async function handleGetSettings(res: ServerResponse, deps: WebhookServerDeps): Promise<void> {
  return sendJson(res, 200, await settingsBody(deps));
}

/**
 * 审查策略整页一次全量替换(issue #301)。body 收整份对象加 `expectedVersion`:整份对象的
 * 每一项都要给,缺一项即 400——「缺席」不是「跟随默认」,那样一次半份提交会把没提到的项
 * 悄悄清成默认。上限四项与最低报告等级为 null 才是「跟随系统默认」。任一项校验不过整份
 * 一项都不写,版本不符回 409 并带上服务端当前的整份对象。
 */
async function handlePutSettings(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
): Promise<void> {
  const decoded = await readJson(req, res);
  if (decoded === undefined) return;
  if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) {
    return sendJson(res, 400, { error: "body 要是 JSON 对象" });
  }
  const payload = decoded as Record<string, unknown>;
  const missing = [
    "reviewers",
    "auxiliaryModel",
    ...BATCH_LIMIT_FIELDS,
    MIN_REPORT_SEVERITY_FIELD,
  ].filter((field) => !Object.hasOwn(payload, field));
  if (missing.length > 0) {
    return sendJson(res, 400, {
      error: `body 要带整份对象,缺 ${missing.join("、")};上限与等级留空写 null`,
    });
  }
  if (
    typeof payload.expectedVersion !== "number" ||
    !Number.isInteger(payload.expectedVersion) ||
    payload.expectedVersion < 1
  ) {
    return sendJson(res, 400, { error: "expectedVersion 要是正整数" });
  }

  const stored = await deps.store.getGlobalSettings();
  // 「首次配置后非空」(spec #300):库里现存的组合是空的或从没配过时,这一次照收空组合
  // ——那时人来这一页多半是先把上限与等级填上。配过非空之后不再收空,要停掉审查走别处。
  // 判据与 `replaceGlobalSettings` 同一条。
  const parsed = parseReviewerSpecs(payload.reviewers, GLOBAL_REVIEWERS_CONTEXT, {
    allowEmpty: storedReviewersEmpty(stored.reviewersJson),
  });
  if (!parsed.ok) return sendJson(res, 400, { error: parsed.error });

  // 辅助模型是整份对象里的一项(issue #303):null 即不设,那时解析退回生效组合的第一个。
  const auxiliary = parseAuxiliaryModel(
    payload["auxiliaryModel"],
    GLOBAL_AUXILIARY_MODEL_CONTEXT,
  );
  if (!auxiliary.ok) return sendJson(res, 400, { error: auxiliary.error });

  const limits: Record<BatchLimitField, number | null> = {
    maxChangedLinesPerBatch: null,
    maxParallelBatches: null,
    maxFilesPerBatch: null,
    maxEvidenceCallsPerBatch: null,
  };
  for (const field of BATCH_LIMIT_FIELDS) {
    const candidate = payload[field];
    if (
      candidate !== null &&
      (typeof candidate !== "number" || !Number.isInteger(candidate) || candidate <= 0)
    ) {
      return sendJson(res, 400, { error: `${field} 要是正整数，留空即取默认值` });
    }
    limits[field] = candidate as number | null;
  }

  const severity = payload[MIN_REPORT_SEVERITY_FIELD];
  if (severity !== null && !MIN_REPORT_SEVERITIES.includes(severity as Severity)) {
    return sendJson(res, 400, {
      error: `${MIN_REPORT_SEVERITY_FIELD} 要是 ${
        MIN_REPORT_SEVERITIES.join(" / ")
      } 之一，留空即取默认值`,
    });
  }

  // 模型可用性是最后一道校验:它要打库,前面几项的形状先过完再问。**只在组合真的换了
  // 时判**——失效模型门禁的是组合本身的写入,组合原样未动的那一次没有引入新的不可用
  // 引用,不该连坐同一份提交里的上限与报告等级(判据与 `replaceGlobalSettings` 同一条)。
  // 非空与去重那两道由 `parseReviewerSpecs` 每次都判。
  if (
    parsed.reviewersJson !== stored.reviewersJson &&
    !await ensureModelCombinationAvailable(res, deps, parsed.reviewers, GLOBAL_REVIEWERS_CONTEXT)
  ) return;
  // 辅助模型同一条口径:换了才判。判据与组合共用一份——可用性与「这个模型支持哪几档」
  // 都在 `ensureModelCombinationAvailable` 里,不再另写一套。
  if (
    auxiliary.json !== stored.auxiliaryModelJson &&
    auxiliary.spec !== null &&
    !await ensureModelCombinationAvailable(
      res,
      deps,
      [auxiliary.spec],
      GLOBAL_AUXILIARY_MODEL_CONTEXT,
    )
  ) return;

  const saved = await deps.store.replaceGlobalSettings(payload.expectedVersion as number, {
    reviewersJson: parsed.reviewersJson,
    auxiliaryModelJson: auxiliary.json,
    ...limits,
    minReportSeverity: severity as Severity | null,
  });
  if (!saved) {
    return sendJson(res, 409, {
      error: "这一页刚被其他人改过，请核对服务端当前值后再保存",
      settings: await settingsBody(deps),
    });
  }
  return handleGetSettings(res, deps);
}

/**
 * 缺主密钥时凭据端点整体不可用:读写都 503 并说明差什么(ADR 0008)。服务本身照常
 * 启动——起不来就进不了面板,进不了面板就配不了凭据。
 */
const MASTER_KEY_MISSING =
  `没有设置环境变量 ${CREDENTIAL_MASTER_KEY_ENV},凭据加密不了也解不开。` +
  "在 .env 里补上它并重启服务。";

type PanelCaller = NonNullable<PanelRouteContext["caller"]>;
type ModelReadSource = "automatic" | ModelSupplementSource;

type ModelUnavailableReason =
  | "provider-name-conflict"
  | "credential-unavailable"
  | "model-source-missing"
  | "target-unresolved"
  | "model-disabled";

const MODEL_UNAVAILABLE_REASON_TEXT: Record<ModelUnavailableReason, string> = {
  "provider-name-conflict": "provider 名字冲突，已停用",
  "credential-unavailable": "模型凭据不可用",
  "model-source-missing": "模型来源消失",
  // 这一版绑定的目标集合里没有这个模型的调用目标(ADR 0027):目录刷新拉进来的新协议、
  // 或绑在旧目标上的补录。重新验证或补录之后才可用。
  "target-unresolved": "调用目标未经验证",
  "model-disabled": "模型已停用",
};

const BASELINE_RUNTIME_PROJECTION = {
  input: MODEL_RUNTIME_BASELINE.input,
  reasoning: MODEL_RUNTIME_BASELINE.reasoning,
  // 兜底那一档不声明推理能力,支持的档位因此只有「关闭」。
  thinkingLevels: supportedThinkingLevels(MODEL_RUNTIME_BASELINE),
  contextWindow: MODEL_RUNTIME_BASELINE.contextWindow,
  maxOutput: MODEL_RUNTIME_BASELINE.maxTokens,
  sources: {
    input: "runtime-baseline",
    reasoning: "runtime-baseline",
    contextWindow: "runtime-baseline",
    maxOutput: "runtime-baseline",
  },
} as const;

type ProjectedServiceModel = ModelSpecProjection & {
  provider: string;
  id: string;
  identity: string;
  enabled: boolean;
  sources: readonly ModelReadSource[];
  available: boolean;
  unavailableReason: ModelUnavailableReason | null;
  unavailableReasonText: string | null;
  unavailableAction: "/credentials" | null;
  discovery: {
    name: string | null;
    api: string | null;
    baseUrl: string | null;
    input: readonly ("text" | "image")[] | null;
    reasoning: boolean | null;
    contextWindow: number | null;
    maxOutput: number | null;
    sources: {
      name: TrustedModelFieldSource | null;
      api: TrustedModelFieldSource | null;
      baseUrl: TrustedModelFieldSource | null;
      input: TrustedModelFieldSource | null;
      reasoning: TrustedModelFieldSource | null;
      contextWindow: TrustedModelFieldSource | null;
      maxOutput: TrustedModelFieldSource | null;
    };
  };
  runtime: {
    input: readonly ("text" | "image")[];
    reasoning: boolean;
    /** 这个模型支持的思考档位(CONTEXT.md)。面板只列这几档,保存与发起也只收这几档。 */
    thinkingLevels: readonly ThinkingLevel[];
    contextWindow: number;
    maxOutput: number;
    sources: {
      input: TrustedModelFieldSource | "runtime-baseline";
      reasoning: TrustedModelFieldSource | "runtime-baseline";
      contextWindow: TrustedModelFieldSource | "runtime-baseline";
      maxOutput: TrustedModelFieldSource | "runtime-baseline";
    };
  };
};

type ModelServiceNextAction =
  | "recover-service"
  | "configure-credential"
  | "add-model-source"
  | "enable-model";

function isHiddenEmptyBuiltinService(
  service: ModelServiceRecord,
  references: readonly ModelReference[],
): boolean {
  return service.type === "builtin" &&
    service.credential.state === "unconfigured" &&
    service.automaticModels.length === 0 &&
    service.supplements.length === 0 &&
    !references.some((reference) => reference.provider === service.provider);
}

function modelRuntimeProjection(
  result: RuntimeSynthesisResult | undefined,
  sources?: ProjectedServiceModel["discovery"]["sources"],
) {
  if (result === undefined || !result.ok) return BASELINE_RUNTIME_PROJECTION;
  const runtime = result.value.runtime;
  return {
    input: runtime.input,
    reasoning: runtime.reasoning,
    thinkingLevels: supportedThinkingLevels(runtime),
    contextWindow: runtime.contextWindow,
    maxOutput: runtime.maxTokens,
    sources: {
      input: runtime.sources.input === "trusted" ? sources?.input ?? "service-interface" : runtime.sources.input,
      reasoning: runtime.sources.reasoning === "trusted"
        ? sources?.reasoning ?? "service-interface"
        : runtime.sources.reasoning,
      contextWindow: runtime.sources.contextWindow === "trusted"
        ? sources?.contextWindow ?? "service-interface"
        : runtime.sources.contextWindow,
      maxOutput: runtime.sources.maxTokens === "trusted"
        ? sources?.maxOutput ?? "service-interface"
        : runtime.sources.maxTokens,
    },
  };
}

function modelDiscoverySources(
  service: ModelServiceRecord,
  automatic: ModelServiceRecord["automaticModels"][number] | undefined,
  source: ServiceModelSource,
): ProjectedServiceModel["discovery"]["sources"] {
  const inferred = (field: keyof DiscoveredModel["fields"]): TrustedModelFieldSource | null => {
    if (automatic?.fields[field] === undefined) return null;
    return automatic.fieldSources?.[field] ??
      (service.type === "builtin" ? "pi-catalog" : "service-interface");
  };
  // 解出目标的模型,地址与协议的来源就是解出它的那一层(自己那一行的 Pi 目录,或服务配置的调用目标);
  // 解不出的只剩目录行自带的那两项可看。
  return {
    name: inferred("name"),
    api: source.ok ? source.targetSource : inferred("api"),
    baseUrl: source.ok ? source.targetSource : inferred("baseUrl"),
    input: inferred("input"),
    reasoning: inferred("reasoning"),
    contextWindow: inferred("contextWindow"),
    maxOutput: inferred("maxTokens"),
  };
}

function modelAvailabilityProjection(
  unavailableReason: ModelUnavailableReason | null,
): Pick<
  ProjectedServiceModel,
  "available" | "unavailableReason" | "unavailableReasonText" | "unavailableAction"
> {
  return {
    available: unavailableReason === null,
    unavailableReason,
    unavailableReasonText:
      unavailableReason === null ? null : MODEL_UNAVAILABLE_REASON_TEXT[unavailableReason],
    unavailableAction: unavailableReason === null ? null : "/credentials" as const,
  };
}

function projectServiceModel(
  service: ModelServiceRecord,
  id: string,
  sources: readonly ModelReadSource[],
  automatic: ModelServiceRecord["automaticModels"][number] | undefined,
  supplement: ModelServiceRecord["supplements"][number] | undefined,
  binding: ServiceTargetBinding,
  credentialState: ModelServiceRecord["credential"]["state"],
  enabled: boolean,
): ProjectedServiceModel {
  const discovery = automatic?.fields ?? {};
  // 与 Review Run 的运行计划同一条解析(ADR 0027):这个模型在这一版里解到哪个目标。
  const source = resolveServiceModelSource(binding, automatic, supplement);
  const target: ModelServiceTarget | undefined = source.ok
    ? { baseUrl: source.target.baseUrl, api: source.target.api }
    : undefined;
  const discoverySources = modelDiscoverySources(service, automatic, source);
  // 运行规格(输入、推理、上下文)不依赖目标;目标解不出的模型仍按目录行自带的地址与协议
  // 合成一次,只为把这几项投影出来——可用性由上面的 `source` 单独判,不受这一步影响。
  const projectionTarget: ModelServiceTarget | undefined = target ??
    (typeof discovery.api === "string" && typeof discovery.baseUrl === "string"
      ? { baseUrl: discovery.baseUrl, api: discovery.api }
      : undefined);
  const discovered: DiscoveredModel = {
    identity: modelIdentity({ provider: service.provider, model: id }),
    provider: service.provider,
    id,
    fields: discovery,
    ...(automatic?.fieldSources === undefined ? {} : { fieldSources: automatic.fieldSources }),
  };
  const synthesis = synthesisForRun(service, discovered, projectionTarget);
  const automaticSynthesis = synthesisForRun(service, discovered, projectionTarget, false);

  const unavailableReason: ModelUnavailableReason | null =
    service.disabledReason === "name-conflict"
      ? "provider-name-conflict"
      : credentialState !== "verified"
        ? "credential-unavailable"
        : !source.ok
          ? source.reason
          : !synthesis.ok
            ? "model-source-missing"
            : enabled ? null : "model-disabled";
  return {
    provider: service.provider,
    id,
    identity: modelIdentity({ provider: service.provider, model: id }),
    enabled,
    sources,
    currentVersion: service.version,
    targetFingerprint: source.ok ? source.target.fingerprint : null,
    automaticFields: specFields(discovery),
    overrides: modelSpecOverrides(service, id, target),
    effectiveFields: synthesis.ok ? specFields(synthesis.value.runtime) : specFields({}),
    automaticEffectiveFields: automaticSynthesis.ok ? specFields(automaticSynthesis.value.runtime) : specFields({}),
    candidates: automatic?.candidates ?? [],
    ...modelAvailabilityProjection(unavailableReason),
    discovery: {
      name: discovery.name ?? null,
      api: target?.api ?? discovery.api ?? null,
      baseUrl: target?.baseUrl ?? discovery.baseUrl ?? null,
      input: discovery.input ?? null,
      reasoning: discovery.reasoning ?? null,
      contextWindow: discovery.contextWindow ?? null,
      maxOutput: discovery.maxTokens ?? null,
      sources: discoverySources,
    },
    runtime: modelRuntimeProjection(synthesis, discoverySources),
  };
}


function projectMissingServiceModel(spec: ReviewerSpec): ProjectedServiceModel {
  return {
    currentVersion: 0,
    targetFingerprint: null,
    automaticFields: specFields({}),
    overrides: {},
    effectiveFields: specFields({ ...BASELINE_RUNTIME_PROJECTION, maxTokens: BASELINE_RUNTIME_PROJECTION.maxOutput }),
    automaticEffectiveFields: specFields({ ...BASELINE_RUNTIME_PROJECTION, maxTokens: BASELINE_RUNTIME_PROJECTION.maxOutput }),
    candidates: [],
    provider: spec.provider,
    id: spec.model,
    identity: modelIdentity(spec),
    enabled: false,
    sources: [],
    ...modelAvailabilityProjection("model-source-missing"),
    discovery: {
      name: null,
      api: null,
      baseUrl: null,
      input: null,
      reasoning: null,
      contextWindow: null,
      maxOutput: null,
      sources: {
        name: null,
        api: null,
        baseUrl: null,
        input: null,
        reasoning: null,
        contextWindow: null,
        maxOutput: null,
      },
    },
    runtime: BASELINE_RUNTIME_PROJECTION,
  };
}

function specFields(fields: DiscoveredModel["fields"]): ModelSpecFields {
  return {
    input: fields.input ?? null,
    reasoning: fields.reasoning ?? null,
    contextWindow: fields.contextWindow ?? null,
    maxTokens: fields.maxTokens ?? null,
    thinkingLevelMap: fields.thinkingLevelMap ?? null,
    compat: fields.compat ?? null,
  };
}

async function projectCurrentModelServices(
  deps: WebhookServerDeps,
  retainedSpecs: readonly ReviewerSpec[] = [],
  includeModels = true,
) {
  const services = await deps.store.listModelServices();
  const supplements = await deps.store.listModelSupplements();
  const references = await deps.store.listModelReferences();
  const states = await deps.store.listModelServiceModelStates();
  const retainedByIdentity = new Map<string, ReviewerSpec>();
  const retainedByProvider = new Map<string, ReviewerSpec[]>();
  const retain = (spec: ReviewerSpec): void => {
    const identity = modelIdentity(spec);
    if (retainedByIdentity.has(identity)) return;
    retainedByIdentity.set(identity, spec);
    const providerSpecs = retainedByProvider.get(spec.provider) ?? [];
    providerSpecs.push(spec);
    retainedByProvider.set(spec.provider, providerSpecs);
  };
  for (const reference of references) retain(reference);
  for (const spec of retainedSpecs) retain(spec);

  const conflicting = await conflictingBuiltinProviderNames(
    services.filter((service) => service.type === "custom").map((service) => service.provider),
  );
  const supplementByProvider = new Map<string, ModelServiceRecord["supplements"]>();
  for (const supplement of supplements) {
    const current = supplementByProvider.get(supplement.provider) ?? [];
    current.push(supplement);
    supplementByProvider.set(supplement.provider, current);
  }
  const stateByIdentity = new Map(
    states.map((state) => [modelIdentity({ provider: state.provider, model: state.model }), state.enabled]),
  );

  const projected = await Promise.all(services.map(async (stored) => {
    const service = {
      ...stored,
      disabledReason:
        stored.type === "custom"
          ? conflicting.has(stored.provider) ? "name-conflict" as const : null
          : stored.disabledReason,
      supplements: supplementByProvider.get(stored.provider) ?? [],
    };
    const binding = serviceTargetBinding(service, await piTargetsForBinding(service));
    const targetMatchesCommittedVersion = binding.kind !== "unverified";
    const masterKey = deps.credentialMasterKey;
    const plaintext =
      !targetMatchesCommittedVersion ||
      masterKey === undefined ||
      masterKey === "" ||
      service.credential.apiKeyEncrypted === null
        ? undefined
        : decryptCredential(masterKey, service.credential.apiKeyEncrypted);
    const credentialState = service.credential.state === "unconfigured"
      ? "unconfigured" as const
      : !targetMatchesCommittedVersion
        ? "pending-reverification" as const
        : service.credential.state === "verified" && plaintext === undefined
          ? "unconfigured" as const
          : service.credential.state;
    const health =
      service.disabledReason === "name-conflict"
        ? "disabled" as const
        : credentialState !== "verified" || service.directory.state !== "available"
          ? "attention" as const
          : "healthy" as const;

    const automaticById = new Map(service.automaticModels.map((model) => [model.id, model]));
    const supplementById = new Map(service.supplements.map((entry) => [entry.model, entry]));
    const sourceById = new Map<string, ModelReadSource[]>();
    for (const model of service.automaticModels) sourceById.set(model.id, ["automatic"]);
    for (const supplement of service.supplements) {
      const sources = sourceById.get(supplement.model) ?? [];
      if (!sources.includes(supplement.source)) sources.push(supplement.source);
      sourceById.set(supplement.model, sources);
    }
    for (const retained of retainedByProvider.get(service.provider) ?? []) {
      if (!sourceById.has(retained.model)) sourceById.set(retained.model, []);
    }
    const models = [...sourceById.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([id, sources]) =>
        projectServiceModel(
          service,
          id,
          sources,
          automaticById.get(id),
          supplementById.get(id),
          binding,
          credentialState,
          stateByIdentity.get(modelIdentity({ provider: service.provider, model: id })) ?? true,
        ),
      );
    // 自定义服务的单一目标留在 `target`(面板的修改流程按它预填);两类服务都以 `targets`
    // 给出这一版绑定的全部目标,内置服务可以不止一个(ADR 0027)。
    const target = service.type === "custom"
      ? { baseUrl: service.baseUrl, api: service.api }
      : { baseUrl: null, api: null };
    const targets = bindingTargets(binding).map(({ api, baseUrl }) => ({ api, baseUrl }));
    const runnable = models.some((model) => model.available);
    const reason: ModelUnavailableReason | null = runnable
      ? null
      : service.disabledReason === "name-conflict"
        ? "provider-name-conflict"
        : credentialState !== "verified"
          ? "credential-unavailable"
          : models.some((model) => model.unavailableReason === "model-disabled")
            ? "model-disabled"
            : "model-source-missing";
    const nextAction: ModelServiceNextAction | null =
      reason === "provider-name-conflict"
        ? "recover-service"
        : reason === "credential-unavailable"
          ? "configure-credential"
          : reason === "model-source-missing"
          ? "add-model-source"
          : reason === "model-disabled"
            ? "enable-model"
          : null;
    return {
      provider: service.provider,
      name: service.provider,
      type: service.type,
      version: service.version,
      health,
      hidden: isHiddenEmptyBuiltinService(service, references),
      providerState: service.disabledReason === "name-conflict" ? "name-conflict" as const : "normal" as const,
      runCapability: {
        runnable,
        reason,
        reasonText: reason === null ? null : MODEL_UNAVAILABLE_REASON_TEXT[reason],
        nextAction,
      },
      references: references.filter((reference) => reference.provider === service.provider),
      target,
      targets,
      credential: {
        state: credentialState,
        last4: plaintext === undefined ? null : credentialTail(plaintext),
        updatedAt: service.credential.updatedAt,
        verifiedAt: service.credential.verifiedAt,
        validationModel: service.credential.validationModel,
        verificationSource: service.credential.verificationSource,
      },
      directory: service.directory,
      models,
    };
  })).then((entries) => entries.filter((service) => !service.hidden));

  const candidateByIdentity = new Map<string, ProjectedServiceModel>();
  if (includeModels) {
    for (const service of projected) {
      for (const model of service.models ?? []) {
        if (model.available || retainedByIdentity.has(model.identity)) {
          candidateByIdentity.set(model.identity, model);
        }
      }
    }
    for (const spec of retainedByIdentity.values()) {
      const identity = modelIdentity(spec);
      if (!candidateByIdentity.has(identity)) {
        candidateByIdentity.set(identity, projectMissingServiceModel(spec));
      }
    }
  }
  return {
    services: projected,
    candidates: [...candidateByIdentity.values()].sort((left, right) =>
      left.identity.localeCompare(right.identity),
    ),
  };
}

async function ensureModelCombinationAvailable(
  res: ServerResponse,
  deps: WebhookServerDeps,
  specs: readonly ReviewerSpec[],
  context: string,
): Promise<boolean> {
  const projection = await projectCurrentModelServices(deps, specs);
  const candidateByIdentity = new Map(
    projection.candidates.map((candidate) => [candidate.identity, candidate]),
  );
  const unavailable: {
    identity: string;
    reason: ModelUnavailableReason;
    reasonText: string;
    action: "/credentials";
  }[] = [];
  for (const spec of specs) {
    const identity = modelIdentity(spec);
    const candidate = candidateByIdentity.get(identity);
    if (candidate?.available === true) continue;
    const reason = candidate?.unavailableReason ?? "model-source-missing";
    unavailable.push({
      identity,
      reason,
      reasonText: candidate?.unavailableReasonText ?? MODEL_UNAVAILABLE_REASON_TEXT[reason],
      action: candidate?.unavailableAction ?? "/credentials",
    });
  }
  if (unavailable.length > 0) {
    sendJson(res, 400, {
      error: `${context}包含不可用模型：${unavailable
        .map((entry) => `${entry.identity}（${entry.reasonText}）`)
        .join("；")}。请先到模型服务恢复，或从组合中移除。`,
      unavailable,
    });
    return false;
  }
  // 档位的判据与面板列出来的那几档同一个函数(CONTEXT.md 思考档位):模型不支持的那一档
  // Pi 会 clamp 到相邻可用档,静默跑成人没选的那一档,所以在这里拦。缺席即「关闭」,
  // 而 adaptive 模型连「关闭」都不支持,那一档同样要显式选过。
  for (const spec of specs) {
    const identity = modelIdentity(spec);
    const levels = candidateByIdentity.get(identity)?.runtime.thinkingLevels;
    if (levels === undefined) continue;
    const level = spec.thinkingLevel ?? "off";
    if (levels.includes(level)) continue;
    sendJson(res, 400, {
      error: `${context}的 ${identity} 不支持思考档位 ${level}，它支持的是 ${levels.join(" / ")}。`,
    });
    return false;
  }
  return true;
}

async function setupStatus(deps: WebhookServerDeps): Promise<{
  hasRunnableModelService: boolean;
  reviewConfigurationReady: boolean;
  hasRepository: boolean;
  instanceEnabled: boolean;
}> {
  const settings = await globalSettings(deps);
  const projection = await projectCurrentModelServices(deps, settings.reviewers);
  const availableByIdentity = new Map(
    projection.candidates.map((candidate) => [candidate.identity, candidate.available]),
  );
  const hasRunnableModelService = projection.services.some(
    (service) => service.runCapability.runnable,
  );
  const reviewConfigurationReady =
    settings.reviewers.length > 0 &&
    settings.reviewers.every(
      (reviewer) => availableByIdentity.get(modelIdentity(reviewer)) === true,
    );
  const hasRepository = (await deps.store.listRepos()).length > 0;
  return {
    hasRunnableModelService,
    reviewConfigurationReady,
    hasRepository,
    instanceEnabled: reviewConfigurationReady && hasRepository,
  };
}

async function handleListModelServices(
  res: ServerResponse,
  deps: WebhookServerDeps,
  caller: PanelCaller,
): Promise<void> {
  const canReadModels =
    caller.isSystemAdmin || caller.permissions.includes("model:read");
  const canReadCredential =
    caller.isSystemAdmin || caller.permissions.includes("credential:read");
  const projection = await projectCurrentModelServices(deps, [], canReadModels);
  const services = projection.services.map((service) => {
    const common = {
      provider: service.provider,
      name: service.name,
      type: service.type,
      version: service.version,
      health: service.health,
      runCapability: service.runCapability,
    };
    const credential = canReadCredential
      ? service.credential
      : { state: service.credential.state };
    if (!canReadModels) return { ...common, credential };
    return {
      ...common,
      providerState: service.providerState,
      target: service.target ?? { baseUrl: null, api: null },
      targets: service.targets ?? [],
      credential,
      directory: service.directory,
      references: service.references,
      models: service.models ?? [],
    };
  });
  return sendJson(
    res,
    200,
    canReadModels ? { services, candidates: projection.candidates } : { services },
  );
}

async function handleBuiltinProviderSearch(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
): Promise<void> {
  const query = new URLSearchParams((req.url ?? "").split("?")[1] ?? "")
    .get("query")
    ?.trim()
    .toLowerCase() ?? "";
  const references = await deps.store.listModelReferences();
  const configured = new Map(
    (await deps.store.listModelServices()).map((service) => [
      service.provider,
      {
        service,
        visible: !isHiddenEmptyBuiltinService(service, references),
      },
    ] as const),
  );
  const providers = (await listPiBuiltinProviders())
    .filter(
      (provider) =>
        query === "" ||
        provider.id.toLowerCase().includes(query) ||
        provider.name.toLowerCase().includes(query),
    )
    .map((provider) => {
      const entry = configured.get(provider.id);
      const service = entry?.service;
      return {
        id: provider.id,
        name: provider.name,
        configured: entry?.visible === true,
        version: service?.version ?? null,
        conflict:
          service?.type === "custom" || service?.disabledReason === "name-conflict",
      };
    });
  return sendJson(res, 200, { providers });
}

/** 一条模型服务补录记录在一次版本提交里的样子。 */
type CommittedSupplement = ModelServiceVersionCommit["supplements"][number];

/** 目录发现的固定调用形状:允许联网,带上本地目录缓存(没配就不带)。 */
function discoverServiceModels(
  deps: WebhookServerDeps,
  candidate: ModelServiceCandidate,
): ReturnType<typeof discoverModels> {
  const catalogStorePath = modelCatalogStorePath(deps.cacheDir);
  return (deps.discoverModelServiceModels ?? discoverModels)(candidate, {
    allowNetwork: true,
    ...(catalogStorePath === undefined ? {} : { catalogStorePath }),
  });
}

/**
 * 预览与提交入口共有的两道闸:同名位置被另一种模型服务占着,以及乐观版本对不上。
 * 回 true 表示已经答复过,调用方直接 return。
 */
function occupiedOrStale(
  res: ServerResponse,
  provider: string,
  type: "builtin" | "custom",
  current: ModelServiceRecord | undefined,
  expectedVersion: number | null,
): boolean {
  if (current !== undefined && current.type !== type) {
    const occupier = type === "builtin" ? "自定义" : "内置";
    sendJson(res, 409, { error: `${provider} 已被同名${occupier}模型服务占用` });
    return true;
  }
  const actualVersion = current?.version ?? null;
  if (actualVersion !== expectedVersion) {
    versionConflict(res, expectedVersion, actualVersion);
    return true;
  }
  return false;
}

/**
 * 预览两条路径(内置 / 自定义)共有的收尾:按候选发现目录,失败只回安全摘要,成功把
 * 目标与目录原样交给面板。目标从哪来是两条路径唯一的差别:自定义是候选里填的那一个;
 * 内置是发现结果各行自带目标去重排序后的集合,也就是提交时要绑定的那一份(ADR 0027)。
 */
async function sendModelServicePreview(
  res: ServerResponse,
  deps: WebhookServerDeps,
  input: {
    candidate: ModelServiceCandidate;
    expectedVersion: number | null;
    target?: ModelServiceTarget;
  },
): Promise<void> {
  const discovered = await discoverServiceModels(deps, input.candidate);
  if (!discovered.ok) {
    return sendCandidateFailure(res, discovered.failure, [input.candidate.credential], "discovery");
  }
  return sendJson(res, 200, {
    provider: input.candidate.provider,
    expectedVersion: input.expectedVersion,
    ...(input.candidate.kind === "custom"
      ? { target: input.target }
      : { targets: discoveredTargets(discovered.models) }),
    models: discovered.models,
    ignoredModelCount: discovered.ignoredCount,
  });
}

/** 目录里没有验证模型时补录它。已有同名补录原地替换,不追加第二条。 */
function upsertSupplement(supplements: CommittedSupplement[], entry: CommittedSupplement): void {
  const index = supplements.findIndex((existing) => existing.model === entry.model);
  if (index === -1) supplements.push(entry);
  else supplements[index] = entry;
}

/**
 * 一次提交之后目录该是什么样。发现失败保住上一次成功的时间(从没成功过是首次发现失败),
 * 发现成功但目录里没有验证模型也算发现失败(那条已经补录进来),其余可用。
 * `failureSecrets` 给了就对失败原因脱敏——内置目标不含用户填的地址,那条原样落库。
 */
function committedDirectory(input: {
  discovered: Awaited<ReturnType<typeof discoverModels>>;
  validationInDirectory: boolean;
  validationModel: string;
  committedAt: string;
  lastSuccessAt: string | null;
  failureSecrets?: readonly string[];
}): ModelServiceVersionCommit["directory"] {
  if (!input.discovered.ok) {
    return {
      state: input.lastSuccessAt === null ? "discovery-failed" : "refresh-failed",
      lastAttemptAt: input.committedAt,
      lastSuccessAt: input.lastSuccessAt,
      failure:
        input.failureSecrets === undefined
          ? input.discovered.failure.message
          : redactCandidateFailure(input.discovered.failure, input.failureSecrets).message,
      ignoredModelCount: 0,
    };
  }
  if (!input.validationInDirectory) {
    return {
      state: "discovery-failed",
      lastAttemptAt: input.committedAt,
      lastSuccessAt: null,
      failure: `最终目录里已没有验证模型 ${input.validationModel}；真实推理成功后已补录该模型`,
      ignoredModelCount: input.discovered.ignoredCount,
    };
  }
  return {
    state: "available",
    lastAttemptAt: input.committedAt,
    lastSuccessAt: input.committedAt,
    failure: null,
    ignoredModelCount: input.discovered.ignoredCount,
  };
}

/**
 * 提交一次版本并答复。提交没成只有一个原因:期间有人把版本推进了,此时读一次当前版本
 * 号一并回给面板。三条提交路径(内置、自定义、重验)的事务边界因此只有这一处。
 */
async function commitAndRespond(
  res: ServerResponse,
  deps: WebhookServerDeps,
  provider: string,
  expectedVersion: number | null,
  record: ModelServiceVersionCommit,
): Promise<void> {
  const version = await deps.store.commitModelServiceVersion(expectedVersion, record);
  if (version === undefined) {
    return staleVersionConflict(res, deps, provider, expectedVersion);
  }
  return sendJson(res, 200, {
    provider,
    version,
    credential: { state: "verified" },
    directory: { state: record.directory.state },
  });
}

async function handlePreviewBuiltinModelService(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
): Promise<void> {
  const payload = await readJson<{
    provider?: unknown;
    credential?: unknown;
    expectedVersion?: unknown;
  } | null>(req, res);
  if (payload === undefined) return;
  if (
    payload === null ||
    typeof payload.provider !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(payload.provider) ||
    typeof payload.credential !== "string" ||
    payload.credential.length === 0 ||
    !(payload.expectedVersion === null ||
      (Number.isInteger(payload.expectedVersion) && Number(payload.expectedVersion) > 0))
  ) {
    return sendJson(res, 400, { error: "内置模型服务候选形状不对" });
  }
  const provider = payload.provider;
  const expectedVersion = payload.expectedVersion as number | null;
  const current = await deps.store.getModelService(provider);
  if (occupiedOrStale(res, provider, "builtin", current, expectedVersion)) return;
  if ((await piBuiltinProviderTargets(provider)) === undefined) {
    return sendJson(res, 400, { error: `Pi 没有内置 provider ${provider}` });
  }
  return sendModelServicePreview(res, deps, {
    candidate: { kind: "builtin", provider, credential: payload.credential },
    expectedVersion,
  });
}

async function commitVerifiedBuiltinModelService(
  res: ServerResponse,
  deps: WebhookServerDeps,
  input: {
    provider: string;
    credential: string;
    credentialUpdatedAt?: string;
    validationModel: string;
    expectedVersion: number | null;
  },
): Promise<void> {
  const masterKey = deps.credentialMasterKey;
  if (masterKey === undefined || masterKey === "") {
    return sendJson(res, 503, { error: MASTER_KEY_MISSING });
  }
  const current = await deps.store.getModelService(input.provider);
  if (occupiedOrStale(res, input.provider, "builtin", current, input.expectedVersion)) return;
  const piTargets = await piBuiltinProviderTargets(input.provider);
  if (piTargets === undefined) {
    return sendJson(res, 400, { error: `Pi 没有内置 provider ${input.provider}` });
  }
  const candidate = {
    kind: "builtin" as const,
    provider: input.provider,
    credential: input.credential,
  };
  const discovered = await discoverServiceModels(deps, candidate);
  const automaticModels = discovered.ok ? discovered.models : (current?.automaticModels ?? []);
  const validationDiscovery = automaticModels.find((model) => model.id === input.validationModel);
  // 验证模型用它自己可确认的目标:实际提交的目录里它那一行,否则 Pi 内置表里它那一行;都没有
  // 时只有整份已确认目标恰好一个才沿用(ADR 0027)。已确认目标是这次发现到的集合,发现
  // 失败时退到上一版可证明的绑定;两者都没有时,Pi 内置表去重后恰好一个目标(单协议
  // 服务)才沿用它——混合协议的整份集合没经过验证,不进绑定(评审复核)。
  const previousTargets =
    current === undefined ? [] : bindingTargets(serviceTargetBinding(current, piTargets));
  const piDistinct = distinctBuiltinTargets(piTargets.values());
  const confirmedTargets = discovered.ok
    ? discoveredTargets(discovered.models)
    : previousTargets.length > 0
      ? previousTargets
      : piDistinct.length === 1
        ? piDistinct
        : [];
  const own =
    validationDiscovery !== undefined &&
    typeof validationDiscovery.fields.api === "string" &&
    typeof validationDiscovery.fields.baseUrl === "string"
      ? { api: validationDiscovery.fields.api, baseUrl: validationDiscovery.fields.baseUrl }
      : piTargets.get(input.validationModel);
  const resolved = resolveBuiltinModelTarget(
    input.provider,
    input.validationModel,
    own,
    confirmedTargets,
  );
  if (!resolved.ok) return sendJson(res, 422, { error: resolved.failure.message });
  const validation = await validateMinimalInference(
    candidate,
    validationModelWithOverrides(current, candidate, validationDiscovery ?? input.validationModel, resolved.target),
    { builtinTarget: resolved.target },
  );
  if (!validation.ok) {
    return sendCandidateFailure(res, validation.failure, [input.credential, masterKey], "validation");
  }

  const committedAt = new Date((deps.now ?? Date.now)()).toISOString();
  // 这一版绑定的目标:发现到的集合加上验证模型实际用的那一个;指纹从集合算出。
  const targets = normalizeModelServiceTargets([...confirmedTargets, resolved.target]);
  const targetFingerprint = modelServiceTargetSetFingerprint(targets)!;
  const supplements: CommittedSupplement[] = [...(current?.supplements ?? [])];
  if (!discovered.ok || validationDiscovery === undefined) {
    upsertSupplement(supplements, {
      model: input.validationModel,
      source: "manual",
      targetFingerprint: modelServiceTargetFingerprint(resolved.target.baseUrl, resolved.target.api),
      createdAt:
        supplements.find((entry) => entry.model === input.validationModel)?.createdAt ?? committedAt,
    });
  }
  const directory = committedDirectory({
    discovered,
    validationInDirectory: validationDiscovery !== undefined,
    validationModel: input.validationModel,
    committedAt,
    lastSuccessAt: current?.directory.lastSuccessAt ?? null,
  });
  const record: ModelServiceVersionCommit = {
    provider: input.provider,
    type: "builtin",
    baseUrl: null,
    api: null,
    targetFingerprint,
    targets,
    disabledReason: null,
    createdAt: current?.createdAt ?? committedAt,
    updatedAt: committedAt,
    credential: {
      state: "verified",
      apiKeyEncrypted: encryptCredential(masterKey, input.credential),
      updatedAt: input.credentialUpdatedAt ?? committedAt,
      verifiedAt: committedAt,
      validationModel: modelIdentity({ provider: input.provider, model: input.validationModel }),
      verificationSource: "inference",
    },
    directory,
    automaticModels,
    supplements,
  };
  return commitAndRespond(res, deps, input.provider, input.expectedVersion, record);
}

async function handleCommitBuiltinModelService(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
): Promise<void> {
  const payload = await readJson<{
    provider?: unknown;
    credential?: unknown;
    validationModel?: unknown;
    expectedVersion?: unknown;
  } | null>(req, res);
  if (payload === undefined) return;
  if (
    payload === null ||
    typeof payload.provider !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(payload.provider) ||
    typeof payload.credential !== "string" ||
    payload.credential.length === 0 ||
    typeof payload.validationModel !== "string" ||
    payload.validationModel.length === 0 ||
    payload.validationModel !== payload.validationModel.trim() ||
    !(payload.expectedVersion === null ||
      (Number.isInteger(payload.expectedVersion) && Number(payload.expectedVersion) > 0))
  ) {
    return sendJson(res, 400, { error: "内置模型服务最终候选形状不对" });
  }
  return commitVerifiedBuiltinModelService(res, deps, {
    provider: payload.provider,
    credential: payload.credential,
    validationModel: payload.validationModel,
    expectedVersion: payload.expectedVersion as number | null,
  });
}

/** 只带 `expectedVersion` 的写请求体。 */
function parseExpectedVersion(value: unknown): { expectedVersion: number } | undefined {
  const raw = (value as { expectedVersion?: unknown } | null)?.expectedVersion;
  return Number.isInteger(raw) && Number(raw) > 0 ? { expectedVersion: Number(raw) } : undefined;
}

/** 重验请求体:一个验证模型加 `expectedVersion`。 */
function parseReverifyRequest(
  value: unknown,
): { validationModel: string; expectedVersion: number } | undefined {
  const payload = value as { validationModel?: unknown; expectedVersion?: unknown } | null;
  const validationModel = payload?.validationModel;
  if (
    typeof validationModel !== "string" ||
    validationModel.length === 0 ||
    validationModel !== validationModel.trim() ||
    !Number.isInteger(payload?.expectedVersion) ||
    Number(payload?.expectedVersion) <= 0
  ) {
    return undefined;
  }
  return { validationModel, expectedVersion: Number(payload?.expectedVersion) };
}

/**
 * 五条模型服务写端点的共同前奏:要主密钥的先要到主密钥、请求体形状认得、这家服务还在、
 * 版本号对得上。任一不过就在这里答复,调用方拿到 undefined 直接返回;过了给出这一版记录、
 * 解析好的入参与主密钥。答复的顺序与措辞逐条由调用方给,面板要照着它下一步做什么。
 */
async function loadVersionedService<T extends { expectedVersion: number }>(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  provider: string,
  spec: {
    masterKey: boolean;
    parse: (payload: unknown) => T | undefined;
    invalid: string;
    conflict?: string;
  },
): Promise<{ current: ModelServiceRecord; input: T; masterKey: string } | undefined> {
  const masterKey = deps.credentialMasterKey ?? "";
  if (spec.masterKey && masterKey === "") {
    sendJson(res, 503, { error: MASTER_KEY_MISSING });
    return undefined;
  }
  const payload = await readJson(req, res);
  if (payload === undefined) return undefined;
  const input = spec.parse(payload);
  if (input === undefined) {
    sendJson(res, 400, { error: spec.invalid });
    return undefined;
  }
  const current = await deps.store.getModelService(provider);
  if (current === undefined) {
    sendJson(res, 404, { error: `没有模型服务 ${provider}` });
    return undefined;
  }
  if (current.version !== input.expectedVersion) {
    versionConflict(res, input.expectedVersion, current.version, spec.conflict);
    return undefined;
  }
  return { current, input, masterKey };
}

async function handleReverifyModelService(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  provider: string,
): Promise<void> {
  const loaded = await loadVersionedService(req, res, deps, provider, {
    masterKey: true,
    parse: parseReverifyRequest,
    invalid: "模型服务重验参数形状不对",
  });
  if (loaded === undefined) return;
  const { current, masterKey } = loaded;
  const { validationModel, expectedVersion } = loaded.input;

  let candidate: ModelServiceCandidate;
  let targetFingerprint: string | undefined;
  if (current.type === "builtin") {
    // 重新验证正是给内置服务重新绑定目标的路径(ADR 0027):旧版本证明不了目标、Pi 升级
    // 换了目标,都从这里经显式验证进入新版本,所以这里不拿当前 Pi 的目标做闸。
    if ((await piBuiltinProviderTargets(provider)) === undefined) {
      return sendJson(res, 409, { error: `Pi 已没有内置 provider ${provider}` });
    }
  } else {
    if ((await conflictingBuiltinProviderNames([provider])).has(provider)) {
      return sendJson(res, 409, { error: `${provider} 与当前 Pi 内置 provider 名字冲突，不能重新验证` });
    }
    if (
      current.baseUrl === null ||
      current.api === null ||
      !CUSTOM_PROVIDER_APIS.includes(current.api as (typeof CUSTOM_PROVIDER_APIS)[number])
    ) {
      return sendJson(res, 409, { error: `${provider} 缺少可用的地址或接口协议` });
    }
    targetFingerprint = modelServiceTargetFingerprint(current.baseUrl, current.api);
    if (current.targetFingerprint !== targetFingerprint) {
      return sendJson(res, 409, { error: `${provider} 的目标绑定不一致，请重新配置` });
    }
  }
  if (
    current.credential.state === "unconfigured" ||
    current.credential.apiKeyEncrypted === null ||
    current.credential.updatedAt === null
  ) {
    return sendJson(res, 409, { error: `${provider} 没有可重验的已存模型凭据` });
  }
  const credential = decryptCredential(masterKey, current.credential.apiKeyEncrypted);
  if (credential === undefined) {
    return sendJson(res, 409, { error: `${provider} 的已存模型凭据无法解密，请重新粘贴` });
  }
  if (current.type === "builtin") {
    return commitVerifiedBuiltinModelService(res, deps, {
      provider,
      credential,
      credentialUpdatedAt: current.credential.updatedAt,
      validationModel,
      expectedVersion,
    });
  }

  // 只剩自定义服务这一条路,上面的分支已经算好它的目标指纹。
  const customTargetFingerprint = targetFingerprint!;
  candidate = {
    kind: "custom",
    provider,
    baseUrl: current.baseUrl!,
    api: current.api as (typeof CUSTOM_PROVIDER_APIS)[number],
    credential,
  };
  const discovered = await discoverServiceModels(deps, candidate);
  const automaticModels = discovered.ok ? discovered.models : current.automaticModels;
  const validationDiscovery = automaticModels.find((model) => model.id === validationModel);
  const validation = await validateMinimalInference(
    candidate,
    validationModelWithOverrides(current, candidate, validationDiscovery ?? validationModel, candidate),
  );
  const secrets = [credential, current.credential.apiKeyEncrypted, masterKey];
  if (!validation.ok) return sendCandidateFailure(res, validation.failure, secrets);

  const committedAt = new Date((deps.now ?? Date.now)()).toISOString();
  const supplements: CommittedSupplement[] = [...current.supplements];
  if (!discovered.ok || validationDiscovery === undefined) {
    upsertSupplement(supplements, {
      model: validationModel,
      source: "manual",
      targetFingerprint: customTargetFingerprint,
      createdAt:
        current.supplements.find((entry) => entry.model === validationModel)?.createdAt ??
        committedAt,
    });
  }
  const directory = committedDirectory({
    discovered,
    validationInDirectory: validationDiscovery !== undefined,
    validationModel,
    committedAt,
    lastSuccessAt: current.directory.lastSuccessAt,
    failureSecrets: secrets,
  });
  const record: ModelServiceVersionCommit = {
    provider,
    type: "custom",
    baseUrl: current.baseUrl,
    api: current.api,
    targetFingerprint: customTargetFingerprint,
    disabledReason: null,
    createdAt: current.createdAt,
    updatedAt: committedAt,
    credential: {
      state: "verified",
      apiKeyEncrypted: current.credential.apiKeyEncrypted,
      updatedAt: current.credential.updatedAt,
      verifiedAt: committedAt,
      validationModel: modelIdentity({ provider, model: validationModel }),
      verificationSource: "inference",
    },
    directory,
    automaticModels,
    supplements,
  };
  return commitAndRespond(res, deps, provider, expectedVersion, record);
}

async function handleDeleteModelServiceCredential(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  provider: string,
): Promise<void> {
  const loaded = await loadVersionedService(req, res, deps, provider, {
    masterKey: false,
    parse: parseExpectedVersion,
    invalid: "删除模型凭据参数形状不对",
  });
  if (loaded === undefined) return;
  const { current } = loaded;
  const expectedVersion = loaded.input.expectedVersion;
  const references = (await deps.store.listModelReferences()).filter((reference) => reference.provider === provider);
  if (references.length > 0) {
    return sendJson(res, 409, {
      error: `${provider} 仍被模型组合或辅助模型引用，不能删除模型凭据`,
      references,
    });
  }
  const record: ModelServiceVersionCommit = {
    provider,
    type: current.type,
    baseUrl: current.baseUrl,
    api: current.api,
    targetFingerprint: current.targetFingerprint,
    targets: current.targets,
    disabledReason: current.disabledReason,
    createdAt: current.createdAt,
    updatedAt: new Date((deps.now ?? Date.now)()).toISOString(),
    credential: {
      state: "unconfigured",
      apiKeyEncrypted: null,
      updatedAt: null,
      verifiedAt: null,
      validationModel: null,
      verificationSource: null,
    },
    directory: current.directory,
    automaticModels: current.automaticModels,
    supplements: current.supplements,
  };
  const version = await deps.store.commitModelServiceVersion(expectedVersion, record);
  if (version === undefined) {
    return staleVersionConflict(res, deps, provider, expectedVersion, "模型服务版本已变化或仍被模型组合或辅助模型引用，请重新打开配置");
  }
  return sendJson(res, 200, {
    provider,
    version,
    credential: { state: "unconfigured" },
  });
}

type StoredModelServiceRuntime =
  | {
      ok: true;
      candidate: ModelServiceCandidate;
      /** 这一版的目标绑定;证明不了目标的版本在这里就回绝,不会带着 unverified 出去。 */
      binding: Extract<ServiceTargetBinding, { kind: "bound" | "single" }>;
      secrets: readonly string[];
    }
  | { ok: false; error: string };

async function hasCurrentCustomProviderNameConflict(
  service: ModelServiceRecord,
): Promise<boolean> {
  return service.type === "custom" &&
    (await conflictingBuiltinProviderNames([service.provider])).has(service.provider);
}

async function storedModelServiceRuntime(
  current: ModelServiceRecord,
  masterKey: string,
): Promise<StoredModelServiceRuntime> {
  const provider = current.provider;
  if (
    current.credential.state !== "verified" ||
    current.credential.apiKeyEncrypted === null
  ) {
    return { ok: false, error: `${provider} 没有已验证的模型凭据` };
  }

  if (current.type === "builtin" && (await piBuiltinProviderTargets(provider)) === undefined) {
    return { ok: false, error: `Pi 已没有内置 provider ${provider}` };
  }
  const binding = serviceTargetBinding(current, await piTargetsForBinding(current));
  if (binding.kind === "unverified") {
    return {
      ok: false,
      error: current.type === "builtin" ? `${binding.reason}，请重新验证模型服务` : `${binding.reason}，请重新配置`,
    };
  }
  const credential = decryptCredential(masterKey, current.credential.apiKeyEncrypted);
  if (credential === undefined) {
    return { ok: false, error: `${provider} 的已存模型凭据无法解密，请重新粘贴` };
  }
  return {
    ok: true,
    candidate: current.type === "builtin"
      ? { kind: "builtin", provider, credential }
      : {
          kind: "custom",
          provider,
          baseUrl: current.baseUrl!,
          api: current.api as (typeof CUSTOM_PROVIDER_APIS)[number],
          credential,
        },
    binding,
    secrets: [credential, current.credential.apiKeyEncrypted, masterKey],
  };
}

function parseModelSupplementMutation(
  value: unknown,
): { model: string; expectedVersion: number } | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const payload = value as Record<string, unknown>;
  if (
    Object.keys(payload).some((key) => key !== "model" && key !== "expectedVersion") ||
    typeof payload["model"] !== "string" ||
    payload["model"].trim() === "" ||
    payload["model"] !== payload["model"].trim() ||
    !Number.isInteger(payload["expectedVersion"]) ||
    Number(payload["expectedVersion"]) <= 0
  ) {
    return undefined;
  }
  return {
    model: payload["model"],
    expectedVersion: Number(payload["expectedVersion"]),
  };
}

function parseModelStateMutation(
  value: unknown,
): { models: string[]; expectedVersion: number; enabled: boolean } | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const payload = value as Record<string, unknown>;
  if (
    Object.keys(payload).some((key) => !["models", "expectedVersion", "enabled"].includes(key)) ||
    !Array.isArray(payload["models"]) ||
    payload["models"].length === 0 ||
    payload["models"].some((model) => typeof model !== "string" || model.trim() !== model || model === "") ||
    !Number.isInteger(payload["expectedVersion"]) ||
    Number(payload["expectedVersion"]) <= 0 ||
    typeof payload["enabled"] !== "boolean"
  ) return undefined;
  return {
    models: [...new Set(payload["models"] as string[])],
    expectedVersion: Number(payload["expectedVersion"]),
    enabled: payload["enabled"] as boolean,
  };
}

async function modelSpecMutationResponse(deps: WebhookServerDeps, provider: string, model: string): Promise<ModelSpecMutationResponse | null> {
  const service = await deps.store.getModelService(provider);
  if (service === undefined) return null;
  const automatic = service.automaticModels.find((entry) => entry.id === model);
  const supplement = service.supplements.find((entry) => entry.model === model);
  if (automatic === undefined && supplement === undefined) return null;
  const binding = serviceTargetBinding(service, await piTargetsForBinding(service));
  const projected = projectServiceModel(service, model, [], automatic, supplement, binding, service.credential.state, true);
  return { provider, model, currentVersion: projected.currentVersion, targetFingerprint: projected.targetFingerprint,
    automaticFields: projected.automaticFields, overrides: projected.overrides, effectiveFields: projected.effectiveFields,
    automaticEffectiveFields: projected.automaticEffectiveFields, candidates: projected.candidates };
}

async function handleModelSpecOverrides(
  req: IncomingMessage, res: ServerResponse, deps: WebhookServerDeps, provider: string, encodedModel: string,
): Promise<void> {
  let model: string;
  try { model = decodeURIComponent(encodedModel); } catch { return sendJson(res, 400, { error: "模型标识的路径编码无效" }); }
  const value = await readJson(req, res);
  if (value === undefined) return;
  const payload = value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
  if (payload === undefined ||
    Object.keys(payload).some((key) => key !== "expectedVersion" && key !== "overrides") ||
    !Number.isSafeInteger(payload["expectedVersion"]) || Number(payload["expectedVersion"]) <= 0 ||
    !validModelSpecOverrides(payload["overrides"])) {
    return sendJson(res, 400, { error: "模型规格需要正整数 expectedVersion 与合法 overrides，只能覆盖输入、推理、容量、思考映射与兼容参数" });
  }
  const expectedVersion = Number(payload["expectedVersion"]);
  const current = await modelSpecMutationResponse(deps, provider, model);
  if (current === null) return sendJson(res, 404, { error: "模型不属于当前模型服务" });
  const conflict = async (error: string): Promise<void> => {
    const latest = await modelSpecMutationResponse(deps, provider, model);
    return sendJson(res, 409, { error, expectedVersion, actualVersion: (await deps.store.getModelService(provider))?.version ?? null, current: latest });
  };
  if (current.currentVersion !== expectedVersion) return conflict("模型服务版本已变化，请核对当前规格后再保存");
  if (current.targetFingerprint === null) return conflict("调用目标无法确认，请重新验证模型服务");
  const result = await deps.store.replaceModelSpecOverrides(provider, model, expectedVersion, current.targetFingerprint,
    payload["overrides"], new Date((deps.now ?? Date.now)()).toISOString());
  if (result.status === "version-conflict") return conflict("模型服务版本已变化，请核对当前规格后再保存");
  if (result.status === "target-unresolved") return conflict("调用目标无法确认，请重新验证模型服务");
  if (result.status === "unknown-model") return sendJson(res, 404, { error: "模型不属于当前模型服务" });
  return sendJson(res, 200, await modelSpecMutationResponse(deps, provider, model));
}

async function handleUpdateModelServiceModelStates(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  provider: string,
): Promise<void> {
  const payload = await readJson(req, res);
  if (payload === undefined) return;
  const input = parseModelStateMutation(payload);
  if (input === undefined) {
    return sendJson(res, 400, {
      error: "模型状态更新需要 models、enabled 与正整数 expectedVersion",
    });
  }
  const result = await deps.store.updateModelServiceModelStates(
    provider,
    input.expectedVersion,
    input.models,
    input.enabled,
    new Date((deps.now ?? Date.now)()).toISOString(),
  );
  if (result.status === "version-conflict") {
    return staleVersionConflict(res, deps, provider, input.expectedVersion, "模型服务版本已变化，请重新载入后再更新模型状态");
  }
  if (result.status === "unknown-models") {
    return sendJson(res, 400, {
      error: "模型不属于当前目录",
      models: result.models,
    });
  }
  if (result.status === "referenced") {
    return sendJson(res, 409, {
      error: "已被审查策略引用的模型不能停用，请先调整策略",
      references: result.references,
    });
  }
  return sendJson(res, 200, {
    provider,
    enabled: input.enabled,
    updated: result.updated,
  });
}

/** 一处引用写进错误里的说法。跟随全局的仓库不单列:改全局那一处就够了。 */
function referenceLocationText(location: ModelReferenceLocation): string[] {
  switch (location.kind) {
    case "global":
      return ["全局模型组合"];
    case "following-global":
      return [];
    case "global-auxiliary":
      return ["全局辅助模型"];
    case "repository-override":
      return [`${location.owner}/${location.repo} 的模型覆盖`];
    case "repository-auxiliary":
      return [`${location.owner}/${location.repo} 的辅助模型`];
  }
}

async function handleRefreshModelService(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  provider: string,
): Promise<void> {
  const loaded = await loadVersionedService(req, res, deps, provider, {
    masterKey: true,
    parse: parseExpectedVersion,
    invalid: "刷新模型目录必须带正整数 expectedVersion",
    conflict: "模型服务版本已变化，请重新载入后再刷新",
  });
  if (loaded === undefined) return;
  const { current, masterKey } = loaded;
  const expectedVersion = loaded.input.expectedVersion;
  if (await hasCurrentCustomProviderNameConflict(current)) {
    return sendJson(res, 409, {
      error: `${provider} 与当前 Pi 内置 provider 名字冲突，不能刷新目录`,
    });
  }
  const runtime = await storedModelServiceRuntime(current, masterKey);
  if (!runtime.ok) return sendJson(res, 409, { error: `${runtime.error}，不能刷新目录` });
  const { candidate } = runtime;
  // 刷新只换目录,不换目标绑定(ADR 0027):目录里新出现的协议或地址在这一版里
  // 「调用目标未经验证」,要经重新验证或补录才绑进来。旧格式版本经此写成集合。
  const targets = current.type === "builtin" ? bindingTargets(runtime.binding) : null;
  const targetFingerprint = targets === null
    ? current.targetFingerprint
    : modelServiceTargetSetFingerprint(targets);

  const discovered = await discoverServiceModels(deps, candidate);
  const attemptedAt = new Date((deps.now ?? Date.now)()).toISOString();
  const failure = discovered.ok
    ? null
    : redactCandidateFailure(discovered.failure, runtime.secrets).message;
  const directory: ModelServiceVersionCommit["directory"] = discovered.ok
    ? {
        state: "available",
        lastAttemptAt: attemptedAt,
        lastSuccessAt: attemptedAt,
        failure: null,
        ignoredModelCount: discovered.ignoredCount,
      }
    : {
        state: current.directory.lastSuccessAt === null ? "discovery-failed" : "refresh-failed",
        lastAttemptAt: attemptedAt,
        lastSuccessAt: current.directory.lastSuccessAt,
        failure,
        ignoredModelCount: 0,
      };
  const record: ModelServiceVersionCommit = {
    provider,
    type: current.type,
    baseUrl: current.baseUrl,
    api: current.api,
    targetFingerprint,
    targets,
    disabledReason: current.type === "custom" ? null : current.disabledReason,
    createdAt: current.createdAt,
    updatedAt: attemptedAt,
    credential: current.credential,
    directory,
    automaticModels: discovered.ok ? discovered.models : current.automaticModels,
    supplements: current.supplements,
  };
  const version = await deps.store.commitModelServiceVersion(expectedVersion, record);
  if (version === undefined) {
    // 提交被拒有两个原因:版本变了,或者新目录会让正在用的模型失去来源。
    if ((await deps.store.getModelService(provider))?.version === expectedVersion) {
      const hasSource = (model: string, automaticModels: readonly DiscoveredModel[]): boolean =>
        resolveServiceModelSource(
          runtime.binding,
          automaticModels.find(({ id }) => id === model),
          current.supplements.find((supplement) => supplement.model === model),
        ).ok;
      const references = (await deps.store.listModelReferences()).filter(
        (reference) =>
          reference.provider === provider &&
          hasSource(reference.model, current.automaticModels) &&
          !hasSource(reference.model, record.automaticModels),
      );
      if (references.length > 0) {
        const missing = references.map(
          ({ identity, locations }) => `${identity}（${locations.flatMap(referenceLocationText).join("、")}）`,
        );
        return sendJson(res, 409, {
          error:
            `目录没有更新：新目录里缺少正在使用的模型。${missing.join("；")}。` +
            "请恢复这些模型，或先改掉引用再刷新。",
          references,
        });
      }
    }
    return staleVersionConflict(res, deps, provider, expectedVersion, "模型服务版本已变化，请重新载入后再刷新");
  }
  return sendJson(res, 200, {
    provider,
    version,
    directory: {
      state: directory.state,
      ignoredModelCount: directory.ignoredModelCount,
      failure: directory.failure,
    },
  });
}

async function handleAddModelSupplement(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  provider: string,
): Promise<void> {
  const loaded = await loadVersionedService(req, res, deps, provider, {
    masterKey: true,
    parse: parseModelSupplementMutation,
    invalid: "模型补录只接受 model 与正整数 expectedVersion",
    conflict: "模型服务版本已变化，请重新载入后再补录",
  });
  if (loaded === undefined) return;
  const { current, input, masterKey } = loaded;
  if (await hasCurrentCustomProviderNameConflict(current)) {
    return sendJson(res, 409, {
      error: `${provider} 与当前 Pi 内置 provider 名字冲突，不能补录模型`,
    });
  }
  const runtime = await storedModelServiceRuntime(current, masterKey);
  if (!runtime.ok) return sendJson(res, 409, { error: `${runtime.error}，不能补录模型` });

  // 补录绑定的是该模型实际验证用的那一个目标(ADR 0027)。内置服务优先用它可确认的目标
  // (目录里它那一行,否则 Pi 内置表里它那一行),没有时只有已确认目标恰好一个才沿用;
  // 混合协议下定不了就拒绝并指向自定义模型服务,不猜第一项。
  let target: PiBuiltinProviderTarget;
  if (current.type === "builtin") {
    const automatic = current.automaticModels.find((model) => model.id === input.model);
    const own =
      automatic !== undefined &&
      typeof automatic.fields.api === "string" &&
      typeof automatic.fields.baseUrl === "string"
        ? { api: automatic.fields.api, baseUrl: automatic.fields.baseUrl }
        : (await piBuiltinProviderTargets(provider))?.get(input.model);
    const resolved = resolveBuiltinModelTarget(
      provider,
      input.model,
      own,
      bindingTargets(runtime.binding),
    );
    if (!resolved.ok) return sendJson(res, 409, { error: resolved.failure.message });
    target = resolved.target;
  } else {
    const [customTarget] = bindingTargets(runtime.binding);
    target = { api: customTarget!.api, baseUrl: customTarget!.baseUrl };
  }
  const validation = await validateMinimalInference(runtime.candidate, validationModelWithOverrides(
    current, runtime.candidate, current.automaticModels.find((model) => model.id === input.model) ?? input.model, target,
  ), {
    builtinTarget: target,
  });
  if (!validation.ok) {
    return sendCandidateFailure(res, validation.failure, runtime.secrets);
  }
  const committedAt = new Date((deps.now ?? Date.now)()).toISOString();
  const supplements: CommittedSupplement[] = [...current.supplements];
  const supplement = {
    model: input.model,
    source: "manual" as const,
    targetFingerprint: modelServiceTargetFingerprint(target.baseUrl, target.api),
    createdAt:
      current.supplements.find((entry) => entry.model === input.model)?.createdAt ?? committedAt,
  };
  const existing = supplements.findIndex((entry) => entry.model === input.model);
  if (existing === -1) supplements.push(supplement);
  else supplements[existing] = supplement;
  // 内置服务:验证过的目标进这一版的绑定集合,指纹随集合重算;自定义服务的目标不变。
  const targets = current.type === "builtin"
    ? normalizeModelServiceTargets([...bindingTargets(runtime.binding), target])
    : null;
  const record: ModelServiceVersionCommit = {
    provider,
    type: current.type,
    baseUrl: current.baseUrl,
    api: current.api,
    targetFingerprint: targets === null
      ? supplement.targetFingerprint
      : modelServiceTargetSetFingerprint(targets),
    targets,
    disabledReason: current.type === "custom" ? null : current.disabledReason,
    createdAt: current.createdAt,
    updatedAt: committedAt,
    credential: current.credential,
    directory: current.directory,
    automaticModels: current.automaticModels,
    supplements,
  };
  const version = await deps.store.commitModelServiceVersion(input.expectedVersion, record);
  if (version === undefined) {
    return staleVersionConflict(res, deps, provider, input.expectedVersion, "模型服务版本已变化，请重新载入后再补录");
  }
  return sendJson(res, 200, {
    provider,
    model: input.model,
    identity: modelIdentity({ provider, model: input.model }),
    source: "manual",
    version,
  });
}

async function handleDeleteModelSupplement(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  provider: string,
): Promise<void> {
  const loaded = await loadVersionedService(req, res, deps, provider, {
    masterKey: false,
    parse: parseModelSupplementMutation,
    invalid: "删除模型补录只接受 model 与正整数 expectedVersion",
    conflict: "模型服务版本已变化，请重新载入后再删除补录",
  });
  if (loaded === undefined) return;
  const { current, input } = loaded;
  const supplement = current.supplements.find((entry) => entry.model === input.model);
  if (supplement === undefined) {
    return sendJson(res, 404, {
      error: `${modelIdentity({ provider, model: input.model })} 没有补录来源`,
    });
  }
  const hasAutomaticSource = current.automaticModels.some((entry) => entry.id === input.model);
  const identity = modelIdentity({ provider, model: input.model });
  if (!hasAutomaticSource) {
    const reference = (await deps.store.listModelReferences()).find((entry) => entry.identity === identity);
    if (reference !== undefined) {
      return sendJson(res, 409, {
        error: `${identity} 的补录是当前唯一来源，仍被模型组合或辅助模型引用`,
        references: [reference],
      });
    }
  }

  const committedAt = new Date((deps.now ?? Date.now)()).toISOString();
  const record: ModelServiceVersionCommit = {
    provider,
    type: current.type,
    baseUrl: current.baseUrl,
    api: current.api,
    targetFingerprint: current.targetFingerprint,
    targets: current.targets,
    disabledReason: current.disabledReason,
    createdAt: current.createdAt,
    updatedAt: committedAt,
    credential: current.credential,
    directory: current.directory,
    automaticModels: current.automaticModels,
    supplements: current.supplements.filter((entry) => entry.model !== input.model),
  };
  const version = await deps.store.commitModelServiceVersion(input.expectedVersion, record);
  if (version === undefined) {
    return staleVersionConflict(res, deps, provider, input.expectedVersion, "模型服务版本已变化，请重新载入后再删除补录");
  }
  return sendJson(res, 200, {
    provider,
    model: input.model,
    identity,
    removedSource: supplement.source,
    remainingSources: hasAutomaticSource ? ["automatic"] : [],
    version,
  });
}

type CustomModelServiceCandidateInput = {
  provider: string;
  baseUrl: string;
  api: (typeof CUSTOM_PROVIDER_APIS)[number];
  credential: string;
  validationModel: string;
  expectedVersion: number | null;
  reconfirmedSupplements: string[];
};

function parseCustomModelServiceCandidate(
  value: unknown,
  validationRequired = true,
): CustomModelServiceCandidateInput | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const payload = value as Record<string, unknown>;
  const provider = payload["provider"];
  const api = payload["api"];
  const credential = payload["credential"];
  const validationModel = payload["validationModel"];
  const baseUrl =
    typeof payload["baseUrl"] === "string"
      ? normalizeModelServiceBaseUrl(payload["baseUrl"])
      : undefined;
  const expectedVersion = payload["expectedVersion"];
  const reconfirmed = payload["reconfirmedSupplements"];
  if (
    typeof provider !== "string" ||
    !CUSTOM_PROVIDER_NAME.test(provider) ||
    baseUrl === undefined ||
    typeof api !== "string" ||
    !CUSTOM_PROVIDER_APIS.includes(api as (typeof CUSTOM_PROVIDER_APIS)[number]) ||
    typeof credential !== "string" ||
    credential.length === 0 ||
    (validationRequired && (
      typeof validationModel !== "string" ||
      validationModel.trim() === "" ||
      validationModel !== validationModel.trim()
    )) ||
    (!validationRequired && validationModel !== undefined && (
      typeof validationModel !== "string" || validationModel !== validationModel.trim()
    )) ||
    !(expectedVersion === null || (Number.isInteger(expectedVersion) && Number(expectedVersion) > 0)) ||
    !Array.isArray(reconfirmed) ||
    reconfirmed.some(
      (identity) =>
        typeof identity !== "string" ||
        !identity.startsWith(`${provider}:`) ||
        identity.slice(provider.length + 1).trim() === "" ||
        identity !== identity.trim(),
    ) ||
    new Set(reconfirmed).size !== reconfirmed.length
  ) {
    return undefined;
  }
  return {
    provider,
    baseUrl,
    api: api as (typeof CUSTOM_PROVIDER_APIS)[number],
    credential,
    validationModel: typeof validationModel === "string" ? validationModel : "",
    expectedVersion: expectedVersion as number | null,
    reconfirmedSupplements: reconfirmed as string[],
  };
}

function redactCandidateFailure(
  failure: ModelOperationFailure,
  secrets: readonly string[],
): ModelOperationFailure {
  let message = failure.message;
  for (const secret of secrets) {
    if (secret !== "") message = message.replaceAll(secret, "[REDACTED]");
  }
  message = message
    .replace(/\bBearer\s+[^\s"',;}]+/giu, "Bearer [REDACTED]")
    .replace(
      /\b(authorization|api[-_ ]?key|credential|ciphertext|master[-_ ]?key)\b\s*[:=]\s*[^,;}\n]+/giu,
      "$1: [REDACTED]",
    );
  return { ...failure, message };
}

function sendCandidateFailure(
  res: ServerResponse,
  failure: ModelOperationFailure,
  secrets: readonly string[],
  stage: "discovery" | "validation" = "validation",
): void {
  const redacted = redactCandidateFailure(failure, secrets);
  const requestId = randomBytes(8).toString("hex");
  console.error(
    `[model-service] request ${requestId} ${stage} failed (${redacted.code}): ${redacted.message}`,
  );
  const operation = stage === "discovery" ? "模型发现" : "模型验证";
  sendJson(res, 422, { error: `${operation}失败，请按 request id 查看服务日志`, requestId });
}

async function handlePreviewCustomModelService(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
): Promise<void> {
  const payload = await readJson(req, res);
  if (payload === undefined) return;
  const input = parseCustomModelServiceCandidate(payload, false);
  if (input === undefined) {
    return sendJson(res, 400, { error: "自定义模型服务候选形状不对" });
  }
  const current = await deps.store.getModelService(input.provider);
  if (occupiedOrStale(res, input.provider, "custom", current, input.expectedVersion)) return;
  if ((await listPiBuiltinProviders()).some(({ id }) => id === input.provider)) {
    return sendJson(res, 409, { error: `${input.provider} 与当前 Pi 内置 provider 名字冲突` });
  }
  return sendModelServicePreview(res, deps, {
    candidate: {
      kind: "custom",
      provider: input.provider,
      baseUrl: input.baseUrl,
      api: input.api,
      credential: input.credential,
    },
    expectedVersion: input.expectedVersion,
    target: { baseUrl: input.baseUrl, api: input.api },
  });
}

async function handleCommitCustomModelService(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
): Promise<void> {
  const masterKey = deps.credentialMasterKey;
  if (masterKey === undefined || masterKey === "") {
    return sendJson(res, 503, { error: MASTER_KEY_MISSING });
  }
  const payload = await readJson(req, res);
  if (payload === undefined) return;
  const input = parseCustomModelServiceCandidate(payload);
  if (input === undefined) {
    return sendJson(res, 400, { error: "自定义模型服务最终候选形状不对" });
  }
  const current = await deps.store.getModelService(input.provider);
  const knownSupplements = await deps.store.listModelSupplements(input.provider);
  if (occupiedOrStale(res, input.provider, "custom", current, input.expectedVersion)) return;
  if ((await listPiBuiltinProviders()).some(({ id }) => id === input.provider)) {
    return sendJson(res, 409, { error: `${input.provider} 与当前 Pi 内置 provider 名字冲突` });
  }
  const supplementByIdentity = new Map(
    knownSupplements.map((entry) => [modelIdentity(entry), entry]),
  );
  const unknownReconfirmed = input.reconfirmedSupplements.filter(
    (identity) => !supplementByIdentity.has(identity),
  );
  if (unknownReconfirmed.length > 0) {
    return sendJson(res, 400, {
      error: "只能重新确认当前模型服务已有的模型补录",
      identities: unknownReconfirmed,
    });
  }


  const candidate = {
    kind: "custom" as const,
    provider: input.provider,
    baseUrl: input.baseUrl,
    api: input.api,
    credential: input.credential,
  };
  const discovered = await discoverServiceModels(deps, candidate);
  const targetFingerprint = modelServiceTargetFingerprint(input.baseUrl, input.api);
  const sameTarget = current?.targetFingerprint === targetFingerprint;
  const automaticModels = discovered.ok ? discovered.models : sameTarget ? current?.automaticModels ?? [] : [];
  const validationDiscovery = automaticModels.find((model) => model.id === input.validationModel);
  const validation = await validateMinimalInference(
    candidate,
    validationModelWithOverrides(current, candidate, validationDiscovery ?? input.validationModel, candidate),
  );
  if (!validation.ok) {
    return sendCandidateFailure(res, validation.failure, [input.credential]);
  }

  const committedAt = new Date((deps.now ?? Date.now)()).toISOString();
  const supplements: CommittedSupplement[] = sameTarget
    ? [...knownSupplements]
    : input.reconfirmedSupplements.map((identity) => {
        const entry = supplementByIdentity.get(identity)!;
        return {
          model: entry.model,
          source: "manual" as const,
          targetFingerprint,
          createdAt: entry.createdAt,
        };
      });
  if (!discovered.ok || validationDiscovery === undefined) {
    upsertSupplement(supplements, {
      model: input.validationModel,
      source: "manual",
      targetFingerprint,
      createdAt:
        current?.supplements.find((entry) => entry.model === input.validationModel)?.createdAt ??
        committedAt,
    });
  }
  if (!sameTarget) {
    const nextModels = new Set(discovered.ok ? discovered.models.map(({ id }) => id) : []);
    for (const supplement of supplements) nextModels.add(supplement.model);
    const unresolved = (await deps.store
      .listModelReferences())
      .filter(
        (reference) =>
          reference.provider === input.provider && !nextModels.has(reference.model),
      );
    if (unresolved.length > 0) {
      return sendJson(res, 409, {
        error: "目标切换会移除仍被模型组合或辅助模型引用的模型来源",
        references: unresolved,
      });
    }
  }
  const directory = committedDirectory({
    discovered,
    validationInDirectory: validationDiscovery !== undefined,
    validationModel: input.validationModel,
    committedAt,
    lastSuccessAt: sameTarget ? current?.directory.lastSuccessAt ?? null : null,
    failureSecrets: [input.credential],
  });
  const record: ModelServiceVersionCommit = {
    provider: input.provider,
    type: "custom",
    baseUrl: input.baseUrl,
    api: input.api,
    targetFingerprint,
    disabledReason: null,
    createdAt: current?.createdAt ?? committedAt,
    updatedAt: committedAt,
    credential: {
      state: "verified",
      apiKeyEncrypted: encryptCredential(masterKey, input.credential),
      updatedAt: committedAt,
      verifiedAt: committedAt,
      validationModel: modelIdentity({ provider: input.provider, model: input.validationModel }),
      verificationSource: "inference",
    },
    directory,
    automaticModels,
    supplements,
  };
  return commitAndRespond(res, deps, input.provider, input.expectedVersion, record);
}

async function handleDeleteCustomModelService(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  provider: string,
): Promise<void> {
  const payload = await readJson(req, res);
  if (payload === undefined) return;
  if (
    payload === null ||
    typeof payload !== "object" ||
    !("expectedVersion" in payload) ||
    typeof payload.expectedVersion !== "number" ||
    !Number.isInteger(payload.expectedVersion) ||
    payload.expectedVersion <= 0
  ) {
    return sendJson(res, 400, { error: "删除模型服务必须带正整数 expectedVersion" });
  }
  const expectedVersion = Number(payload.expectedVersion);
  const current = await deps.store.getModelService(provider);
  const references = (await deps.store.listModelReferences()).filter((reference) => reference.provider === provider);
  if (current === undefined) {
    return sendJson(res, 404, { error: `没有自定义模型服务 ${provider}` });
  }
  if (current.type !== "custom") {
    return sendJson(res, 400, { error: `${provider} 不是自定义模型服务` });
  }
  if (current.version !== expectedVersion) {
    return versionConflict(res, expectedVersion, current.version);
  }
  if (references.length > 0) {
    return sendJson(res, 409, {
      error: "模型服务仍被模型组合或辅助模型引用，不能删除",
      references,
    });
  }
  const removed = await deps.store.removeCustomModelService(provider, expectedVersion);
  if (!removed) {
    return staleVersionConflict(res, deps, provider, expectedVersion);
  }
  return sendJson(res, 200, { provider, deleted: true });
}

async function handleRenameConflictingCustomModelService(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  currentProvider: string,
): Promise<void> {
  const payload = await readJson(req, res);
  if (payload === undefined) return;
  if (
    payload === null ||
    typeof payload !== "object" ||
    !("provider" in payload) ||
    typeof payload.provider !== "string" ||
    !CUSTOM_PROVIDER_NAME.test(payload.provider) ||
    !("expectedVersion" in payload) ||
    typeof payload.expectedVersion !== "number" ||
    !Number.isInteger(payload.expectedVersion) ||
    payload.expectedVersion <= 0
  ) {
    return sendJson(res, 400, {
      error: "冲突服务改名必须带合法 provider 与正整数 expectedVersion",
    });
  }
  const provider = payload.provider;
  const expectedVersion = payload.expectedVersion;
  const current = await deps.store.getModelService(currentProvider);
  if (current === undefined) {
    return sendJson(res, 404, { error: `没有自定义模型服务 ${currentProvider}` });
  }
  if (current.version !== expectedVersion) {
    return versionConflict(res, expectedVersion, current.version);
  }
  if (current.type !== "custom" || current.disabledReason !== "name-conflict") {
    return sendJson(res, 409, { error: "只有因 provider 名称冲突而停用的自定义服务可以改名" });
  }
  if ((await listPiBuiltinProviders()).some(({ id }) => id === provider)) {
    return sendJson(res, 409, { error: `${provider} 与当前 Pi 内置 provider 名字冲突` });
  }
  const result = await deps.store.renameConflictingCustomModelService(
    currentProvider,
    provider,
    expectedVersion,
    new Date((deps.now ?? Date.now)()).toISOString(),
  );
  if (result.status === "renamed") {
    return sendJson(res, 200, { provider, version: result.version });
  }
  if (result.status === "missing-models") {
    return sendJson(res, 409, {
      error: "当前模型服务缺少仍被模型组合或辅助模型引用的模型，改名未执行",
      references: result.references,
    });
  }
  if (result.status === "provider-conflict") {
    return sendJson(res, 409, { error: `${provider} 已被现有模型服务占用` });
  }
  if (result.status === "invalid-provider") {
    return sendJson(res, 400, { error: "新 provider 名称不符合规则" });
  }
  if (result.status === "not-conflicting") {
    return sendJson(res, 409, { error: "只有因 provider 名称冲突而停用的自定义服务可以改名" });
  }
  return staleVersionConflict(res, deps, currentProvider, expectedVersion);
}


/**
 * 解析并校验一段模型组合入参。审查策略、仓库注册与每仓库覆盖共用同一形状判据；
 * 当前模型服务可用性随后由 `ensureModelCombinationAvailable` 在落库前重新投影。
 */
function parseReviewerSpecs(
  value: unknown,
  context: string,
  options: { allowEmpty?: boolean } = {},
):
  | { ok: true; reviewers: ReviewerSpec[]; reviewersJson: string }
  | { ok: false; error: string } {
  try {
    const specs = assertReviewerSpecs(value, context, options);
    return { ok: true, reviewers: specs, reviewersJson: JSON.stringify(specs) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** 审查策略里那一处辅助模型在报错里的名字。仓库那一处按 owner/repo 各说各的。 */
const GLOBAL_AUXILIARY_MODEL_CONTEXT = "辅助模型";

/**
 * 解析并校验辅助模型那一项(issue #303)。形状是一处模型引用或 null,判据与模型组合里的
 * 一项逐字相同(provider 与 model 非空、思考档位取值认得);当前可用性随后由
 * `ensureModelCombinationAvailable` 与组合共用同一次投影判。
 */
function parseAuxiliaryModel(
  value: unknown,
  context: string,
):
  | { ok: true; spec: ReviewerSpec | null; json: string | null }
  | { ok: false; error: string } {
  if (value === null || value === undefined) return { ok: true, spec: null, json: null };
  if (typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, error: `${context}要是一处模型引用,或 null(不设)。` };
  }
  const entry = value as Record<string, unknown>;
  for (const field of ["provider", "model"] as const) {
    if (typeof entry[field] !== "string" || entry[field] === "") {
      return { ok: false, error: `${context}没有 ${field}。` };
    }
  }
  const level = entry["thinkingLevel"];
  if (level !== undefined && !THINKING_LEVELS.includes(level as ThinkingLevel)) {
    return {
      ok: false,
      error:
        `${context}的思考档位不认得:${String(level)},只收 ${THINKING_LEVELS.join(" / ")}。`,
    };
  }
  const spec: ReviewerSpec = {
    provider: entry["provider"] as string,
    model: entry["model"] as string,
    ...(level === undefined ? {} : { thinkingLevel: level as ThinkingLevel }),
  };
  return { ok: true, spec, json: JSON.stringify(spec) };
}

/**
 * 查询串上的一个整数参数:没给这一项回 null,给了但不是范围内的安全整数回 `"invalid"`,
 * 由调用方按自己的措辞回 400(与 `parseRepoIds` 同一个约定)。
 */
function intQuery(
  query: URLSearchParams,
  key: string,
  bounds: { min?: number; max?: number } = {},
): number | null | "invalid" {
  const raw = query.get(key);
  if (raw === null) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) &&
    (bounds.min === undefined || value >= bounds.min) &&
    (bounds.max === undefined || value <= bounds.max)
    ? value
    : "invalid";
}

/** 时间流一页的条数。翻页用 id 游标,不用 offset——历史只增不删,游标不会漂。 */
const RUNS_PAGE = 30;

/** 跨仓库 Review Run 时间流的一页。覆盖已移除仓库的历史——评审记录只写不清。 */
async function handleRuns(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  assignment: RepoAssignment,
): Promise<void> {
  const query = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
  const beforeId = intQuery(query, "before");
  if (beforeId === "invalid") return sendJson(res, 400, { error: "before 要是整数游标" });
  const owner = query.get("owner");
  const repo = query.get("repo");
  if ((owner === null) !== (repo === null)) {
    return sendJson(res, 400, { error: "owner 与 repo 要成对给,过滤不接受半个键" });
  }
  const runs = await deps.store.listRuns({
    limit: RUNS_PAGE,
    ...(beforeId === null ? {} : { beforeId }),
    // 收窄在 SQL 里做,与评审记录一页同一个理由:回到 JS 再滤会让这一页的行数与
    // 游标对不上——滤空的一页照样给出下一页游标,滤剩几行的一页却按满页算。
    ...(assignment.refs === undefined ? {} : { repos: assignment.refs }),
    ...(owner !== null && repo !== null ? { owner, repo } : {}),
  });
  // 游标取的是这一页最后一行的 id。历史只增不删,游标不会漂。
  const nextBefore = runs.length === RUNS_PAGE ? runs[runs.length - 1]!.id : null;
  return sendJson(res, 200, { runs, nextBefore });
}

/** 评审记录一页的行数。行是审查阶段,不是轮次(issue #174)。 */
const STAGES_PAGE = 30;
/** 评审记录搜索词的长度上限。 */
const STAGE_SEARCH_CHARS = 100;

/**
 * 评审记录的一页(issue #174):每行一个审查阶段。全局列表与仓库页读的是同一个端点,
 * 仓库页多给 `owner` + `repo` 一对过滤。
 *
 * 筛选维度是状态、来源、创建人、有没有待处置与搜索词,都省即全部;认不出来的值一律 400——悄悄按「全部」处理,
 * 人看到的就是一份与自己所选无关的列表。翻页用 `offset`:排序键是最新一轮的时间,
 * 新一轮随时会把某一行顶上来,id 游标在这里不成立。
 */
async function handleStages(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  assignment: RepoAssignment,
): Promise<void> {
  const query = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
  const offset = intQuery(query, "offset", { min: 0 }) ?? 0;
  if (offset === "invalid") return sendJson(res, 400, { error: "offset 要是非负整数" });
  const owner = query.get("owner");
  const repo = query.get("repo");
  if ((owner === null) !== (repo === null)) {
    return sendJson(res, 400, { error: "owner 与 repo 要成对给,过滤不接受半个键" });
  }
  const statusRaw = query.get("status");
  if (statusRaw !== null && statusRaw !== "active" && statusRaw !== "closed") {
    return sendJson(res, 400, { error: "status 只能是 active 或 closed" });
  }
  const sourceRaw = query.get("source");
  if (sourceRaw !== null && sourceRaw !== "pull-request" && sourceRaw !== "range-review") {
    return sendJson(res, 400, { error: "source 只能是 pull-request 或 range-review" });
  }
  const pendingRaw = query.get("pending");
  if (pendingRaw !== null && pendingRaw !== "1") {
    return sendJson(res, 400, { error: "pending 只能是 1" });
  }
  const search = query.get("q");
  if (search !== null && search.length > STAGE_SEARCH_CHARS) {
    return sendJson(res, 400, { error: `q 最多 ${STAGE_SEARCH_CHARS} 个字符` });
  }
  const creator = query.get("creator");
  const scope = {
    // 收窄在 SQL 里做:回到 JS 再滤会让「这一页有几行」与翻页游标对不上。
    ...(assignment.refs === undefined ? {} : { repos: assignment.refs }),
    ...(owner !== null && repo !== null ? { owner, repo } : {}),
  };
  const [stages, facets] = await Promise.all([
    deps.store.listStages({
      offset,
      limit: STAGES_PAGE,
      ...scope,
      ...(statusRaw === null ? {} : { status: statusRaw }),
      ...(sourceRaw === null ? {} : { source: sourceRaw }),
      ...(creator === null ? {} : { creator }),
      ...(pendingRaw === null ? {} : { pending: true }),
      ...(search === null ? {} : { search }),
    }),
    deps.store.stageListFacets(scope),
  ]);
  const page: StageListPage = {
    stages,
    nextOffset: stages.length === STAGES_PAGE ? offset + STAGES_PAGE : null,
    ...facets,
  };
  return sendJson(res, 200, page);
}

/**
 * 一个阶段落在注册表里的哪个仓库。按 owner/repo 找:阶段行上只有这两格,评审记录不引用
 * 注册表(仓库移除之后阶段照样看得见)。找不到即回 undefined,取生效阈值时就只剩全局
 * 那一档——仓库都不在了,不该让这个阶段的读与处置跟着一起报错。
 */
async function stageRepoId(store: Store, stage: { owner: string; repo: string }): Promise<number | undefined> {
  return await store.findRepoId(stage.owner, stage.repo);
}

/** 阶段行上的两个键还原成 `stageSummary` 的入参:一行只带自己那一个,另一个必为 null。 */
function stageScopeOf(stage: {
  owner: string;
  repo: string;
  pullNumber: number | null;
  rangeReviewId: number | null;
}): StageScope {
  return stage.rangeReviewId === null
    ? { owner: stage.owner, repo: stage.repo, pullNumber: stage.pullNumber! }
    : { rangeReviewId: stage.rangeReviewId };
}

/**
 * 一个审查阶段的详情(issue #175):评审记录里的那一行,加它按代码推进分组的时间线。
 * 两种来源的阶段用同一份形状,详情页因此只有一个。
 *
 * 范围审查阶段另带它自己那条记录(issue #176):详情页的增量评审要 base 与当前比较
 * 项,审查完成与重跑要它此刻还是不是进行中。pull request 阶段没有这一格。
 *
 * 阶段标识是路径参数,里面的斜杠在地址里编码过,这里先解回来。解不开的与查不到的都是
 * 404:调用方要知道的都是「没有这个阶段」,而不是「这个标识长得不对」。
 */
async function handleStageDetail(
  res: ServerResponse,
  deps: WebhookServerDeps,
  rawStageId: string,
  assignment: RepoAssignment,
): Promise<void> {
  let stageId: string;
  try {
    stageId = decodeURIComponent(rawStageId);
  } catch {
    return sendJson(res, 404, { error: "没有这个审查阶段" });
  }
  const found = await deps.store.stageDetail(stageId);
  if (found === undefined) return sendJson(res, 404, { error: "没有这个审查阶段" });
  const rangeReviewId = found.stage.rangeReviewId;
  // 生效最低报告等级跟着详情一起给(issue #274):批量处置的按钮凭它决定露不露面,
  // 而看得到阶段的人不一定读得到审查策略,让面板自己再请求一次会撞权限。
  const minReportSeverity = await effectiveMinReportSeverity(
    deps.store,
    await stageRepoId(deps.store, found.stage),
  );
  const detail =
    rangeReviewId === null
      ? { ...found, minReportSeverity }
      : { ...found, minReportSeverity, rangeReview: await deps.store.getRangeReview(rangeReviewId) };
  if (!assignment.allows(detail.stage.owner, detail.stage.repo)) {
    return sendJson(res, 404, { error: "没有这个审查阶段" });
  }
  const groups = detail.groups.map((group) => ({
    ...group,
    runs: withRepublishing(deps, group.runs),
  }));
  return sendJson(res, 200, { ...detail, groups });
}

/**
 * 一轮 Review Run(issue #174)。评审记录的一行点开的是该阶段最新一轮,行上只带它的
 * id,轮次本身按 id 在这里取,与时间流读的是同一份投影。
 */
async function handleRun(res: ServerResponse, deps: WebhookServerDeps, runId: number): Promise<void> {
  const run = (await deps.store.listRuns({ limit: 1, id: runId }))[0];
  if (run === undefined) return sendJson(res, 404, { error: "没有这一轮 Review Run" });
  return sendJson(res, 200, { run });
}

/**
 * 给这个阶段里还没判过行作者的 Finding 补录(issue #199)。
 *
 * 升级前落的行没有行作者,判定失败留空的那些也没有。补录放在读路径上:阶段页被打开
 * 时顺手判一次,前端不用知道这回事,也不必为历史数据跑一次全库迁移。
 *
 * 在仓库的缓存副本上按各自那一轮的 head 判:历史轮次的 head 由 `pinRunCommits` 钉住
 * (issue #161),仍然可达。副本不在、head 不可达、行号越界都算判不出来,那几条留
 * NULL,下次读取再试。整个补录包在 try 里:行作者是附带的归属信息,取不到不该让阶段
 * 页打不开。
 */
async function backfillLineAuthors(
  deps: WebhookServerDeps,
  ref: RepoRef,
  scope: StageScope,
): Promise<void> {
  try {
    const repoPath = repoCachePath(deps.cacheDir, ref);
    // 副本还没备过就没什么可判的。先看一眼而不是让 git 逐组报错:阶段页每打开一次就
    // 要为每条留空的 Finding 白起一个 git 进程,还会往日志里刷一遍同样的失败。
    if (!existsSync(join(repoPath, ".git"))) return;
    const pending = await deps.store.pendingLineAuthors(scope);
    if (pending.length === 0) return;
    const authors = await findingLineAuthors(
      repoPath,
      pending.map((entry) => ({ revision: entry.headSha, file: entry.file, line: entry.line })),
    );
    const found = pending.flatMap((entry, index) => {
      const lineAuthor = authors[index];
      return lineAuthor === undefined ? [] : [{ findingId: entry.findingId, lineAuthor }];
    });
    if (found.length > 0) {
      await deps.store.recordLineAuthors(found);
    }
  } catch (error) {
    console.error(
      "[panel] 行作者补录失败,这个阶段的那几条仍留空:",
      error instanceof Error ? error.message : String(error),
    );
  }
}

/**
 * 一个审查阶段的当前状态(issue #168):按 Finding Identity 汇总的 Finding 列表、三个
 * 计数与逐轮的时间线。
 *
 * 阶段有两条链路,入参因此二选一:`rangeReviewId` 取那个范围审查名下的全部轮次,
 * `owner` + `repo` + `pullNumber` 取那个 pull request 名下、不属于任何范围审查的那些。
 * 两条都给或都不给都是 400——「这是哪个阶段」不能由服务端替调用方猜。
 *
 * 汇总取出来之前先补一次行作者(issue #199):补上的这一次就带出去,补不上的按 null
 * 给,两种都照常 200。
 */
async function handleStageSummary(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
): Promise<void> {
  const query = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
  const rangeReviewId = intQuery(query, "rangeReviewId", { min: 1 });
  const owner = query.get("owner");
  const repo = query.get("repo");
  const pullNumber = intQuery(query, "pullNumber", { min: 1 });
  const byPullRequest = owner !== null || repo !== null || pullNumber !== null;
  if ((rangeReviewId !== null) === byPullRequest) {
    return sendJson(res, 400, {
      error: "要按 rangeReviewId 或 owner + repo + pullNumber 取一个阶段,两条只能给一条",
    });
  }
  if (rangeReviewId !== null) {
    if (rangeReviewId === "invalid") {
      return sendJson(res, 400, { error: "rangeReviewId 要是正整数" });
    }
    const rangeReview = await deps.store.getRangeReview(rangeReviewId);
    if (rangeReview === undefined) return sendJson(res, 404, { error: "没有这个范围审查" });
    // 这一档只按 rangeReviewId 取轮次;容器 PR 还没建出来时它名下本来就一轮都没有。
    const scope = { rangeReviewId };
    await backfillLineAuthors(deps, rangeReview, scope);
    const summary = await deps.store.stageSummary(scope);
    return sendJson(res, 200, { ...summary, timeline: withRepublishing(deps, summary.timeline) });
  }
  if (owner === null || repo === null || pullNumber === null) {
    return sendJson(res, 400, { error: "owner、repo 与 pullNumber 要一起给" });
  }
  if (pullNumber === "invalid") {
    return sendJson(res, 400, { error: "pullNumber 要是正整数" });
  }
  const scope = { owner, repo, pullNumber };
  await backfillLineAuthors(deps, { owner, repo }, scope);
  const summary = await deps.store.stageSummary(scope);
  return sendJson(res, 200, { ...summary, timeline: withRepublishing(deps, summary.timeline) });
}

/**
 * 一轮 Review Run 的审查轨迹(CONTEXT.md,issue #171),按 `seq` 升序。
 *
 * 可见范围与轮次详情一致(登录即可读,仓库分配决定读得到哪些):能看轮次就能看它的
 * 轨迹,不另配一格。升级前跑过的轮次一条事件都没有,回空列表——那不是错误,是
 * 那时候还不记过程。
 */
async function handleRunTrace(res: ServerResponse, deps: WebhookServerDeps, runId: number): Promise<void> {
  const events = await deps.store.getRunRange(runId) === undefined ? undefined : await deps.store.listTrace(runId);
  if (events === undefined) return sendJson(res, 404, { error: "没有这一轮 Review Run" });
  return sendJson(res, 200, { events });
}

/** 续传起点的一个来源。认不出来的按 0 算,即「从头给」。 */
function positiveSeq(raw: string | undefined | null): number {
  const seq = Number(raw);
  return Number.isSafeInteger(seq) && seq > 0 ? seq : 0;
}

/**
 * 一条 SSE 帧:`id` 取 `seq`,断线之后浏览器用它作 `Last-Event-ID` 续传。
 *
 * 瞬时帧没有 `seq`,帧里因此不带 `id`(issue #340):浏览器只把带 id 的帧记成续传位置,
 * 重连时回放从落库事件里读,瞬时帧不在其中。
 */
function traceFrame(event: BroadcastEvent): string {
  const id = "seq" in event ? `id: ${event.seq}\n` : "";
  return `${id}event: trace\ndata: ${JSON.stringify(event)}\n\n`;
}

/**
 * 审查轨迹的实时推送(issue #171)。
 *
 * 先订阅再回放,两步之间没有 await:事件由同一个进程同步广播,中间插不进第三方,
 * 因此既不会漏也不会重。这一轮已经结束时不订阅,回放完直接发 `end` 并关闭——没有后续
 * 事件可等,让页面挂着等于让它永远转圈。
 */
async function handleRunTraceStream(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  runId: number,
): Promise<void> {
  const exists = (await deps.store.getRunRange(runId)) !== undefined;
  if (!exists) return sendJson(res, 404, { error: "没有这一轮 Review Run" });
  return streamTrace(req, res, deps, runChannel(runId), async (afterSeq) =>
    await deps.store.listTrace(runId, afterSeq),
  );
}

/**
 * 一条轨迹的实时推送(issue #171,issue #214 起知识轨迹共用)。回放与订阅之外的差别只有
 * 「事件从哪里读」,由 `replay` 给。
 */
async function streamTrace(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  channel: string,
  replay: (afterSeq: number) => Promise<readonly (TraceEvent | RuleTraceEvent | AgentSessionEntryRecord)[]>,
): Promise<void> {
  // 只补这个序号之后的那些。两条来源:浏览器重连时自动带的 `Last-Event-ID`,以及
  // 查询串上的 `?after=`——原生 `EventSource` 设不了首个请求的请求头,面板打开时先取
  // `/trace` 补历史、再拿最后那个 seq 接流,只能走查询串。两个都在时取大的:它们说的
  // 是同一件事,取小的会把已经收到的事件再发一遍。认不出来的值按「从头给」处理。
  const header = req.headers["last-event-id"];
  const query = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
  const afterSeq = Math.max(
    positiveSeq(Array.isArray(header) ? header[0] : header),
    positiveSeq(query.get("after")),
  );

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    // 反代默认缓冲响应体,缓冲下来「实时」就变成了跑完一次性出现。
    "x-accel-buffering": "no",
  });
  // 头要立刻发出去。`?after=` 给的是最后一条时没有可回放的帧,不 flush 的话 node 会把头
  // 攒到第一次 write,页面这边就是「连了但没 open」,反代等满读超时再按失败断掉——
  // 浏览器把没握手成功的 EventSource 当永久失败,不再重连。
  res.flushHeaders();

  // 模型一次调用可以静默一两分钟,长过反代的读超时。定时写一条 SSE 注释帧(以冒号开头,
  // 浏览器不当事件),让反代看到上游还活着。
  const heartbeat = setInterval(() => {
    res.write(": keep-alive\n\n");
  }, deps.traceHeartbeatMs ?? TRACE_HEARTBEAT_MS);

  const finish = (): void => {
    clearInterval(heartbeat);
    res.write("event: end\ndata: {}\n\n");
    res.end();
  };

  // 回放排在订阅之后:反过来的话两步之间落的事件谁都写不出去。回放此刻要等一次开库
  // (issue #446),这中间到的事件与结束信号先攒着,回放写完再按原序补出——同步那会儿
  // 它们根本排不进这个缝里,攒一攒是为了让帧的先后与迁移前逐字一致。
  let backlog: (() => void)[] | undefined = [];
  const write = (emit: () => void): void => {
    if (backlog === undefined) emit();
    else backlog.push(emit);
  };
  const unsubscribe = subscribeTrace(channel, {
    onEvent: (event) => write(() => res.write(traceFrame(event))),
    onEnd: () => write(finish),
  });

  for (const event of await replay(afterSeq)) res.write(traceFrame(event));
  const queued = backlog;
  backlog = undefined;
  for (const emit of queued) emit();

  if (unsubscribe === undefined) {
    finish();
    return;
  }
  res.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
}

/** 本地副本里取不到 Review Range 的三档各自对应一句话。这不是服务出错,是代码不在了。 */
const RANGE_DIFF_REJECTION: Record<RangeDiffRejection["reason"], string> = {
  "base-missing": "这一轮的 base commit 已经不在本地副本里,看不了 diff",
  "head-missing": "这一轮的 head commit 已经不在本地副本里(分支删了或者被强推过),看不了 diff",
  "no-merge-base": "base 与 head 没有共同祖先,算不出 Review Range",
};

/** 准备一轮 diff 的结果:解析好的 Review Range,或者一条给人看的拒绝。 */
type RunDiffPreparation = PreparedRange | { ok: false; status: number; error: string };

/**
 * 取一轮 diff 之前要做的全部准备:库里的两端、Forge 上的仓库与 pull request、本地副本
 * 上的两端解析与 merge-base。
 *
 * base 的出处两条链路不同——范围审查记着阶段基准,PR 触发的那一档库里只有 head,base
 * 要去 Forge 上读那个 pull request。取到之后一律按 merge-base 算,与 Reviewer 读的那份
 * 以及 Forge 的 PR 页面是同一个范围。
 */
async function prepareRunDiff(
  deps: WebhookServerDeps,
  runId: number,
): Promise<RunDiffPreparation> {
  const run = await deps.store.getRunRange(runId);
  if (run === undefined) return { ok: false, status: 404, error: "没有这一轮 Review Run" };
  const forge = deps.forges.gitea;
  if (forge === undefined) {
    return { ok: false, status: 503, error: "gitea 没有配置 Forge,取不了 diff" };
  }

  const ref: RepoRef = { owner: run.owner, repo: run.repo };
  let options: RangeDiffOptions;
  try {
    const [repository, credentials, pullRequest] = await Promise.all([
      forge.getRepository(ref),
      forge.cloneCredentials(ref),
      run.baseSha === null
        ? forge.getPullRequest({ ...ref, number: run.pullNumber })
        : null,
    ]);
    options = {
      cacheDir: deps.cacheDir,
      ref,
      cloneUrl: repository.cloneUrl,
      credentials,
      baseSha: run.baseSha ?? pullRequest!.baseSha,
      headSha: run.headSha,
    };
  } catch (error) {
    return { ok: false, status: 502, error: `读不到仓库或取不回代码:${failureText(error)}` };
  }

  try {
    const prepared = await prepareRangeDiff(options);
    if (!prepared.ok) {
      return { ok: false, status: 409, error: RANGE_DIFF_REJECTION[prepared.reason] };
    }
    return prepared;
  } catch (error) {
    return { ok: false, status: 502, error: `取 diff 失败:${failureText(error)}` };
  }
}

/**
 * 一次准备管多久。够一次详情页打开:浏览器对同一站点只开六条连接,几十个文件请求是分
 * 几拨到的,只合并「同时在飞」的那些会让每一拨各做一遍准备。
 *
 * 代价是 PR 触发那一档的 base 跟着 pull request 的 base 分支走,这段时间里 base 分支
 * 前进了的话,范围晚这么久才跟上。用真实时钟:这里量的是过了多久,不是领域时间。
 */
const RUN_DIFF_RANGE_TTL_MS = 10_000;

/** 每一轮最近一次准备。先按 store 分:同一进程里跑多个服务时互不串。 */
const runDiffPreparations = new WeakMap<Store, Map<number, { at: number; pending: Promise<RunDiffPreparation> }>>();

/**
 * 一轮的准备工作在这段时间里只做一次(issue #181)。
 *
 * 面板打开一轮详情会按文件发几十个 `?file=` 请求,而这几十个要的准备是同一份:各做一遍
 * 等于同一时刻多出几十次 Gitea 往返与上百个 git 子进程,机器被这批活占满,同一进程里排
 * 在后面的请求(含审查轨迹的 SSE 握手)只能等它干完。
 *
 * 只有成功的那次留下来。失败当场丢掉:并发的那一拨仍旧共用一次,而人重试时重新去取,
 * 不会被一次 Forge 抖动黏住十秒。
 */
async function runDiffRange(deps: WebhookServerDeps, runId: number): Promise<RunDiffPreparation> {
  const now = Date.now();
  let preparations = runDiffPreparations.get(deps.store);
  if (preparations === undefined) {
    preparations = new Map();
    runDiffPreparations.set(deps.store, preparations);
  }
  for (const [stale, entry] of preparations) {
    if (now - entry.at >= RUN_DIFF_RANGE_TTL_MS) preparations.delete(stale);
  }
  const cached = preparations.get(runId);
  if (cached !== undefined) return cached.pending;

  const pending = prepareRunDiff(deps, runId);
  preparations.set(runId, { at: now, pending });
  void pending.then(
    (prepared) => {
      if (!prepared.ok) preparations.delete(runId);
    },
    () => preparations.delete(runId),
  );
  return pending;
}

/**
 * 一轮 Review Run 的完整 diff。不带 `file` 时回文件列表(每个文件带增删行数),带 `file`
 * 时只回那一个文件的 unified diff:面板按文件懒加载,大 diff 因此不必一次全取。
 */
async function handleRunDiff(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  runId: number,
): Promise<void> {
  const query = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
  const file = query.get("file");
  const prepared = await runDiffRange(deps, runId);
  if (!prepared.ok) return sendJson(res, prepared.status, { error: prepared.error });

  try {
    if (file === null || file === "") {
      return sendJson(res, 200, {
        baseSha: prepared.mergeBaseSha,
        headSha: prepared.headSha,
        files: await readRangeDiffFiles(prepared),
      });
    }
    return sendJson(res, 200, { path: file, patch: await readRangeFileDiff(prepared, file) });
  } catch (error) {
    return sendJson(res, 502, { error: `取 diff 失败:${failureText(error)}` });
  }
}

/**
 * 目标在请求体里的两个端点(重跑、发起范围审查)共用的仓库门禁,顺序不能换:
 * 受限账号先判分配,分配外与不存在同形一律 404,连「这个仓库没注册」都不透出;
 * 可见集合本来就只含已注册仓库,未注册的对他必然在分配外。系统管理员不受分配限制,
 * 走的才是注册表那一档。拒绝时响应已经发出去,回 undefined 让调用方直接返回。
 */
async function assignedRegisteredRepo(
  res: ServerResponse,
  deps: WebhookServerDeps,
  assignment: RepoAssignment,
  ref: { owner: string; repo: string },
  action: string,
): Promise<RepoSummary | undefined> {
  if (!assignment.allows(ref.owner, ref.repo)) {
    sendJson(res, 404, { error: "没有这个仓库" });
    return undefined;
  }
  const registered = (await deps.store.listRepos()).find(
    (row) => row.owner === ref.owner && row.repo === ref.repo,
  );
  if (registered === undefined) {
    sendJson(res, 409, { error: `仓库不在注册表里,先注册再${action}` });
    return undefined;
  }
  return registered;
}

/** 本轮指令的长度上限,与处置备注同一量级:它是一句要求,不是一份规范。 */
const RUN_DIRECTIVE_MAX = 500;

/**
 * 四个发起入口共用的本轮指令解析(CONTEXT.md 本轮指令,issue #225)。
 *
 * 非必填:不给、给空串、给一串空白都是「这一轮没有指令」,返回 undefined。类型不对或
 * 超长回 400——静默截断会让人以为整句都进去了,而模型只看到半句。拒绝时响应已经发出去,
 * 返回 `"rejected"` 让调用方直接返回。
 */
function readDirective(
  res: ServerResponse,
  raw: unknown,
): string | undefined | "rejected" {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    sendJson(res, 400, { error: "directive 要是字符串" });
    return "rejected";
  }
  const trimmed = raw.trim();
  if (trimmed.length > RUN_DIRECTIVE_MAX) {
    sendJson(res, 400, { error: `本轮指令最多 ${RUN_DIRECTIVE_MAX} 个字` });
    return "rejected";
  }
  return trimmed === "" ? undefined : trimmed;
}

/**
 * 重跑与增量评审共用的模式解析(CONTEXT.md 只复核,issue #242、#250)。
 *
 * 非必填,不给即调用方给的那一档:重跑不给是只复核,清历史是它的常态;增量评审不给是
 * 完整审查,推进的常态是作者推了新代码。认不出的取值当场 400——悄悄按默认跑会开出一轮
 * 不是人要的审查。发起范围审查不收这一格,它永远是完整审查。
 */
function readMode(
  res: ServerResponse,
  raw: unknown,
  fallback: ReviewRunMode,
): ReviewRunMode | "rejected" {
  if (raw === undefined || raw === null) return fallback;
  if (raw === "full" || raw === "verdict-only") return raw;
  sendJson(res, 400, { error: 'mode 只能是 "verdict-only" 或 "full"' });
  return "rejected";
}

/**
 * 只复核的准入(issue #242、#250、#251、#276)。三处入口共用:同一个阶段从哪里推都是同一
 * 个结果。
 *
 * 先把落在回退或删除文件上的未处置历史自动处置掉(issue #276):它们所在的文件不在这一次
 * 的可审文件集里,谁都复核不到,不在这里清就只有等一次完整审查才清得掉,而这一闸又恰恰
 * 会拦下那一轮只复核。判据、备注与写 Forge 失败的规则与开跑那一步同一份。
 *
 * 再判这个阶段还有没有可复核的东西:与编排层过滤文件集的是同一道(`openHistory` 加可审
 * 文件集求交)。刚处置掉的那些本来就不落在可审文件里,它们进不了这个交集,判据因此不受
 * 上一步影响,历史读一次就够。
 *
 * 可审文件集与变更文件清单由调用方给,规则相同(`reviewableFiles`,issue #251):三处入口
 * 都从本地副本算(`localChangedFiles`)。增量评审那一处是非这样不可——它要审的是还没推上去
 * 的新比较项,Forge 上那份说的是上一个比较项的事;重跑两处同理,Forge 的 `listChangedFiles`
 * 按页翻,一个大范围(近两千个文件)要一百多秒,而这道闸排在 202 之前。
 *
 * 返回 undefined 即放行;返回一句话即 409 的文案——刚处置掉几条也写进去,人因此知道被拒
 * 之前发生了什么,不用再去阶段列表里找。
 */
async function verdictOnlyRejection(
  store: Store,
  forge: Forge,
  ref: PullRequestRef,
  scope: StageScope,
  reviewable: ReadonlySet<string>,
  changedFiles: readonly { path: string }[],
): Promise<string | undefined> {
  const history = await store.stageHistory(scope);
  const absent = absentHistory(history, reviewable, changedFiles);
  let disposed = 0;
  if (absent.length > 0) {
    const done = await disposeAbsentHistory(forge, ref, store, absent);
    disposed = done.disposed.deleted.length + done.disposed.reverted.length;
  }
  const count = openHistory(history).some((entry) => reviewable.has(entry.file)) ? undefined : disposed;
  if (count === undefined) return undefined;
  return count === 0
    ? VERDICT_ONLY_NOTHING_TO_DO
    : `已自动处置 ${count} 条回退或删除文件上的历史,${VERDICT_ONLY_NOTHING_TO_DO}`;
}

/**
 * 这一次要比的那一段有哪些变更文件,从本地副本算。
 *
 * 不用 `Forge.listChangedFiles`:它按页翻(一页五十条),线上一个改了 1961 个文件的
 * 范围审查要翻四十一页、耗掉一百三十八秒,而重跑的准入闸排在 202 之前,反代六十秒就超时
 * 了。本地副本上一次 `git diff` 只是几秒的事,增量评审早就是这么算的(issue #250)。
 *
 * 两端在副本里解析不出来时不放行:那说明这一轮要审的 commit 已经不在,与「取不回代码」
 * 同一档,让人看到原因比悄悄按空文件集放行安全——空集会让准入闸判「没有可复核的东西」。
 */
async function localChangedFiles(
  deps: WebhookServerDeps,
  forge: Forge,
  ref: RepoRef,
  baseSha: string,
  headSha: string,
): Promise<{ changedFiles: RangeDiffFile[]; reviewable: Set<string> }> {
  const [repository, credentials] = await Promise.all([
    forge.getRepository(ref),
    forge.cloneCredentials(ref),
  ]);
  const prepared = await prepareRangeDiff({
    cacheDir: deps.cacheDir,
    ref,
    cloneUrl: repository.cloneUrl,
    credentials,
    baseSha,
    headSha,
  });
  if (!prepared.ok) throw new Error(RANGE_DIFF_REJECTION[prepared.reason]);
  const changedFiles = await readRangeDiffFiles(prepared);
  return { changedFiles, reviewable: new Set(reviewableFiles(changedFiles)) };
}

/** 只复核在一个没有未处置历史的阶段上被拒的那句话。两种入参共用,措辞一致。 */
const VERDICT_ONLY_NOTHING_TO_DO =
  "这个阶段没有未处置的历史 Finding,只复核跑不出任何结果;要找新问题请勾上完整审查";

/**
 * 发起与推进共用的比较项来源解析(issue #234)。
 *
 * 它只用来下次把选择器开在同一条分支或 Tag 模式上,不是历史事实,认不出的形状直接丢
 * 掉而不是回 400:一次开不对弹窗远好过挡住一次审查。
 */
function readComparisonSource(raw: unknown): ComparisonSource | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const { kind, name } = raw as { kind?: unknown; name?: unknown };
  if (kind !== "branch" && kind !== "tag") return undefined;
  if (typeof name !== "string" || name === "") return undefined;
  return { kind, name };
}

/**
 * 一个审查阶段同时只开一轮重跑。
 *
 * 线上的一次重跑在反代那一侧超时,接到的却是 504;人又点了一次,同一个阶段的同一个 head
 * 上于是并行跑了两轮只复核。挡它要两件事一起看:
 *
 * - 库里这个阶段有没有没结束的轮次,判法与定时检查的 run-in-flight 同一个(`interruptedRuns`
 *   里没有结束时间的那些,含等待续跑的);
 * - 本进程里已经回了 202、轮次行还没落库的那一段。`startRun` 在 202 之后才异步跑,行走
 *   等后台走到 `runReview` 的 `store.startRun` 才插进去,只查库挡不住两个几乎同时到的
 *   请求。
 *
 * 登记在回 202 之前同步完成(服务是单进程,判与写之间没有 await),这一轮收尾或根本没
 * 开起来时摘除。登记挂在 `deps` 上:同一份 deps 就是同一个服务实例,几个测试各起各的服务
 * 因此互不干扰。
 *
 * 补发(ADR 0037)占的是同一张表,值是正在补发的那一轮,重跑登记的值是 undefined。
 */
const stageClaims = new WeakMap<WebhookServerDeps, Map<string, number | undefined>>();

/**
 * 正在推进比较项或审查完成的阶段,值是同时有几件。补发据此让路:那两件会移动或关掉容器 PR。
 * 不并进 `stageClaims`:重跑与这两件之间没有互斥,合成一张表会多挡住它们。
 */
const stageMoves = new WeakMap<WebhookServerDeps, Map<string, number>>();

/**
 * 这个阶段正在发布评论时回绝的那句话。正在发布有两种来源:最新一轮首次发布由库说
 * (`store.stagePublishing`),正在补发由 `stageClaims` 说。两处调用方都先查库再同步读登记,
 * 读完到自己登记之间没有 await,两边因此只会有一个先到。
 */
function publishingBusy(then: string): string {
  return `这个阶段正在发布评论,等它结束再${then}`;
}

/** 推进与审查完成动 Forge 之前登记,返回放手的句柄;这个阶段正在发布时返回 undefined。 */
async function holdStageMove(
  deps: WebhookServerDeps,
  scope: StageScope,
): Promise<(() => void) | undefined> {
  const publishing = await deps.store.stagePublishing(scope);
  const key = stageKey(scope);
  if (publishing || stageClaims.get(deps)?.get(key) !== undefined) return undefined;
  const moves = stageMoves.get(deps) ?? new Map<string, number>();
  stageMoves.set(deps, moves);
  moves.set(key, (moves.get(key) ?? 0) + 1);
  return () => {
    const left = moves.get(key)! - 1;
    if (left === 0) moves.delete(key);
    else moves.set(key, left);
  };
}

/** pull request 阶段的键。与范围审查的键不同形,两档因此不会互相挡。 */
function prStageKey(owner: string, repo: string, pullNumber: number): string {
  return `pr:${owner}/${repo}#${pullNumber}`;
}

/**
 * 范围审查阶段的键。容器 PR 的号不进键:它只是这个阶段的一面,同一轮次两样都记着,按
 * 范围审查的那一面认就够了。
 */
function rangeStageKey(rangeReviewId: number): string {
  return `range:${rangeReviewId}`;
}

function stageKey(scope: StageScope): string {
  return "rangeReviewId" in scope
    ? rangeStageKey(scope.rangeReviewId)
    : prStageKey(scope.owner, scope.repo, scope.pullNumber);
}

/** 一个没结束的轮次属于哪个阶段。两种阶段互斥,范围审查那一轮不属于它的容器 PR。 */
function stageKeyOfRun(run: InterruptedRunDetail): string {
  return run.rangeReviewId === null
    ? prStageKey(run.owner, run.repo, run.pullNumber)
    : rangeStageKey(run.rangeReviewId);
}

/** 占这个阶段要做的事。带轮次号即补发那一轮,省略即重跑。 */
type StageAction = { republish?: number };

/** 这个阶段还有一轮没跑完。进程内那一档还不知道轮次号,括号那半句因此省掉。 */
function rerunStageBusy(action: StageAction, runId?: number): string {
  const which = runId === undefined ? "" : `(第 ${runId} 轮)`;
  const then = action.republish === undefined ? "重跑" : "补发";
  return `这个阶段还有一轮没跑完${which},等它结束再${then}`;
}

/** 正在补发的那些轮次。 */
function republishingRuns(deps: WebhookServerDeps): Set<number | undefined> {
  return new Set(stageClaims.get(deps)?.values());
}

/** 时间线上盖上「正在补发」(ADR 0037):它是进程内的事实,库里那一份只说得出能不能补发。 */
function withRepublishing(
  deps: WebhookServerDeps,
  timeline: readonly StageTimelineEntry[],
): StageTimelineEntry[] {
  const running = republishingRuns(deps);
  return timeline.map((entry) =>
    running.has(entry.runId) ? { ...entry, republish: "running" } : entry,
  );
}

/**
 * 占住一个阶段,返回放手的句柄;这个阶段正忙时返回一句 409 的文案。
 *
 * 先查库再登记,两步之间没有 await:两个请求都过了库那一关时,先到的那个在这里登记上,
 * 后到的看到的就是登记。反过来先登记再查库的话,「库里早就在跑」那一档报不出轮次号。
 *
 * 调用方在回 202 之后把 `release` 交给 `startRun`,由它在收尾时摘除;回 202 之前每一条
 * 回绝都自己 `release()`。
 */
async function claimRerunStage(
  deps: WebhookServerDeps,
  scope: StageScope,
  action: StageAction = {},
): Promise<{ release: () => void } | { error: string }> {
  const key = stageKey(scope);
  const unfinished = (await deps.store.interruptedRuns()).find(
    (run) => stageKeyOfRun(run) === key,
  );
  if (unfinished !== undefined) return { error: rerunStageBusy(action, unfinished.runId) };
  const publishing = await deps.store.stagePublishing(scope);
  let claims = stageClaims.get(deps);
  if (claims === undefined) {
    claims = new Map();
    stageClaims.set(deps, claims);
  }
  if (publishing || claims.get(key) !== undefined) {
    return { error: publishingBusy(action.republish === undefined ? "重跑" : "补发") };
  }
  if (claims.has(key)) return { error: rerunStageBusy(action) };
  if (action.republish !== undefined && stageMoves.get(deps)?.has(key) === true) {
    return { error: "这个阶段正在推进比较项或审查完成,等它结束再补发" };
  }
  claims.set(key, action.republish);
  return {
    release: () => {
      claims.delete(key);
    },
  };
}

/**
 * 手动重跑:对一个阶段开新一轮 Review Run,走既有的跨轮次折叠。同一 head commit 重复审
 * 在这里是合法诉求(spec 原话),目标分支在不在自动评审分支里也不管。
 *
 * 两种来源共用这一个端点(issue #176),入参二选一:pull request 阶段给 owner/repo/
 * pullNumber——用名字而非数值 id,时间流里的历史行(含已移除仓库)只有名字;范围审查
 * 阶段给 `rangeReviewId`,在它当前的比较项上再跑一轮。
 */
async function handleRerun(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  triggeredBy: string,
  assignment: RepoAssignment,
): Promise<void> {
  // 正在排空(issue #249):两种入参都挡在这里,重跑开出来的轮次一样跑不完。
  if (deps.drain?.draining() === true) {
    return sendJson(res, 503, { error: "服务正在排空,等它起回来再重跑" });
  }
  const payload = await readJson<{
    owner?: unknown;
    repo?: unknown;
    pullNumber?: unknown;
    rangeReviewId?: unknown;
    directive?: unknown;
    mode?: unknown;
  } | null>(req, res);
  if (payload === undefined) return;
  // 本轮指令两种来源共用一格,两条分支之前先解析(issue #225)。模式同律(issue #242)。
  const directive = readDirective(res, payload?.directive);
  if (directive === "rejected") return;
  const mode = readMode(res, payload?.mode, "verdict-only");
  if (mode === "rejected") return;
  if (payload !== null && payload.rangeReviewId !== undefined) {
    const rangeReviewId = payload.rangeReviewId;
    if (typeof rangeReviewId !== "number" || !Number.isSafeInteger(rangeReviewId) || rangeReviewId <= 0) {
      return sendJson(res, 400, { error: "rangeReviewId 要是正整数" });
    }
    return rerunRangeReview(res, deps, rangeReviewId, triggeredBy, assignment, directive, mode);
  }
  if (
    payload === null ||
    typeof payload.owner !== "string" ||
    typeof payload.repo !== "string" ||
    typeof payload.pullNumber !== "number" ||
    !Number.isSafeInteger(payload.pullNumber)
  ) {
    return sendJson(res, 400, {
      error:
        'body 要是 {"owner", "repo", "pullNumber"} 形状(pullNumber 是整数),或 {"rangeReviewId"}',
    });
  }
  const { owner, repo, pullNumber } = payload;

  // 目标在请求体里,过滤层看不到,这里自己判。
  const registered = await assignedRegisteredRepo(res, deps, assignment, { owner, repo }, "重跑");
  if (registered === undefined) return;
  if (await ruleSetUnconfirmed(deps.store, registered.repoId)) {
    return sendJson(res, 409, { error: RULE_SET_UNCONFIRMED });
  }
  const forge = deps.forges.gitea;
  if (forge === undefined) {
    return sendJson(res, 503, { error: "gitea 没有配置 Forge,重跑不了" });
  }

  // 同一个阶段同时只开一轮(`claimRerunStage`)。排在读 PR 与算 diff 之前:那两步是这一条
  // 端点里最贵的两段,等它们跑完再判重,重复的那一次已经白跑了几十秒。
  const claim = await claimRerunStage(deps, { owner, repo, pullNumber });
  if ("error" in claim) return sendJson(res, 409, { error: claim.error });

  const ref = { owner, repo, number: pullNumber };
  let pullRequest: PullRequest;
  try {
    pullRequest = await forge.getPullRequest(ref);
  } catch {
    claim.release();
    return sendJson(res, 404, { error: "PR 读不到:号不对,或 bot 无权限" });
  }
  const { headSha } = pullRequest;
  const releaseHead = await claimHead(deps, { ...ref, headSha });
  if (releaseHead === undefined) {
    claim.release();
    return sendJson(res, 409, { error: "这个 head commit 正在审,等它结束再重跑" });
  }
  const release = (): void => {
    releaseHead();
    claim.release();
  };
  // 只复核那一轮开跑之前先问一句这个阶段还有没有可复核的东西:一轮什么都不做的
  // Review Run 不该被开出来(issue #242)。判据与编排层过滤文件集的是同一个。
  // 排在读 PR 之后:PR 根本不存在时该说的是那件事,不是这个阶段没有历史。
  if (mode === "verdict-only") {
    let changedFiles: RangeDiffFile[];
    let reviewable: Set<string>;
    try {
      // 两端取自刚读到的那个 pull request,不再去 Forge 翻变更文件(见 `localChangedFiles`)。
      ({ changedFiles, reviewable } = await localChangedFiles(
        deps,
        forge,
        { owner, repo },
        pullRequest.baseSha,
        headSha,
      ));
    } catch (error) {
      release();
      return sendJson(res, 502, { error: `取不回这一轮的变更文件:${failureText(error)}` });
    }
    const rejection = await verdictOnlyRejection(
      deps.store,
      forge,
      ref,
      { owner, repo, pullNumber },
      reviewable,
      changedFiles,
    );
    if (rejection !== undefined) {
      release();
      return sendJson(res, 409, { error: rejection });
    }
  }
  // 与自动投递调用同一个启动器；快照在 202 响应和后台首批之前已经完整物化。
  let plan: ReviewRunPlan;
  try {
    plan = await buildRunPlan(deps, registered.repoId);
  } catch (error) {
    release();
    return sendJson(res, 409, {
      error: `模型覆盖坏了,先改组合再重跑:${error instanceof Error ? error.message : String(error)}`,
    });
  }
  sendJson(res, 202, { pullNumber, headSha });
  void startRun(
    deps,
    forge,
    { platform: "gitea", owner, repo, number: pullNumber, headSha, draft: false, action: "rerun" },
    plan,
    triggeredBy,
    undefined,
    directive,
    mode,
    "panel",
    // 这一轮收尾时摘掉两处登记(见 `claimRerunStage` 与 `claimHead`)。
    release,
  );
}

/**
 * 范围审查阶段的重跑(issue #176):在当前比较项上再跑一轮,新一轮归入同一个范围审查。
 *
 * 比较项取库里那一行,不去 Forge 读容器 PR 的 head:「这个阶段此刻在审什么」的权威就是
 * 这条记录,推进时先推分支再改它。审查完成之后拒绝,与推进同一个理由——终态不再动。
 * 容器 PR 的序号不进响应:它对面板用户透明(CONTEXT.md 容器 PR)。
 */
async function rerunRangeReview(
  res: ServerResponse,
  deps: WebhookServerDeps,
  id: number,
  triggeredBy: string,
  assignment: RepoAssignment,
  directive: string | undefined,
  mode: ReviewRunMode,
): Promise<void> {
  const record = await deps.store.getRangeReview(id);
  if (record === undefined || !assignment.allows(record.owner, record.repo)) {
    return sendJson(res, 404, { error: "没有这个范围审查" });
  }
  if (record.state !== "in-progress" || record.containerPullNumber === null) {
    return sendJson(res, 409, {
      error:
        record.state === "completed"
          ? "这个范围审查已经审查完成,不再重跑"
          : "这个范围审查没有可用的容器 pull request,重新发起一个",
    });
  }
  if (await ruleSetUnconfirmed(deps.store, record.repoId)) {
    return sendJson(res, 409, { error: RULE_SET_UNCONFIRMED });
  }
  const forge = deps.forges.gitea;
  if (forge === undefined) {
    return sendJson(res, 503, { error: "gitea 没有配置 Forge,重跑不了" });
  }
  // 与 pull request 那条入参同一道闸(`claimRerunStage`),同样排在算 diff 与建运行计划之前。
  const claim = await claimRerunStage(deps, { rangeReviewId: id });
  if ("error" in claim) return sendJson(res, 409, { error: claim.error });
  // 与 pull request 那条入参同一道闸(issue #242):只复核跑不出结果时不开这一轮。
  // 变更文件集从本地副本算这一轮记录的 base..当前比较项,与首轮那次是同一段(issue #250
  // 的口径);容器 PR 此刻的 `listChangedFiles` 说同一件事,但要翻几十页才给得出来。
  if (mode === "verdict-only") {
    const container: PullRequestRef = {
      owner: record.owner,
      repo: record.repo,
      number: record.containerPullNumber,
    };
    let changedFiles: RangeDiffFile[];
    let reviewable: Set<string>;
    try {
      ({ changedFiles, reviewable } = await localChangedFiles(
        deps,
        forge,
        { owner: record.owner, repo: record.repo },
        record.baseSha,
        record.comparisonSha,
      ));
    } catch (error) {
      claim.release();
      return sendJson(res, 502, { error: `取不回这一轮的变更文件:${failureText(error)}` });
    }
    const rejection = await verdictOnlyRejection(
      deps.store,
      forge,
      container,
      { rangeReviewId: id },
      reviewable,
      changedFiles,
    );
    if (rejection !== undefined) {
      claim.release();
      return sendJson(res, 409, { error: rejection });
    }
  }
  let plan: ReviewRunPlan;
  try {
    plan = await buildRunPlan(deps, record.repoId);
  } catch (error) {
    claim.release();
    return sendJson(res, 409, {
      error: `模型覆盖坏了,先改组合再重跑:${failureText(error)}`,
    });
  }
  sendJson(res, 202, { rangeReviewId: id, headSha: record.comparisonSha });
  void startRun(
    deps,
    forge,
    {
      platform: "gitea",
      owner: record.owner,
      repo: record.repo,
      number: record.containerPullNumber,
      headSha: record.comparisonSha,
      draft: false,
      action: "rerun",
    },
    plan,
    triggeredBy,
    id,
    directive,
    mode,
    "panel",
    // 这一轮收尾时摘掉阶段登记(见 `claimRerunStage`)。
    claim.release,
  );
}

/**
 * 补发一轮没发完的 review(ADR 0037):对账之后只发缺的,不重跑模型。
 *
 * 只给阶段的最新一轮:更新的一轮已经重新报过这些问题,补发旧轮次会在 Forge 上留两份。
 * 占住阶段之后才读草稿:两次几乎同时的补发里,后到的那次读到的必须是前一次发完之后的样子。
 */
async function handleRepublish(
  res: ServerResponse,
  deps: WebhookServerDeps,
  runId: number,
): Promise<void> {
  if (deps.drain?.draining() === true) {
    return sendJson(res, 503, { error: "服务正在排空,等它起回来再补发" });
  }
  const run = await deps.store.republishTarget(runId);
  if (run === undefined) return sendJson(res, 404, { error: "没有这一轮 Review Run" });
  const forge = deps.forges.gitea;
  if (forge === undefined) {
    return sendJson(res, 503, { error: "gitea 没有配置 Forge,补发不了" });
  }
  const claim = await claimRerunStage(
    deps,
    run.rangeReviewId === null
      ? { owner: run.owner, repo: run.repo, pullNumber: run.pullNumber }
      : { rangeReviewId: run.rangeReviewId },
    { republish: runId },
  );
  if ("error" in claim) return sendJson(res, 409, { error: claim.error });

  let pending: PendingPublish | undefined;
  let rejection: string | undefined;
  try {
    const current = await deps.store.republishTarget(runId);
    pending = current?.pending;
    const rangeReview =
      run.rangeReviewId === null ? undefined : await deps.store.getRangeReview(run.rangeReviewId);
    if (rangeReview?.state === "completed") {
      rejection = "这个范围审查已经审查完成,不再补发";
    } else if (current?.latest !== true) {
      rejection = "这一轮不是这个阶段的最新一轮,不能补发";
    } else if (pending === undefined) {
      rejection = "这一轮没有没发完的 review";
    }
  } catch (error) {
    claim.release();
    throw error;
  }
  if (rejection !== undefined || pending === undefined) {
    claim.release();
    return sendJson(res, 409, { error: rejection });
  }

  const label = `第 ${runId} 轮补发`;
  const reachedExitPoint = drainTracked(deps, label);
  sendJson(res, 202, { republish: "running" });
  deliveryLog(deps)(`${run.owner}/${run.repo}#${run.pullNumber} ${label} — 开始`);
  const ref = { owner: run.owner, repo: run.repo, number: run.pullNumber };
  void republishRun({ forge, store: deps.store, ref, runId }, pending)
    .then((failure) => {
      deliveryLog(deps)(`${label} — ${failure === undefined ? "已发完" : "仍没发完"}`);
    })
    .catch((error: unknown) => {
      // 原先那句失败原因还在,草稿也在,人可以再点一次。
      console.error(`[review] ${label}失败:`, failureText(error));
    })
    .finally(() => {
      claim.release();
      reachedExitPoint();
    });
}

/** 处置备注是一句话(CONTEXT.md),给它一个宽松的上限,免得面板变成写长文的地方。 */
const DISPOSITION_NOTE_MAX = 500;

/**
 * 处置备注的解析,逐条与批量共用:body 可以为空,`note` 给了就得是字符串且不超上限。
 * 返回 undefined 即错误响应已经发出去了,调用方直接返回。
 */
async function readDispositionNote(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<{ note: string | undefined } | undefined> {
  const body = await readBody(req, res);
  if (body === undefined) return undefined;
  const payload = body.length === 0 ? {} : safeParse(body);
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    sendJson(res, 400, { error: "body 要是 JSON 对象" });
    return undefined;
  }
  const rawNote = (payload as { note?: unknown }).note;
  if (rawNote !== undefined && typeof rawNote !== "string") {
    sendJson(res, 400, { error: "note 要是字符串" });
    return undefined;
  }
  const trimmed = rawNote === undefined ? "" : rawNote.trim();
  if (trimmed.length > DISPOSITION_NOTE_MAX) {
    sendJson(res, 400, { error: `处置备注最多 ${DISPOSITION_NOTE_MAX} 个字` });
    return undefined;
  }
  // 空备注不清掉已有的那条:unresolve 与再次 resolve 都不带备注,备注要留着。
  return { note: trimmed === "" ? undefined : trimmed };
}

/**
 * 处置一条的两步,逐条与批量共用:先写 Forge 再落库。
 *
 * Disposition 的权威状态在 Forge 上(ADR 0006),库里那一行只是缓存;反过来先落库,
 * Forge 那一步失败就留下「面板说已处置、Gitea 上没有」的假象,而下一轮回填还会把它
 * 改回去。Forge 那一步抛出即整条没成,库不动。
 */
async function disposeOnForge(
  deps: WebhookServerDeps,
  forge: Forge,
  finding: { owner: string; repo: string; commentId: string },
  disposition: "resolved" | "unresolved",
  disposedBy: string,
  note: string | undefined,
): Promise<string> {
  const ref = { owner: finding.owner, repo: finding.repo };
  if (disposition === "resolved") await forge.resolveComment(ref, finding.commentId);
  else await forge.unresolveComment(ref, finding.commentId);
  const disposedAt = new Date((deps.now ?? Date.now)()).toISOString();
  await deps.store.recordDisposition({
    owner: finding.owner,
    repo: finding.repo,
    commentId: finding.commentId,
    disposition,
    disposedBy,
    disposedAt,
    ...(note === undefined ? {} : { note }),
  });
  return disposedAt;
}

/**
 * 处置一条 Finding 的完整一次:写 Forge、落库,备注非空时再排一次处置反哺。
 *
 * 逐条处置与组级处置(issue #309)走的是同一个函数:组处置对知识集的贡献要与逐条一致
 * (ADR 0030),把这两步各写一遍迟早会只改到一边。
 */
async function disposeFinding(
  deps: WebhookServerDeps,
  forge: Forge,
  finding: FindingDispositionTarget,
  commentId: string,
  disposition: "resolved" | "unresolved",
  disposedBy: string,
  note: string | undefined,
): Promise<string> {
  const disposedAt = await disposeOnForge(
    deps,
    forge,
    { owner: finding.owner, repo: finding.repo, commentId },
    disposition,
    disposedBy,
    note,
  );
  // 处置备注落库即建一条以那条 Finding 为锚的修订意图(issue #208、#296)。没有备注的
  // 处置不构成反哺输入,零触发:不建行,也不排任务。
  if (note !== undefined) {
    void startDispositionFeedback(deps, finding, note, disposedBy).catch((error: unknown) => {
      console.error(`处置反哺没有排上:finding ${finding.id}:${failureText(error)}`);
    });
  }
  return disposedAt;
}

/**
 * 面板处置一条 Finding:resolve / unresolve,可选附一条只存面板的处置备注。
 *
 * Forge 上的 resolver 是服务凭据那个机器人账号,操作人只记在库里(ADR 0012)。
 */
async function handleDispose(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  findingId: number,
  disposition: "resolved" | "unresolved",
  disposedBy: string,
): Promise<void> {
  const parsed = await readDispositionNote(req, res);
  if (parsed === undefined) return;
  const { note } = parsed;

  const finding = await deps.store.getFinding(findingId);
  if (finding === undefined) return sendJson(res, 404, { error: "没有这条 Finding" });
  if (finding.commentId === null) {
    return sendJson(res, 409, {
      error: "这条 Finding 只在 review 正文里,没有可处置的行级评论",
    });
  }
  const forge = deps.forges.gitea;
  if (forge === undefined) {
    return sendJson(res, 503, { error: "gitea 没有配置 Forge,处置不了" });
  }
  let disposedAt: string;
  try {
    disposedAt = await disposeFinding(
      deps,
      forge,
      finding,
      finding.commentId,
      disposition,
      disposedBy,
      note,
    );
  } catch (error) {
    return sendJson(res, 502, {
      error: `Forge 上${disposition === "resolved" ? "处置" : "撤回处置"}失败:${failureText(error)}`,
    });
  }
  sendJson(res, 200, {
    finding: {
      id: finding.id,
      disposition,
      disposedBy,
      disposedAt,
      note: note ?? finding.note,
    },
  });
}

/** 指派没成的三档各自的状态码与原因。 */
const ASSIGNMENT_REJECTION: Record<
  Extract<FindingAssignmentResult, { ok: false }>["reason"],
  { status: number; error: string }
> = {
  missing: { status: 404, error: "没有这条 Finding" },
  stale: { status: 409, error: "这条 Finding 已被后一轮折叠或延续,刷新后再指派" },
  "unknown-author": { status: 400, error: "只能指派给本审查阶段出现过的行作者" },
};

/**
 * 指派一条 Finding,`assignee` 为 null 即取消(CONTEXT.md 指派,issue #469)。它只记在
 * 面板,不写 Forge,因此没有行级评论的那些也指派得了,处置状态也不限。
 */
async function handleAssignFinding(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  findingId: number,
  assignedBy: string,
): Promise<void> {
  const payload = await readJson(req, res);
  if (payload === undefined) return;
  const assignee =
    payload === null || typeof payload !== "object"
      ? undefined
      : (payload as { assignee?: unknown }).assignee;
  if (assignee !== null && (typeof assignee !== "string" || assignee.trim() === "")) {
    return sendJson(res, 400, { error: "assignee 要是非空字符串或 null" });
  }
  const result = await deps.store.assignFinding({
    findingId,
    assignee,
    assignedBy,
    assignedAt: new Date((deps.now ?? Date.now)()).toISOString(),
  });
  if (!result.ok) {
    const { status, error } = ASSIGNMENT_REJECTION[result.reason];
    return sendJson(res, status, { error });
  }
  sendJson(res, 200, { finding: { id: findingId, assignee: result.assignee } });
}

/**
 * 一次处置这个阶段里低于生效最低报告等级的未处置项(issue #274)。
 *
 * 阈值抬高之后,阶段里还留着一批当初按旧阈值报出来的低等级条目;它们不该逐条点过去。
 * 选条目的口径与阶段汇总完全一致——`stageSummary` 已经把每条 Finding Identity 折叠到
 * 最新那一行,这里只在它的产物上再筛三道:未处置、有行级评论承载(正文里的历史行本来
 * 就处置不了,逐条那条路同样挡)、严重度低于阈值。
 *
 * 逐条执行,一条失败不中断:Forge 那一步没成的进 `failed`,人看到失败条数再点一次,
 * 已经处置过的那些这时已经不在选中范围里。备注逐条落同一句,反哺不排——那是逐条处置
 * 时人对一条 Finding 的判断(issue #208),批量按阈值清场不构成反哺输入。
 */
async function handleDisposeBelowThreshold(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  rawStageId: string,
  disposedBy: string,
  assignment: RepoAssignment,
): Promise<void> {
  const parsed = await readDispositionNote(req, res);
  if (parsed === undefined) return;
  const { note } = parsed;
  let stageId: string;
  try {
    stageId = decodeURIComponent(rawStageId);
  } catch {
    return sendJson(res, 404, { error: "没有这个审查阶段" });
  }
  const found = await deps.store.stageDetail(stageId);
  if (found === undefined) return sendJson(res, 404, { error: "没有这个审查阶段" });
  const stage = {
    owner: found.stage.owner,
    repo: found.stage.repo,
    minReportSeverity: await effectiveMinReportSeverity(deps.store, await stageRepoId(deps.store, found.stage)),
    findings: (await deps.store.stageSummary(stageScopeOf(found.stage))).findings,
  };
  if (!assignment.allows(stage.owner, stage.repo)) {
    return sendJson(res, 404, { error: "没有这个审查阶段" });
  }
  // P2 就是最低那一档,没有比它更低的等级可选,这个动作在这里不成立。
  if (stage.minReportSeverity === DEFAULT_MIN_REPORT_SEVERITY) {
    return sendJson(res, 409, {
      error: "这个阶段的最低报告等级是 P2,没有低于它的 Finding 可以处置",
    });
  }
  const forge = deps.forges.gitea;
  if (forge === undefined) {
    return sendJson(res, 503, { error: "gitea 没有配置 Forge,处置不了" });
  }
  const targets = stage.findings.filter(
    (finding) =>
      (finding.disposition === "unknown" || finding.disposition === "unresolved") &&
      finding.commentId !== null &&
      !meetsMinReportSeverity(finding.severity, stage.minReportSeverity),
  );
  const disposed: number[] = [];
  const failed: number[] = [];
  for (const finding of targets) {
    try {
      await disposeOnForge(
        deps,
        forge,
        { owner: stage.owner, repo: stage.repo, commentId: finding.commentId! },
        "resolved",
        disposedBy,
        note,
      );
      disposed.push(finding.id);
    } catch (error) {
      console.error(
        `[panel] 批量处置 Finding ${finding.id} 失败,其余照常:`,
        error instanceof Error ? error.message : String(error),
      );
      failed.push(finding.id);
    }
  }
  return sendJson(res, 200, { disposed, failed });
}

/**
 * 一次处置同根因组里当前未处置的成员(CONTEXT.md 同根因组,ADR 0030,issue #309)。
 *
 * 同一个根因散在 N 处时,人要判的是这一件事而不是 N 条:组卡上按一次,组内未处置的成员
 * 逐条走**与逐条处置完全相同的那一条路**(`disposeFinding`)——写 Forge、落库,备注非空
 * 时各排一次处置反哺,组处置对知识集的贡献因此与逐条一致(US 18)。
 *
 * 已处置的成员跳过,不覆盖人已经做过的决定(US 17);只在 review 正文里、没有行级评论
 * 承载的那些同样跳过——逐条那条路也处置不了它们。两类各自列在响应里,人看得出这一次
 * 动了哪几条。Forge 那一步失败的进 `failed`,与按阈值批量处置同一口径:再点一次即可,
 * 已经写成功的这时已经不在未处置里了。
 *
 * 权限格沿用 `finding:dispose-batch`(US 16),可见范围与阶段详情一致。组不在这个阶段的
 * 最新一轮里就是 404:组属于轮次,上一轮的组这一页本来就读不到。
 */
async function handleDisposeRootCauseGroup(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  rawStageId: string,
  groupId: number,
  disposedBy: string,
  assignment: RepoAssignment,
): Promise<void> {
  const parsed = await readDispositionNote(req, res);
  if (parsed === undefined) return;
  const { note } = parsed;
  let stageId: string;
  try {
    stageId = decodeURIComponent(rawStageId);
  } catch {
    return sendJson(res, 404, { error: "没有这个审查阶段" });
  }
  const found = await deps.store.stageDetail(stageId);
  if (found === undefined) return sendJson(res, 404, { error: "没有这个审查阶段" });
  // 组与成员都从阶段汇总取:成员在那里已经映到了当前那一行(被后面轮次折叠或延续掉
  // 的跟着链走),面板看到的与这里处置的因此是同一批行。
  const group = (await deps.store
    .stageSummary(stageScopeOf(found.stage)))
    .rootCauseGroups.find((entry) => entry.id === groupId);
  let members: FindingDispositionTarget[] | undefined;
  if (group !== undefined) {
    // 逐条按组内次序取:处置与跳过的名单照这个顺序回给面板。
    members = [];
    for (const id of group.findingIds) {
      const finding = await deps.store.getFinding(id);
      if (finding !== undefined) members.push(finding);
    }
  }
  if (!assignment.allows(found.stage.owner, found.stage.repo)) {
    return sendJson(res, 404, { error: "没有这个审查阶段" });
  }
  if (members === undefined) {
    return sendJson(res, 404, { error: "这个审查阶段里没有这个同根因组" });
  }
  const forge = deps.forges.gitea;
  if (forge === undefined) {
    return sendJson(res, 503, { error: "gitea 没有配置 Forge,处置不了" });
  }
  const disposed: number[] = [];
  const skipped: number[] = [];
  const failed: number[] = [];
  for (const finding of members) {
    if (
      finding.commentId === null ||
      (finding.disposition !== "unknown" && finding.disposition !== "unresolved")
    ) {
      skipped.push(finding.id);
      continue;
    }
    try {
      await disposeFinding(deps, forge, finding, finding.commentId, "resolved", disposedBy, note);
      disposed.push(finding.id);
    } catch (error) {
      console.error(
        `[panel] 组级处置 Finding ${finding.id} 失败,其余照常:`,
        error instanceof Error ? error.message : String(error),
      );
      failed.push(finding.id);
    }
  }
  return sendJson(res, 200, { disposed, skipped, failed });
}

/** 范围审查发起时人填的两端。只收 sha:它同时挡住以 `-` 开头的值被 git 当成选项。 */
const COMMIT_SHA = /^[0-9a-f]{7,40}$/i;

/** 解析失败的三档各自对应一句话,人据此知道是哪一端填错了。 */
const RANGE_REJECTION: Record<Extract<ResolvedRange, { ok: false }>["reason"], string> = {
  "base-unknown": "base 在这个仓库里找不到,确认 commit 已经推上去了",
  "comparison-unknown": "比较项在这个仓库里找不到,确认 commit 已经推上去了",
  "not-descendant": "比较项必须是 base 的后代,而且不能与 base 是同一个 commit",
};

/** commit/Tag 选择器里那个「当前比较项之后」的起点查不到(issue #234)。 */
const AFTER_UNKNOWN = "当前比较项在这个仓库里找不到,取消勾选可以看全部";

function failureText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 发起表单打开时的 base 预填值(issue #177):同一仓库最近一个审查完成的范围审查最后
 * 审到的那个比较项。连续两个阶段因此首尾相接,人不必自己回去找上一段审到哪里。
 *
 * 「最近」按完成时刻算,不按发起先后:先发起的那个完全可能后完成。没有已完成的范围
 * 审查时回 null,表单留空——一个无意义的默认值比空着更容易把人带偏。
 */
async function handleRangeReviewPrefill(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
): Promise<void> {
  const query = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
  const owner = query.get("owner");
  const repo = query.get("repo");
  if (owner === null || repo === null) {
    return sendJson(res, 400, { error: "owner 与 repo 都要给" });
  }
  const completed = await deps.store.listRangeReviews({ owner, repo, state: "completed" });
  let latest: RangeReviewRecord | undefined;
  for (const record of completed) {
    if (latest === undefined || (record.completedAt ?? "") > (latest.completedAt ?? "")) {
      latest = record;
    }
  }
  return sendJson(res, 200, { base: latest?.comparisonSha ?? null });
}

/** commit 选择器一页的提交数上限。人翻页翻的是一段历史,一次给太多只会更难认。 */
const COMMITS_PAGE = 30;
const COMMITS_PAGE_MAX = 100;
const BRANCH_MATCH_MAX = 50;

type PickerQuery = {
  offset: number;
  limit: number;
  base?: string;
  after?: string;
  query?: string;
  authoredFrom?: number;
  authoredTo?: number;
  merge?: "all" | "only" | "non";
  legalOnly?: boolean;
};

/** commit 与 Tag 共用的搜索、筛选和分页参数。日期是浏览器本地日界线换算后的 ISO 时刻。 */
function parsePickerQuery(query: URLSearchParams): { ok: true; value: PickerQuery } | { ok: false; error: string } {
  const offset = intQuery(query, "offset", { min: 0 }) ?? 0;
  if (offset === "invalid") return { ok: false, error: "offset 要是非负整数" };
  const limit = intQuery(query, "limit", { min: 1, max: COMMITS_PAGE_MAX }) ?? COMMITS_PAGE;
  if (limit === "invalid") {
    return { ok: false, error: `limit 要是 1 到 ${COMMITS_PAGE_MAX} 之间的整数` };
  }
  const base = query.get("base");
  if (base !== null && !COMMIT_SHA.test(base)) {
    return { ok: false, error: "base 要是 7 到 40 位的 commit sha" };
  }
  const after = query.get("after");
  if (after !== null && !COMMIT_SHA.test(after)) {
    return { ok: false, error: "after 要是 7 到 40 位的 commit sha" };
  }
  const merge = query.get("merge") ?? "all";
  if (merge !== "all" && merge !== "only" && merge !== "non") {
    return { ok: false, error: "merge 要是 all、only 或 non" };
  }
  const legal = query.get("legal") ?? "all";
  if (legal !== "all" && legal !== "only") {
    return { ok: false, error: "legal 要是 all 或 only" };
  }
  if (legal === "only" && base === null) {
    return { ok: false, error: "只看合法后代时要先给 base" };
  }
  // `after` 只收窄合法后代那一档的口径(issue #234),不看合法后代时它没有意义。
  if (after !== null && legal !== "only") {
    return { ok: false, error: "按 after 收窄时要同时只看合法后代" };
  }
  const fromRaw = query.get("from");
  const toRaw = query.get("to");
  const authoredFrom = fromRaw === null ? undefined : Date.parse(fromRaw);
  const authoredTo = toRaw === null ? undefined : Date.parse(toRaw);
  if (authoredFrom !== undefined && !Number.isFinite(authoredFrom)) {
    return { ok: false, error: "from 要是有效的 ISO 时间" };
  }
  if (authoredTo !== undefined && !Number.isFinite(authoredTo)) {
    return { ok: false, error: "to 要是有效的 ISO 时间" };
  }
  if (authoredFrom !== undefined && authoredTo !== undefined && authoredFrom > authoredTo) {
    return { ok: false, error: "from 不能晚于 to" };
  }
  const search = query.get("q")?.trim() ?? "";
  return {
    ok: true,
    value: {
      offset,
      limit,
      ...(base === null ? {} : { base }),
      ...(after === null ? {} : { after }),
      ...(search === "" ? {} : { query: search }),
      ...(authoredFrom === undefined ? {} : { authoredFrom }),
      ...(authoredTo === undefined ? {} : { authoredTo }),
      ...(merge === "all" ? {} : { merge }),
      ...(legal === "only" ? { legalOnly: true } : {}),
    },
  };
}

type RepoGitTarget = {
  ref: RepoRef;
  cloneUrl: string;
  defaultBranch: string;
  credentials: CloneCredentials;
};

/**
 * commit 选择器读到的仓库:git 目标加这个仓库设置的默认分支(CONTEXT.md 默认分支,
 * issue #350)。生效的默认分支是它 ?? Gitea 那一条,分支列表据此标默认。
 */
type PickerRepoTarget = RepoGitTarget & { configuredDefaultBranch: string | null };

/** 读仓库的 clone 地址、默认分支与凭据。读不到就抛,由调用方决定回什么。 */
async function repoGitTarget(forge: Forge, ref: RepoRef): Promise<RepoGitTarget> {
  const [repository, credentials] = await Promise.all([
    forge.getRepository(ref),
    forge.cloneCredentials(ref),
  ]);
  return { ref, cloneUrl: repository.cloneUrl, defaultBranch: repository.defaultBranch, credentials };
}

/**
 * commit 选择器三个接口的共同前半段:认出是哪个仓库,取到 clone 地址与凭据。
 *
 * 仓库必须已注册,与发起范围审查同一条门禁:未注册的仓库不该因为一次读请求就在服务器
 * 上落一份 clone。前置拒绝时响应已经发出去,回 undefined 让调用方直接返回。
 */
async function resolveRepoGitTarget(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
): Promise<PickerRepoTarget | undefined> {
  const query = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
  const owner = query.get("owner");
  const repo = query.get("repo");
  if (owner === null || repo === null) {
    sendJson(res, 400, { error: "owner 与 repo 都要给" });
    return undefined;
  }
  const registered = (await deps.store.listRepos()).find(
    (row) => row.owner === owner && row.repo === repo,
  );
  if (registered === undefined) {
    sendJson(res, 409, { error: "仓库不在注册表里,先注册再读它的分支与提交" });
    return undefined;
  }
  const forge = deps.forges.gitea;
  if (forge === undefined) {
    sendJson(res, 503, { error: "gitea 没有配置 Forge,读不到仓库的分支与提交" });
    return undefined;
  }
  try {
    const target = await repoGitTarget(forge, { owner, repo });
    return { ...target, configuredDefaultBranch: registered.defaultBranch };
  } catch (error) {
    sendJson(res, 502, { error: `读不到仓库或取不回代码:${failureText(error)}` });
    return undefined;
  }
}

/**
 * 仓库的分支列表(issue #178)。commit 选择器打开或手动刷新时用 `refresh=1` 同步分支
 * 与 Tag；组合框输入时用 `refresh=0` 只搜本地 refs。容器 PR 的两条分支是本工具自己
 * 建的,按固定前缀滤掉——它们不是人要审的代码(ADR 0012)。
 */
async function handleRepoBranches(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
): Promise<void> {
  const query = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
  const refreshRaw = query.get("refresh");
  if (refreshRaw !== null && refreshRaw !== "0" && refreshRaw !== "1") {
    return sendJson(res, 400, { error: "refresh 要是 0 或 1" });
  }
  const exactRaw = query.get("exact");
  if (exactRaw !== null && exactRaw !== "0" && exactRaw !== "1") {
    return sendJson(res, 400, { error: "exact 要是 0 或 1" });
  }
  const refresh = refreshRaw !== "0";
  const exact = exactRaw === "1";
  const search = (query.get("q") ?? "").trim().toLocaleLowerCase();
  const target = await resolveRepoGitTarget(req, res, deps);
  if (target === undefined) return;

  let names: string[];
  try {
    names = await listBranches({ cacheDir: deps.cacheDir, ...target }, refresh);
  } catch (error) {
    return sendJson(res, 502, { error: `取不回仓库的分支:${failureText(error)}` });
  }
  const humanBranches = names.filter((name) => {
    const container: boolean = isContainerBranch(name);
    return !container;
  });
  // 标的是**生效的默认分支**(issue #350):仓库设过就是它,没设即 Gitea 那一条。选择器
  // 因此不必认识这个设置,开在哪条分支上由这一格决定。
  const effectiveDefault = target.configuredDefaultBranch ?? target.defaultBranch;
  const matched = humanBranches
    .filter((name) => search === "" || (exact
      ? name.toLocaleLowerCase() === search
      : name.toLocaleLowerCase().includes(search)))
    .map((name) => ({ name, isDefault: name === effectiveDefault }))
    .sort((left, right) => {
      if (left.isDefault !== right.isDefault) return left.isDefault ? -1 : 1;
      return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
    });
  return sendJson(res, 200, {
    branches: matched.slice(0, BRANCH_MATCH_MAX),
    truncated: matched.length > BRANCH_MATCH_MAX,
  });
}

/**
 * 一条分支上的提交(issue #178),新的在前,按 `offset` 翻页。
 *
 * 分支查不到就是 404:人手上那份分支列表可能已经过时,而调用方要知道的只是「这条分支
 * 没有了」。
 *
 * 可选的 `base`(issue #179)让每条提交多带一个「是不是 base 的后代」:增量评审时
 * 选择器据此置灰非后代的行,人在提交之前就知道哪些选择不合法。它与两端一样只收 sha,
 * 这同时挡住以 `-` 开头的值被 git 当成选项;查不到这个 commit 与发起时填错 base 是
 * 同一回事,回同一句话。
 *
 * 再给 `after`(issue #234)就把「只看合法后代」的口径收成「当前比较项之后」:base 的
 * 后代里还有比当前比较项早的,增量评审默认不列它们。后代标记仍按 base 算。
 */
async function handleRepoCommits(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
): Promise<void> {
  const query = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
  const branch = query.get("branch");
  if (branch === null || branch === "") {
    return sendJson(res, 400, { error: "branch 要给" });
  }
  const parsed = parsePickerQuery(query);
  if (!parsed.ok) return sendJson(res, 400, { error: parsed.error });

  const target = await resolveRepoGitTarget(req, res, deps);
  if (target === undefined) return;

  let listed: BranchCommits;
  try {
    listed = await listBranchCommits({
      cacheDir: deps.cacheDir,
      ...target,
      branch,
      ...parsed.value,
    });
  } catch (error) {
    return sendJson(res, 502, { error: `取不回这条分支的提交:${failureText(error)}` });
  }
  if (!listed.ok) {
    if (listed.reason === "branch-unknown") {
      return sendJson(res, 404, { error: "这个仓库里没有这条分支" });
    }
    return sendJson(res, 400, {
      error: listed.reason === "after-unknown" ? AFTER_UNKNOWN : RANGE_REJECTION["base-unknown"],
    });
  }
  // 这一页取满就还有下一页:提交总数要数完整段历史,为一个翻页按钮不值当。
  const nextOffset = listed.commits.length === parsed.value.limit
    ? parsed.value.offset + parsed.value.limit
    : null;
  return sendJson(res, 200, { commits: listed.commits, nextOffset });
}

/** 本地 Tag 列表。refs 的同步由选择器打开时的 `/repo-branches` 一次完成。 */
async function handleRepoTags(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
): Promise<void> {
  const query = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
  const parsed = parsePickerQuery(query);
  if (!parsed.ok) return sendJson(res, 400, { error: parsed.error });

  const target = await resolveRepoGitTarget(req, res, deps);
  if (target === undefined) return;
  try {
    const listed = await listTags({ cacheDir: deps.cacheDir, ...target, ...parsed.value });
    if (!listed.ok) {
      return sendJson(res, 400, {
        error: listed.reason === "after-unknown" ? AFTER_UNKNOWN : RANGE_REJECTION["base-unknown"],
      });
    }
    const nextOffset = listed.tags.length === parsed.value.limit
      ? parsed.value.offset + parsed.value.limit
      : null;
    return sendJson(res, 200, {
      tags: listed.tags,
      nextOffset,
      hasUsableTags: listed.hasUsableTags,
    });
  } catch (error) {
    return sendJson(res, 502, { error: `取不回仓库的 Tag:${failureText(error)}` });
  }
}

/**
 * 发起一个范围审查(ADR 0012)。
 *
 * 顺序是「先验后写」:解析两端与后代关系、组装运行计划都在碰 Forge 之前完成,填错的
 * 请求因此一条分支都不会留下。落记录先于建分支——分支名由记录 id 推出,而任一步失败
 * 都要有地方记下原因(user story 19)。
 */
async function handleCreateRangeReview(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  createdBy: string,
  assignment: RepoAssignment,
): Promise<void> {
  const payload = await readJson<{
    owner?: unknown;
    repo?: unknown;
    title?: unknown;
    base?: unknown;
    comparison?: unknown;
    comparisonSource?: unknown;
    confirm?: unknown;
    directive?: unknown;
  } | null>(req, res);
  if (payload === undefined) return;
  if (
    payload === null ||
    typeof payload.owner !== "string" ||
    typeof payload.repo !== "string" ||
    typeof payload.title !== "string" ||
    typeof payload.base !== "string" ||
    typeof payload.comparison !== "string"
  ) {
    return sendJson(res, 400, {
      error: 'body 要是 {"owner", "repo", "title", "base", "comparison"} 形状的 JSON',
    });
  }
  // 标题是这个阶段在评审记录里的名字(CONTEXT.md 范围审查),空白等于没给。
  const title = payload.title.trim();
  if (title === "") {
    return sendJson(res, 400, { error: "标题必填,发起后不可改" });
  }
  if (!COMMIT_SHA.test(payload.base) || !COMMIT_SHA.test(payload.comparison)) {
    return sendJson(res, 400, { error: "base 与比较项都要是 7 到 40 位的 commit sha" });
  }
  // 选比较项时用的分支或 Tag(issue #234),选填,只为下次开选择器。
  const comparisonSource = readComparisonSource(payload.comparisonSource);
  // 发起也是一次开跑,同样可以附本轮指令(issue #225):它只进随发起触发的这一轮。
  const directive = readDirective(res, payload.directive);
  if (directive === "rejected") return;
  const { owner, repo } = payload;

  // 目标在请求体里,过滤层看不到,这里自己判。
  const registered = await assignedRegisteredRepo(res, deps, assignment, { owner, repo }, "发起范围审查");
  if (registered === undefined) return;
  if (await ruleSetUnconfirmed(deps.store, registered.repoId)) {
    return sendJson(res, 409, { error: RULE_SET_UNCONFIRMED });
  }
  const forge = deps.forges.gitea;
  if (forge === undefined) {
    return sendJson(res, 503, { error: "gitea 没有配置 Forge,发起不了范围审查" });
  }

  // 后代关系只有本地 clone 判得了:Gitea 的 compare 端点给不出任意两个 commit 的
  // 祖先关系(ADR 0012)。clone 地址从仓库自己读,这时还没有任何 pull request。
  const ref: RepoRef = { owner, repo };
  let resolved: ResolvedRange;
  try {
    const [repository, credentials] = await Promise.all([
      forge.getRepository(ref),
      forge.cloneCredentials(ref),
    ]);
    resolved = await resolveRange({
      cacheDir: deps.cacheDir,
      ref,
      cloneUrl: repository.cloneUrl,
      credentials,
      base: payload.base,
      comparison: payload.comparison,
    });
  } catch (error) {
    return sendJson(res, 502, { error: `读不到仓库或取不回代码:${failureText(error)}` });
  }
  if (!resolved.ok) {
    return sendJson(res, 400, { error: RANGE_REJECTION[resolved.reason] });
  }
  const { baseSha, comparisonSha } = resolved;

  // 同一 base 不去重,只提醒:确实要并行两个阶段是合法诉求(CONTEXT.md 范围审查)。
  const existing = await deps.store.listRangeReviews({ owner, repo, baseSha, state: "in-progress" });
  if (existing.length > 0 && payload.confirm !== true) {
    return sendJson(res, 409, {
      error: `这个仓库的同一个 base 上还有 ${existing.length} 个进行中的范围审查`,
      needsConfirmation: true,
      existing,
    });
  }

  // 与投递、重跑同一个启动器:计划在建分支之前固定好,坏组合不会留下半个容器 PR。
  let plan: ReviewRunPlan;
  try {
    plan = await buildRunPlan(deps, registered.repoId);
  } catch (error) {
    return sendJson(res, 409, {
      error: `模型覆盖坏了,先改组合再发起:${failureText(error)}`,
    });
  }

  const createdAt = new Date((deps.now ?? Date.now)()).toISOString();
  const id = await deps.store.createRangeReview({
    repoId: registered.repoId,
    owner,
    repo,
    title,
    baseSha,
    comparisonSha,
    ...(comparisonSource === undefined ? {} : { comparisonSource }),
    createdBy,
    createdAt,
  });
  const branches = containerBranches(id);
  const built: string[] = [];
  let containerPullNumber: number;
  try {
    await forge.createBranch(ref, branches.base, baseSha);
    built.push(branches.base);
    await forge.createBranch(ref, branches.head, comparisonSha);
    built.push(branches.head);
    containerPullNumber = await forge.createPullRequest(ref, {
      head: branches.head,
      base: branches.base,
      title: containerPullRequestTitle(baseSha, comparisonSha),
      body: containerPullRequestBody(
        // 范围审查没有自己的页面(issue #180),点进去的是它这个阶段的详情页。
        `${deps.baseUrl}/stages/range:${id}`,
      ),
    });
  } catch (error) {
    const failure = failureText(error);
    // 已经建出来的分支收回去:半建的分支留在仓库里,人重试时看到的是两处残留。
    // 删失败不覆盖原因——原因是「为什么建不出来」,那才是要排查的东西。
    for (const branch of built) {
      await forge.deleteBranch(ref, branch).catch(() => undefined);
    }
    await deps.store.failRangeReview(id, failure);
    return sendJson(res, 502, {
      error: `在 Forge 上建容器 PR 失败:${failure}`,
      rangeReviewId: id,
    });
  }

  await deps.store.attachRangeReviewContainer(id, containerPullNumber);
  const rangeReview = (await deps.store.getRangeReview(id))!;
  // 先回 202 再开跑:一轮审查要跑上几分钟,人等的是「已经在跑了」这个回执。
  sendJson(res, 202, { rangeReview });
  void startRun(
    deps,
    forge,
    {
      platform: "gitea",
      owner,
      repo,
      number: containerPullNumber,
      headSha: comparisonSha,
      draft: false,
      action: "range-review",
    },
    plan,
    createdBy,
    id,
    directive,
    undefined,
    "panel",
  );
}

/**
 * 增量评审的 HTTP 处理(issue #157)。这一层只做请求解析、取回范围审查与响应码映射,
 * 准入与执行在 `advanceRangeReview` 里,与定时推进共用(issue #311)。
 */
async function handleAdvanceRangeReview(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  id: number,
  advancedBy: string,
): Promise<void> {
  const payload = await readJson<
    { comparison?: unknown; comparisonSource?: unknown; directive?: unknown; mode?: unknown } | null
  >(req, res);
  if (payload === undefined) return;
  if (payload === null || typeof payload.comparison !== "string") {
    return sendJson(res, 400, { error: 'body 要是 {"comparison"} 形状的 JSON' });
  }
  if (!COMMIT_SHA.test(payload.comparison)) {
    return sendJson(res, 400, { error: "比较项要是 7 到 40 位的 commit sha" });
  }
  const comparisonSource = readComparisonSource(payload.comparisonSource);
  // 增量评审也是一次重审,同样可以附本轮指令(issue #225)与模式(issue #250)。
  const directive = readDirective(res, payload.directive);
  if (directive === "rejected") return;
  const mode = readMode(res, payload.mode, "full");
  if (mode === "rejected") return;

  const record = await deps.store.getRangeReview(id);
  if (record === undefined) {
    return sendJson(res, 404, { error: "没有这个范围审查" });
  }
  const outcome = await advanceRangeReview(deps, record, {
    comparison: payload.comparison,
    ...(comparisonSource === undefined ? {} : { comparisonSource }),
    mode,
    operator: advancedBy,
    triggerSource: "panel",
    ...(directive === undefined ? {} : { directive }),
  });
  if (!outcome.ok) {
    return sendJson(res, ADVANCE_REJECTION_STATUS[outcome.reason], { error: outcome.message });
  }
  // 与发起同一个回执:先回 202 再开跑,人等的是「已经在跑了」。
  return sendJson(res, 202, { rangeReview: outcome.rangeReview });
}

/**
 * 推进比较项的准入拒绝(issue #311)。定时推进(spec #310)把它们映成自己那份结果枚举,
 * HTTP 处理把它们映成状态码,两处各读同一组取值。范围解析那三档照搬 `ResolvedRange`
 * 的原因名:定时推进要分得出「强推之后不再是 base 后代」与「取不到这个 commit」。
 */
type AdvanceRejectionReason =
  | "not-advancable"
  | "publishing"
  | "rule-set-unconfirmed"
  | "forge-missing"
  | "repo-unreachable"
  | Extract<ResolvedRange, { ok: false }>["reason"]
  | "same-comparison"
  | "diff-unreadable"
  | "nothing-to-verdict"
  | "plan-broken"
  | "push-failed";

type AdvanceOutcome =
  | { ok: true; rangeReview: RangeReviewRecord }
  | { ok: false; reason: AdvanceRejectionReason; message: string };

/** 拒绝原因到状态码,措辞由拒绝自己带着——文案与这一票之前逐字一致。 */
const ADVANCE_REJECTION_STATUS: Record<AdvanceRejectionReason, number> = {
  "not-advancable": 409,
  "publishing": 409,
  "rule-set-unconfirmed": 409,
  "forge-missing": 503,
  "repo-unreachable": 502,
  "base-unknown": 400,
  "comparison-unknown": 400,
  "not-descendant": 400,
  "same-comparison": 400,
  "diff-unreadable": 502,
  "nothing-to-verdict": 409,
  "plan-broken": 409,
  "push-failed": 502,
};

function advanceRejected(reason: AdvanceRejectionReason, message: string): AdvanceOutcome {
  return { ok: false, reason, message };
}

/**
 * 推进比较项的准入与执行(issue #311,spec #310)。面板点推进与定时推进共用这一段:
 * 后代判定、只复核准入、回退文件历史的自动处置、推容器 PR head、开轮次。
 *
 * 不认识 HTTP:入参是范围审查、新比较项、模式、操作者、触发来源与本轮指令,出参是一组
 * 可枚举的准入拒绝或已开轮次。操作者为空即没有人点这一次(定时检查),那一轮的
 * `triggered_by` 跟着为空;来源由调用方给,不从操作者推——投递那一档同样没有调用者。
 *
 * 校验只要求新比较项是 base 的后代,不要求是上一个比较项的后代:作者 rebase 之后新的
 * 比较项对旧的就是旁支,要求后者会把人挡回去重开一个阶段(CONTEXT.md 比较项)。
 *
 * 先推分支再改记录:分支在 Forge 上,是这个阶段「当前在审什么」的对外事实,推不上去时
 * 记录跟着走就是在说一件没发生的事。推 head 分支会投一次 `synchronized`,那条投递按
 * 分支前缀丢掉(ADR 0012),一次推进只跑一轮。
 */
async function advanceRangeReview(
  deps: WebhookServerDeps,
  record: RangeReviewRecord,
  input: {
    comparison: string;
    comparisonSource?: ComparisonSource;
    mode: ReviewRunMode;
    operator: string | null;
    /** 这一轮是被谁开出来的(issue #312)。面板点推进是 `panel`,定时检查是 `scheduled`。 */
    triggerSource: ReviewTriggerSource;
    directive?: string;
  },
): Promise<AdvanceOutcome> {
  if (record.state !== "in-progress" || record.containerPullNumber === null) {
    return advanceRejected(
      "not-advancable",
      record.state === "completed"
        ? "这个范围审查已经审查完成,比较项不再推进"
        : "这个范围审查没有可用的容器 pull request,重新发起一个",
    );
  }
  const release = await holdStageMove(deps, { rangeReviewId: record.id });
  if (release === undefined) {
    return advanceRejected("publishing", publishingBusy("推进比较项"));
  }
  let started = false;
  try {
    const outcome = await advanceHeldRangeReview(
      deps,
      { ...record, containerPullNumber: record.containerPullNumber },
      input,
      release,
    );
    started = outcome.ok;
    return outcome;
  } finally {
    // 开了轮次的那一档由 `startRun` 在收尾时放:轮次行还没落库的那一段也不能让补发插进来。
    if (!started) release();
  }
}

/** 占住阶段之后的推进。`release` 随新一轮交给 `startRun`。 */
async function advanceHeldRangeReview(
  deps: WebhookServerDeps,
  record: RangeReviewRecord & { containerPullNumber: number },
  input: Parameters<typeof advanceRangeReview>[2],
  release: () => void,
): Promise<AdvanceOutcome> {
  const id = record.id;
  const { mode, operator } = input;
  // 四个发起入口同一道门禁(issue #206)。确认不可逆、范围审查又只能在确认之后发起,
  // 这个分支因此不可达;留着是为了「开跑之前必过门禁」不随入口数量漏掉一处。
  if (await ruleSetUnconfirmed(deps.store, record.repoId)) {
    return advanceRejected("rule-set-unconfirmed", RULE_SET_UNCONFIRMED);
  }
  const forge = deps.forges.gitea;
  if (forge === undefined) {
    return advanceRejected("forge-missing", "gitea 没有配置 Forge,推进不了比较项");
  }

  const ref: RepoRef = { owner: record.owner, repo: record.repo };
  let resolved: ResolvedRange;
  let cloneUrl: string;
  let credentials: CloneCredentials;
  try {
    const [repository, cloneCredentials] = await Promise.all([
      forge.getRepository(ref),
      forge.cloneCredentials(ref),
    ]);
    cloneUrl = repository.cloneUrl;
    credentials = cloneCredentials;
    resolved = await resolveRange({
      cacheDir: deps.cacheDir,
      ref,
      cloneUrl,
      credentials,
      base: record.baseSha,
      comparison: input.comparison,
    });
  } catch (error) {
    return advanceRejected("repo-unreachable", `读不到仓库或取不回代码:${failureText(error)}`);
  }
  if (!resolved.ok) {
    return advanceRejected(resolved.reason, RANGE_REJECTION[resolved.reason]);
  }
  const { comparisonSha } = resolved;
  // 新比较项就是当前那个时拒绝(issue #234):同一段 diff 再审一遍只是白跑一轮。与
  // 「两端不能是同一个 commit」同一档,面板上那一行置灰只是引导,接口自己也要拦。
  if (comparisonSha === record.comparisonSha) {
    return advanceRejected(
      "same-comparison",
      "新比较项与当前比较项是同一个 commit,选一个更新的",
    );
  }

  // 只复核那一轮开跑之前先问一句这个阶段还有没有可复核的东西(issue #250),判据与重跑
  // 那一档同一个。闸排在全部校验之后、推分支与落库之前:被拒时比较项、来源、推进人与
  // 容器 PR 全部保持原样,人勾回完整审查再推就是拒绝之前那个状态。
  // 可审文件集从本地副本算:此刻容器 PR 的 head 分支还指着旧比较项,Forge 上那份说的是
  // 上一轮的事,拿它判会把该拒的放过去。来源与重跑那两处不同,规则同一条(issue #251)。
  if (mode === "verdict-only") {
    let changedFiles: RangeDiffFile[];
    let reviewable: Set<string>;
    try {
      const prepared = await prepareRangeDiff({
        cacheDir: deps.cacheDir,
        ref,
        cloneUrl,
        credentials,
        baseSha: record.baseSha,
        headSha: comparisonSha,
      });
      // 两端刚在 resolveRange 里解析过、后代关系也判过,这里拿不到范围只能是本地副本
      // 出了岔子,与 git 报错同一档:人读到的是「推进时取不回变更文件」,不是「看不了 diff」。
      if (!prepared.ok) throw new Error(RANGE_DIFF_REJECTION[prepared.reason]);
      changedFiles = await readRangeDiffFiles(prepared);
      reviewable = new Set(reviewableFiles(changedFiles));
    } catch (error) {
      return advanceRejected(
        "diff-unreadable",
        `取不回新比较项的变更文件:${failureText(error)}`,
      );
    }
    // 自动处置写回的是容器 PR 上那些评论:阶段的 Finding 都挂在它上面(issue #276)。
    const rejection = await verdictOnlyRejection(
      deps.store,
      forge,
      { ...ref, number: record.containerPullNumber },
      { rangeReviewId: id },
      reviewable,
      changedFiles,
    );
    if (rejection !== undefined) return advanceRejected("nothing-to-verdict", rejection);
  }

  // 计划先固定好,与投递、重跑、发起同一个启动器。
  let plan: ReviewRunPlan;
  try {
    plan = await buildRunPlan(deps, record.repoId);
  } catch (error) {
    return advanceRejected("plan-broken", `模型覆盖坏了,先改组合再推进:${failureText(error)}`);
  }

  try {
    await pushBranch({
      cacheDir: deps.cacheDir,
      ref,
      cloneUrl,
      credentials,
      branch: record.headBranch,
      sha: comparisonSha,
    });
  } catch (error) {
    const failure = failureText(error);
    // 状态不动:容器 PR 还在,人改完分支保护再点一次就该继续。
    await deps.store.recordRangeReviewForgeFailure(id, failure);
    return advanceRejected("push-failed", `把容器 PR 的 head 分支推到新比较项失败:${failure}`);
  }

  const advancedAt = new Date((deps.now ?? Date.now)()).toISOString();
  await deps.store.advanceRangeReview({
    id,
    comparisonSha,
    ...(input.comparisonSource === undefined ? {} : { comparisonSource: input.comparisonSource }),
    // 历次比较项那张表不收空的记录人;定时推进记一行空串,面板那一行因此只是没有人名。
    advancedBy: operator ?? "",
    advancedAt,
  });
  const rangeReview = (await deps.store.getRangeReview(id))!;
  void startRun(
    deps,
    forge,
    {
      platform: "gitea",
      owner: record.owner,
      repo: record.repo,
      number: record.containerPullNumber,
      headSha: comparisonSha,
      draft: false,
      action: "range-review",
    },
    plan,
    operator ?? undefined,
    id,
    input.directive,
    mode,
    input.triggerSource,
    release,
  );
  return { ok: true, rangeReview };
}

/**
 * 标记审查完成(issue #158)。
 *
 * 一个阶段的终态由人给出:容器 PR 关闭、两条分支删除、记录记下完成人与时刻,并按
 * ADR 0006 的 `closed` 时机做一次全量回填——从此这个阶段上仍然 unknown 的 Finding 进
 * 处置率的分母。PR 触发那条链路的同一个动作来自 pull request 自己的关闭事件。
 *
 * 先关 PR 再删分支:分支还挂着一个开着的 PR 时 Gitea 拒绝删。任一步失败只记原因、状态
 * 不动,人改完权限再点一次即可;终态记在最后,容器 PR 还开着就写完成会让人再也推不动
 * 比较项,而仓库里那两条分支还留着。
 */
async function handleCompleteRangeReview(
  res: ServerResponse,
  deps: WebhookServerDeps,
  id: number,
  completedBy: string,
): Promise<void> {
  const record = await deps.store.getRangeReview(id);
  if (record === undefined) {
    return sendJson(res, 404, { error: "没有这个范围审查" });
  }
  if (record.state !== "in-progress" || record.containerPullNumber === null) {
    return sendJson(res, 409, {
      error:
        record.state === "completed"
          ? "这个范围审查已经审查完成"
          : "这个范围审查没有容器 pull request 可收尾",
    });
  }
  const forge = deps.forges.gitea;
  if (forge === undefined) {
    return sendJson(res, 503, { error: "gitea 没有配置 Forge,收不了尾" });
  }
  const release = await holdStageMove(deps, { rangeReviewId: id });
  if (release === undefined) {
    return sendJson(res, 409, { error: publishingBusy("标记审查完成") });
  }

  const ref: RepoRef = { owner: record.owner, repo: record.repo };
  const container: PullRequestRef = { ...ref, number: record.containerPullNumber };
  try {
    try {
      await forge.closePullRequest(container);
      await forge.deleteBranch(ref, record.headBranch);
      await forge.deleteBranch(ref, record.baseBranch);
      await runClosedBackfill(deps, forge, container);
    } catch (error) {
      const failure = failureText(error);
      await deps.store.recordRangeReviewForgeFailure(id, failure);
      return sendJson(res, 502, {
        error: `在 Forge 上收尾容器 pull request 失败:${failure}`,
      });
    }

    const completedAt = new Date((deps.now ?? Date.now)()).toISOString();
    await deps.store.completeRangeReview({ id, completedBy, completedAt });
  } finally {
    release();
  }
  const rangeReview = (await deps.store.getRangeReview(id))!;
  return sendJson(res, 200, { rangeReview });
}

/**
 * 设置每日增量(issue #313)。开、关、改分支都只改状态:比较项要等下一次定时检查才
 * 推进,打开开关不等于现在就跑一轮(CONTEXT.md 每日增量)。
 *
 * 分支要在仓库的分支列表里:定时检查跟不动一条不存在的分支,而人手上那份列表可能已经
 * 过时,所以现取一份再判,取法与提交选择器同一个(`listBranches`,容器 PR 的两条分支
 * 按前缀滤掉,ADR 0012)。
 */
async function handleSetDailyIncrement(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  id: number,
): Promise<void> {
  const payload = await readJson<
    { enabled?: unknown; branch?: unknown; time?: unknown; mode?: unknown } | null
  >(req, res);
  if (payload === undefined) return;
  if (payload === null || typeof payload.enabled !== "boolean") {
    return sendJson(res, 400, { error: 'body 要是 {"enabled"} 形状的 JSON' });
  }
  const branch = payload.enabled
    ? (typeof payload.branch === "string" ? payload.branch.trim() : "")
    : null;
  if (branch === "") {
    return sendJson(res, 400, { error: "开启每日增量要带一条分支名" });
  }
  // 检查时刻与模式(issue #315)只在开启时读,缺省即 00:00 只复核;关闭时回到默认。
  const time = !payload.enabled || payload.time === undefined ? "00:00" : payload.time;
  if (typeof time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    return sendJson(res, 400, { error: "检查时刻要是 24 小时制的 HH:mm" });
  }
  const mode = readMode(res, payload.enabled ? payload.mode : undefined, "verdict-only");
  if (mode === "rejected") return;

  const record = await deps.store.getRangeReview(id);
  if (record === undefined) {
    return sendJson(res, 404, { error: "没有这个范围审查" });
  }
  if (record.state !== "in-progress") {
    return sendJson(res, 409, {
      error:
        record.state === "completed"
          ? "这个范围审查已经审查完成,每日增量不再设置"
          : "这个范围审查不在进行中,每日增量设不了",
    });
  }

  if (branch !== null) {
    const forge = deps.forges.gitea;
    if (forge === undefined) {
      return sendJson(res, 503, { error: "gitea 没有配置 Forge,读不到仓库的分支" });
    }
    let names: string[];
    try {
      const target = await repoGitTarget(forge, { owner: record.owner, repo: record.repo });
      names = await listBranches({ cacheDir: deps.cacheDir, ...target });
    } catch (error) {
      return sendJson(res, 502, { error: `取不回仓库的分支:${failureText(error)}` });
    }
    if (!names.some((name) => name === branch && !isContainerBranch(name))) {
      return sendJson(res, 400, { error: "这条分支不在仓库的分支列表里,刷新分支列表再选" });
    }
  }

  const at = new Date((deps.now ?? Date.now)()).toISOString();
  await deps.store.setRangeReviewDailyIncrement({ id, branch, time, mode, at });
  const rangeReview = (await deps.store.getRangeReview(id))!;
  return sendJson(res, 200, { rangeReview });
}

/**
 * 这个时刻点已经到了、且还没检查过(issue #315)。时刻点是 now 所在那一天的检查时刻,按
 * Node 进程本地时区的日期分量拼(容器的 `TZ` 决定),不引入时区库。
 *
 * 判据是 `max(开启时刻, 最近一次定时检查) < 时刻点 ≤ now`:开关在时刻点之前打开当天就跑,
 * 之后打开明天跑,改时刻、模式或分支同样刷新开启时刻;任何结果都刷新检查时刻,一天因此
 * 至多一次;服务错过时刻点后回来,第一个 tick 仍补上。
 */
function scheduledCheckPointPassed(record: RangeReviewRecord, nowMs: number): boolean {
  const [hours = 0, minutes = 0] = record.scheduledCheckTime.split(":").map(Number);
  const today = new Date(nowMs);
  const point = new Date(
    today.getFullYear(),
    today.getMonth(),
    today.getDate(),
    hours,
    minutes,
  ).getTime();
  const marks = [record.scheduledCheckAt, record.dailyIncrementEnabledAt]
    .filter((at): at is string => at !== null)
    .map((at) => Date.parse(at))
    .filter((ms) => Number.isFinite(ms));
  return point <= nowMs && Math.max(-Infinity, ...marks) < point;
}

/**
 * 这个范围审查此刻该做定时检查:进行中、每日增量开着、当天的时刻点已到且还没检查过。
 * 排队与开检查前重读都按这一条判。
 */
function scheduledCheckDue(record: RangeReviewRecord, nowMs: number): boolean {
  return (
    record.state === "in-progress" &&
    record.dailyIncrementEnabled &&
    record.dailyIncrementBranch !== null &&
    scheduledCheckPointPassed(record, nowMs)
  );
}

/** 推进比较项的准入拒绝 → 这一次定时检查的结果。两组取值各自独立,映射写全。 */
const ADVANCE_CHECK_RESULT: Record<AdvanceRejectionReason, ScheduledCheckResult> = {
  // 没配 Forge、没有容器 PR、知识集未确认、模型覆盖坏了、本地副本算不出变更文件:都与
  // 分支本身无关,落「检查失败」。
  "not-advancable": "check-failed",
  "rule-set-unconfirmed": "check-failed",
  "plan-broken": "check-failed",
  "forge-missing": "check-failed",
  // 正在发布与「有轮次在跑」同一档:这个阶段此刻有活没干完,下一次检查再跟。
  "publishing": "run-in-flight",
  "diff-unreadable": "check-failed",
  // 读不到仓库、解析不出那个 commit 是「取不到」的同一档。
  "repo-unreachable": "branch-unknown",
  "base-unknown": "branch-unknown",
  "comparison-unknown": "branch-unknown",
  "not-descendant": "not-descendant",
  // 分支最新 commit 就是当前比较项:这一步已经在 tick 里判过,这里是同一件事的兜底。
  "same-comparison": "no-new-commit",
  "nothing-to-verdict": "nothing-to-verdict",
  "push-failed": "push-failed",
};

/**
 * 跟一次分支:取分支最新 commit → 与当前比较项比对 → 判这个范围审查有没有未结束的轮次
 * → 走推进比较项的共用段(issue #311),模式取开关上配的检查模式(issue #315)、不带本轮
 * 指令、操作者为空。完整审查那一档不做只复核准入,`nothing-to-verdict` 因此只在只复核出现。
 *
 * 工作副本这一轮已经由调用方取回过,这里只读:同一个仓库上的几个范围审查共享那一次
 * 取回,凌晨不对 Forge 与磁盘造成并发冲击(spec #310 user story 26)。
 */
async function scheduledCheck(
  deps: WebhookServerDeps,
  record: RangeReviewRecord,
  target: RepoGitTarget,
  /** 这个范围审查此刻有没有未结束的轮次,调用方开检查前刚读过。 */
  runInFlight: boolean,
): Promise<ScheduledCheckResult> {
  const branch = record.dailyIncrementBranch!;
  let listed: BranchCommits;
  try {
    listed = await listBranchCommits({
      cacheDir: deps.cacheDir,
      ...target,
      branch,
      offset: 0,
      limit: 1,
    });
  } catch (error) {
    console.log(
      `[scheduled-check] 范围审查 ${record.id} 取不回分支 ${branch} 的提交:${failureText(error)}`,
    );
    return "branch-unknown";
  }
  // 分支被删掉或改了名都落这一档:开关不自动关,分支恢复后第二天自然接上。
  if (!listed.ok || listed.commits.length === 0) return "branch-unknown";
  const tip = listed.commits[0]!.sha;
  if (tip === record.comparisonSha) return "no-new-commit";
  // 人工推进没有这道互斥(spec #310 Further Notes),只有定时检查判:它不该和人点的那
  // 一次或一轮续跑撞在一起。
  if (runInFlight) return "run-in-flight";

  const outcome = await advanceRangeReview(deps, record, {
    comparison: tip,
    // 记下是从哪条分支取的:下次人工推进,选择器仍预选这条分支(issue #234 的口径)。
    comparisonSource: { kind: "branch", name: branch },
    mode: record.scheduledCheckMode,
    operator: null,
    triggerSource: "scheduled",
  });
  if (outcome.ok) return "advanced";
  console.log(`[scheduled-check] 范围审查 ${record.id} 没推进:${outcome.message}`);
  return ADVANCE_CHECK_RESULT[outcome.reason];
}

/**
 * 一次定时检查的 tick(issue #314,CONTEXT.md 定时检查)。找出进行中、每日增量开着、
 * 且当天检查时刻点已到而还没检查过的范围审查,逐个跟一次分支。
 *
 * 不做对时:服务在时刻点前后不在线时,回来后的第一个 tick 就是这个时刻点的检查,那一天
 * 因此补得上;任何结果都刷新时刻,一天至多一次。
 *
 * 各范围审查串行执行,单条失败记结果后继续下一条;一个仓库取不回工作副本时只有它名下
 * 那几个记结果,其余仓库照常检查(spec #310 user story 27)。
 */
async function scheduledCheckTick(deps: WebhookServerDeps): Promise<void> {
  const nowMs = (deps.now ?? Date.now)();
  const due = (await deps.store
    .listRangeReviews({ state: "in-progress" }))
    .filter((record) => scheduledCheckDue(record, nowMs));
  if (due.length === 0) return;

  const settled =
    deps.onScheduledCheck ??
    ((rangeReviewId: number, result: ScheduledCheckResult) => {
      console.log(`[scheduled-check] 范围审查 ${rangeReviewId} 检查结果:${result}`);
    });
  const at = new Date(nowMs).toISOString();
  const noteResult = async (id: number, result: ScheduledCheckResult): Promise<void> => {
    await deps.store.recordRangeReviewScheduledCheck({ id, at, result });
    settled(id, result);
  };

  // 排空期间不接新活(issue #249):当批直接记「排空中」并刷新时刻,由下一次启动按日期
  // 判定补上——同一天不再补,新的一天照常。
  if (deps.drain?.draining() === true) {
    console.log(`[scheduled-check] 排空中,跳过 ${due.length} 个范围审查`);
    for (const item of due) await noteResult(item.id, "draining");
    return;
  }
  console.log(`[scheduled-check] 本次检查 ${due.length} 个范围审查`);

  const byRepo = new Map<string, RangeReviewRecord[]>();
  for (const item of due) {
    const key = `${item.owner}/${item.repo}`;
    byRepo.set(key, [...(byRepo.get(key) ?? []), item]);
  }
  for (const [key, items] of byRepo) {
    let target: RepoGitTarget | undefined;
    try {
      const forge = deps.forges.gitea;
      if (forge === undefined) throw new Error("gitea 没有配置 Forge");
      target = await repoGitTarget(forge, { owner: items[0]!.owner, repo: items[0]!.repo });
      // 读分支 head 用的工作副本每个仓库只取回这一次;真正推进的那几条在推进段里照常
      // 各自再 fetch 一次。
      await ensureWorktree({ cacheDir: deps.cacheDir, ...target });
    } catch (error) {
      console.log(`[scheduled-check] ${key} 取不回工作副本:${failureText(error)}`);
      target = undefined;
    }
    for (const item of items) {
      // 队是 tick 开头排的,前面几条串行跑的这段时间里人可能推进过、关了开关或标了完成:
      // 开检查前重读记录与它名下的轮次。没有结束时间即还在跑,含等待续跑的那些(CONTEXT.md
      // 定时检查)。
      const record = await deps.store.getRangeReview(item.id);
      // 已经不该检查了:这一次检查没有发生,不记结果。
      if (record === undefined || !scheduledCheckDue(record, nowMs)) continue;
      const runInFlight = (await deps.store.interruptedRuns()).some((run) => run.rangeReviewId === item.id);
      let result: ScheduledCheckResult;
      if (target === undefined) {
        result = "branch-unknown";
      } else {
        try {
          result = await scheduledCheck(deps, record, target, runInFlight);
        } catch (error) {
          // 单条失败记结果后继续下一条:tick 内的异常不终止循环。
          console.log(`[scheduled-check] 范围审查 ${item.id} 检查失败:${failureText(error)}`);
          result = "check-failed";
        }
      }
      await noteResult(item.id, result);
    }
  }
}

/**
 * 起定时检查的循环(issue #314)。间隔可注入,写法与审查轨迹的 SSE 心跳同一档。
 *
 * 一次 tick 还没跑完就不开下一次:一轮推进要走 Forge 与本地副本,慢过一个间隔时重入会
 * 让同一个范围审查在同一天推两次。`unref` 让它不拖住进程退出,服务关闭时一并清掉。
 */
function startScheduledCheckTicks(deps: WebhookServerDeps, server: Server): void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void scheduledCheckTick(deps)
      .catch((error: unknown) => {
        console.error("[scheduled-check] 本次 tick 失败:", failureText(error));
      })
      .finally(() => {
        running = false;
      });
  }, deps.scheduledCheckTickMs ?? SCHEDULED_CHECK_TICK_MS);
  timer.unref();
  server.on("close", () => clearInterval(timer));
}

/** 一天的毫秒数,处置率页的默认时间窗取最近 30 天。 */
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 处置率统计与库体量。时间窗缺省取最近 30 天;口径全在 `store.dispositionStats`
 * (仓库 × category)与 `store.modelParticipation`(模型的参与条数),ADR 0006 与
 * 0015,这里只做参数与打包——页面矩阵与 API 的数字必须同源。
 */
async function handleStats(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  assignment: RepoAssignment,
  caller: PanelCaller,
): Promise<void> {
  const query = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
  const nowMs = (deps.now ?? Date.now)();
  const fromMs = Date.parse(query.get("from") ?? new Date(nowMs - 30 * DAY_MS).toISOString());
  const toMs = Date.parse(query.get("to") ?? new Date(nowMs).toISOString());
  if (Number.isNaN(fromMs) || Number.isNaN(toMs)) {
    return sendJson(res, 400, { error: "from 与 to 要是可解析的 ISO 时间" });
  }
  // 归一成 ISO 再进 SQL:库里比的是字典序,非 ISO 但可解析的写法会静默算错窗口。
  const from = new Date(fromMs).toISOString();
  const to = new Date(toMs).toISOString();

  // 参与条数与 token 用量与矩阵同一口径,都只算分配内的仓库;库体量不带仓库维度。
  //
  // Agent 会话的用量单列一行,不混进 Review Run(spec #329):两类花费分得清。它挂在产品上
  // 而不是仓库上,收窄因此按创建者——看得到哪些会话的人就看得到那些会话的花费。
  const allCells = await deps.store.dispositionStats(from, to);
  const models = await deps.store.modelParticipation(from, to, assignment.refs);
  const usage = await deps.store.usageStats(from, to, assignment.refs) ?? null;
  const agentSessions =
    await deps.store.agentSessionUsageStats(from, to, caller.isSystemAdmin ? null : caller.username) ??
    null;
  const tables = await deps.store.tableCounts();
  // 库体量问 PostgreSQL 自己(`pg_database_size`):库不再是一个文件,stat 不出来。
  const fileBytes = await deps.store.databaseSize();
  // 矩阵一行一个仓库,分配外的那些直接不给:页面上的数字要与人看得到的列表对得上。
  const cells = allCells.filter((cell) => assignment.allows(cell.owner, cell.repo));
  return sendJson(res, 200, {
    from,
    to,
    cells,
    models,
    usage,
    agentSessions,
    database: { fileBytes, tables },
  });
}

/** hook 投递地址里代次之前的部分:`<基地址>/webhook?k=`。 */
function webhookUrlBase(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/webhook?k=`;
}

/** hook 的投递地址:`<基地址>/webhook?k=<代次>`。代次是 URL 里唯一双向可见的字段(ADR 0007)。 */
function hookUrl(baseUrl: string, generation: number): string {
  return `${webhookUrlBase(baseUrl)}${generation}`;
}

/** 从 hook URL 读回代次。不是指向本服务的 hook 返回 undefined。 */
function generationFromHookUrl(url: string, baseUrl: string): number | undefined {
  const prefix = webhookUrlBase(baseUrl);
  if (!url.startsWith(prefix)) return undefined;
  return parseGeneration(url.slice(prefix.length));
}

/**
 * 注册用的仓库搜索:服务端拿 bot PAT 去问 Gitea,浏览器不直连——直连等于把 Gitea 的
 * 仓库可见范围挂在一个前端能拿到的 token 上,还要再造一条凭据轮换路径。
 *
 * 不可选的两类(已注册、bot 不是 admin)照样返回,由前端置灰。过滤掉会让人明知仓库
 * 存在却搜不到,第一反应是搜索坏了。
 *
 * `state` 把「还没输关键字」与「输了但没搜到」分开:两者都是空列表,而人下一步该做的
 * 事不同。`truncated` 为真时只是这一页装不下,继续输入以缩小范围。
 */
async function handleRepoSearch(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  hookManager: GiteaHookManager | undefined,
): Promise<void> {
  if (hookManager === undefined) {
    return sendJson(res, 500, { error: "没有配置 Gitea,无法搜索仓库" });
  }
  const query = new URLSearchParams((req.url ?? "").split("?")[1] ?? "").get("q") ?? "";
  if (query.trim() === "") {
    return sendJson(res, 200, {
      state: "empty-query",
      total: 0,
      truncated: false,
      results: [],
    });
  }

  const page = await hookManager.searchRepos(query.trim());
  const registered = new Set(
    (await deps.store.listRepos()).map((row) => row.repoId),
  );
  const results = page.hits.map((hit) => {
    const isRegistered = registered.has(hit.repoId);
    return {
      repoId: hit.repoId,
      owner: hit.owner,
      repo: hit.repo,
      registered: isRegistered,
      admin: hit.admin,
      // 不可选时说明缺什么。文案与注册流程的两条拒绝一字不差:同一件事只有一种说法。
      ...(isRegistered
        ? { reason: `${hit.owner}/${hit.repo} 已注册(repo id ${hit.repoId})` }
        : hit.admin
          ? {}
          : { reason: missingAdminReason(hit) }),
    };
  });
  return sendJson(res, 200, {
    state: results.length === 0 ? "no-match" : "ok",
    total: page.total,
    truncated: page.total > page.hits.length,
    results,
  });
}

/**
 * 正在后台准备的工作副本,按缓存目录与仓库名做键(issue #184)。重试入口据此告诉人
 * 「正在准备中」;目录本身的互斥与移除前的等待在 `git/worktree.ts` 里。
 */
const preparingWorktrees = new Map<string, Promise<void>>();

function worktreeKey(cacheDir: string, ref: RepoRef): string {
  return `${cacheDir}\u0000${ref.owner}\u0000${ref.repo}`;
}

/**
 * 后台把仓库的工作副本备好(issue #184)。clone 一个大仓库是分钟级的事,注册请求不等
 * 它;备好之后的 Review Run、diff、分支列表与提交列表都落在这份副本上,只 fetch。
 *
 * 准备中途仓库被移除时注册表那一行已经不在,落库改不动任何行——移除会等这一次跑完再
 * 删目录,副本不会留成孤儿。
 */
async function prepareWorktreeInBackground(
  deps: WebhookServerDeps,
  repoId: number,
  ref: RepoRef,
): Promise<void> {
  let failure: string | undefined;
  try {
    const forge = deps.forges.gitea;
    if (forge === undefined) throw new Error("gitea 没有配置 Forge,取不回代码");
    const [repository, credentials] = await Promise.all([
      forge.getRepository(ref),
      forge.cloneCredentials(ref),
    ]);
    await ensureWorktree({
      cacheDir: deps.cacheDir,
      ref,
      cloneUrl: repository.cloneUrl,
      credentials,
    });
  } catch (error) {
    failure = failureText(error);
  }

  try {
    await deps.store.setRepoWorktree(repoId, {
      state: failure === undefined ? "ready" : "failed",
      failure: failure ?? null,
      checkedAt: new Date((deps.now ?? Date.now)()).toISOString(),
    });
  } catch (error) {
    // 状态写不进去只影响面板显示,副本备成没备成已成事实。这是个后台任务,把未处理的
    // 拒绝抛出去会带走整个进程。
    console.error(`工作副本状态落库失败:${ref.owner}/${ref.repo}:${failureText(error)}`);
  }

  if (deps.onWorktreePrepared !== undefined) {
    deps.onWorktreePrepared(repoId, failure);
  } else if (failure !== undefined) {
    console.error(`工作副本准备失败:${ref.owner}/${ref.repo}:${failure}`);
  }
}

/**
 * 把一次工作副本准备排进后台并当场把状态记成准备中。同一个副本目录已经在准备时返回
 * false,调用方据此告诉人「正在准备中」。
 */
async function startWorktreePreparation(
  deps: WebhookServerDeps,
  repoId: number,
  ref: RepoRef,
): Promise<boolean> {
  const key = worktreeKey(deps.cacheDir, ref);
  if (preparingWorktrees.has(key)) return false;
  await deps.store.setRepoWorktree(repoId, { state: "preparing", failure: null, checkedAt: null });
  const running = prepareWorktreeInBackground(deps, repoId, ref).finally(() => {
    preparingWorktrees.delete(key);
  });
  preparingWorktrees.set(key, running);
  return true;
}

/**
 * 一个仓库当前生效的知识集与它的知识集版本(issue #202),连它此刻的基点探索、知识
 * 草案与修订提案队列一起给(issue #205、#207)。空知识集是合法状态:版本有值、规则为空,面板据此给空态,
 * 评审行为与现状一致。
 *
 * 探索、草案与提案队列不另开端点:它们回答的是同一个问题的两半——「这个仓库现在按
 * 什么标准评审,以及还有什么在等人裁决」,面板一次读取就该拿全。
 */
async function handleRuleSet(res: ServerResponse, deps: WebhookServerDeps, repoId: number): Promise<void> {
  const ruleSet = await deps.store.getRuleSet(repoId);
  if (ruleSet === undefined) {
    return sendJson(res, 404, { error: `没有 repo id 为 ${repoId} 的注册仓库` });
  }
  return sendJson(res, 200, {
    ...ruleSet,
    // 轨迹标识由 `rule_exploration.trace_task_id` 显式给(issue #214)。
    exploration: await deps.store.getRuleExploration(repoId),
    // 知识整理与探索同形地回(issue #284):同一个弹窗一次读取拿全两条链路的状态。
    consolidation: await deps.store.getRuleConsolidation(repoId),
    draft: await deps.store.getRuleDraft(repoId),
    proposals: await deps.store.getRuleProposals(repoId),
    // 修订意图(ADR 0028,issue #294)。它将用哪一处模型不在这里回:那是生效辅助模型
    // 的只读投影(`GET /repos/{id}/auxiliary-model`,issue #304),意图框与探索、整理
    // 两处读的因此是同一个结论。
    // 全部历史,运行中与失败在前(issue #317)。
    intents: await deps.store.listRuleIntents(repoId),
  });
}

const NO_RULE_TRACE = "这个仓库没有这条知识轨迹";

/**
 * 这条知识轨迹属于这个仓库吗(CONTEXT.md 知识轨迹,issue #214)。
 *
 * 端点挂在仓库下面,可见性因此与知识集读侧同一套:登录加仓库分配,分配外由过滤层判
 * 404。这里再拦一道「任务不在这个仓库」——不拦的话,分到了任意一个仓库的人就能凭标识
 * 读到别人仓库的探索过程。
 */
async function ruleTraceInRepo(deps: WebhookServerDeps, repoId: number, taskId: number): Promise<boolean> {
  return await deps.store.ruleTraceRepo(taskId) === repoId;
}

/** 一条知识轨迹的全量事件,按 `seq` 升序。 */
async function handleRuleTrace(
  res: ServerResponse,
  deps: WebhookServerDeps,
  repoId: number,
  taskId: number,
): Promise<void> {
  if (!(await ruleTraceInRepo(deps, repoId, taskId))) return sendJson(res, 404, { error: NO_RULE_TRACE });
  return sendJson(res, 200, {
    events: await deps.store.listRuleTrace(taskId),
  });
}

/** 一条知识轨迹的实时推送。跑完的那些回放完即发结束信号,与审查轨迹同一套。 */
async function handleRuleTraceStream(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  repoId: number,
  taskId: number,
): Promise<void> {
  if (!(await ruleTraceInRepo(deps, repoId, taskId))) return sendJson(res, 404, { error: NO_RULE_TRACE });
  return streamTrace(req, res, deps, ruleChannel(taskId), async (afterSeq) =>
    await deps.store.listRuleTrace(taskId, afterSeq),
  );
}

/** agent 产出的陈述超过 `AGENT_STATEMENT_LIMIT` 时写进知识轨迹的原因(spec #286)。 */
const STATEMENT_TOO_LONG = `陈述超过 ${AGENT_STATEMENT_LIMIT} 字`;

const NO_ACTIVE_RULE = "这条规则不在这个仓库的生效规则里";

/**
 * 废止一条规则(issue #203)。DELETE 是「让它不再生效」而不是删行:废止的规则不再进
 * 知识集,但历史版本的快照与面板的已废止那一段都还要取得到它。
 */
async function handleRetireRule(
  res: ServerResponse,
  deps: WebhookServerDeps,
  repoId: number,
  ruleId: number,
): Promise<void> {
  const version = await deps.store.retireReviewRule(repoId, ruleId);
  if (version === undefined) return sendJson(res, 404, { error: NO_ACTIVE_RULE });
  return sendJson(res, 200, { version });
}

const NO_DRAFT_ITEM = "这条规则不在这个仓库的知识草案里";

/**
 * agent 产出到知识草案与修订提案之间的那道收窄(ADR 0019、ADR 0020)。四条链路共用它,
 * 两型同一套判据:陈述去掉首尾空白后非空,且不超过 `AGENT_STATEMENT_LIMIT`。
 *
 * 长度那一道从事实型的 500 字换成两型统一的 100 字(CONTEXT.md 陈述形状,spec #286):
 * 上限拦的不再是「粘进来一整篇文档」,而是「把一条 Finding 的完整论证写成陈述」——那种
 * 条目带着行号与调用点,代码一改就作废,而且规则型写成论证一样读不动。**丢掉而不是
 * 截断**:截断出来的半句陈述比没有更糟。撤直改之后(issue #299,ADR 0028)这是陈述
 * 长度唯一的那道闸:人手填那一道 500 字随手写条目的入口一起消失。
 *
 * 丢掉的每一条记一条知识轨迹:人在队列里看不见它,只有轨迹说得出 agent 提过什么、
 * 被拦在哪一条判据上。
 *
 * **不再有条数上限**(issue #223,ADR 0020):原来那道 30 条截断的前提是人逐条确认,
 * 确认页改成批量裁决之后前提不再成立,而截断会让大仓库的知识起步一开始就残缺。
 */
function usableRuleItems(
  items: readonly RuleAgentItem[],
  trace: RuleTraceRecorder,
): RuleAgentItem[] {
  const usable: RuleAgentItem[] = [];
  for (const raw of items) {
    const item = { ...raw, scope: raw.scope.trim(), statement: raw.statement.trim() };
    // 并入缺陈述另有一句原因(issue #283):并入要覆盖队列里那条的陈述,而「陈述是空的」
    // 说不出丢掉的是一次并入。
    const reason =
      item.statement === ""
        ? item.proposalId === undefined
          ? "陈述是空的"
          : "并入没有给出合成后的陈述"
        : item.statement.length > AGENT_STATEMENT_LIMIT
          ? STATEMENT_TOO_LONG
          : null;
    if (reason === null) {
      usable.push(item);
      continue;
    }
    trace.record("rule_proposal_dropped", {
      ...(item.proposalId === undefined ? {} : { proposalId: item.proposalId }),
      reason,
    });
  }
  return usable;
}

/**
 * 这一条的依据(CONTEXT.md 出处附注,issue #287):agent 为它给出的理由与代码证据,去掉
 * 首尾空白。四条链路共用这一处——依据落在附注上,与陈述分开,陈述因此只留那一句结论。
 * agent 没给或只给了空白的为 null,面板那一格随之不显示。
 */
function itemEvidence(item: RuleAgentItem): string | null {
  const reason = (item.reason ?? "").trim();
  return reason === "" ? null : reason;
}

/**
 * 探索产出到修订提案的映射(issue #207、#282)。知识集非空时 agent 提的是对照现有规则
 * 的变更,服务端只按目标条目认得出认不出分派,映射从简。**认不出的目标先逐个丢掉**,
 * 剩下几个决定这一条是什么(四条链路共用这一套):
 *
 * - 一个都不剩即新增(与不给目标同义);
 * - 剩一个即按有没有废止标记成为废止或修改;型与目标不同的一个即单目标合并,亦即改型
 *   (issue #289,修改那一档不许翻型);
 * - 剩两个以上即合并,内容是 agent 给的那一句新陈述。
 *
 * 两处丢掉整条:**带废止标记而一个目标都认不出的**(没有目标的废止不成其为一条变更,
 * 当成新增会把要删的规则又加一遍),以及**带废止标记而认得出的目标不止一个的**(废止
 * 一次只废止一条,把它读成合并会凭空添一条新陈述)。废止那一档的内容取目标条目的原样:
 * 队列里那条要说得出它废止的是什么。
 */
function proposalsFromItems(
  items: readonly RuleAgentItem[],
  activeRules: readonly ReviewRuleRecord[],
  source: Omit<RuleProposalSourceInput, "evidence">,
): RuleProposalInput[] {
  const byId = new Map(activeRules.map((rule) => [rule.id, rule]));
  const proposals: RuleProposalInput[] = [];
  for (const item of items) {
    // 依据逐条不同(它是 agent 为这一条给出的理由),来源的其余几样一次任务之内相同。
    const sources: [RuleProposalSourceInput] = [{ ...source, evidence: itemEvidence(item) }];
    const targets = (item.targetRuleIds ?? [])
      .map((id) => byId.get(id))
      .filter((rule) => rule !== undefined);
    if (item.retire === true && targets.length !== 1) continue;
    if (targets.length === 0) {
      proposals.push({
        type: item.type,
        change: "add",
        targetRuleIds: [],
        scope: item.scope,
        statement: item.statement,
        sources,
      });
      continue;
    }
    // 合并指向一条以上现有条目,型由新陈述定(CONTEXT.md 修订提案,spec #286):一条
    // 目标而型与它不同即改型,走合并而不是修改——修改那一档不许翻型。
    if (targets.length > 1 || (item.retire !== true && item.type !== targets[0]!.type)) {
      proposals.push({
        type: item.type,
        change: "merge",
        targetRuleIds: targets.map((rule) => rule.id),
        scope: item.scope,
        statement: item.statement,
        sources,
      });
      continue;
    }
    // 废止那一档的内容取目标条目的原样,连它是规则还是事实一起:队列里那条要说得出
    // 它废止的是什么。
    const target = targets[0]!;
    const content = item.retire === true ? target : item;
    proposals.push({
      type: content.type,
      change: item.retire === true ? "retire" : "modify",
      targetRuleIds: [target.id],
      scope: content.scope,
      statement: content.statement,
      sources,
    });
  }
  return proposals;
}

/**
 * 规则 agent 的一条过程事件落进知识轨迹(issue #214)。两条链路共用:事件类型就是轨迹
 * 的事件类型,`kind` 之外的那几项原样成为 payload——与 Review Run 那侧同一条口径。
 */
function recordRuleAgentEvent(trace: RuleTraceRecorder, event: RuleAgentEvent): void {
  const { kind, ...payload } = event;
  trace.record(kind, payload);
}

/**
 * 一次基点探索的后台执行:把工作副本 checkout 到基点 commit,交给规则 agent,产出落成
 * 知识草案。失败留原因(CONTEXT.md 基点探索),人看得到、也可以再发起一次。
 */
async function runRuleExplorationInBackground(
  deps: WebhookServerDeps,
  repoId: number,
  ref: RepoRef,
  baselineSha: string,
  plan: ReviewerRuntimePlan,
): Promise<void> {
  let failure: string | undefined;
  let worktree: Worktree | undefined;
  // 轨迹从发起这一刻起(CONTEXT.md 知识轨迹,issue #214):取不回代码、模型用不了这些
  // 失败也发生在探索之内,人来这条轨迹就是要看它究竟卡在哪一步。
  const trace = await startRuleTrace(
    deps.store,
    repoId,
    "baseline-exploration",
    {
      source: "baseline-exploration",
      baselineSha,
      model: modelIdentity(plan.spec),
      thinkingLevel: plan.spec.thinkingLevel ?? null,
    },
  );
  // 显式关联:轨迹起头失败时这一列保持 NULL,面板不显示入口,也不会挂到上一次探索的轨迹上。
  const traceTaskId = trace.taskId;
  if (traceTaskId !== null) {
    await deps.store.setRuleExplorationTrace(repoId, traceTaskId);
  }
  try {
    const forge = deps.forges.gitea;
    if (forge === undefined) throw new Error("gitea 没有配置 Forge,取不回代码");
    if (plan.runtimeModel === null || plan.credential === null) {
      throw new Error(plan.failure ?? `模型 ${modelIdentity(plan.spec)} 不可用`);
    }
    const [repository, credentials] = await Promise.all([
      forge.getRepository(ref),
      forge.cloneCredentials(ref),
    ]);
    // 基点探索看的是这一个 commit 上的仓库全貌,没有 Review Range,两端因此都是它。
    worktree = await prepareWorktree({
      cacheDir: deps.cacheDir,
      ref,
      cloneUrl: repository.cloneUrl,
      credentials,
      headSha: baselineSha,
      baseSha: baselineSha,
    });
    const ruleSet = await deps.store.getRuleSet(repoId);
    const existingRules = ruleSet?.rules ?? [];
    const agent = deps.ruleAgent ?? createPiRuleAgent();
    const result = await agent({
      worktreePath: worktree.path,
      baselineSha,
      runtimeModel: plan.runtimeModel,
      apiKey: plan.credential,
      existingKnowledge: existingRules.map(toKnowledgeEntry),
      ...(plan.spec.thinkingLevel === undefined ? {} : { thinkingLevel: plan.spec.thinkingLevel }),
      onEvent: (event) => recordRuleAgentEvent(trace, event),
    });
    if (result.failure !== undefined) throw new Error(result.failure);
    const items = usableRuleItems(result.items, trace);
    const at = new Date((deps.now ?? Date.now)()).toISOString();
    // 知识集未确认即这一次产出知识草案,已确认(含空集)即产出修订提案(CONTEXT.md
    // 基点探索,issue #207)。判据读的是交给 agent 的那一份知识集:同一次探索里两处不该
    // 各读各的。按版本而不是按规则为不为空分界:已确认的空知识集重探索也该走提案队列。
    ((ruleSet?.version ?? null) === null
      ? await deps.store.finishRuleExploration(repoId, items, at)
      : await deps.store.finishRuleExplorationAsProposals(
          repoId,
          proposalsFromItems(items, existingRules, {
            origin: "baseline-exploration",
            note: null,
            findingId: null,
            traceTaskId: trace.taskId,
          }),
          at,
        ));
    await trace.record("rule_agent_finished", { items: items.length });
  } catch (error) {
    failure = failureText(error);
    await trace.record("rule_agent_failed", { failure });
  } finally {
    trace.end();
    await worktree?.release();
  }

  try {
    if (failure !== undefined) {
      await deps.store.failRuleExploration(
        repoId,
        failure!,
        new Date((deps.now ?? Date.now)()).toISOString(),
      );
    }
  } catch (error) {
    // 这是个后台任务,把未处理的拒绝抛出去会带走整个进程。
    console.error(`基点探索状态落库失败:${ref.owner}/${ref.repo}:${failureText(error)}`);
  }

  if (deps.onRuleExplorationSettled !== undefined) {
    deps.onRuleExplorationSettled(repoId, failure);
  } else if (failure !== undefined) {
    console.error(`基点探索失败:${ref.owner}/${ref.repo}:${failure}`);
  }
}

/**
 * 待裁决队列里的一条交给整理 agent 的样子(issue #284):标识、变更类型、目标条目、
 * 内容与出处附注。附注只给来源与备注原文——Finding 标识与轨迹标识对「这两条说的是不是
 * 同一件事」没有作用,交给 agent 的输入不带它们。
 */
function toConsolidationProposal(proposal: RuleProposal): ConsolidationProposal {
  return {
    id: proposal.id,
    type: proposal.type,
    change: proposal.change,
    targetRuleIds: proposal.targetRuleIds,
    scope: proposal.scope,
    statement: proposal.statement,
    sources: proposal.sources.map((source) => ({ origin: source.origin, note: source.note })),
  };
}

/**
 * 整理产出到队列的落地(CONTEXT.md 知识整理,issue #284)。**逐条校验、逐条落**:整理
 * 期间人照常裁决与处置,一条动作的对象在这期间被裁掉、目标条目被废止,丢掉的只是那一
 * 条,别的照落。判据全在 store 的两个方法里,这里只数数。
 *
 * 摘要的两个数说的是队列因此少了几行、改了几条:`merged` 数被并掉的提案(合并三条成
 * 一条即 2),`retargeted` 数改写成功的条数。整理对现集提出的那几条不在这里(它们排队
 * 而不是直改),由 `enqueueConsolidationProposals` 数(issue #285)。
 */
async function applyConsolidation(
  deps: WebhookServerDeps,
  repoId: number,
  actions: readonly RuleConsolidationAction[],
  trace: RuleTraceRecorder,
): Promise<{ merged: number; retargeted: number }> {
  let merged = 0;
  let retargeted = 0;
  for (const action of actions) {
    // 直改给出的新陈述过同一道形状闸(CONTEXT.md 陈述形状,spec #286):它覆盖队列里那
    // 条的陈述,超长的一句直接盖上去等于绕开产出那一道闸。跳过这一次直改,队列里原来
    // 那条原样留着;它仍是一个动作,轨迹上仍是那一条 `rule_consolidated`,只是没落地并
    // 带上原因——队列里没有东西被丢掉,记成「丢弃一条产出」会让人去找一条不存在的提案。
    // 改写为修改型没有新陈述,不经这道闸。
    if (action.kind === "merge" && action.statement.trim().length > AGENT_STATEMENT_LIMIT) {
      await trace.record("rule_consolidated", { action, applied: false, reason: STATEMENT_TOO_LONG });
      continue;
    }
    // 一条一个动作,不开事务:整理跑完这一刻别人可能正在裁决,一次事务把全部动作圈起来只会把
    // 裁决挡在外面,而这正是「整理期间裁决不受影响」不允许的。
    let applied: boolean;
    if (action.kind === "merge") {
      const ids = [...new Set([action.keepId, ...action.mergedIds])];
      applied = await deps.store.mergeRuleProposals(repoId, ids, action.statement);
      if (applied) merged += ids.length - 1;
    } else {
      applied = await deps.store.retargetRuleProposal(repoId, action.proposalId, action.targetRuleId);
      if (applied) retargeted += 1;
    }
    // 一个动作一条轨迹事件,连它落没落地一起:丢掉的那一条要说得出「它想做什么、为什么
    // 没做成」,而这只有落地这一步知道。
    await trace.record("rule_consolidated", { action, applied });
  }
  return { merged, retargeted };
}

/**
 * 整理对现集提出的变更排进修订提案队列(issue #285)。映射与另两条链路同一套
 * `proposalsFromItems`;备注原文这一格为 null——整理读的是队列里的文本,没有谁的备注
 * 可留,它的理由与另两条链路一样落进依据(issue #287)。目标条目在这一刻重读:整理期间
 * 人照常裁决,开跑时生效的条目这会儿可能已经废止了。
 *
 * **认不出目标的那一条丢掉**:整理不读代码,提不出没有目标的新增——映射把「一个目标都
 * 认不出」读成新增,那一档在这条链路上只可能是目标已经不生效,丢掉它。
 */
async function enqueueConsolidationProposals(
  deps: WebhookServerDeps,
  repoId: number,
  items: readonly RuleAgentItem[],
  traceTaskId: number | null,
): Promise<number> {
  if (items.length === 0) return 0;
  const activeRules = (await deps.store.getRuleSet(repoId))?.rules ?? [];
  let proposed = 0;
  for (const item of items) {
    const [mapped] = proposalsFromItems([item], activeRules, {
      origin: "knowledge-consolidation",
      note: null,
      findingId: null,
      traceTaskId,
    });
    if (mapped === undefined || mapped.change === "add") continue;
    if (await deps.store.addRuleProposal(repoId, mapped) === undefined) continue;
    proposed += 1;
  }
  return proposed;
}

/**
 * 一次知识整理的后台执行(CONTEXT.md 知识整理,issue #284、#285)。把当前生效的知识集与
 * 待裁决队列交给规则 agent,产出的两个直改动作逐条落地、对现集提出的变更排进队列,摘要
 * 落进 `rule_consolidation`。
 *
 * **不派生工作树**:整理的对象是队列里的文本,不读代码;agent 只需要一个空目录当会话的
 * 工作目录,跑完即删。
 */
async function runRuleConsolidationInBackground(
  deps: WebhookServerDeps,
  repoId: number,
  plan: ReviewerRuntimePlan,
): Promise<void> {
  let failure: string | undefined;
  const workDir = mkdtempSync(join(tmpdir(), "multireviewer-rule-consolidation-"));
  // 轨迹从发起这一刻起,与基点探索同一条口径:模型用不了也是这一次整理之内的失败。
  const trace = await startRuleTrace(
    deps.store,
    repoId,
    "knowledge-consolidation",
    {
      source: "knowledge-consolidation",
      model: modelIdentity(plan.spec),
      thinkingLevel: plan.spec.thinkingLevel ?? null,
    },
  );
  const traceTaskId = trace.taskId;
  if (traceTaskId !== null) {
    await deps.store.setRuleConsolidationTrace(repoId, traceTaskId);
  }
  try {
    if (plan.runtimeModel === null || plan.credential === null) {
      throw new Error(plan.failure ?? `模型 ${modelIdentity(plan.spec)} 不可用`);
    }
    const input = {
      rules: (await deps.store.getRuleSet(repoId))?.rules ?? [],
      proposals: (await deps.store
        .getRuleProposals(repoId))
        .filter((proposal) => proposal.state === "pending")
        .map(toConsolidationProposal),
    };
    // 队列与现集都空即什么都整理不了:两个直改的对象是队列、提案的对象是现集,跑一次
    // agent 只会烧一次模型调用(issue #285)。
    let summary = { merged: 0, retargeted: 0, proposed: 0 };
    if (input.rules.length > 0 || input.proposals.length > 0) {
      const agent = deps.ruleAgent ?? createPiRuleAgent();
      const result = await agent({
        worktreePath: workDir,
        runtimeModel: plan.runtimeModel,
        apiKey: plan.credential,
        existingKnowledge: input.rules.map(toKnowledgeEntry),
        consolidation: { proposals: input.proposals },
        ...(plan.spec.thinkingLevel === undefined
          ? {}
          : { thinkingLevel: plan.spec.thinkingLevel }),
        onEvent: (event) => recordRuleAgentEvent(trace, event),
      });
      if (result.failure !== undefined) throw new Error(result.failure);
      summary = {
        ...(await applyConsolidation(deps, repoId, result.actions ?? [], trace)),
        // 提案与直改同一批产出,条目那一半照另两条链路的收窄先过一遍(issue #285)。
        proposed: await enqueueConsolidationProposals(
          deps,
          repoId,
          usableRuleItems(result.items, trace),
          trace.taskId,
        ),
      };
    }
    await deps.store.finishRuleConsolidation(
      repoId,
      summary,
      new Date((deps.now ?? Date.now)()).toISOString(),
    );
    await trace.record("rule_agent_finished", summary);
  } catch (error) {
    failure = failureText(error);
    await trace.record("rule_agent_failed", { failure });
  } finally {
    trace.end();
    rmSync(workDir, { recursive: true, force: true });
  }

  try {
    if (failure !== undefined) {
      await deps.store.failRuleConsolidation(
        repoId,
        failure!,
        new Date((deps.now ?? Date.now)()).toISOString(),
      );
    }
  } catch (error) {
    // 后台任务:未处理的拒绝会带走整个进程。
    console.error(`知识整理状态落库失败:repo ${repoId}:${failureText(error)}`);
  }

  if (deps.onRuleConsolidationSettled !== undefined) {
    deps.onRuleConsolidationSettled(repoId, failure);
  } else if (failure !== undefined) {
    console.error(`知识整理失败:repo ${repoId}:${failure}`);
  }
}

/**
 * 产出落进修订提案队列(CONTEXT.md 处置反哺、人工提议,issue #283、#294、#295)。反哺
 * 与人工提议共用:认出队列里已有同一件事即并入那一条——陈述换成合成后的那一句、附注追加
 * 一条,队列因此仍只有一条,人裁决一次。指名的那条已裁决或不存在时并不进去,那一条退回
 * 与其余条目同一套映射,按新增或对照现集的变更入队。
 *
 * `target` 有值即这一次是目标型意图(issue #295、#297、#298),落地换成只收指向目标那一条
 * 的那档。
 *
 * 回落地的提案标识:并入的是被并那一条的标识,新排的是新行的。意图行的产出记它。目标为
 * 草案条目那一档回的是草案条目标识——那一档改的是草案里那一行,不排提案(issue #298)。
 */
async function landRuleItems(
  store: Store,
  repoId: number,
  items: readonly RuleAgentItem[],
  activeRules: readonly ReviewRuleRecord[],
  source: Omit<RuleProposalSourceInput, "evidence">,
  target?: IntentLanding,
): Promise<number[]> {
  if (target?.kind === "proposal") {
    return rewriteTargetProposal(store, repoId, items, source, target);
  }
  if (target?.kind === "rule") return landRuleTargetEntry(store, repoId, items, source, target);
  if (target?.kind === "draft") return landRuleDraftItem(store, repoId, items, target);
  const landed: number[] = [];
  const added: RuleAgentItem[] = [];
  for (const item of items) {
    if (
      item.proposalId !== undefined &&
      await store.mergeIntoRuleProposal(repoId, item.proposalId, {
        statement: item.statement,
        source: { ...source, evidence: itemEvidence(item) },
      })
    ) {
      landed.push(item.proposalId);
      continue;
    }
    added.push(item);
  }
  for (const proposal of proposalsFromItems(added, activeRules, source)) {
    const id = await store.addRuleProposal(repoId, proposal);
    if (id !== undefined) landed.push(id);
  }
  return landed;
}

/**
 * 目标型意图落地要的那一份(issue #295、#297、#298)。目标为提案即原地改写它;目标为知识
 * 条目即只收一条指向它的变更,`mergeable` 是开跑时队列里指向它的那几条——并进这几条之外
 * 的一条不算指向目标,而并进这几条里已经被裁决掉的一条要让意图失败,两者分得开;目标为
 * 草案条目即原地改写草案里那一行。
 */
type IntentLanding =
  | { kind: "proposal"; proposalId: number; trace: RuleTraceRecorder }
  | { kind: "rule"; ruleId: number; mergeable: readonly number[]; trace: RuleTraceRecorder }
  | { kind: "draft"; itemId: number; trace: RuleTraceRecorder };

/** 目标型意图落地时,产出里不指向目标的那些被丢掉的原因。 */
const REWRITE_OFF_TARGET = "目标为一条提案的意图只落地指向它的那一条改写";

/** 目标为知识条目时同一道闸的那句话(issue #297)。 */
const ENTRY_OFF_TARGET = "目标为一条知识条目的意图只落地指向它的那一条变更";

/** 目标为草案条目时同一道闸的那句话(issue #298)。 */
const DRAFT_OFF_TARGET = "目标为一条草案条目的意图只落地指向它的那一条改写";

/**
 * 落地那一刻目标草案条目已经不在草案里(issue #298)。人在解读期间把它删了,或者重新探索
 * 整组覆盖了这份草案、这个标识不再存在:两者都让这一次改写没有落处,改判失败并留原因。
 */
const DRAFT_TARGET_GONE = "落地时这条草案条目已经不在这个仓库的知识草案里,改写没有落下";

/** 开跑前读输入时目标就没了的那句话,按目标类型选(issue #295、#297、#298)。 */
function targetGone(kind: RuleIntentTargetKind): string {
  if (kind === "rule") return ENTRY_TARGET_GONE;
  return kind === "draft" ? DRAFT_TARGET_GONE : REWRITE_TARGET_GONE;
}

/**
 * 落地那一刻目标条目已经不生效(issue #297)。人在解读期间直接废止了它:指向它的提案排下去
 * 也裁不了(采纳时目标不生效即裁不动),改判失败并留原因比排一条裁不了的诚实。
 */
const ENTRY_TARGET_GONE = "落地时这条知识条目已经不在生效条目里,这次意图没有落下";

/**
 * 落地那一刻目标已经不在待裁决队列里。与知识整理「被并的提案不再待裁决即跳过那一次
 * 合并」同一口径,区别是意图只有这一条产出,跳过它即这一次意图什么都没做成。
 */
const REWRITE_TARGET_GONE = "落地时这条提案已经不在这个仓库的待裁决队列里,改写没有落下";

/**
 * 目标型意图落地共用的那一道闸(issue #295、#297、#298)。三档都是「挑恰好一条指向目标的
 * 产出,其余逐条丢掉并记轨迹」,只在「什么算指向目标」与丢弃原因上不同:人指着一条说
 * 「改成这样」,agent 顺手提的别的条目不在他说的那件事里。回 undefined 即一条都没有。
 */
function chooseTargetItem(
  items: readonly RuleAgentItem[],
  targets: (item: RuleAgentItem) => boolean,
  reason: string,
  trace: RuleTraceRecorder,
): RuleAgentItem | undefined {
  let chosen: RuleAgentItem | undefined;
  for (const item of items) {
    if (chosen === undefined && targets(item)) {
      chosen = item;
      continue;
    }
    trace.record("rule_proposal_dropped", {
      ...(item.proposalId === undefined ? {} : { proposalId: item.proposalId }),
      reason,
    });
  }
  return chosen;
}

/**
 * 目标为一条待裁决提案的意图落地(CONTEXT.md 人工提议,issue #295)。**只收恰好一条
 * 指向目标的改写**:人指着这一条说「改成这样」,agent 顺手提的别的条目不在他说的那件
 * 事里,逐条丢掉并记轨迹。目标还待裁决而一条都没有即零产出,意图照常完成。
 *
 * 落进去的是陈述、作用范围与型三样(`mergeIntoRuleProposal` 按型规则定变更类型),外加
 * 一条人工提议附注——附注即修订对话的下一句。
 */
async function rewriteTargetProposal(
  store: Store,
  repoId: number,
  items: readonly RuleAgentItem[],
  source: Omit<RuleProposalSourceInput, "evidence">,
  rewrite: { proposalId: number; trace: RuleTraceRecorder },
): Promise<number[]> {
  // 落地那一刻它还待裁决吗:与条目、草案两档同一口径先查一次。零产出也要照查——目标已经
  // 被裁决掉时这一次意图本来就没有落处,报成零产出完成会让人以为「agent 认为不用改」。
  if (
    !(await store.getRuleProposals(repoId)).some((row) => row.id === rewrite.proposalId && row.state === "pending")
  ) {
    throw new Error(REWRITE_TARGET_GONE);
  }
  const chosen = chooseTargetItem(
    items,
    (item) => item.proposalId === rewrite.proposalId,
    REWRITE_OFF_TARGET,
    rewrite.trace,
  );
  if (chosen === undefined) return [];
  const merged = await store.mergeIntoRuleProposal(repoId, rewrite.proposalId, {
    statement: chosen.statement,
    scope: chosen.scope,
    type: chosen.type,
    source: { ...source, evidence: itemEvidence(chosen) },
  });
  // 落不进去只有一个原因:这条提案在解读期间被裁决了。改写没有退路,意图因此失败并留
  // 原因——提案不动,人看得出该重新写一次意图还是就此作罢。
  if (!merged) throw new Error(REWRITE_TARGET_GONE);
  return [rewrite.proposalId];
}

/**
 * 目标为一条生效知识条目的意图落地(CONTEXT.md 人工提议,issue #297)。**只收一条指向它的
 * 变更**:`rule_ids` 恰好是它(经既有映射成为修改、废止或单目标合并改型),或者并入开跑时
 * 队列里指向它的某一条提案——队列里已经有一条在等人裁决时另排一条,人就要裁决两次。其余
 * 产出逐条丢掉并记轨迹,一条都没有即零产出、意图照常完成。
 */
async function landRuleTargetEntry(
  store: Store,
  repoId: number,
  items: readonly RuleAgentItem[],
  source: Omit<RuleProposalSourceInput, "evidence">,
  target: { ruleId: number; mergeable: readonly number[]; trace: RuleTraceRecorder },
): Promise<number[]> {
  // 落地那一刻它还生效吗:开跑前查过一次,解读那几分钟里人照样可以直接废止它。
  const rules = (await store.getRuleSet(repoId))?.rules ?? [];
  if (!rules.some((rule) => rule.id === target.ruleId)) throw new Error(ENTRY_TARGET_GONE);
  const chosen = chooseTargetItem(
    items,
    (item) => targetsRuleEntry(item, target),
    ENTRY_OFF_TARGET,
    target.trace,
  );
  if (chosen === undefined) return [];
  // 并入指向它的那一条走与改写一条提案同一条路径(issue #295):陈述、作用范围与型换新,
  // 附注追加一条,型规则在 `mergeIntoRuleProposal` 里。
  if (chosen.proposalId !== undefined) {
    const merged = await store.mergeIntoRuleProposal(repoId, chosen.proposalId, {
      statement: chosen.statement,
      scope: chosen.scope,
      type: chosen.type,
      source: { ...source, evidence: itemEvidence(chosen) },
    });
    if (!merged) throw new Error(REWRITE_TARGET_GONE);
    return [chosen.proposalId];
  }
  const landed: number[] = [];
  for (const proposal of proposalsFromItems([chosen], rules, source)) {
    const id = await store.addRuleProposal(repoId, proposal);
    if (id !== undefined) landed.push(id);
  }
  return landed;
}

/**
 * 这一条产出算不算「指向目标条目的那一条变更」(issue #297)。并入优先:提示里点名让 agent
 * 先并入队列里已有的那一条,给了 `proposal_id` 即按并入读。`rule_ids` 要**恰好**是目标——
 * 多带一条别的条目就成了合并两条,那不是人指着这一条说的那件事。
 */
function targetsRuleEntry(
  item: RuleAgentItem,
  target: { ruleId: number; mergeable: readonly number[] },
): boolean {
  if (item.proposalId !== undefined) return target.mergeable.includes(item.proposalId);
  const targets = item.targetRuleIds ?? [];
  return targets.length === 1 && targets[0] === target.ruleId;
}

/**
 * 目标为一条草案条目的意图落地(CONTEXT.md 人工提议,issue #298)。**只收恰好一条指向它的
 * 改写**:`rule_ids` 恰好是这条草案条目的标识(草案还没确认,这里的标识是草案条目自己那
 * 一套)。型、陈述与作用范围在那一行上原地换,标识不变、其余行不动;草案条目没有出处附注
 * 那张子表,这一次的来龙去脉只记在知识轨迹上。
 *
 * 其余产出逐条丢掉并记轨迹,一条都没有即零产出、意图照常完成。落地那一刻它已经不在草案
 * 里(被删,或者重新探索整组覆盖了这份草案)即抛 `DRAFT_TARGET_GONE`,意图失败留原因。
 */
async function landRuleDraftItem(
  store: Store,
  repoId: number,
  items: readonly RuleAgentItem[],
  target: { itemId: number; trace: RuleTraceRecorder },
): Promise<number[]> {
  // 落地那一刻它还在草案里吗:开跑前查过一次,解读那几分钟里人照样可以删掉它。
  if (!(await store.getRuleDraft(repoId)).some((item) => item.id === target.itemId)) {
    throw new Error(DRAFT_TARGET_GONE);
  }
  const chosen = chooseTargetItem(
    items,
    (item) => {
      const targets = item.targetRuleIds ?? [];
      return targets.length === 1 && targets[0] === target.itemId;
    },
    DRAFT_OFF_TARGET,
    target.trace,
  );
  if (chosen === undefined) return [];
  if (
    !await store.updateRuleDraftItem(repoId, target.itemId, {
      type: chosen.type,
      scope: chosen.scope,
      statement: chosen.statement,
    })
  ) {
    throw new Error(DRAFT_TARGET_GONE);
  }
  return [target.itemId];
}

/**
 * 处置备注即一条以那条 Finding 为锚的修订意图(CONTEXT.md 处置反哺,ADR 0028,issue #296)。
 * 处置落库之后先建那一行(原文即备注、提交人即处置人、目标即这条 Finding),再走与人工
 * 提议同一条后台运行——反哺由此有了运行状态:跑着的看得见,失败的带原因、可删。
 *
 * 模型选不出来时那一行照样落下,后台起完轨迹再失败:静默跳过的话人写完备注就再也见不到
 * 它去了哪里。仓库不在注册表里那一档没有落处,只留一行日志。
 *
 * **反哺不查同目标互斥**(ADR 0028 的例外,见 `src/AGENTS.md`):同一条 Finding 上两条备注
 * 各产各的,靠并入队列里已有的那一条去重,没有互相覆盖的风险;拦下第二条只会让写备注的
 * 人白写一次。目标型意图那三档才要互斥——两条改写同一条东西会互相覆盖。
 */
async function startDispositionFeedback(
  deps: WebhookServerDeps,
  finding: FindingDispositionTarget,
  note: string,
  disposedBy: string,
): Promise<void> {
  const repoId = await deps.store.findRepoId(finding.owner, finding.repo);
  if (repoId === undefined) {
    console.error(`处置反哺没有落处:${finding.owner}/${finding.repo} 不在注册表里`);
    return;
  }
  // 模型与另三条链路同一处解析(ADR 0029,issue #304)。跑不了的那一处照样记在意图行上
  // ——那一行要答得出「这一次本来要用哪个模型」,失败原因由后台那一步写。
  const resolved = await resolveAuxiliaryModelPlan(deps, repoId);
  const spec = resolved?.spec ?? null;
  const intent = await deps.store.startRuleIntent(repoId, {
    text: note,
    submittedBy: disposedBy,
    targetKind: "finding",
    targetId: finding.id,
    model: spec === null ? null : modelIdentity(spec),
    ...(spec?.thinkingLevel === undefined ? {} : { thinkingLevel: spec.thinkingLevel }),
    startedAt: new Date((deps.now ?? Date.now)()).toISOString(),
  });
  if (intent === undefined) return;
  const ref: RepoRef = { owner: finding.owner, repo: finding.repo };
  void runRevisionIntentInBackground(deps, repoId, ref, intent, resolved, finding).catch(
    (error: unknown) => {
      console.error(`处置反哺未处理的失败:intent ${intent.id}:${failureText(error)}`);
    },
  );
}

/**
 * 一条修订意图的原文最多多少字(CONTEXT.md 修订意图,ADR 0028)。人写的是一段话而不是
 * 一句陈述,因此比 `AGENT_STATEMENT_LIMIT` 宽得多:形状那道闸拦的是 agent 的产出,这一道
 * 只拦住把整篇文档粘进来的那种写法。服务端只拒收,不截断。
 */
const INTENT_TEXT_LIMIT = 500;

/** agent 一句话都没说时的收尾(CONTEXT.md 修订意图)。零产出是完成,不是失败。 */
const INTENT_EMPTY_SUMMARY = "未产出变更";

/** 废止型提案没有改写入口(CONTEXT.md 人工提议):它要说的就是废止哪一条。 */
const NO_RETIRE_REWRITE = "废止型提案没有改写入口:它说的就是废止哪一条,改不出别的内容";

/** 同一目标同时只跑一条意图(ADR 0028):两条改写并发只会互相覆盖。 */
const INTENT_TARGET_BUSY = "这个目标已经有一条修订意图在跑,等它结束再提";

/**
 * 队列里的一条 → 交给意图 agent 的目标那一份(CONTEXT.md 人工提议,issue #295)。比
 * `toPendingProposal` 多出型、作用范围、目标条目的内容与**全部出处附注**:改写要看清
 * 它现在是什么样,而附注即之前几次意图留下的修订对话。已经不生效的目标条目不给——那
 * 一条的内容读不出来,给一个光秃秃的标识对改写没有作用。
 */
function toIntentTargetProposal(
  proposal: RuleProposal,
  activeRules: readonly ReviewRuleRecord[],
): RuleIntentTargetProposal {
  const byId = new Map(activeRules.map((rule) => [rule.id, rule]));
  return {
    id: proposal.id,
    change: proposal.change,
    type: proposal.type,
    scope: proposal.scope,
    statement: proposal.statement,
    targets: proposal.targetRuleIds.flatMap((id) => {
      const rule = byId.get(id);
      return rule === undefined ? [] : [toKnowledgeEntry(rule)];
    }),
    sources: proposal.sources.map((source) => ({
      origin: source.origin,
      note: source.note,
      evidence: source.evidence,
      findingId: source.findingId,
    })),
  };
}

/**
 * 目标那一份交给 agent 的输入(CONTEXT.md 人工提议,issue #295、#297)。回 undefined 即
 * 目标已经不在了——提案被裁决掉、条目被直接废止,调用方据此早一步失败。无目标与处置反哺
 * 那两档恒是 `none`:反哺的目标是那条 Finding,它走 `feedback` 那一段。
 *
 * 目标为知识条目时另给队列里指向它的那几条:提示据此点名让 agent 优先并入,落地也只认它们。
 * 目标为草案条目时另给其余草案条目:改写这一条不该产出一条与草案里别处重复的陈述。
 */
function intentTarget(
  intent: RuleIntent,
  rules: readonly ReviewRuleRecord[],
  pending: readonly RuleProposal[],
  draft: readonly RuleDraftItem[],
): RuleIntentInput["target"] | undefined {
  if (intent.targetKind === "proposal") {
    const targeted = pending.find((proposal) => proposal.id === intent.targetId);
    return targeted === undefined
      ? undefined
      : { kind: "proposal", proposal: toIntentTargetProposal(targeted, rules) };
  }
  if (intent.targetKind === "rule") {
    const entry = rules.find((rule) => rule.id === intent.targetId);
    return entry === undefined
      ? undefined
      : {
          kind: "rule",
          rule: toKnowledgeEntry(entry),
          // 废止型不作并入候选:它说的就是废止哪一条,并进去等于把它改成别的意思——与
          // 「废止型提案没有改写入口」同一口径(issue #295 的提交校验)。
          proposals: pending
            .filter(
              (proposal) =>
                proposal.change !== "retire" && proposal.targetRuleIds.includes(entry.id),
            )
            .map((proposal) => toIntentTargetProposal(proposal, rules)),
        };
  }
  if (intent.targetKind === "draft") {
    const item = draft.find((row) => row.id === intent.targetId);
    return item === undefined
      ? undefined
      : {
          kind: "draft",
          item: toDraftEntry(item),
          others: draft.filter((row) => row.id !== item.id).map(toDraftEntry),
        };
  }
  return { kind: "none" };
}

/**
 * 草案里的一条 → 交给 agent 的那一份(issue #298)。与生效条目那一份(`toKnowledgeEntry`)
 * 同形:标识、型、作用范围与陈述。`origin` 与 `layer` 不给——改写要的是这一条现在说什么。
 */
function toDraftEntry(item: RuleDraftItem): KnowledgeEntry {
  return { id: item.id, type: item.type, scope: item.scope, statement: item.statement };
}

/** 目标那一份落地要的样子(issue #295、#297、#298)。无目标即缺席,产出按无目标那两档入队。 */
function intentLanding(
  target: RuleIntentInput["target"],
  trace: RuleTraceRecorder,
): IntentLanding | undefined {
  if (target.kind === "proposal") {
    return { kind: "proposal", proposalId: target.proposal.id, trace };
  }
  if (target.kind === "draft") return { kind: "draft", itemId: target.item.id, trace };
  if (target.kind === "rule") {
    return {
      kind: "rule",
      ruleId: target.rule.id,
      mergeable: target.proposals.map((proposal) => proposal.id),
      trace,
    };
  }
  return undefined;
}

/**
 * 一条修订意图的后台执行(CONTEXT.md 人工提议、处置反哺,ADR 0028,issue #294、#296)。
 * 人工提议与处置反哺共用它:意图原文、这个仓库当前生效的知识集与待裁决队列交给规则
 * agent,产出经同一套映射入队;知识集未确认时产出追加进草案。零产出是完成,异常即失败、
 * 写进意图行、不重试。
 *
 * `finding` 有值即这一次是处置反哺(目标为那条 Finding),两条链路只在三处分叉:工作副本
 * 停那条 Finding 报出时的 head(备注说的是那时的代码)而不是默认分支当前 head(意图说的
 * 是这个仓库现在的样子);agent 请求给 `feedback` 段而不是 `intent` 段;附注与轨迹的来源
 * 记处置反哺而不是人工提议。粒度门槛、并入、超长丢弃与模型规则两条链路逐字相同。
 *
 * `auxiliary` 是这个仓库生效辅助模型的解析结果(issue #304)。它给不出可跑的计划时反哺
 * 那一侧的行照样落下,轨迹起完再带着那句原因失败(issue #296);人工提议那一侧提交时就
 * 拦住了,到不了这里。
 */
async function runRevisionIntentInBackground(
  deps: WebhookServerDeps,
  repoId: number,
  ref: RepoRef,
  intent: RuleIntent,
  auxiliary: AuxiliaryModelResolution | undefined,
  finding?: FindingDispositionTarget,
): Promise<void> {
  // 轨迹记的是解析出的那一处:跑不了的那一次也要答得出「本来要用哪个模型」。
  const spec = auxiliary?.spec ?? undefined;
  let failure: string | undefined;
  let worktree: Worktree | undefined;
  const now = (): string => new Date((deps.now ?? Date.now)()).toISOString();
  const origin: RuleProposalOrigin =
    finding === undefined ? "manual-proposal" : "disposition-feedback";
  // 轨迹从任务开始就起,与另三条链路同一条口径:取不回代码、模型用不了都是这一次运行
  // 之内的失败,人来这条轨迹就是要看它究竟卡在哪一步。
  const trace = await startRuleTrace(deps.store, repoId, origin, {
    source: origin,
    intentId: intent.id,
    ...(finding === undefined
      ? { text: intent.text, target: { kind: intent.targetKind } }
      : {
          note: intent.text,
          finding: { id: finding.id, file: finding.file, line: finding.line },
          baselineSha: finding.headSha,
        }),
    model: spec === undefined ? null : modelIdentity(spec),
    thinkingLevel: spec?.thinkingLevel ?? null,
  });
  const traceTaskId = trace.taskId;
  if (traceTaskId !== null) {
    await deps.store.setRuleIntentTrace(intent.id, traceTaskId);
  }
  // 收尾一句取 agent 的最后一段话。它已经在轨迹里,这里只是顺手留住最后那一条——从轨迹
  // 倒查一遍要另开一次库,而这一句是意图行自己的内容。
  let lastMessage = "";
  try {
    const forge = deps.forges.gitea;
    if (forge === undefined) throw new Error("gitea 没有配置 Forge,取不回代码");
    // 选模型与跑得动判定都在 `resolveAuxiliaryModelPlan` 那一处(ADR 0029,issue #304):
    // 这里只认它的结论,两种不成立各带自己那句话,都指向审查策略与仓库配置。
    const plan = auxiliary?.plan ?? undefined;
    if (plan === undefined || plan.runtimeModel === null || plan.credential === null) {
      throw new Error(auxiliary?.reason ?? NO_AUXILIARY_MODEL);
    }
    const [repository, credentials] = await Promise.all([
      forge.getRepository(ref),
      forge.cloneCredentials(ref),
    ]);
    // 缓存 clone 的位置。`target` 这个名字在这个函数里指意图的目标,派生工作副本要的那
    // 一份因此叫 `clone`。
    const clone = {
      cacheDir: deps.cacheDir,
      ref,
      cloneUrl: repository.cloneUrl,
      credentials,
    };
    // 生效的默认分支当前 head:与 commit 选择器读的是同一份缓存 clone、同一条读取路径
    // (issue #350)。反哺停在那条 Finding 报出时的 head——备注说的是那时的代码。
    const head = finding !== undefined
      ? finding.headSha
      : (await defaultBranchHead(
        clone,
        repository,
        ((await deps.store.getRepo(repoId))?.defaultBranch ?? null),
      )).sha;
    worktree = await prepareWorktree({ ...clone, headSha: head, baseSha: head });
    const ruleSet = await deps.store.getRuleSet(repoId);
    const rules = ruleSet?.rules ?? [];
    const pending = (await deps.store
      .getRuleProposals(repoId))
      .filter((entry) => entry.state === "pending");
    const input = {
      version: ruleSet?.version ?? null,
      rules,
      pending: pending.map(toPendingProposal),
      // 目标在解读开跑前就没了的话这一次改不成任何东西:早一步失败,不必先烧一次
      // 模型调用再在落地那一步说同一句话。
      target: intentTarget(
        intent,
        rules,
        pending,
        // 草案那一份只有目标为草案条目时用得上:别的三档读它是一次白跑的查询。
        intent.targetKind === "draft" ? await deps.store.getRuleDraft(repoId) : [],
      ),
    };
    if (input.target === undefined) throw new Error(targetGone(intent.targetKind));
    const agent = deps.ruleAgent ?? createPiRuleAgent();
    const result = await agent({
      worktreePath: worktree.path,
      baselineSha: head,
      runtimeModel: plan.runtimeModel,
      apiKey: plan.credential,
      existingKnowledge: input.rules.map(toKnowledgeEntry),
      pendingProposals: input.pending,
      ...(plan.spec.thinkingLevel === undefined
        ? {}
        : { thinkingLevel: plan.spec.thinkingLevel }),
      ...(finding === undefined
        ? { intent: { text: intent.text, target: input.target } }
        : {
            feedback: {
              note: intent.text,
              finding: {
                file: finding.file,
                line: finding.line,
                title: finding.title,
                description: finding.description,
              },
            },
          }),
      onEvent: (event) => {
        if (event.kind === "assistant_message" && event.text.trim() !== "") {
          lastMessage = event.text.trim();
        }
        recordRuleAgentEvent(trace, event);
      },
    });
    if (result.failure !== undefined) throw new Error(result.failure);
    const usable = usableRuleItems(result.items, trace);
    const at = now();
    // 无目标的意图在知识集未确认时产出追加进草案,已确认(含空集)即排进修订提案队列
    // ——分界与基点探索同一条(CONTEXT.md 人工提议)。**追加而不是覆盖**:一条意图补的是
    // 这份草案里缺的那几条,重新探索才整组取代。
    // 备注原文记意图,依据记 agent 的理由(CONTEXT.md 出处附注)。
    const source: Omit<RuleProposalSourceInput, "evidence"> = {
      origin,
      note: intent.text,
      findingId: finding?.id ?? null,
      traceTaskId: trace.taskId,
    };
    const landing = intentLanding(input.target, trace);
    let produced: { proposalIds: number[]; draftItemIds: number[] };
    // 目标型意图只落地指向目标的那一条(issue #295、#297、#298),与无目标那两档分道:
    // 它不看知识集确不确认——目标本身就说得出这个仓库在哪一边。
    if (landing !== undefined) {
      const landed = await landRuleItems(deps.store, repoId, usable, input.rules, source, landing);
      // 目标为草案条目那一档改的是草案里那一行,产出因此记在草案那一格(issue #298)。
      produced = landing.kind === "draft"
        ? { proposalIds: [], draftItemIds: landed }
        : { proposalIds: landed, draftItemIds: [] };
    } else if (intent.targetKind === "none" && input.version === null) {
      // 草案那条路径只对无目标的意图成立:草案条目的出处恒是人工提议,反哺的产出落进去
      // 就把来源记成了人写的那一档,而它本来带得出处置反哺的附注——反哺始终排队列。
      produced = {
        proposalIds: [],
        draftItemIds: await deps.store.appendRuleDraftItems(
          repoId,
          usable.map((item) => ({
            type: item.type,
            scope: item.scope,
            statement: item.statement,
          })),
          at,
        ),
      };
    } else {
      produced = {
        proposalIds: await landRuleItems(deps.store, repoId, usable, input.rules, source),
        draftItemIds: [],
      };
    }
    await deps.store.finishRuleIntent(
      intent.id,
      { summary: lastMessage === "" ? INTENT_EMPTY_SUMMARY : lastMessage, produced },
      at,
    );
    await trace.record("rule_agent_finished", {
      items: produced.proposalIds.length + produced.draftItemIds.length,
    });
  } catch (error) {
    failure = failureText(error);
    await trace.record("rule_agent_failed", { failure });
  } finally {
    trace.end();
    await worktree?.release();
  }

  try {
    if (failure !== undefined) {
      await deps.store.failRuleIntent(intent.id, failure!, now());
    }
  } catch (error) {
    // 后台任务:未处理的拒绝会带走整个进程。
    console.error(`修订意图状态落库失败:intent ${intent.id}:${failureText(error)}`);
  }

  // 反哺的结算回调由意图结算统一触发(issue #296):它与人工提议本来就是同一次运行。
  if (finding !== undefined && deps.onDispositionFeedbackSettled !== undefined) {
    deps.onDispositionFeedbackSettled(finding.id, failure);
  }
  if (deps.onRevisionIntentSettled !== undefined) {
    deps.onRevisionIntentSettled(intent.id, failure);
  } else if (failure !== undefined) {
    const label = origin === "manual-proposal" ? "人工提议" : "处置反哺";
    console.error(
      `${label}失败:${ref.owner}/${ref.repo} 的意图 ${intent.id}:${failure}`,
    );
  }
}

/**
 * 提交正文里的那个目标(CONTEXT.md 修订意图,issue #295、#297)。缺席与 `none` 都是无目标;
 * 目标为一条待裁决提案的三道校验在这里:提案要在这个仓库的待裁决队列里(404)、不能是
 * 废止型(400,它没有改写入口)、这个目标上不能已经跑着一条意图(409)。目标为一条知识
 * 条目要它此刻还生效(404,不存在与已废止同一句话),同目标互斥那一道两档共用。
 *
 * 目标为一条草案条目要它此刻还在这个仓库的草案里(404 那句就是草案删除端点与这一道校验
 * 共用的 `NO_DRAFT_ITEM`,issue #298):知识集已确认的仓库没有草案,那一档因此自然 404。`finding`
 * 那一档仍 400——它由处置那一侧自己建行,不由人在这里提。回
 * undefined 即这里已经回过响应,调用方直接返回。
 */
async function readIntentTarget(
  res: ServerResponse,
  deps: WebhookServerDeps,
  repoId: number,
  raw: unknown,
): Promise<{ targetKind: RuleIntentTargetKind; targetId: number | null } | undefined> {
  const target = (raw ?? { kind: "none" }) as { kind?: unknown; id?: unknown };
  const kind = target.kind;
  if (kind === "none" || kind === undefined) {
    return { targetKind: "none", targetId: null };
  }
  if (
    (kind !== "proposal" && kind !== "rule" && kind !== "draft") ||
    typeof target.id !== "number"
  ) {
    sendJson(res, 400, {
      error:
        '目标要是 {"kind": "rule" | "proposal" | "draft", "id": …} 形状的 JSON,别的目标类型还没放开',
    });
    return undefined;
  }
  const targetId = target.id;
  if (kind === "proposal") {
    const proposal = (await deps.store.getRuleProposals(repoId)).find((row) => row.id === targetId && row.state === "pending");
    if (proposal === undefined) {
      sendJson(res, 404, { error: NO_PENDING_PROPOSAL });
      return undefined;
    }
    if (proposal.change === "retire") {
      sendJson(res, 400, { error: NO_RETIRE_REWRITE });
      return undefined;
    }
  } else if (kind === "draft") {
    if (
      !(await deps.store.getRuleDraft(repoId)).some((item) => item.id === targetId)
    ) {
      sendJson(res, 404, { error: NO_DRAFT_ITEM });
      return undefined;
    }
  } else if (
    !((await deps.store.getRuleSet(repoId))?.rules ?? []).some((rule) => rule.id === targetId)
  ) {
    // 不存在与已废止是同一句话:两者对提交方是同一件事——这条条目现在改不了。
    sendJson(res, 404, { error: NO_ACTIVE_RULE });
    return undefined;
  }
  if (await deps.store.hasRunningRuleIntent(repoId, kind, targetId)) {
    sendJson(res, 409, { error: INTENT_TARGET_BUSY });
    return undefined;
  }
  return { targetKind: kind, targetId };
}

/**
 * 提交一条修订意图(CONTEXT.md 修订意图,ADR 0028,issue #294、#295、#297、#298)。原文即时
 * 落一行运行中的,解读排到后台——人提交完就走,不在这个请求里等一次 agent 运行。
 *
 * 目标四档:无目标产新增,目标为一条待裁决提案即原地改写它,目标为一条生效知识条目即产
 * 一条指向它的变更(issue #297),目标为一条草案条目即原地改写草案里那一行(issue #298)。
 */
async function handleSubmitRevisionIntent(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  repoId: number,
  submittedBy: string,
): Promise<void> {
  const payload = await readJson<{ text?: unknown; target?: unknown } | null>(req, res);
  if (payload === undefined) return;
  const text = typeof payload?.text === "string" ? payload.text.trim() : "";
  if (text === "") {
    return sendJson(res, 400, { error: 'body 要是 {"text": "…"} 形状的 JSON,意图不能为空' });
  }
  if (text.length > INTENT_TEXT_LIMIT) {
    return sendJson(res, 400, { error: `修订意图不能超过 ${INTENT_TEXT_LIMIT} 字` });
  }
  const repo = await deps.store.getRepo(repoId);
  if (repo === undefined) {
    return sendJson(res, 404, { error: `没有 repo id 为 ${repoId} 的注册仓库` });
  }
  const target = await readIntentTarget(res, deps, repoId, payload?.target);
  if (target === undefined) return;
  // 模型在提交这一刻就要跑得起来(ADR 0029,issue #304):选不出与跑不了的话这条意图
  // 落地即失败,不如当场说清楚去哪里改。判据与另三条链路同一处。
  const auxiliary = await resolveAuxiliaryModelPlan(deps, repoId);
  if (auxiliary === undefined || auxiliary.plan === null) {
    return sendJson(res, 409, { error: auxiliary?.reason ?? NO_AUXILIARY_MODEL });
  }
  const spec = auxiliary.plan.spec;
  const intent = await deps.store.startRuleIntent(repoId, {
    text,
    submittedBy,
    ...target,
    model: modelIdentity(spec),
    ...(spec.thinkingLevel === undefined ? {} : { thinkingLevel: spec.thinkingLevel }),
    startedAt: new Date((deps.now ?? Date.now)()).toISOString(),
  });
  if (intent === undefined) {
    return sendJson(res, 404, { error: `没有 repo id 为 ${repoId} 的注册仓库` });
  }
  void runRevisionIntentInBackground(deps, repoId, repo, intent, auxiliary).catch(
    (error: unknown) => {
      console.error(`人工提议未处理的失败:intent ${intent.id}:${failureText(error)}`);
    },
  );
  return sendJson(res, 202, intent);
}

/**
 * 删掉一条修订意图(ADR 0028)。失败行与完成行删得掉;运行中的删不掉——那一次还在跑,
 * 行删了它结算时就没有落处,而取消一次运行不在这一票的范围里。
 */
async function handleDeleteRevisionIntent(
  res: ServerResponse,
  deps: WebhookServerDeps,
  repoId: number,
  intentId: number,
): Promise<void> {
  const outcome = await deps.store.deleteRuleIntent(repoId, intentId);
  if (outcome === "missing") {
    return sendJson(res, 404, { error: "这条修订意图不在这个仓库里" });
  }
  if (outcome === "running") {
    return sendJson(res, 409, { error: "这条修订意图还在跑,等它结束再删" });
  }
  return sendJson(res, 200, { id: intentId });
}

/** 只有失败态能重试(issue #316):运行中的还在跑,完成的再跑一次就是第二份产出。 */
const INTENT_NOT_RETRYABLE = "只有失败的修订意图能重试:运行中的等它结束,完成的不再重跑";

/**
 * 重试一条失败的修订意图(CONTEXT.md 修订意图,issue #316)。同一行原地再跑一次:原文、目标
 * 与提交人不变,模型按此刻生效的辅助模型重新解析。失败仍不自动重试,由人在失败行上点;
 * 不记重试人与次数。
 *
 * 校验顺序与提交端点同一口径:目标复核(提案、条目、草案三档复用 `readIntentTarget` 的判据
 * 与那几句话;Finding 那一档只要那一行还在、不查互斥,与处置时同一个例外)→ 同目标运行中
 * 409 → 辅助模型跑不了 409。处置反哺那一档由 Finding 标识重新取上下文,与处置端点
 * `getFinding` 同一次查询,工作树因此仍停那条 Finding 报出时的 head。
 */
async function handleRetryRevisionIntent(
  res: ServerResponse,
  deps: WebhookServerDeps,
  repoId: number,
  intentId: number,
): Promise<void> {
  const repo = await deps.store.getRepo(repoId);
  const failed = await deps.store.getRuleIntent(repoId, intentId);
  if (repo === undefined || failed === null) {
    return sendJson(res, 404, { error: "这条修订意图不在这个仓库里" });
  }
  if (failed.state !== "failed") {
    return sendJson(res, 409, { error: INTENT_NOT_RETRYABLE });
  }
  let finding: FindingDispositionTarget | undefined;
  if (failed.targetKind === "finding") {
    finding = await deps.store.getFinding(failed.targetId!);
    if (finding === undefined) return sendJson(res, 404, { error: "没有这条 Finding" });
  } else if (
    (await readIntentTarget(
      res,
      deps,
      repoId,
      failed.targetKind === "none" ? undefined : { kind: failed.targetKind, id: failed.targetId },
    )) === undefined
  ) {
    return;
  }
  const auxiliary = await resolveAuxiliaryModelPlan(deps, repoId);
  if (auxiliary === undefined || auxiliary.plan === null) {
    return sendJson(res, 409, { error: auxiliary?.reason ?? NO_AUXILIARY_MODEL });
  }
  const spec = auxiliary.plan.spec;
  const intent = await deps.store.rerunRuleIntent(repoId, intentId, {
    model: modelIdentity(spec),
    ...(spec.thinkingLevel === undefined ? {} : { thinkingLevel: spec.thinkingLevel }),
    startedAt: new Date((deps.now ?? Date.now)()).toISOString(),
  });
  // 校验与落库之间另一次重试先改动了这一行:以落库那一刻的判据为准。
  if (intent === undefined) {
    return sendJson(res, 409, { error: INTENT_NOT_RETRYABLE });
  }
  const ref: RepoRef =
    finding === undefined ? repo : { owner: finding.owner, repo: finding.repo };
  void runRevisionIntentInBackground(deps, repoId, ref, intent, auxiliary, finding).catch(
    (error: unknown) => {
      console.error(`修订意图重试未处理的失败:intent ${intent.id}:${failureText(error)}`);
    },
  );
  return sendJson(res, 202, intent);
}

/** 三处都给不出辅助模型时那句话(issue #303)。两处配置都指出来,人才知道去哪里设。 */
const NO_AUXILIARY_MODEL =
  "这个仓库还没有可用的辅助模型:审查策略里没有设,生效的模型组合也是空的。" +
  "到审查策略设一处辅助模型或配好模型组合,也可以在仓库配置里给这个仓库单独设一处。";

/** 解析得出、却跑不起来时那句话。前半截是运行侧给的原因,后半截说去哪里换。 */
const auxiliaryModelBlocked = (reason: string): string =>
  `${reason}到审查策略换一处辅助模型,或在仓库配置里给这个仓库单独设一处。`;

/** 一次解析的结论(issue #303、#304)。四条 agent 链路与合并 agent 读的是同一份形状。 */
type AuxiliaryModelResolution = {
  spec: ReviewerSpec | null;
  source: ResolvedAuxiliaryModel["source"] | null;
  /** 跑得起来的那份运行计划。选不出或跑不了即 null,`reason` 说得出是哪一种。 */
  plan: ReviewerRuntimePlan | null;
  reason: string | null;
};

/** 一处辅助模型引用跑得起来的那一份:运行计划、运行模型与解出来的凭据。 */
type AuxiliaryModelRunnability =
  | {
    plan: ReviewerRuntimePlan;
    runtimeModel: NonNullable<ReviewerRuntimePlan["runtimeModel"]>;
    credential: string;
    reason: null;
  }
  | { plan: null; runtimeModel: null; credential: null; reason: string };

/**
 * 一处辅助模型引用此刻跑不跑得起来(CONTEXT.md 辅助模型,ADR 0029,issue #303、#304)。
 *
 * **判据只此一份**:物化走 Review Run 同一套 `materializeReviewerPlans`(读的是当前全部
 * 模型服务而不是 Reviewer 那份快照——辅助模型可以是模型组合之外的一家,只带组合里那几家
 * 就会把它误判成不可用),再用 `supportedThinkingLevels` 判档位。合并 agent 与四条发起
 * 链路同调它:判两遍就会在其中一处漏掉一道。
 */
async function auxiliaryModelRunnability(
  deps: WebhookServerDeps,
  spec: ReviewerSpec,
): Promise<AuxiliaryModelRunnability> {
  const [plan] = await materializeReviewerPlans(
    deps,
    await deps.store.listModelServices(),
    [spec],
  );
  const identity = modelIdentity(spec);
  const blocked = (reason: string): AuxiliaryModelRunnability => ({
    plan: null,
    runtimeModel: null,
    credential: null,
    reason: auxiliaryModelBlocked(reason),
  });
  if (
    plan === undefined ||
    plan.failure !== null ||
    plan.runtimeModel === null ||
    plan.credential === null
  ) {
    return blocked(plan?.failure ?? `辅助模型 ${identity} 不可用。`);
  }
  // 档位与模型组合那侧同一个判据(CONTEXT.md 思考档位):这个模型不支持的那一档,Pi 会
  // clamp 成相邻可用档,跑的就不是人设的那一档。
  const levels = supportedThinkingLevels(plan.runtimeModel);
  const picked = spec.thinkingLevel ?? "off";
  if (!levels.includes(picked)) {
    return blocked(`${identity} 不支持思考档位 ${picked},它支持的是 ${levels.join(" / ")}。`);
  }
  return {
    plan,
    runtimeModel: plan.runtimeModel,
    credential: plan.credential,
    reason: null,
  };
}

/**
 * 这个仓库生效的辅助模型此刻跑不跑得起来(CONTEXT.md 辅助模型,ADR 0029,issue #303)。
 *
 * 解析那一步只此一处(`store.resolveAuxiliaryModel`);跑不跑得起来问的是
 * `auxiliaryModelRunnability` 那一份判据——面板只读投影、四条发起链路与合并 agent 读的
 * 因此是同一份结论,面板说得动的那一次发起就一定收得下。
 *
 * 仓库不在注册表里回 undefined;选不出与跑不了各带一句 `reason`,`plan` 为 null。
 */
async function resolveAuxiliaryModelPlan(
  deps: WebhookServerDeps,
  repoId: number,
): Promise<AuxiliaryModelResolution | undefined> {
  const resolved = await deps.store.getRepo(repoId) === undefined ? undefined : await deps.store.resolveAuxiliaryModel(repoId);
  if (resolved === undefined) return undefined;
  if (resolved === null) {
    return { spec: null, source: null, plan: null, reason: NO_AUXILIARY_MODEL };
  }
  const runnable = await auxiliaryModelRunnability(deps, resolved.spec);
  return {
    spec: resolved.spec,
    source: resolved.source,
    plan: runnable.plan,
    reason: runnable.reason,
  };
}

/**
 * 生效辅助模型的只读投影(issue #303)。知识集弹窗拿它显示「将使用哪一处、来源是哪一档」,
 * 跑不了时据它禁用发起按钮并说明去哪里改。**登录加仓库分配即可读**(与知识集读侧同一格,
 * ADR 0019):看得到这个仓库的知识任务的人就该看得到它将用哪个模型。
 */
async function handleAuxiliaryModel(
  res: ServerResponse,
  deps: WebhookServerDeps,
  repoId: number,
): Promise<void> {
  const resolved = await resolveAuxiliaryModelPlan(deps, repoId);
  if (resolved === undefined) {
    return sendJson(res, 404, { error: `没有 repo id 为 ${repoId} 的注册仓库` });
  }
  return sendJson(res, 200, {
    identity: resolved.spec === null ? null : modelIdentity(resolved.spec),
    thinkingLevel: resolved.spec?.thinkingLevel ?? null,
    source: resolved.source,
    available: resolved.reason === null,
    unavailableReason: resolved.reason,
  });
}

/**
 * 发起体不再带模型(issue #303):带了 provider / model / thinkingLevel 任一项即 400。
 * **拦下而不是忽略**——静默吃掉的话,发起的人以为自己选了模型,跑的却是别的那一处。
 * 回 true 即这里已经回过响应,调用方直接返回。
 */
function rejectRuleTaskModelFields(
  res: ServerResponse,
  payload: Record<string, unknown>,
): boolean {
  const carried = ["provider", "model", "thinkingLevel"].filter((field) =>
    Object.hasOwn(payload, field),
  );
  if (carried.length === 0) return false;
  sendJson(res, 400, {
    error:
      `发起时不再选模型,body 里不收 ${carried.join(" / ")};` +
      "用的是这个仓库生效的辅助模型,到审查策略或仓库配置里改它。",
  });
  return true;
}

/**
 * 基点探索与知识整理两条发起链路共用的前置校验(issue #284、#303):仓库在不在注册表,
 * 以及这个仓库生效的辅助模型此刻跑不跑得起来。两侧逐字相同,判据只此一处——抄第二遍就会
 * 在其中一处漏掉一道。回 undefined 即这里已经回过响应,调用方直接返回。
 */
async function prepareRuleTaskLaunch(
  res: ServerResponse,
  deps: WebhookServerDeps,
  repoId: number,
): Promise<{ repo: RepoRef; spec: ReviewerSpec; plan: ReviewerRuntimePlan } | undefined> {
  const repo = await deps.store.getRepo(repoId);
  if (repo === undefined) {
    sendJson(res, 404, { error: `没有 repo id 为 ${repoId} 的注册仓库` });
    return undefined;
  }
  const resolved = await resolveAuxiliaryModelPlan(deps, repoId);
  if (resolved === undefined || resolved.plan === null) {
    // 选不出与跑不了同一档回执:两种都是「这一次发起必然失败」,那句话说得出去哪里改。
    sendJson(res, 409, { error: resolved?.reason ?? NO_AUXILIARY_MODEL });
    return undefined;
  }
  return { repo, spec: resolved.plan.spec, plan: resolved.plan };
}

/**
 * 互斥的那句 409 回执(issue #284):基点探索与知识整理同仓库同时只跑一个,这句话说得出
 * 在跑的是哪一个——人下一步是等它还是去看它的轨迹,取决于跑的是哪一条链路。两条发起
 * 链路共用它,回执形状因此对称。
 */
async function runningRuleTaskError(deps: WebhookServerDeps, repoId: number): Promise<string> {
  const running = (await deps.store.getRuleConsolidation(repoId))?.state === "running" ? "知识整理" : "基点探索";
  return `这个仓库已经有一次${running}在跑,等它结束再发起`;
}

/**
 * 发起一次基点探索(issue #205)。基点 commit 与所用模型都由人给定;模型的可用性判据
 * 与开一轮 Review Run 完全相同——同一套运行计划物化,跑不起来的模型在这里就拦下。
 *
 * 知识集非空的仓库同样发起得了(issue #207):**当前知识集为空是草案与提案的分界**,
 * 非空时这一次的产出排进修订提案队列等人逐条裁决,不覆盖草案。分界判在探索结束那一刻,
 * 发起这里因此不看知识集。
 */
async function handleStartRuleExploration(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  repoId: number,
): Promise<void> {
  const payload = await readJson<Record<string, unknown> | null>(req, res);
  if (payload === undefined) return;
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return sendJson(res, 400, { error: 'body 要是 {"baseline"} 形状的 JSON' });
  }
  const baseline = payload["baseline"];
  if (typeof baseline !== "string" || !COMMIT_SHA.test(baseline)) {
    return sendJson(res, 400, { error: "基点要是 7 到 40 位的 commit sha" });
  }
  if (rejectRuleTaskModelFields(res, payload)) return;
  const launch = await prepareRuleTaskLaunch(res, deps, repoId);
  if (launch === undefined) return;
  const { repo, spec, plan } = launch;

  const started = await deps.store.startRuleExploration(repoId, {
    baselineSha: baseline,
    model: modelIdentity(spec),
    ...(spec.thinkingLevel === undefined ? {} : { thinkingLevel: spec.thinkingLevel }),
    startedAt: new Date((deps.now ?? Date.now)()).toISOString(),
  });
  if (!started) {
    return sendJson(res, 409, { error: await runningRuleTaskError(deps, repoId) });
  }

  const exploration = await deps.store.getRuleExploration(repoId);
  // 先回 202 再开跑:探索要跑上几分钟,人等的是「已经在跑了」这个回执。
  sendJson(res, 202, { exploration });
  void runRuleExplorationInBackground(deps, repoId, repo, baseline, plan);
}

/**
 * 发起一次知识整理(CONTEXT.md 知识整理,issue #284)。人手动发起,请求体是空对象——整理
 * 读的是队列与现集,没有基点可选,模型也不再由人选(issue #303):用的是这个仓库生效的
 * 辅助模型,解析与可用性判据与基点探索逐字相同。
 *
 * 与基点探索共用「同仓库同时只跑一个」:另一条在跑时 409,那句话说得出在跑的是哪一个。
 */
async function handleStartRuleConsolidation(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  repoId: number,
): Promise<void> {
  const payload = await readJson<Record<string, unknown> | null>(req, res);
  if (payload === undefined) return;
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return sendJson(res, 400, { error: "body 要是一个空的 JSON 对象" });
  }
  if (rejectRuleTaskModelFields(res, payload)) return;
  const launch = await prepareRuleTaskLaunch(res, deps, repoId);
  if (launch === undefined) return;
  const { spec, plan } = launch;

  const started = await deps.store.startRuleConsolidation(repoId, {
    model: modelIdentity(spec),
    ...(spec.thinkingLevel === undefined ? {} : { thinkingLevel: spec.thinkingLevel }),
    startedAt: new Date((deps.now ?? Date.now)()).toISOString(),
  });
  if (!started) {
    return sendJson(res, 409, { error: await runningRuleTaskError(deps, repoId) });
  }

  const consolidation = await deps.store.getRuleConsolidation(repoId);
  // 先回 202 再开跑,与基点探索同一条口径:人等的是「已经在跑了」这个回执。
  sendJson(res, 202, { consolidation });
  void runRuleConsolidationInBackground(deps, repoId, plan);
}

/** 删草案里的一条。草案未确认,删就是删掉——没有历史版本的快照要为它保留。 */
async function handleDeleteDraftItem(
  res: ServerResponse,
  deps: WebhookServerDeps,
  repoId: number,
  itemId: number,
): Promise<void> {
  const deleted = await deps.store.deleteRuleDraftItem(repoId, itemId);
  if (!deleted) return sendJson(res, 404, { error: NO_DRAFT_ITEM });
  return sendJson(res, 200, { id: itemId });
}

const NO_PENDING_PROPOSAL = "这条提案不在这个仓库的待裁决队列里";

/** 批量裁决时那一组里有条目落不下去的说法。整组不做,一条都不改。 */
const NOT_ALL_PENDING = "不在这个仓库的待裁决队列里";

/**
 * 采纳一条修订提案(CONTEXT.md 裁决):按变更类型落库并生成新的知识集版本。**正文一律
 * 不读**(issue #299,ADR 0028):采纳的就是队列里那一份,人要改内容先写一条修订意图让
 * agent 改写这条提案,改完再采纳——采纳的与被裁决的因此始终是同一份。
 */
async function handleAcceptRuleProposal(
  res: ServerResponse,
  deps: WebhookServerDeps,
  repoId: number,
  proposalId: number,
): Promise<void> {
  const version = await deps.store.acceptRuleProposal(repoId, proposalId);
  if (version === undefined) {
    return sendJson(res, 404, {
      error: `${NO_PENDING_PROPOSAL},或它要改的知识条目已经不再生效、要改的型别对不上`,
    });
  }
  return sendJson(res, 200, { version });
}

/**
 * 一次批量裁决要裁哪几条(issue #223)。body 是 `{"ids": [1, 2, 3]}`,正整数、非空、
 * 不重复;认不出形状即已经回过 400,返回 `undefined`。
 *
 * 重复的标识当场拒:同一条采纳两次会在同一版里把它落两遍,而人真正想说的是「这几条」。
 */
async function readProposalIds(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<number[] | undefined> {
  const payload = await readJson<{ ids?: unknown } | null>(req, res);
  if (payload === undefined) return undefined;
  const ids = payload?.ids;
  if (!isPositiveIdGroup(ids)) {
    sendJson(res, 400, { error: 'body 要是 {"ids": [提案标识, …]} 形状的 JSON,至少一条,不能重复' });
    return undefined;
  }
  return ids;
}

/** 「一组正整数标识,至少一条、不能重复」的共同判据:批量裁决与批量确认同一条口径。 */
function isPositiveIdGroup(ids: unknown): ids is number[] {
  return (
    Array.isArray(ids) &&
    ids.length > 0 &&
    ids.every((id) => Number.isInteger(id) && (id as number) > 0) &&
    new Set(ids as number[]).size === ids.length
  );
}

/**
 * 批量采纳或批量驳回一组修订提案(issue #223)。**采纳一次只推进一个知识集版本**:
 * 逐条各推一版会让一次裁决在版本轴上散成上百格,之后回看「那一次采纳的是哪一组」再也
 * 拼不回来。全成或全不成——其中一条已经被裁决过、或它要改的条目已经不生效,整次 404,
 * 面板重读队列即可看到当前状态。
 */
async function handleDecideRuleProposals(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  repoId: number,
  accept: boolean,
): Promise<void> {
  const ids = await readProposalIds(req, res);
  if (ids === undefined) return;
  if (!accept) {
    const rejected = await deps.store.rejectRuleProposals(repoId, ids);
    if (!rejected) return sendJson(res, 404, { error: `这一组里有提案${NOT_ALL_PENDING}` });
    return sendJson(res, 200, { ids });
  }
  const version = await deps.store.acceptRuleProposals(repoId, ids);
  if (version === undefined) {
    return sendJson(res, 404, {
      error: `这一组里有提案${NOT_ALL_PENDING},或它要改的知识条目已经不再生效、要改的型别对不上`,
    });
  }
  return sendJson(res, 200, { version });
}

/** 驳回一条修订提案:只改状态,知识集一版都不推进。 */
async function handleRejectRuleProposal(
  res: ServerResponse,
  deps: WebhookServerDeps,
  repoId: number,
  proposalId: number,
): Promise<void> {
  const rejected = await deps.store.rejectRuleProposal(repoId, proposalId);
  if (!rejected) return sendJson(res, 404, { error: NO_PENDING_PROPOSAL });
  return sendJson(res, 200, { id: proposalId });
}

/**
 * 知识确认(CONTEXT.md):草案整组生效,生成这个仓库的下一个知识集版本。知识集还没确认
 * 的仓库确认空草案照样成立(issue #200):那一版是一个空集,门禁随之放行。
 */
async function handleConfirmRuleDraft(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  repoId: number,
): Promise<void> {
  // body 里给 `itemIds` 即只确认勾选的那几条,其余随草案一并丢弃(issue #223 的批量确认:
  // 在确认页取消勾选,与逐条删掉再整组确认是同一件事)。不给即整组确认,与升级前一致。
  const payload = await readJson<{ itemIds?: unknown } | null>(req, res);
  if (payload === undefined) return;
  const itemIds = payload?.itemIds;
  if (itemIds !== undefined) {
    // 空数组当场拒(`isPositiveIdGroup`,与批量裁决同一条口径):`{"itemIds": []}` 落下去
    // 会确认出一个空版本并把整份草案删掉,而人真正想说的「确认空知识集」是不给这一项。
    if (!isPositiveIdGroup(itemIds)) {
      return sendJson(res, 400, {
        error: 'itemIds 要是一组正整数的知识条目标识,至少一条、不能重复;整组确认时不给这一项',
      });
    }
  }
  const version = itemIds === undefined
    ? await deps.store.confirmRuleDraft(repoId)
    : await deps.store.confirmRuleDraft(repoId, itemIds as number[]);
  if (version === undefined) {
    return sendJson(res, 409, {
      error: "这个仓库的知识集已经确认而这一次确认的是空的一组,或勾选里有知识条目已经不在草案里",
    });
  }
  return sendJson(res, 200, { version });
}

/**
 * 重新准备工作副本(issue #184)。第一次没备成、或缓存目录被清掉之后,人在仓库页点它;
 * 权限与注册、移除同一格(`repo:write`)。
 */
async function handlePrepareWorktree(
  res: ServerResponse,
  deps: WebhookServerDeps,
  repoId: number,
): Promise<void> {
  const record = await deps.store.getRepo(repoId);
  if (record === undefined) {
    return sendJson(res, 404, { error: `没有 repo id 为 ${repoId} 的注册仓库` });
  }
  const started = await startWorktreePreparation(deps, repoId, {
    owner: record.owner,
    repo: record.repo,
  });
  if (!started) return sendJson(res, 409, { error: "工作副本正在准备中,等它跑完再试" });
  return sendJson(res, 202, { state: "preparing" });
}

async function handleRegister(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  hookManager: GiteaHookManager | undefined,
  caller: PanelCaller,
): Promise<void> {
  if (!(await setupStatus(deps)).reviewConfigurationReady) {
    return sendJson(res, 409, {
      error: "审查配置尚未就绪，请先到审查策略保存至少一个当前可用模型",
      action: "/settings",
    });
  }
  if (hookManager === undefined) {
    return sendJson(res, 500, { error: "没有配置 Gitea,无法注册仓库" });
  }
  const payload = await readJson<{
    owner?: unknown;
    repo?: unknown;
    reviewers?: unknown;
  } | null>(req, res);
  if (payload === undefined) return;
  if (
    payload === null ||
    typeof payload.owner !== "string" ||
    payload.owner === "" ||
    typeof payload.repo !== "string" ||
    payload.repo === ""
  ) {
    return sendJson(res, 400, {
      error: 'body 要是 {"owner": "...", "repo": "..."} 形状的 JSON',
    });
  }
  const ref = { owner: payload.owner, repo: payload.repo };

  // 模型覆盖跟随注册一起写入，省略即跟随全局；非空覆盖在任何 Gitea 副作用前重查。
  let reviewersJson: string | undefined;
  if (payload.reviewers !== undefined) {
    const context = `${ref.owner}/${ref.repo} 的模型覆盖`;
    const parsed = parseReviewerSpecs(payload.reviewers, context);
    if (!parsed.ok) return sendJson(res, 400, { error: parsed.error });
    if (!await ensureModelCombinationAvailable(res, deps, parsed.reviewers, context)) return;
    reviewersJson = parsed.reviewersJson;
  }

  // 权限不足要明确拒绝并说明缺什么:不产生「注册成功却永远收不到投递」的哑仓库。
  const check = await hookManager.checkAdmin(ref);
  if (!check.admin) {
    return sendJson(res, 403, { error: check.reason });
  }
  const repoId = check.repoId;

  if (await deps.store.getRepo(repoId) !== undefined) {
    return sendJson(res, 409, { error: `${ref.owner}/${ref.repo} 已注册(repo id ${repoId})` });
  }

  // 新代次取 Gitea 上可见的最大代次 +1(ADR 0007):上一次安装残留的本服务 hook 不与
  // 它撞 URL,残留 hook 的投递按已废弃代次 401 显形,不会静默吞掉新 hook 的创建。
  // 库那一侧此刻必为空——上面刚确认过未注册,而注册表行与 Key 在同一个事务里生灭。
  const hooks = await hookManager.listHooks(ref);
  const seenGenerations = hooks
    .map((hook) => generationFromHookUrl(hook.url, deps.baseUrl))
    .filter((generation): generation is number => generation !== undefined);
  const generation = Math.max(0, ...seenGenerations) + 1;
  const key = randomBytes(32).toString("hex");

  // 先落库再建 hook:hook 一旦在,投递就会来,库里必须已经有 Key 能验它。建 hook
  // 失败时回滚刚落的注册,不留「已注册却无 hook」的哑仓库。
  const registered = await deps.store.registerRepo({
    repoId,
    owner: ref.owner,
    repo: ref.repo,
    generation,
    key,
    ...(reviewersJson === undefined ? {} : { reviewersJson }),
    // 注册者立刻看得到自己接进来的仓库。系统管理员不受分配限制,不留这一行。
    ...(caller.isSystemAdmin ? {} : { assignTo: caller.username }),
  });
  if (!registered) {
    return sendJson(res, 409, { error: "模型服务状态已经变化，请重新选择仓库模型覆盖" });
  }
  try {
    await hookManager.ensureHook(ref, { url: hookUrl(deps.baseUrl, generation), key });
  } catch (error) {
    await deps.store.removeRepo(repoId);
    return sendJson(res, 502, {
      error: `Gitea 建 hook 失败:${error instanceof Error ? error.message : String(error)}`,
    });
  }
  // 注册到此为止就成了,工作副本在后台备(issue #184):clone 与它的失败都不该让人在
  // 接入仓库这一步等着。状态落库,仓库页显示准备中 / 就绪 / 失败并给得出重试入口。
  // 等的只是「准备中」那一格落库(迁移前它是同步写,在 201 之前就已经写好了),clone
  // 本身仍在后台:`startWorktreePreparation` 不等那个 promise(issue #446)。
  await startWorktreePreparation(deps, repoId, ref);
  return sendJson(res, 201, { repoId, owner: ref.owner, repo: ref.repo, generation });
}

async function handleRemove(
  res: ServerResponse,
  deps: WebhookServerDeps,
  hookManager: GiteaHookManager | undefined,
  repoId: number,
): Promise<void> {
  if (hookManager === undefined) {
    return sendJson(res, 500, { error: "没有配置 Gitea,无法移除仓库" });
  }
  const record = await deps.store.getRepo(repoId);
  if (record === undefined) {
    return sendJson(res, 404, { error: `没有 repo id 为 ${repoId} 的注册仓库` });
  }

  // hook 操作按仓库的「现名」寻址:注册表里的名字是注册时的,仓库改名或转移后按旧名
  // 找会把「改名」误判成「已删」,移除放行后真 hook 留在新名字下永远投 401——恰是
  // 设计要消除的「有 hook 无记录」。id 在 Gitea 上已不存在才说明仓库真没了,hook
  // 随仓库一起没了,直接摘表。
  const ref = (await hookManager.resolveRepo(repoId)) ?? {
    owner: record.owner,
    repo: record.repo,
  };

  // 先删 hook,删不掉(404 除外)不放行移除:放行会留下一条永远拿 401 又不在任何
  // 视图里的孤儿 hook。「Gitea 上有 hook 而库里无记录」这个中间态被设计消除。
  const ours = (await hookManager.listHooks(ref)).filter(
    (hook) => generationFromHookUrl(hook.url, deps.baseUrl) !== undefined,
  );
  try {
    for (const hook of ours) {
      await hookManager.deleteHook(ref, hook.id);
    }
  } catch (error) {
    return sendJson(res, 502, {
      error: `Gitea 删 hook 失败,移除不放行:${error instanceof Error ? error.message : String(error)}`,
    });
  }

  // 评审记录一行不动:模型选型的历史不因仓库下线而断(移除后的投递按未注册 401)。
  await deps.store.removeRepo(repoId);

  // 工作副本随注册一起走(issue #184)。仓库改过名时两个名字下各可能有一份,现名与
  // 注册时的名字各删一次;已经不在的那一份删起来是空操作。目录上还有准备在跑时
  // `removeWorktree` 自己会等它跑完。
  for (const target of [ref, { owner: record.owner, repo: record.repo }]) {
    await removeWorktree(deps.cacheDir, target);
  }
  return send(res, 204);
}

/**
 * 整块改写这个仓库的配置(issue #302、#303、#350):模型覆盖、辅助模型覆盖、最低报告等级、
 * 默认分支与自动评审分支一次写完,带整块版本号。五项都必须给、都是全量替换,前三项 null 即
 * 清除并跟随全局、默认分支 null 即跟随 Gitea 那一条、自动评审分支 null 即所有分支;清除永远可做,非空组合与辅助模型在落库前按当前
 * 模型服务投影重新校验,组合还在落库那一笔事务里再判一次——不能只信浏览器里的候选状态。
 * 默认分支换了才对照这个仓库此刻的分支列表核一次,不在就整次不写。
 *
 * 期望版本对不上即 409 并带上库里此刻的整份配置:面板据它换基线,人的草稿留在表单里。
 */
async function handleSetRepoSettings(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookServerDeps,
  repoId: number,
): Promise<void> {
  const record = await deps.store.getRepo(repoId);
  if (record === undefined) {
    return sendJson(res, 404, { error: `没有 repo id 为 ${repoId} 的注册仓库` });
  }
  const decoded = await readJson(req, res);
  if (decoded === undefined) return;
  if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) {
    return sendJson(res, 400, { error: "body 要是 JSON 对象" });
  }
  const payload = decoded as Record<string, unknown>;
  if (
    !Object.hasOwn(payload, "reviewers") ||
    !Object.hasOwn(payload, "auxiliaryModel") ||
    !Object.hasOwn(payload, MIN_REPORT_SEVERITY_FIELD) ||
    !Object.hasOwn(payload, DEFAULT_BRANCH_FIELD) ||
    !Object.hasOwn(payload, AUTO_REVIEW_BRANCHES_FIELD)
  ) {
    return sendJson(res, 400, {
      error:
        `body 要带 reviewers、auxiliaryModel、${MIN_REPORT_SEVERITY_FIELD}、` +
        `${DEFAULT_BRANCH_FIELD} 与 ${AUTO_REVIEW_BRANCHES_FIELD} 五项,各是全量替换,null 即用默认`,
    });
  }
  if (
    typeof payload.expectedVersion !== "number" ||
    !Number.isInteger(payload.expectedVersion) ||
    payload.expectedVersion < 0
  ) {
    return sendJson(res, 400, { error: "expectedVersion 要是非负整数" });
  }
  // 版本先核,再问模型可用性:表单已经过期时该回的是「这一页刚被改过」并带上当前值,
  // 先报失效模型会让人对着一份过期的表单去改模型。
  if (record.settingsVersion !== payload.expectedVersion) {
    return repoSettingsConflict(res, record);
  }

  let reviewersJson: string | null = null;
  if (payload.reviewers !== null) {
    const context = `${record.owner}/${record.repo} 的模型覆盖`;
    const parsed = parseReviewerSpecs(payload.reviewers, context);
    if (!parsed.ok) return sendJson(res, 400, { error: parsed.error });
    // 换了才判可用性(判据与 `putRepoSettings` 同一条):覆盖里早就有失效模型时,只改
    // 等级或辅助模型的那一次不被它连坐。
    if (
      parsed.reviewersJson !== record.reviewersJson &&
      !await ensureModelCombinationAvailable(res, deps, parsed.reviewers, context)
    ) return;
    reviewersJson = parsed.reviewersJson;
  }

  // 辅助模型覆盖(issue #303)与模型覆盖同形:null 即跟随全局,给了就与组合同一套判据,
  // 也同样只在换了的时候判。
  const auxiliaryContext = `${record.owner}/${record.repo} 的辅助模型`;
  const auxiliary = parseAuxiliaryModel(payload["auxiliaryModel"], auxiliaryContext);
  if (!auxiliary.ok) return sendJson(res, 400, { error: auxiliary.error });
  if (
    auxiliary.json !== record.auxiliaryModelJson &&
    auxiliary.spec !== null &&
    !await ensureModelCombinationAvailable(res, deps, [auxiliary.spec], auxiliaryContext)
  ) return;

  const severity = payload[MIN_REPORT_SEVERITY_FIELD];
  if (severity !== null && !MIN_REPORT_SEVERITIES.includes(severity as Severity)) {
    return sendJson(res, 400, {
      error: `${MIN_REPORT_SEVERITY_FIELD} 要是 ${MIN_REPORT_SEVERITIES.join(" / ")} 之一,或 null(跟随全局)`,
    });
  }

  // 默认分支(CONTEXT.md 默认分支,issue #350):null 即跟随 Gitea 那一条,给了就必须是
  // 这个仓库此刻真有的一条分支——远端没有的分支存进去,下一场产品梳理与下一次人工提议就
  // 读不到代码。**换了才核**:分支被删之后只改模型的那一次不被它连坐,那条分支在被用到
  // 时自己报错(`defaultBranchHead`)。
  const branchField = payload[DEFAULT_BRANCH_FIELD];
  if (branchField !== null && (typeof branchField !== "string" || branchField.trim() === "")) {
    return sendJson(res, 400, {
      error: `${DEFAULT_BRANCH_FIELD} 要是一条分支名,或 null(跟随 Gitea 的默认分支)`,
    });
  }
  const defaultBranch = branchField === null ? null : (branchField as string).trim();
  if (defaultBranch !== null && defaultBranch !== record.defaultBranch) {
    const forge = deps.forges.gitea;
    if (forge === undefined) {
      return sendJson(res, 503, {
        error: "gitea 没有配置 Forge,核不了这个仓库的分支列表",
      });
    }
    const ref = { owner: record.owner, repo: record.repo };
    let names: string[];
    try {
      const target = await repoGitTarget(forge, ref);
      names = await listBranches({ cacheDir: deps.cacheDir, ...target });
    } catch (error) {
      return sendJson(res, 502, { error: `取不回仓库的分支:${failureText(error)}` });
    }
    if (!names.includes(defaultBranch)) {
      return sendJson(res, 400, {
        error: `${record.owner}/${record.repo} 没有分支 ${defaultBranch},核对后再保存`,
      });
    }
  }

  const autoReviewBranches = parseAutoReviewBranches(payload[AUTO_REVIEW_BRANCHES_FIELD]);
  if (autoReviewBranches === undefined) {
    return sendJson(res, 400, {
      error:
        `${AUTO_REVIEW_BRANCHES_FIELD} 要是 1 到 ${AUTO_REVIEW_BRANCH_COUNT} 条分支名或通配写法` +
        "(如 release/*,不含空白),或 null(所有分支)",
    });
  }

  const saved = await deps.store.putRepoSettings(repoId, payload.expectedVersion as number, {
    reviewersJson,
    auxiliaryModelJson: auxiliary.json,
    minReportSeverity: severity as Severity | null,
    defaultBranch,
    autoReviewBranches,
  });
  if (saved.ok) return sendJson(res, 200, { settingsVersion: saved.version });
  if (saved.reason === "missing") {
    return sendJson(res, 404, { error: `没有 repo id 为 ${repoId} 的注册仓库` });
  }
  if (saved.reason === "unavailable") {
    return sendJson(res, 409, { error: "模型服务状态已经变化，请重新选择仓库模型覆盖" });
  }
  // 读到这里那一行必然还在:`missing` 那一档上面已经回过 404。并发改写抢在中间的那一次
  // 走这里,回的是库里此刻的值。
  return repoSettingsConflict(res, (await deps.store.getRepo(repoId))!);
}

/**
 * 自动评审分支(ADR 0038)的读法:null 即所有分支,形状不对回 undefined。不核对分支此刻在不
 * 在:清单里可以有通配写法,也可以先写上还没建的发布分支。
 */
function parseAutoReviewBranches(raw: unknown): string[] | null | undefined {
  if (raw === null) return null;
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string")) return undefined;
  const branches = [...new Set(raw.map((item) => item.trim()))];
  const valid =
    branches.length > 0 &&
    branches.length <= AUTO_REVIEW_BRANCH_COUNT &&
    branches.every((branch) => /^\S+$/.test(branch) && branch.length <= AUTO_REVIEW_BRANCH_CHARS);
  return valid ? branches : undefined;
}

/** 版本对不上时回的那一份:库里此刻的五项配置与整块版本号,面板据它换基线而不丢草稿。 */
function repoSettingsConflict(
  res: ServerResponse,
  current: {
    reviewersJson: string | null;
    auxiliaryModelJson: string | null;
    minReportSeverity: Severity | null;
    defaultBranch: string | null;
    autoReviewBranches: string[] | null;
    settingsVersion: number;
  },
): void {
  return sendJson(res, 409, {
    error: "这个仓库的配置已经被其他人修改，请核对后再保存",
    current: {
      reviewers: current.reviewersJson === null ? null : safeParse(current.reviewersJson),
      auxiliaryModel:
        current.auxiliaryModelJson === null ? null : safeParse(current.auxiliaryModelJson),
      minReportSeverity: current.minReportSeverity,
      defaultBranch: current.defaultBranch,
      autoReviewBranches: current.autoReviewBranches,
      settingsVersion: current.settingsVersion,
    },
  });
}

/**
 * 把仓库收敛到「只有目标代次」:先确保目标 hook 在,再删其余全部本服务 hook(含库
 * 回滚场景残留的更高代次),最后摘掉其他代次的 Key。顺序即 ADR 0007 的先建后删,
 * 收敛途中新旧两把 Key 并存,重复投递由 `claimHead` 挡下,投递不中断。
 */
async function convergeToGeneration(
  deps: WebhookServerDeps,
  hookManager: GiteaHookManager,
  ref: { owner: string; repo: string },
  repoId: number,
  target: RepoKey,
): Promise<void> {
  await hookManager.ensureHook(ref, {
    url: hookUrl(deps.baseUrl, target.generation),
    key: target.key,
  });
  // 只清「低于目标代次」的,不动更高的:单线程下不存在更高代次(target 就是两侧
  // 最大 +1),更高代次只可能来自并发的另一次轮转——动它会把并发交错推向「库里
  // 零 key、投递全 401、再点轮转在空列表上炸掉」的死局;留它则至多多一条 hook,
  // 核对能报出,下一次轮转清掉。
  for (const hook of await hookManager.listHooks(ref)) {
    const generation = generationFromHookUrl(hook.url, deps.baseUrl);
    if (generation !== undefined && generation < target.generation) {
      await hookManager.deleteHook(ref, hook.id);
    }
  }
  for (const key of await deps.store.listRepoKeys(repoId)) {
    if (key.generation < target.generation) {
      await deps.store.removeRepoKey(repoId, key.generation);
    }
  }
}

/**
 * 轮转(ADR 0007):可重入的单调推进,不落轮转状态。每一步之后中断,再点一次都从
 * 「库里的 key 列表 + Gitea 上的代次」推断断点继续。
 */
async function handleRotate(
  res: ServerResponse,
  deps: WebhookServerDeps,
  hookManager: GiteaHookManager | undefined,
  repoId: number,
): Promise<void> {
  if (hookManager === undefined) {
    return sendJson(res, 500, { error: "没有配置 Gitea,无法轮转" });
  }
  const record = await deps.store.getRepo(repoId);
  if (record === undefined) {
    return sendJson(res, 404, { error: `没有 repo id 为 ${repoId} 的注册仓库` });
  }

  try {
    // 仓库在 Gitea 上已不存在时轮转永远续不完(建 hook 必 404),直接指向出路,
    // 不让「再点一次」变成原地循环。
    const resolved = await hookManager.resolveRepo(repoId);
    if (resolved === undefined) {
      return sendJson(res, 409, {
        error: "仓库在 Gitea 上已不存在,轮转无从进行。移除仓库即可,评审记录会保留。",
      });
    }
    const ref = resolved;

    // 上一轮未收尾先推到底:两把 Key 时收敛到较新的那把,代次不堆积。
    let keys = await deps.store.listRepoKeys(repoId);
    if (keys.length > 1) {
      await convergeToGeneration(deps, hookManager, ref, repoId, keys[keys.length - 1]!);
      keys = await deps.store.listRepoKeys(repoId);
    }
    // 注册表行与第一把 Key 同事务生灭,注册过的仓库至少有一把。
    const current = keys[keys.length - 1]!;

    // 新代次取库与 Gitea 两侧最大代次 +1:库回滚到旧备份时 Gitea 侧更高,取上界让
    // 一次轮转自愈,不必人工介入。
    const giteaGenerations = (await hookManager.listHooks(ref))
      .map((hook) => generationFromHookUrl(hook.url, deps.baseUrl))
      .filter((generation): generation is number => generation !== undefined);
    const next = Math.max(current.generation, ...giteaGenerations) + 1;
    const key = randomBytes(32).toString("hex");
    await deps.store.addRepoKey(repoId, next, key);
    await convergeToGeneration(deps, hookManager, ref, repoId, { generation: next, key });
    return sendJson(res, 200, { repoId, generation: next });
  } catch (error) {
    return sendJson(res, 502, {
      error: `轮转没有完成,再点一次会从断点继续:${
        error instanceof Error ? error.message : String(error)
      }`,
    });
  }
}

/**
 * 核对(ADR 0007):拉一次 Gitea 的 hook 列表与库比对,只展示差异与下一步动作,
 * 不自动修——读页面这个动作本身不产生副作用。
 */
async function handleHookCheck(
  res: ServerResponse,
  deps: WebhookServerDeps,
  hookManager: GiteaHookManager | undefined,
  repoId: number,
): Promise<void> {
  if (hookManager === undefined) {
    return sendJson(res, 500, { error: "没有配置 Gitea,无法核对" });
  }
  const record = await deps.store.getRepo(repoId);
  if (record === undefined) {
    return sendJson(res, 404, { error: `没有 repo id 为 ${repoId} 的注册仓库` });
  }
  const keys = await deps.store.listRepoKeys(repoId);
  const expectedGenerations = keys.map((key) => key.generation);
  const issues: { message: string; action: string }[] = [];

  const resolved = await hookManager.resolveRepo(repoId);
  if (resolved === undefined) {
    issues.push({
      message: "仓库在 Gitea 上已不存在(按 id 查不到)",
      action: "移除仓库,评审记录会保留",
    });
    return sendJson(res, 200, { expectedGenerations, hooks: [], issues });
  }
  if (resolved.owner !== record.owner || resolved.repo !== record.repo) {
    issues.push({
      message: `仓库已改名或转移:注册时是 ${record.owner}/${record.repo},现在是 ${resolved.owner}/${resolved.repo}`,
      action: "无需操作,准入按数值 id 不受影响",
    });
  }
  const hooks = (await hookManager.listHooks(resolved))
    .map((hook) => {
      const generation = generationFromHookUrl(hook.url, deps.baseUrl);
      return generation === undefined ? undefined : { hook, generation };
    })
    .filter((entry): entry is { hook: GiteaHook; generation: number } => entry !== undefined);

  if (keys.length > 1) {
    issues.push({ message: "上一轮轮转未收尾", action: "点一次轮转收尾" });
  }
  for (const key of keys) {
    const match = hooks.find((entry) => entry.generation === key.generation);
    if (match === undefined) {
      issues.push({
        message: `代次 ${key.generation} 的 hook 不在 Gitea 上`,
        action: "点一次轮转重建",
      });
    } else if (!hookConverged(match.hook)) {
      issues.push({
        message: `代次 ${key.generation} 的 hook 订阅、激活或 content type 被改过`,
        action: "点一次轮转恢复",
      });
    }
  }
  for (const entry of hooks) {
    if (!keys.some((key) => key.generation === entry.generation)) {
      issues.push({
        message: `Gitea 上有已废弃代次 ${entry.generation} 的 hook`,
        action: "点一次轮转清理",
      });
    }
  }

  return sendJson(res, 200, {
    expectedGenerations,
    hooks: hooks.map((entry) => ({
      id: entry.hook.id,
      generation: entry.generation,
      active: entry.hook.active,
      contentType: entry.hook.contentType,
      events: entry.hook.events,
    })),
    issues,
  });
}

/**
 * `/assets` 下的产物永不过期(issue #439)。Vite 给每个文件名都带上内容哈希,内容一变
 * 文件名就变,因此浏览器缓存住的那一份永远是对的;发版后换的是 index.html 里引的文件名。
 */
const ASSET_CACHE_CONTROL = "public, max-age=31536000, immutable";

/** `/assets` 下会出现的几种产物。列表外的一律按二进制流给,浏览器自己认。 */
const ASSET_TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".map": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};

/**
 * dist 根下那几个固定名字的文件:Web App Manifest 与主屏图标(面板可安装到手机主屏,
 * 见 `web/AGENTS.md`)。
 *
 * 它们进不了 `/assets`——那里的 long cache 靠文件名带内容哈希,而 manifest 里写死的是
 * 路径,换一张图标同名文件就变了。改成这份白名单加 `no-cache`:五个小文件每次核对一遍,
 * 与 index.html 同档,发版后刷新一次就换掉。名单外的名字照旧走 SPA fallback,dist 根
 * 不当静态目录开放。
 */
const PANEL_ROOT_FILES = new Map<string, string>([
  ["/manifest.webmanifest", "application/manifest+json"],
  ["/icon-192.png", "image/png"],
  ["/icon-512.png", "image/png"],
  ["/icon-512-maskable.png", "image/png"],
  ["/apple-touch-icon.png", "image/png"],
]);

/** 产物缺失那一句。页面与 dist 根那几件说同一句,不各写一半。 */
const MISSING_PANEL_DIST =
  "面板前端产物缺失:镜像构建要包含 web/dist,或检查 MULTIREVIEWER_PANEL_DIST。";

/** 静态产物。`/assets` 不带认证直接对外,路径解码后必须钉死在 dist 之内。 */
async function serveAsset(
  res: ServerResponse,
  panelDist: string,
  path: string,
): Promise<void> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return send(res, 404);
  }
  // 包含检查钉在 assets 子目录上,不是 dist 根:钉根的话 `..` 还能爬回 dist 里
  // 不该经 /assets 暴露的文件(index.html 之外的任何东西)。
  const assetsRoot = resolve(panelDist, "assets");
  const file = resolve(resolve(panelDist), `.${decoded}`);
  if (!file.startsWith(`${assetsRoot}${sep}`)) return send(res, 404);
  try {
    const content = await readFile(file);
    res.writeHead(200, {
      "content-type": ASSET_TYPES[extname(file)] ?? "application/octet-stream",
      "cache-control": ASSET_CACHE_CONTROL,
    });
    res.end(content);
  } catch {
    send(res, 404);
  }
}

/**
 * 面板页面:原样返回 index.html。深层路由刷新也走这里,客户端路由自己接管路径。
 *
 * 它明确 `no-cache`(issue #439):这一份引的是带哈希的产物文件名,自己被缓存住就等于
 * 发版发不出去——人刷新一次仍拿到上一版的入口。不加 etag:没有校验器就每次全量取,
 * 而这一份只有几百字节。
 */
async function servePage(res: ServerResponse, deps: WebhookServerDeps): Promise<void> {
  let html: string;
  try {
    html = await readFile(join(deps.panelDist, "index.html"), "utf8");
  } catch {
    // 503 与 404 分开:这里是「前端没构建 / 路径配错」的部署问题。
    res.writeHead(503, { "content-type": "text/plain; charset=utf-8" });
    res.end(MISSING_PANEL_DIST);
    return;
  }
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-cache",
  });
  res.end(html);
}

/**
 * dist 根那几个固定名字的文件。路径来自白名单,不是调用方的任意字符串;判不进去即 404——
 * 调用方只在名单命中时才进来,这一支兜的是调用点写错的情形。
 */
async function servePanelFile(
  res: ServerResponse,
  panelDist: string,
  path: string,
): Promise<void> {
  const contentType = PANEL_ROOT_FILES.get(path);
  if (contentType === undefined) return send(res, 404);
  try {
    const content = await readFile(join(panelDist, path.slice(1)));
    res.writeHead(200, {
      "content-type": contentType,
      // 名字不带哈希,换一张图标还是同一个 URL,因此每次都核对一次。
      "cache-control": "no-cache",
    });
    res.end(content);
  } catch {
    // 与 index.html 同档:缺产物是部署缺口,与「没有这个路径」分开。
    res.writeHead(503, { "content-type": "text/plain; charset=utf-8" });
    res.end(MISSING_PANEL_DIST);
  }
}

/**
 * 撤掉被启动改判掉的那些轮次在 PR 上残留的 👀(issue #247)。
 *
 * 不 await:启动不等 Forge。逐个撤,失败只记日志——改判已经落库,撤不掉一只眼睛不该
 * 让服务起不来。没有中断轮次时一次 Forge 都不问。
 */
function removeInterruptedReactions(
  forge: Forge | undefined,
  runs: readonly InterruptedRun[],
): void {
  if (forge === undefined || runs.length === 0) return;
  void (async () => {
    for (const run of runs) {
      try {
        await forge.removeReaction(
          { owner: run.owner, repo: run.repo, number: run.pullNumber },
          "eyes",
        );
      } catch (error) {
        console.warn(
          `撤 👀 失败:${run.owner}/${run.repo}#${run.pullNumber}`,
          error instanceof Error ? error.message : error,
        );
      }
    }
  })();
}

/**
 * 续跑一轮被服务重启打断的 Review Run(issue #248)。恢复冻结的运行模型,重新准备同一 head
 * 的工作副本,按当前分批上限重新切批,只跑库里缺结果的批次,再走合并、收尾与发评论。
 *
 * 冻结前提的核对在 `runReview` 里做(head、历史快照、批次与 Reviewer 组合),这里只
 * 负责把它跑得起来所需的那几样凑齐:Forge、仓库注册与运行计划。任何一样不成立即抛,
 * 由调用方退回 issue #247 的改判。
 */
async function resumeRun(deps: WebhookServerDeps, run: InterruptedRunDetail): Promise<void> {
  const forge = deps.forges.gitea;
  // GitHub 已封存(ADR 0014),被中断的轮次只可能来自 Gitea。
  if (forge === undefined) throw new Error(`${RESUME_NOT_VIABLE}:没有配置 Gitea 的 Forge`);
  const repoId = await deps.store.findRepoId(run.owner, run.repo);
  if (repoId === undefined) {
    throw new Error(`${RESUME_NOT_VIABLE}:仓库 ${run.owner}/${run.repo} 已经不在注册表里`);
  }
  // 引用设置的改动只影响下一轮;本轮恢复 Reviewer 与辅助模型各自落库的运行规格。
  const [recorded] = await deps.store.listRuns({ id: run.runId, limit: 1 });
  const plan = await buildRunPlan(deps, repoId, run.auxiliaryModel, recorded?.reviewerPins);
  await runReview(
    { owner: run.owner, repo: run.repo, number: run.pullNumber },
    {
      forge,
      ...plan,
      cacheDir: deps.cacheDir,
      store: deps.store,
      panelBaseUrl: deps.baseUrl,
      resumeRunId: run.runId,
      mode: run.mode,
      // 续跑同样停在批次边界(issue #249):排空开始后它跑完当前批次就停,不再收尾。
      ...(deps.drain === undefined ? {} : { drain: deps.drain }),
      ...(run.triggeredBy === null ? {} : { triggeredBy: run.triggeredBy }),
      ...(run.rangeReviewId === null ? {} : { rangeReviewId: run.rangeReviewId }),
      ...(run.directive === null ? {} : { directive: run.directive }),
    },
  );
}

/**
 * 启动时对停在运行中的轮次先尝试续跑,续跑不成立才退回改判失败(issue #248 在 issue
 * #247 前面插入的那一步)。
 *
 * 不 await:启动不等审查。逐轮串行——同时续跑几轮会一次开满「批数 × 模型数」个子进程,
 * 与批次受限并行(issue #232)防的是同一件事。没有中断轮次时一步都不走。
 */
function resumeInterruptedRuns(
  deps: WebhookServerDeps,
  runs: readonly InterruptedRunDetail[],
): void {
  if (runs.length === 0) return;
  const settled =
    deps.onRunResumed ??
    ((runId: number, failure?: string) => {
      if (failure !== undefined) console.error(`[review] 第 ${runId} 轮续跑没成:${failure}`);
    });
  void (async () => {
    for (const run of runs) {
      // 排空开始后不再续下一轮(issue #249):这一批本来就是「等下次启动再说」的那些。
      if (deps.drain?.draining() === true) return;
      let failure: string | undefined;
      const reachedExitPoint = drainTracked(deps, `第 ${run.runId} 轮续跑`);
      try {
        await resumeRun(deps, run);
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
        // 退回 issue #247 的改判:这一轮标记失败并写上原因,下一次启动因此不会再看到它。
        // 先定形再用(issue #436):这一句进轮次那一列、各模型的失败行与轨迹事件三处。
        const reason = runFailureText(`服务重启,上一轮没跑完;${failure}`);
        const interrupted = await deps.store.failInterruptedRuns(
          reason,
          new Date((deps.now ?? Date.now)()).toISOString(),
          [run.runId],
        );
        // 轨迹上补一条 Run 级的失败事件(ADR 0026),与列内是同一句原因:这一轮没有
        // `run_finished`,轨迹里只有它说得出为什么没收尾。频道此刻已不在内存,只落库。
        await createTraceRecorder(deps.store, run.runId).run("run_failed", { reason });
        // 改判掉的这一轮在 PR 上还挂着 👀(续跑那一段自己挂的,或崩溃前留下的)。
        removeInterruptedReactions(deps.forges.gitea, interrupted);
      } finally {
        reachedExitPoint();
      }
      if (failure === undefined) settled(run.runId);
      else settled(run.runId, failure);
    }
  })();
}

/**
 * 启动时处理上一个进程留下的会话提交日志与排队消息:还走 agent-loop 引擎的接着跑,已经切回 Pi 的
 * 删掉日志——它从会话记录重建,日志留着只会在以后切回来时把一段旧的回合接着跑下去。走 Pi 引擎的,
 * 排队消息留到人下次发消息时一并投递:里面可能有人点了停止之后留着的。
 *
 * 不 await:启动不等会话。开不起来的只记日志,人下次发消息时照样接得上。
 */
function resumeAgentSessions(deps: WebhookServerDeps): void {
  void (async () => {
    for (const sessionId of await deps.store.listUnfinishedAgentSessions()) {
      const session = await deps.store.getAgentSession(sessionId);
      if (session === undefined) continue;
      if (!usesAgentLoop(deps.agentLoop, session)) {
        await deps.store.deleteAgentSessionLog(sessionId);
        continue;
      }
      const plan = await agentSessionRunPlan(deps, session);
      if ("refusal" in plan) {
        console.error(`[agent-session] 会话 ${sessionId} 没接着跑:${plan.refusal.error}`);
        continue;
      }
      resumeAgentSession(agentSessionRuntimeDeps(deps, plan.forge), session, plan.model, plan.repos);
    }
  })().catch((error: unknown) => console.error("[agent-session] 接着跑上次的会话失败:", error));
}

export async function createWebhookServer(deps: WebhookServerDeps): Promise<Server> {
  // 已经记过首次的无关事件类型与 action,整个服务共用一份。
  const loggedOnce = new Set<string>();
  const auth = createPanelAuth({
    ...(deps.now === undefined ? {} : { now: deps.now }),
    onGate: ({ account, ip, count }) =>
      console.warn(`登录节流:账号 ${account},来源 ${ip},已失败 ${count} 次`),
  });
  let bootstrap =
    await deps.store.countPanelUsers() === 0
      ? (deps.bootstrapSecret ?? randomBytes(16).toString("hex"))
      : undefined;
  if (bootstrap !== undefined) deps.onBootstrap?.(bootstrap);
  const bootstrapSecret = (): string | undefined => bootstrap;
  const clearBootstrap = (): void => {
    bootstrap = undefined;
  };
  // 进程重启会中断后台的工作副本准备(issue #184),那些行没有谁再去改它。启动时改判
  // 失败,面板因此显示得出结果、也给得出重试入口。
  await deps.store.failInterruptedWorktrees(
    "服务重启,上一次准备没跑完",
    new Date((deps.now ?? Date.now)()).toISOString(),
  );
  // 后台跑的基点探索同理(issue #205):停在运行中的那一行没有谁再去改它。
  await deps.store.failInterruptedRuleExplorations(
    "服务重启,上一次探索没跑完",
    new Date((deps.now ?? Date.now)()).toISOString(),
  );
  // 知识整理与探索同律(issue #284)。
  await deps.store.failInterruptedRuleConsolidations(
    "服务重启,上一次整理没跑完",
    new Date((deps.now ?? Date.now)()).toISOString(),
  );
  // 修订意图同律(issue #294):停在运行中的那些行没有谁再去改它,人也删不掉。
  await deps.store.failInterruptedRuleIntents(
    "服务重启,上一次提议没跑完",
    new Date((deps.now ?? Date.now)()).toISOString(),
  );
  // 死在发布途中的那些轮次已经有结束时间,续跑选不中它们(ADR 0037):记成收尾失败,由人
  // 在面板上补发。排在续跑之前——续跑起来的轮次自己会走到发布那一步。
  const publishKilled = runFailureText("发布 review 失败:服务重启,上一次没发完");
  const unpublished = await deps.store.failInterruptedPublishes(publishKilled);
  for (const { runId } of unpublished) {
    await createTraceRecorder(deps.store, runId).run("run_failed", { reason: publishKilled });
  }
  removeInterruptedReactions(deps.forges.gitea, unpublished);
  // 正在跑的 Review Run 停在运行中时先尝试续跑(issue #248):已跑完的批次结果已经
  // 落库,只补缺的那些,已经花掉的 token 因此保得住。续跑不成立才退回 issue #247 的
  // 改判——标记失败、写上原因、撤掉 PR 上残留的 👀。
  const interrupted = await deps.store.interruptedRuns();
  // 没有中断轮次时启动路径零改动:不查 Forge,也不多发一个写。
  resumeInterruptedRuns(deps, interrupted);
  resumeAgentSessions(deps);
  void backfillMissedCloses(deps);
  const hookManager =
    deps.gitea === undefined ? undefined : createGiteaHookManager(deps.gitea);
  const server = createServer((req, res) => {
    // 路由表(issue #26):`POST /webhook` → 投递;`/api/*` → 面板 API;dist 根下那几个
    // 固定名字(manifest 与主屏图标)→ 白名单文件;`/assets/*` → 构建产物;其余的 GET →
    // index.html,由客户端路由接管;非 GET 一律 404。
    // `/webhook` 上的其它方法也是 404:那是投递入口,不是面板页面。
    const path = pathname(req);
    if (path === "/webhook") {
      if (req.method !== "POST") return send(res, 404);
      void handle(req, res, deps, loggedOnce).catch((error: unknown) => {
        console.error("webhook 处理失败:", error instanceof Error ? error.message : error);
        if (!res.headersSent) send(res, 500);
      });
      return;
    }
    if (path === "/api" || path.startsWith("/api/")) {
      if (deps.drain !== undefined) responseDrains.set(res, deps.drain);
      void handlePanelApi(
        req,
        res,
        deps,
        auth,
        hookManager,
        bootstrapSecret,
        clearBootstrap,
      ).catch((error: unknown) => {
        const requestId = randomBytes(8).toString("hex");
        console.error(`[panel] request ${requestId} failed:`, error);
        if (!res.headersSent) {
          sendJson(res, 500, {
            error: "内部错误，请按 request id 查看服务日志",
            requestId,
          });
        }
      });
      return;
    }
    if (req.method === "GET" && PANEL_ROOT_FILES.has(path)) {
      void servePanelFile(res, deps.panelDist, path).catch(() => {
        if (!res.headersSent) send(res, 500);
      });
      return;
    }
    if (req.method === "GET" && path.startsWith("/assets/")) {
      void serveAsset(res, deps.panelDist, path).catch(() => {
        if (!res.headersSent) send(res, 500);
      });
      return;
    }
    if (req.method === "GET") {
      void servePage(res, deps).catch(() => {
        if (!res.headersSent) send(res, 500);
      });
      return;
    }
    return send(res, 404);
  });
  // 每日增量的定时检查(issue #314)跟着服务起落:循环挂在这个 server 上,关掉即停。
  startScheduledCheckTicks(deps, server);
  return server;
}
