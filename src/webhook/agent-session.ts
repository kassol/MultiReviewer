/**
 * Agent 会话的运行时(issue #333):登记表、投递、落库与广播。
 *
 * 与 HTTP handler 分开放:handler 只做门禁与形状校验,「这个会话此刻在不在跑、子进程在哪、
 * 记录怎么落、谁收到广播」全在这里。子进程那一侧只订阅并转发(`reviewer/session-worker.ts`),
 * 判断都在这一层(ADR 0017 同律)。
 *
 * 一会话一子进程,建起来就常驻。生命周期也在这一层(issue #335):空闲十分钟回收、常驻数
 * 有全局上限(满了先回收最久空闲的,全在跑时发消息回 409)、执行中连续静默五分钟判死、
 * 排空时立即中止并按时退出、重启后人下次发消息才从记录表惰性重建。登记表是进程内的一张
 * 表,进程重启后它空着——「在跑」因此不落库。消息在受理那一刻就落库(`agent_session_pending_message`),
 * 到它进了会话记录或提交日志才删:进程什么时候没了都不丢,也不会投两遍。
 *
 * 排队、插话、停止与流式帧(issue #334)也在这一层:队列的真身在 Pi 那边,登记表上记一份
 * 镜像供读接口与面板看;流式 delta 按 100ms 合并一次,经瞬时帧走同一个频道,不落库。
 *
 * 图片附件(issue #336)在这一层只做两件事:把文件引用随 `prompt` 指令发下去(base64 由
 * 子进程自己读文件填),以及落库前把镜像回来的 base64 图片块换回文件引用。落盘、缩放与
 * 互换都在 `reviewer/session-images.ts`。
 *
 * 库一律异步读写(spec #445):方法调用
 * 前加 `await`,拼写一字不改。底下仍是同一条同步连接——**方法体在调用那一刻就跑完了,只有
 * 返回值裹进 Promise**,不等它的调用方(计时器、`reclaim`)因此照样看得到落库的效果;等的
 * 那些(排空、重建)顺序也不变。四个仍是同步的导出见各自的注释。
 */
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { ThinkingLevel } from "../config.ts";
import type { Forge } from "../forge/forge.ts";
import { defaultBranchHead, prepareWorktree, type Worktree } from "../git/worktree.ts";
import type { ReviewerUsage } from "../review/finding.ts";
import { scopesOverlap } from "../review/run.ts";
import {
  type AgentSessionBaseline,
  type AgentSessionEntryLink,
  type AgentSessionPendingMessage,
  type AgentSessionRecord,
  type AgentSessionStatus,
  type ProductKnowledgeEntry,
  type ProductRepoRecord,
  type RepoFindingQuery,
  type Store,
} from "../review/store/index.ts";
import {
  agentSessionChannel,
  publishAgentSessionRecord,
  publishTransientTrace,
} from "../review/trace.ts";
import { DESKBOX_TOKEN_ENV, MODEL_API_KEY_ENV, PI_AGENT_DIR_ENV, reviewerEnv } from "../reviewer/env.ts";
import type { RuntimeModel } from "../reviewer/model-service-runtime.ts";
import { FINDING_QUERY_LIMIT } from "../reviewer/session-finding-tool.ts";
import { deflateImageBlocks, type AgentSessionImageRef } from "../reviewer/session-images.ts";
import {
  agentSessionFileRef,
  provisionAgentSessionAttachments,
  withFileAttachments,
  type AgentSessionFileRef,
} from "../reviewer/session-files.ts";
import {
  AGENT_SESSION_BASELINE_UPDATE_CUSTOM_TYPE,
  STOPPED_BY_PERSON,
  SYSTEM_MESSAGE_ENTRY,
  type AgentSessionMessageMode,
  type SessionCommand,
  type SessionKnowledgeEntries,
  type SessionKnowledgeQuery,
  type SessionKnowledgeWrite,
  type SessionProductKnowledge,
  type SessionRepoInput,
  type SessionRetry,
  type SessionSandbox,
  type SessionWorkerMessage,
  type TrackerRequest,
} from "../reviewer/session-protocol.ts";
import { type SessionChild, SessionHosts } from "../reviewer/session-host.ts";
import type { SessionSubagentRun } from "../reviewer/session-subagent.ts";
import { realSilenceTimer, type SilenceTimer } from "../reviewer/subprocess.ts";
import { runTrackerRequest } from "./product-tracker.ts";

const WORKER_PATH = fileURLToPath(new URL("../reviewer/session-worker.ts", import.meta.url));
const AGENT_LOOP_WORKER_PATH = fileURLToPath(
  new URL("../reviewer/session-worker-l3.ts", import.meta.url),
);

/** agent-loop 引擎的配置。没有它,或者会话的创建者不在名单里,就走 Pi 引擎。 */
export type AgentLoopConfig = {
  /** 走这个引擎的账号。 */
  users: ReadonlySet<string>;
  deskboxUrl: string;
  deskboxToken: string;
  /** Deskbox 里 Gitea 那个只读共享目标的名字。 */
  deskboxTarget: string;
  /** 一个子进程里最多放几个会话。不给即 1,每个会话独占一个。 */
  sessionsPerProcess?: number;
  /** 沙箱里的工作目录。只该测试注入。 */
  root?: (sessionId: number) => string;
};

/** 每份配置自己的一组 agent-loop 子进程。 */
const sessionHosts = new WeakMap<AgentLoopConfig, SessionHosts>();

function sessionHostsOf(config: AgentLoopConfig): SessionHosts {
  let hosts = sessionHosts.get(config);
  if (hosts === undefined) {
    hosts = new SessionHosts(
      AGENT_LOOP_WORKER_PATH,
      { [DESKBOX_TOKEN_ENV]: config.deskboxToken },
      config.sessionsPerProcess ?? 1,
    );
    sessionHosts.set(config, hosts);
  }
  return hosts;
}

/** 运行时要的那几样。`forge` 取 Gitea 那一个(ADR 0014)。 */
export type AgentSessionRuntimeDeps = {
  store: Store;
  cacheDir: string;
  forge: Forge;
  now: () => number;
  /** 空闲回收的门槛(毫秒),默认 `IDLE_RECLAIM_MS`。只该测试注入。 */
  idleReclaimMs?: number;
  /**
   * 静默闸的时钟(issue #399),默认真实的 `setTimeout`。只该测试注入:判死按真实时间验
   * 就得等满一个明显宽于子进程准备时间的门槛(这一段里子进程一条 IPC 都不发),而判据
   * 本来只是「闸响了会怎样」。与 Reviewer 那套子进程的 `silenceTimer` 同一档(issue #397)。
   */
  silenceTimer?: SilenceTimer;
  agentLoop?: AgentLoopConfig;
};

/** 这个会话走不走 agent-loop 引擎。 */
export function usesAgentLoop(
  config: AgentLoopConfig | undefined,
  session: Pick<AgentSessionRecord, "createdBy">,
): boolean {
  return config?.users.has(session.createdBy) === true;
}

/**
 * 往记录表里落一条要的那两样(issue #337)。主进程自己落的那几条(基点更新、tracker 的
 * 请求-回应)不起子进程、不取代码,因此不要整份运行时依赖——没配 Forge 的部署里它们照样
 * 落得下去。
 */
export type AgentSessionRecordDeps = Pick<AgentSessionRuntimeDeps, "store" | "now">;

/** 这次开跑用的辅助模型(ADR 0029)。解析在 server.ts 那一处,运行时只认结论。 */
export type AgentSessionModel = {
  runtimeModel: RuntimeModel;
  credential: string;
  thinkingLevel?: ThinkingLevel;
};

/**
 * 人发的一条消息(issue #334)。`id` 认库里那一行;子进程报来的队列里没有它。
 * `images` 是它带的那几张图的文件引用(issue #336);接口回给面板的那一份不带它——路径是
 * 服务端的事。
 */
export type AgentSessionQueuedMessage = {
  id?: string;
  mode: AgentSessionMessageMode;
  text: string;
  images?: readonly AgentSessionImageRef[];
  /** 这条消息带的文本附件。与图片分开记:两样各自计数,认领的也是两张表。 */
  files?: readonly AgentSessionFileRef[];
};

/** 流式帧合并的间隔。一条 delta 一帧会把 SSE 打满,人眼也看不出差别。 */
const STREAM_FRAME_MS = 100;

/** 瞬时帧的类型名(issue #334)。帧不落库,因此没有 seq,SSE 帧也就不带 `id`。 */
export const AGENT_SESSION_STREAM_FRAME = "agent_session_stream";

/**
 * 空闲多久回收子进程(issue #335)。空闲 = 没在跑、也没有排着的消息。常量不做配置
 * (spec #329):这个数要改是因为内存画像变了,那时改代码重新发版,不是运维现场调的旋钮。
 */
const IDLE_RECLAIM_MS = 10 * 60 * 1000;

/**
 * 执行中连续静默多久判死(issue #335)。与 Reviewer 那套子进程同一个数与同一条理由
 * (`reviewer/subprocess.ts`):健康的会话 IPC 常鸣——条目、流式 delta 与节流心跳隔几秒
 * 就一条,真正的卡死表现为彻底沉默。**空闲时不计时**:空闲着一条 IPC 都没有是正常的,
 * 那一档由上面的回收闸管。
 */
const SILENCE_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * 同时常驻的会话子进程上限(issue #335)。
 *
 * 取 4:一个子进程是一套 Pi 运行时加产品里每个仓库一棵工作树,内存与磁盘都按会话数线性涨,
 * 而审查本身还要在同一台机器上跑满 `maxParallelBatches` 个 Reviewer 子进程。4 是「一个小组
 * 同时有几个人在拆需求」的量,再多的那一个人等几秒拿到「名额已满」比整机换页好。满了先回收
 * 最久空闲的那个(它的上下文在库里,下一条消息照样续得上),全都在跑时新的发消息回 409。
 */
const MAX_RESIDENT_SESSIONS = 4;

/** 排空时留给子进程中止并退出的时间。超过就强杀:发版不等一个退不掉的子进程。 */
const DRAIN_EXIT_GRACE_MS = 5000;

/** 执行中静默超时那一条系统消息(ADR 0031)。不进模型上下文。 */
const SILENCE_ABORTED =
  "执行中静默超时,会话已中止。下次发消息时会从记录重建,接着这里续谈。";

/** agent-loop 的子进程自己没了那一条系统消息。没做完的那一步在提交日志里。 */
const WORKER_LOST = "会话子进程意外退出。没做完的下次发消息时接着做,排着的消息一并投递。";

/** 共用的子进程没了,这个会话自动接着跑那一条系统消息。 */
const WORKER_REVIVED = "会话子进程意外退出,已自动接着做。";

/** 子进程没了之后收尾写不进库时,隔多久再试、最多试几次。 */
const SETTLE_RETRY_MS = 1000;
const SETTLE_ATTEMPTS = 30;

/** 子进程起不来那一条系统消息(评审复核)。后面接 boot 抛出来的原因。 */
const BOOT_FAILED = "会话子进程启动失败:";

/** 被排空中止那一条系统消息(spec #329 的部署人员那几条)。 */
const DRAIN_ABORTED = "服务在发版排空,这一轮被中止。下次发消息时会从记录重建,接着这里续谈。";

/**
 * 登记表上的一个会话。`child` 在建出会话根之后当场 fork,与准备工作树并行;`open` 做成之前
 * 它还不认指令,`opened` 为假时指令一律先攒在 `pending` 里。
 */
type RuntimeEntry = {
  /**
   * 这个子进程当初是用哪份依赖起的。回收、判死与排空都要落库与记日志,而它们由计时器与
   * 进程信号触发,手上没有请求——依赖因此记在登记表上,不从调用方再传一遍。
   */
  deps: AgentSessionRuntimeDeps;
  /** 这个子进程跑的是 agent-loop 引擎:状态在提交日志里,代码在沙箱里。 */
  agentLoop: boolean;
  status: AgentSessionStatus;
  /** 最后一次活动的时刻。空闲回收与「满了回收最久空闲的那个」都按它判(issue #335)。 */
  lastActiveAt: number;
  /**
   * 这个子进程此刻用的辅助模型(`modelKey`,ADR 0029)。每次开跑按现有解析取当前值,与这一格
   * 不同即落一条系统消息、回收这个子进程、用新模型重建(issue #335)。
   */
  modelKey: string;
  modelName: string;
  /**
   * 执行中是静默闸、空闲是回收闸,两档共用这一格:同一时刻只有一种在计时,而「换档」正是
   * 状态变化那一刻要做的事(`rearm`)。
   */
  /** 撤掉当前排着的那一个闸(空闲回收或静默判死)。 */
  cancelTimer: (() => void) | undefined;
  child: SessionChild | undefined;
  /**
   * 正在跑的那一次 `boot`(评审复核)。收拢与 `letGo` 先等它落定:备工作树那段里删会话根,
   * `git worktree add` 还在往里写,`rmSync` 报 ENOTEMPTY;fork 撞上已删的 cwd 则起不来。
   */
  booting: Promise<unknown> | undefined;
  sessionRoot: string | undefined;
  /**
   * 子进程私有的 Pi agentDir(`mkdtempSync` 出来的那一个)。子代理的前台历史与报告落在它下面,
   * 因此回收、判死与排空都要删掉它——收拢的调用方不该赌 `close` 事件赶在自己返回之前到。
   */
  agentDir: string | undefined;
  worktrees: Worktree[];
  /**
   * 排队列表的镜像(issue #334)。真队列在 Pi 那边,这一份供读接口与面板看:子进程每次报
   * `queue_update` 就按它对齐。停止时 Pi 那边被清空而这一份留着——排队消息因此不随停止丢掉,
   * 下次开跑时从这里投递。
   */
  queue: AgentSessionQueuedMessage[];
  /**
   * 已发出的最后一条 prompt 的序号(评审复核),从 0 起。子进程报的 `queue` 带的序号小于它即
   * 过期:镜像在那之后已记上新入队的一条,按过期现状对齐会把它抹掉——紧接着停止的话,
   * 那一条就从镜像与 Pi 两边一起丢了。
   */
  queueSeq: number;
  /**
   * 子进程的 Pi 会话建好了(`open` 做成)。在那之前子进程虽已 fork,发给它的 `prompt` / `stop`
   * 会撞在一个还没有会话的进程上;排空也不必给它下 `drain`——它手上没有可中止的回合。
   */
  opened: boolean;
  /**
   * 这个会话已经开跑过(`startRun` 跑过一次)。冷启动那一条在登记与开跑之间隔着收拢旧子进程与
   * 取留存那两次 `await`:这段时间里到的消息只进镜像、不发指令,由 `startRun` 排在留存与触发
   * 那一条之后一并发出——两边各记一份的话,同一条会投给子进程两次,还抢在触发那一条前面开跑。
   */
  started: boolean;
  /** 交给子进程、还没进会话记录或提交日志的消息。 */
  sent: AgentSessionQueuedMessage[];
  /** 交给过子进程的消息 id。开跑时从库里读到的与接口自己投的可能是同一条,只投一次。 */
  delivered: Set<string>;
  /** 触发冷启动的那一条。还没开跑时它就是「当前这一步」:清空不动它,停止停的是它。 */
  trigger: AgentSessionQueuedMessage | undefined;
  /** 这一次开跑以来,有消息进了会话记录或提交日志:当前这一步就是它。 */
  landed: boolean;
  /** 人说的某句话没能写进会话记录。它可能会重跑,写动作因此一律不做。 */
  unrecorded: boolean;
  /** 在等子进程确认停止或清空已经落库的那几个。子进程没了时给 `undefined`。 */
  awaiting: Set<(state: { seq: number; idle: boolean } | undefined) => void>;
  /** 是共用的子进程没了之后自动接着跑起来的,而且还没跑完过一轮。 */
  revived: boolean;
  /** agent-loop 的子进程说它开不起来:日志留着,下一个子进程同样开不起来。 */
  unopenable: boolean;
  /** 子进程的 Pi 会话建好之前攒下的指令。建好之后按顺序补发,一条都不丢。 */
  pending: SessionCommand[];
  /**
   * 已经投出去、还没在镜像回来的条目里认领的那几张图(issue #336)。顺序即投递顺序:镜像
   * 回来的用户消息里第 k 个 base64 图片块配第 k 个引用,落库前换过去。回合结束即清空——
   * 模型那一侧把图丢了的话,这几张不该串到下一回合的消息上。
   */
  imageRefs: AgentSessionImageRef[];
  /**
   * 已经收拢过。`disposeAgentSessions` 可能正赶上这个会话在备工作树:子进程已经 fork、收拢
   * 当场杀掉它,而 boot 还在等工作树备完——这一格让它备完之后不再往下发 `open`、直接收场。
   */
  disposed: boolean;
  /**
   * 开跑之前人点过清空(issue #463):启动链随后从库里取回的留存一并丢掉。清空那一刻取留存
   * 可能已在路上,只清库拦不住它。
   */
  retainedCleared: boolean;
  /**
   * 落条目的那条链(spec #445)。落库转异步之后 `child.on("message")` 这个同步回调等不了它,
   * 而条目的会话内序号由落库那一刻定:一批里顺序落、两批之间也不交错,靠的就是把每一批接在
   * 这条链后面,而不是各自 `void` 出去。
   */
  recording: Promise<void>;
  /** 这一次合并窗口里攒下的流式帧内容。`timer` 不为空即窗口开着。 */
  stream: {
    text: string;
    tool: string | undefined;
    /** 正在跑的那几个会话子代理(issue #358)。后一份整份盖掉前一份:它是现状,不是增量。 */
    subagent: readonly SessionSubagentRun[] | undefined;
    /**
     * Pi 的自动重试:对象即这一轮重试正排着,`null` 即重试已落定(面板据它清掉那一行),
     * `undefined` 即这个窗口里没有重试的消息。后一条整份盖掉前一条:它是现状,不是增量。
     */
    retry: SessionRetry | null | undefined;
    timer: NodeJS.Timeout | undefined;
  };
};

/**
 * 在跑的会话子进程。进程内一张表,与轨迹的订阅者同律:服务是单进程单实例(Docker)。
 * 进程重启后它是空的,所以没有任何会话是「在跑」——状态因此不落库。
 */
const registry = new Map<number, RuntimeEntry>();

/**
 * 子进程已经摘掉、提交日志还没收完尾的 agent-loop 会话。下一个子进程、读队列与清队列都排在后面
 * ——不等的话新的那个会照着马上要删的日志接着写。
 */
const closing = new Map<number, Promise<void>>();

async function whileClosing(sessionId: number, work: Promise<void>): Promise<void> {
  const settled = work.catch(() => {});
  closing.set(sessionId, settled);
  await settled;
  if (closing.get(sessionId) === settled) closing.delete(sessionId);
  return work;
}

/** 这个会话此刻的状态。没有子进程即空闲:读接口拿它覆盖库里那一列。 */
export function agentSessionStatus(sessionId: number): AgentSessionStatus {
  return registry.get(sessionId)?.status ?? (reviving.has(sessionId) ? "running" : "idle");
}

/**
 * 这个会话此刻排着哪几条消息(issue #334)。
 *
 * 有子进程时队列是进程内的镜像。**没有子进程不等于没有排队消息**:没投出去的那几条在
 * `agent_session_pending_message` 里,下次发消息时一并投递(issue #335)——只读登记表的话面板
 * 看不到它们,人也就清不掉,而它们照样会投出去。
 *
 */
export async function agentSessionQueue(
  store: Store,
  sessionId: number,
): Promise<readonly AgentSessionQueuedMessage[]> {
  if (!registry.has(sessionId)) await closing.get(sessionId);
  const entry = registry.get(sessionId);
  if (entry !== undefined) return entry.queue;
  // agent-loop 的子进程没了而日志还在:没投出去的那几条在日志里,排在落库的前面。
  const log = await store.loadAgentSessionLog(sessionId);
  const logged = log.length === 0 ? [] : await (await agentLoopTools()).loggedQueue(log);
  return [...logged, ...(await store.listAgentSessionPendingMessages(sessionId)).map(queuedMessage)];
}

/** agent-loop 引擎的那几件。走 Pi 引擎的会话用不到,因此按需加载。 */
const agentLoopTools = () => import("../reviewer/session-l3.ts");

/** 库里那一行排队消息换成运行时的形状。模式那一格在库里是字符串,在这里收口。 */
function queuedMessage(message: AgentSessionPendingMessage): AgentSessionQueuedMessage {
  return {
    ...(message.id === undefined ? {} : { id: message.id }),
    mode: message.mode === "steer" ? "steer" : "followUp",
    text: message.text,
    ...(message.images === undefined
      ? {}
      : { images: JSON.parse(message.images) as AgentSessionImageRef[] }),
    ...(message.files === undefined
      ? {}
      : { files: JSON.parse(message.files) as AgentSessionFileRef[] }),
  };
}

/**
 * agent 读得到的仓库:产品当前仓库 ∩ 创建者当前仓库分配(spec #329)。系统管理员不受限,
 * 拿到的是产品的全部仓库。产品没了或创建者的账号没了即空集。
 *
 * 只认会话的三格,不要整条记录:建会话端点在会话还不存在时就要按这一份判人选的基点在不在
 * 里面(issue #352)。
 *
 */
export async function agentSessionRepos(
  store: Store,
  session: Pick<AgentSessionRecord, "productId" | "createdBy" | "purpose">,
): Promise<ProductRepoRecord[]> {
  const product = await store.getProduct(session.productId);
  if (product === undefined) return [];
  // 产品梳理读产品的全部仓库(CONTEXT.md 产品梳理):梳理的正是这个产品整体是什么、它的
  // 仓库之间怎么协作,少一个仓库这一场就看不全。开这一场要的是产品里的一个仓库分配,不是
  // 每一个仓库的分配(`server.ts` 的那道门禁)。
  if (session.purpose === "product-survey") return product.repos;
  const user = (await store.listPanelUsers()).find((row) => row.username === session.createdBy);
  if (user === undefined) return [];
  if (user.isSystemAdmin) return product.repos;
  const assigned = new Set(user.repoIds);
  return product.repos.filter((repo) => assigned.has(repo.repoId));
}

/** 仓库 id → `<owner>/<repo>`:产品知识的仓库集合交给子进程与模型时都要这一步。 */
function repoNameById(repos: readonly ProductRepoRecord[]): Map<number, string> {
  return new Map(repos.map((repo) => [repo.repoId, `${repo.owner}/${repo.repo}`]));
}

/** `<owner>/<repo>` → 仓库 id:模型报回来的仓库名换回库里的键。 */
function repoIdByName(repos: readonly ProductRepoRecord[]): Map<string, number> {
  return new Map(repos.map((repo) => [`${repo.owner}/${repo.repo}`, repo.repoId]));
}

/**
 * 这个会话挂的那个产品进系统提示的那一格:名字(issue #341)。与仓库集合和知识集同律在
 * `boot` 里现算:改名在下次重建时生效。产品没了即空串——那时会话一个仓库也读不到,消息
 * 根本发不出来。
 */
async function productHeading(store: Store, productId: number): Promise<string> {
  return (await store.getProduct(productId))?.name ?? "";
}

/**
 * 一条产品知识交给子进程的那一份(CONTEXT.md 产品知识,issue #360)。**出处附注留在库里**:
 * 附注只在产品页展示,不进任何提示(ADR 0035)。
 */
function toSessionKnowledge(entry: ProductKnowledgeEntry): SessionProductKnowledge {
  return {
    id: entry.id,
    kind: entry.kind,
    name: entry.name,
    body: entry.body,
    topic: entry.topic,
    avoided: entry.avoided,
    options: entry.options,
    consequences: entry.consequences,
    supersededBy: entry.supersededBy,
  };
}

/**
 * 这个产品此刻的产品知识,交给子进程的那一份(CONTEXT.md 产品知识,issue #345、#360)。与
 * 产品名同律在 `boot` 里现算:一轮里刚写下的一条,下次重建就看得到。
 */
async function activeProductKnowledge(
  store: Store,
  productId: number,
): Promise<SessionProductKnowledge[]> {
  return (await store.listProductKnowledge(productId)).map(toSessionKnowledge);
}

/**
 * 这个产品此刻有没有一场没谈完的产品梳理(CONTEXT.md 产品梳理,issue #365)。
 *
 * 判据是库里那一格完成时刻,不是「在跑」:访谈里 agent 抛出一轮题就转空闲等人答,按在跑判
 * 会让人在等答题的间隙又开起第二场,两场问的是同一批问题、写的是同一批条目。
 *
 */
export async function productSurveyIncomplete(store: Store, productId: number): Promise<boolean> {
  return (await store.listAgentSessions(productId, null)).some(
    (session) => session.purpose === "product-survey" && session.completedAt === null,
  );
}

/**
 * 记下这一场产品梳理谈完了(CONTEXT.md 产品梳理,issue #365)。
 *
 * 访谈的产出一路经 `write_knowledge` 落好了,这一步只动会话上那一格完成时刻:同一个产品的
 * 下一场梳理因此开得起来,而这一场照旧读得到、创建者照旧续得了。
 */
export async function completeProductSurvey(
  deps: AgentSessionRecordDeps,
  session: AgentSessionRecord,
): Promise<void> {
  const store = deps.store;
  await store.completeAgentSession(session.id, new Date(deps.now()).toISOString());
}

/**
 * 一条 Pi 条目的用量,与 `getSessionStats()` 同口径(ADR 0031):assistant 与 toolResult 挂在
 * `message.usage` 上,compaction 与 branch_summary 挂在条目自己的 `usage` 上,其余条目没有
 * 用量。总数是四项之和,与 Review Run 那一列的算法逐字相同。
 */
export function agentSessionEntryUsage(entry: unknown): ReviewerUsage {
  const row = entry as { usage?: unknown; message?: { usage?: unknown } } | null;
  const usage = (row?.message?.usage ?? row?.usage) as
    | { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
    | undefined;
  const inputTokens = usage?.input ?? 0;
  const outputTokens = usage?.output ?? 0;
  const cacheReadTokens = usage?.cacheRead ?? 0;
  const cacheWriteTokens = usage?.cacheWrite ?? 0;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
  };
}

/** 条目的类型与时间,从那份原样 JSON 里抄出来作索引列。认不出来时落空串。 */
function entryIndex(entry: unknown): { type: string; at: string } {
  const row = entry as { type?: unknown; timestamp?: unknown } | null;
  return {
    type: typeof row?.type === "string" ? row.type : "",
    at: typeof row?.timestamp === "string" ? row.timestamp : "",
  };
}

/**
 * 落一条记录并广播。落库失败只记日志,回 false:一条记录落不下去不该把整个回合掀掉。`landed` 是
 * 这一条对应的排队消息,同一个事务里删掉。
 */
async function recordEntry(
  store: Store,
  sessionId: number,
  entry: unknown,
  landed?: string,
): Promise<boolean> {
  try {
    const record = await store.appendAgentSessionEntry(
      sessionId,
      { ...entryIndex(entry), entry, usage: agentSessionEntryUsage(entry) },
      landed,
    );
    publishAgentSessionRecord(agentSessionChannel(sessionId), record);
    return true;
  } catch (error) {
    console.error(
      `[agent-session] 会话 ${sessionId} 的记录落库失败:`,
      error instanceof Error ? error.message : String(error),
    );
    return false;
  }
}

/**
 * 把攒下的流式帧广播出去(issue #334)。瞬时帧不落库、没有 seq,断线重连因此不回放它;
 * 没有在线订阅者时 `publishTransientTrace` 是空操作。
 */
function flushStream(sessionId: number, entry: RuntimeEntry): void {
  const { text, tool, subagent, retry, timer } = entry.stream;
  if (timer !== undefined) clearTimeout(timer);
  entry.stream = {
    text: "",
    tool: undefined,
    subagent: undefined,
    retry: undefined,
    timer: undefined,
  };
  if (text === "" && tool === undefined && subagent === undefined && retry === undefined) return;
  publishTransientTrace(agentSessionChannel(sessionId), {
    kind: AGENT_SESSION_STREAM_FRAME,
    // 正在生成的文字、正在跑的工具、正在跑的子代理与正在等的重试分四格:页面要把它们摊成
    // 四样东西。`retry` 为 null 即重试已落定。
    payload: {
      text,
      ...(tool === undefined ? {} : { tool }),
      ...(subagent === undefined ? {} : { subagent }),
      ...(retry === undefined ? {} : { retry }),
    },
  });
}

/** 攒一段流式帧内容,窗口没开就开一个。 */
function collectStream(
  sessionId: number,
  entry: RuntimeEntry,
  part: {
    text?: string;
    tool?: string;
    subagent?: readonly SessionSubagentRun[];
    retry?: SessionRetry | null;
  },
): void {
  entry.stream.text += part.text ?? "";
  if (part.tool !== undefined) entry.stream.tool = part.tool;
  if (part.subagent !== undefined) entry.stream.subagent = part.subagent;
  if (part.retry !== undefined) entry.stream.retry = part.retry;
  if (entry.stream.timer !== undefined) return;
  entry.stream.timer = setTimeout(() => flushStream(sessionId, entry), STREAM_FRAME_MS);
}

/**
 * 把排队镜像对齐到子进程报来的队列现状。插话排在排队之前:Pi 在回合边界先取插话,排队的
 * 那些要等 agent 本来要停的那一刻,这就是它们实际的投递顺序。
 */
function syncQueue(
  entry: RuntimeEntry,
  reported: { steering: readonly string[]; followUp: readonly string[] },
): void {
  // Pi 报的是文本;消息本身在这一侧,按模式与文本认回去(issue #336)。Pi 自己摘队列也是按
  // 文本全等摘的,两条同文的消息因此可能换了张图——停止之后重投时图不会凭空消失,这就够了。
  const mirrored = [...entry.queue];
  const others = entry.sent.filter((message) => !entry.queue.includes(message));
  const carried = (mode: AgentSessionMessageMode, text: string): AgentSessionQueuedMessage => {
    const same = (old: AgentSessionQueuedMessage) => old.mode === mode && sentText(old) === text;
    // Pi 会把 skill 命令展开成正文,文本因此对不上:退到同一模式最近发出的那条。
    const near = (old: AgentSessionQueuedMessage) => old.mode === mode;
    for (const [list, at] of [
      [mirrored, mirrored.findIndex(same)],
      [others, others.findLastIndex(same)],
      [mirrored, mirrored.findLastIndex(near)],
      [others, others.findLastIndex(near)],
    ] as const) {
      if (at !== -1) return list.splice(at, 1)[0]!;
    }
    return { mode, text };
  };
  entry.queue = [
    ...reported.steering.map((text) => carried("steer", text)),
    ...reported.followUp.map((text) => carried("followUp", text)),
  ];
}

/** 子进程交给模型的正文:附件段接在后面。 */
function sentText(message: AgentSessionQueuedMessage): string {
  return withFileAttachments(message.text, message.files);
}

/**
 * Pi 引擎回传的这一条是哪条消息,认出来就从 `sent` 里摘掉。回它的 id,落库时据此删排队那一行。
 * Pi 不带 id 回来,按正文认;对不上时(skill 命令展开过)取最早交出去、又没在排队的那条。
 */
function landedMessage(entry: RuntimeEntry, record: unknown): string | undefined {
  const { message } = record as {
    message?: { role?: string; content?: string | readonly { type: string; text?: string }[] };
  };
  if (message?.role !== "user") return undefined;
  const { content = "" } = message;
  const text =
    typeof content === "string" ? content : content.find((part) => part.type === "text")?.text;
  const same = (sent: AgentSessionQueuedMessage) => sentText(sent) === text;
  const waiting = (sent: AgentSessionQueuedMessage) => entry.queue.includes(sent);
  const landed =
    entry.sent.find((sent) => same(sent) && !waiting(sent)) ??
    entry.sent.find(same) ??
    entry.sent.find((sent) => !waiting(sent));
  entry.landed = true;
  entry.sent = entry.sent.filter((sent) => sent !== landed);
  // 赶在上一回合收尾那一刻到的,子进程直接开跑,不报队列:镜像里的那一份在这里摘。
  entry.queue = entry.queue.filter((queued) => queued !== landed);
  return landed?.id;
}

/** 投一条指令给子进程。它还没 fork 出来时先攒着,建好之后按顺序补发。 */
function sendCommand(entry: RuntimeEntry, command: SessionCommand): void {
  // 大附件要落在**此刻**这个会话根里才读得到(原因是 `read` 按 realpath 圈在根上)。boot 铺的是
  // 那一次启动时的全部附件;子进程已经常驻时新传、新发的大附件不经过 boot,这一处补一份。
  // 投递、排队、插话与停止后重投都从这里出去,所以只放这一处。会话根还没备好(冷启动)时不铺,
  // boot 那一份会带上它。
  if (
    command.kind === "prompt" &&
    command.files !== undefined &&
    entry.sessionRoot !== undefined &&
    !entry.agentLoop
  ) {
    provisionAgentSessionAttachments(entry.sessionRoot, command.files);
  }
  if (!entry.opened || entry.child === undefined) entry.pending.push(command);
  else entry.child.send(command);
}

/**
 * 这次开跑用的辅助模型的指纹(ADR 0029,issue #335)。模型与思考档位都算在内:同一个模型换了
 * 档位就是另一种跑法。完整运行模型也参与复用判定,显示名独立保存。
 */
function modelKey(model: AgentSessionModel): string {
  return JSON.stringify({ runtimeModel: model.runtimeModel, thinkingLevel: model.thinkingLevel ?? "off" });
}

function modelName(model: AgentSessionModel): string {
  return `${model.runtimeModel.provider}:${model.runtimeModel.id}(思考 ${model.thinkingLevel ?? "off"})`;
}

/**
 * 落一条系统消息(ADR 0031,issue #335):判死、被排空中止与辅助模型切换走它。
 *
 * 由主进程自己落而不是交给子进程:这三下的子进程正要没了,再等一次镜像往返就是赌时序。
 * `custom` 条目不进模型上下文,这正是要的——它是给人看的。
 */
/** 不等落库的那几条系统消息:写不进去只记日志,不让一次 unhandled rejection 带走进程。 */
function logSystemMessageFailure(error: unknown): void {
  console.error("[agent-session] 系统消息落库失败:", error);
}

async function recordSystemMessage(
  deps: AgentSessionRecordDeps,
  sessionId: number,
  text: string,
): Promise<boolean> {
  return recordEntry(deps.store, sessionId, {
    ...(await ownEntryBase(deps, sessionId)),
    type: "custom",
    customType: SYSTEM_MESSAGE_ENTRY,
    data: { text },
  });
}

/**
 * 这段记录重建之后,前面有几条进不了模型上下文(ADR 0031,issue #335)。
 *
 * Pi 从数组末条当叶子、顺 `parentId` 上行拼上下文,指空了就静默停下;`compaction` 的
 * `firstKeptEntryId` 指不到条目时,压缩点之前一条不留。两种都不报错,因此自检只能自己做:
 * 从末条往上走,走不通就停,停在哪之前的那些就是不在上下文里的条目数。
 *
 * 完整的记录走到根,回 0——**正常压缩过的会话也回 0**:被压缩掉的那段有摘要顶着,不是缺损。
 */
export function agentSessionContextGap(links: readonly AgentSessionEntryLink[]): number {
  const byId = new Map<string, AgentSessionEntryLink>();
  for (const link of links) if (link.id !== null) byId.set(link.id, link);
  let walked = 0;
  let cursor = links.at(-1);
  while (cursor !== undefined) {
    walked += 1;
    // 压缩点的引用丢了:Pi 从这一条起往前一条都不留。
    if (cursor.firstKeptEntryId !== null && !byId.has(cursor.firstKeptEntryId)) break;
    if (cursor.parentId === null) break;
    cursor = byId.get(cursor.parentId);
  }
  return links.length - walked;
}

/**
 * 这个会话的记录重建后有几条进不了上下文。读接口按它给面板那道横幅。
 *
 */
export async function agentSessionDroppedFromContext(
  store: Store,
  sessionId: number,
): Promise<number> {
  return agentSessionContextGap(await store.agentSessionEntryLinks(sessionId));
}


/** 这个会话的两个计时器都停掉:生命周期那一档与流式合并窗口。 */
function clearTimers(entry: RuntimeEntry): void {
  entry.cancelTimer?.();
  entry.cancelTimer = undefined;
  if (entry.stream.timer !== undefined) clearTimeout(entry.stream.timer);
  entry.stream.timer = undefined;
}

/**
 * 按当前状态重排这个会话的闸:执行中是静默判死,空闲是回收。**空闲且排着消息时两个都不排**
 * ——那几条还等着人回来让它接着跑,回收会把这个会话的「下一步」悄悄推到重建之后。
 */
function rearm(sessionId: number, entry: RuntimeEntry): void {
  entry.cancelTimer?.();
  entry.cancelTimer = undefined;
  if (entry.disposed) return;
  if (entry.status === "running") {
    const arm = entry.deps.silenceTimer ?? realSilenceTimer;
    entry.cancelTimer = arm(() => void silenceDeath(sessionId, entry), SILENCE_TIMEOUT_MS);
    return;
  }
  if (entry.queue.length > 0) return;
  const idle = entry.deps.idleReclaimMs ?? IDLE_RECLAIM_MS;
  entry.cancelTimer = realSilenceTimer(() => void reclaimIdle(sessionId, entry), idle);
}

/** 记一次活动:最后活动时刻往前推,闸重排。每条子进程回传都是活着的证据。 */
function touch(sessionId: number, entry: RuntimeEntry): void {
  entry.lastActiveAt = entry.deps.now();
  rearm(sessionId, entry);
}

/**
 * 一条消息换成库里那一行。图片引用跟着它那一条落库(issue #336):重建补投的还是人当初发的那
 * 一条,少了图就不是了。文本附件同理:附件引用带着路径,落库之后重建仍读得到。
 */
export function pendingMessage(message: AgentSessionQueuedMessage): AgentSessionPendingMessage {
  return {
    ...(message.id === undefined ? {} : { id: message.id }),
    mode: message.mode,
    text: message.text,
    ...(message.images === undefined ? {} : { images: JSON.stringify(message.images) }),
    ...(message.files === undefined ? {} : { files: JSON.stringify(message.files) }),
  };
}

/**
 * 删掉这个会话的私有 agentDir。子代理的前台历史与报告在它下面(issue #358):`close` 事件
 * 可能晚于收拢的调用方,只靠它的话 `disposeAgentSessions` 返回时目录还在——发版紧接着
 * `process.exit(0)`,那一份就永远留在了临时目录里。
 *
 * 因此先等到子进程退出(与排空同一个上限),等不到也删:目录归父进程所有,子进程已收掉,
 * 删不掉只是残留,不该让收拢挂住。
 */
async function closeAgentDir(entry: RuntimeEntry): Promise<void> {
  const child = entry.child;
  if (child !== undefined) await exited(child, DRAIN_EXIT_GRACE_MS);
  const agentDir = entry.agentDir;
  entry.agentDir = undefined;
  if (agentDir === undefined) return;
  try {
    rmSync(agentDir, { recursive: true, force: true });
  } catch (error) {
    console.error(
      "[agent-session] 私有 agentDir 没删干净:",
      error instanceof Error ? error.message : String(error),
    );
  }
}

/** 放掉这个会话占的磁盘:每棵一次性工作树各自释放,再删会话根(它下面只剩空目录)。 */
async function letGo(entry: RuntimeEntry): Promise<void> {
  // 备到一半的那一次先让它备完:boot 自己会看到 `disposed` 把子进程收掉,这里只等目录不再有人写。
  await entry.booting?.catch(() => {});
  // 私有 agentDir 等子进程退出再删:收盘之后它下面不会再有新写入。
  await closeAgentDir(entry);
  const worktrees = entry.worktrees.splice(0, entry.worktrees.length);
  for (const worktree of worktrees) await worktree.release();
  const sessionRoot = entry.sessionRoot;
  entry.sessionRoot = undefined;
  if (sessionRoot !== undefined) rmSync(sessionRoot, { recursive: true, force: true });
}

/**
 * 回收一个会话的子进程(issue #335):登记表摘掉、计时器停掉、杀进程、释放工作树与会话根。
 * **回收不是终结**——会话的全部记录在库里,人下次发消息时从那里惰性重建。
 *
 * 释放磁盘那一段是异步的,不等它:调用方都在同步路径上(计时器、发消息、取名额)。
 *
 * `persist: false` 是删会话那一条路(`reclaimAgentSession`):那个会话的全部行正要被删掉,
 * 提交日志不必收尾。
 */
/**
 * 强杀一个子进程。`pid` 为空即 spawn 已经同步失败(cwd 在它起来之前被收拢删掉那一种):Node 的
 * 句柄里 pid 是 0,这时再 `kill` 就成了 `kill(0)`——信号发给整个进程组,编排进程自己一起倒。
 * 失败那一次 Node 会异步抛 `error`,不必再杀。
 */
export function killChild(child: SessionChild | undefined): void {
  if (child?.pid !== undefined) child.kill("SIGKILL");
}

async function reclaim(sessionId: number, entry: RuntimeEntry, persist = true): Promise<void> {
  if (registry.get(sessionId) === entry) registry.delete(sessionId);
  entry.disposed = true;
  clearTimers(entry);
  if (entry.agentLoop) await whileClosing(sessionId, closeAgentLoop(sessionId, entry, persist));
  killChild(entry.child);
  if (!persist) {
    // 删会话那一条路(issue #462):已经排上链的条目落完再让调用方删行,管道里还没读出来的那几批
    // 不再收——否则它们落在删行之后,外键拦下整笔删除。Pi 0.87 在模型请求发出之后才回传这一回合
    // 的头几条条目,删会话于是常撞上它们还在落库。
    entry.child?.removeAllListeners("message");
    await entry.recording;
  }
  void letGo(entry).catch((error: unknown) => {
    console.error(
      `[agent-session] 会话 ${sessionId} 的会话根没清干净:`,
      error instanceof Error ? error.message : String(error),
    );
  });
}

/**
 * 收掉一个 agent-loop 会话:子进程删掉沙箱退出,再删提交日志、把里面排着的消息放回排队消息。下次发
 * 消息从会话记录重建。不往外抛:没收成的话日志原样留着,下一个子进程照它接着跑,同样续得上。
 */
async function closeAgentLoop(
  sessionId: number,
  entry: RuntimeEntry,
  persist: boolean,
): Promise<void> {
  await drainChild(entry, false);
  if (!persist) return;
  await entry.booting?.catch(() => {});
  await settleLog(sessionId, entry, false).catch((error: unknown) =>
    console.error(`[agent-session] 会话 ${sessionId} 的提交日志没收尾:`, error),
  );
}

/**
 * 子进程停稳之后,给提交日志收尾。`keepLog` 为假时删掉它,日志里排着的那几条放回排队消息。没进日志
 * 的消息本来就还在排队消息里。
 */
async function settleLog(sessionId: number, entry: RuntimeEntry, keepLog: boolean): Promise<void> {
  const { child, deps } = entry;
  // 退出之后管道里可能还有几批没读出来的提交。
  if (child?.pid !== undefined && child.connected) {
    await new Promise<void>((resolve) => void child.once("disconnect", resolve));
  }
  await entry.recording;
  if (keepLog) return;
  const log = await deps.store.loadAgentSessionLog(sessionId);
  if (log.length === 0) return;
  const queued = await (await agentLoopTools()).loggedQueue(log);
  await deps.store.settleAgentSessionLog(sessionId, queued.map(pendingMessage));
}

/**
 * agent-loop 的子进程自己没了:收尾,再记一条系统消息说明。子进程没了常常正是因为库一时写不进去,
 * 因此多试几次。
 */
async function settleLost(
  sessionId: number,
  entry: RuntimeEntry,
  notice: () => string,
): Promise<void> {
  for (let attempt = 1; attempt <= SETTLE_ATTEMPTS; attempt += 1) {
    try {
      await settleLog(sessionId, entry, !entry.unopenable);
      if (await recordSystemMessage(entry.deps, sessionId, notice())) return;
    } catch (error) {
      console.error(`[agent-session] 会话 ${sessionId} 第 ${attempt} 次收尾失败:`, error);
    }
    await new Promise((resolve) => setTimeout(resolve, SETTLE_RETRY_MS));
  }
}

/** 共用的子进程没了、收完尾就要自动接着跑的会话。停止、清空与排空把它摘掉,它就不再接着跑。 */
const reviving = new Map<number, RuntimeEntry>();

/**
 * 一个 agent-loop 会话的子进程自己没了之后的收尾。进程是与别的会话共用的时,错不一定在它:没跑完的
 * 自动接着跑,空闲的不留话。只接一次,跑完一轮才重新算——弄垮进程的可能就是它,不能没完没了地拖着
 * 别人一起重来。
 */
function afterLoss(
  sessionId: number,
  model: AgentSessionModel,
  entry: RuntimeEntry,
  notice: string,
): void {
  const { store } = entry.deps;
  const shared = entry.child?.lostWithHost === true;
  if (shared && entry.status === "running" && !entry.revived) reviving.set(sessionId, entry);
  const wanted = () => reviving.get(sessionId) === entry;
  const settle = async (): Promise<void> => {
    if (shared && entry.status === "idle") return settleLog(sessionId, entry, true);
    await settleLost(sessionId, entry, () => (wanted() ? WORKER_REVIVED : notice));
    // 基点与仓库分配取此刻的:开跑时那一份里可能还没有基点,权限也可能变了。
    const session = await store.getAgentSession(sessionId);
    const repos = session === undefined ? [] : await agentSessionRepos(store, session);
    if (!wanted() || session === undefined || repos.length === 0 || registry.has(sessionId)) return;
    coldStart(entry.deps, session, model, repos, undefined, undefined, true);
  };
  const settled = settle().finally(() => {
    if (wanted()) reviving.delete(sessionId);
  });
  void whileClosing(sessionId, settled).catch((error: unknown) =>
    console.error(`[agent-session] 会话 ${sessionId} 没收好尾:`, error),
  );
}

/** 让子进程自己收尾退出,到时限还在就强杀。建好之前它手上没有东西可收。 */
async function drainChild(entry: RuntimeEntry, keepSandbox: boolean): Promise<boolean> {
  const { child } = entry;
  let graceful = true;
  if (child !== undefined && entry.opened && child.connected) {
    child.send({ kind: "drain", keepSandbox } satisfies SessionCommand, () => {});
    graceful = await exited(child, DRAIN_EXIT_GRACE_MS);
  }
  killChild(child);
  return graceful;
}

/**
 * 这个会话的子进程不要了(评审复核):删会话与删产品级联在删库里那一行之前调它。
 *
 * 常驻子进程不随库里那一行消失:留着它会挂着一棵没人要的工作树,静默闸与回收闸还会往一张
 * 已经没有的会话上写系统消息。排队消息不落库——`agent_session_pending_message` 的行正要跟着
 * 这个会话一起删掉。没有子进程的会话调它是空操作。
 */
export async function reclaimAgentSession(sessionId: number): Promise<void> {
  reviving.delete(sessionId);
  if (!registry.has(sessionId)) await closing.get(sessionId);
  const entry = registry.get(sessionId);
  if (entry !== undefined) await reclaim(sessionId, entry, false);
  await closing.get(sessionId);
}

/**
 * 删掉一个 agent-loop 会话的沙箱。子进程在的时候由它自己删;它被强杀过、或者服务重启之后没接着跑的
 * 会话,沙箱还留着。删不掉只记日志:Deskbox 会清掉闲置的沙箱。
 */
export async function deleteAgentSessionSandbox(
  config: AgentLoopConfig | undefined,
  session: AgentSessionRecord,
): Promise<void> {
  if (config === undefined || !usesAgentLoop(config, session) || session.baselines.length === 0) return;
  try {
    const { sessionSandbox } = await agentLoopTools();
    await sessionSandbox(sandboxOf(config, session), config.deskboxToken, session.baselines).destroy();
  } catch (error) {
    console.error(`[agent-session] 会话 ${session.id} 的沙箱没删掉:`, error);
  }
}

/** 这个会话的沙箱在哪、叫什么。名字带上建立时刻:几套部署共用一个 Deskbox 时,会话 id 会重。 */
function sandboxOf(config: AgentLoopConfig, session: AgentSessionRecord): Omit<SessionSandbox, "files"> {
  return {
    url: config.deskboxUrl,
    key: `multireviewer-session-${session.id}-${session.createdAt}`,
    target: config.deskboxTarget,
    ...(config.root === undefined ? {} : { root: config.root(session.id) }),
  };
}

/** 空闲满门槛:回收。上下文在库里,下一条消息自然重建(issue #335)。 */
async function reclaimIdle(sessionId: number, entry: RuntimeEntry): Promise<void> {
  const minutes = (entry.deps.idleReclaimMs ?? IDLE_RECLAIM_MS) / 60_000;
  console.log(`[agent-session] 会话 ${sessionId} 空闲满 ${minutes} 分钟,回收子进程`);
  await reclaim(sessionId, entry);
}

/**
 * 执行中连续静默满门槛:判死(issue #335)。杀进程、登记表摘掉,再以系统消息记下这一条
 * ——会话记录里得留着这一轮为什么断了,不然人只看到对话突然停住。
 */
function silenceDeath(sessionId: number, entry: RuntimeEntry): void {
  const minutes = SILENCE_TIMEOUT_MS / 60_000;
  console.error(`[agent-session] 会话 ${sessionId} 执行中连续 ${minutes} 分钟静默,判死`);
  const reclaimed = reclaim(sessionId, entry);
  // 接在这个会话还没落完的条目后面:这一条的 `parentId` 指的是最后一条记录,插到它们前面
  // 会让重建时算出一段旁支。agent-loop 的子进程退出之前还会落条目,等它收完。
  void (entry.agentLoop ? reclaimed : entry.recording)
    .then(() => recordSystemMessage(entry.deps, sessionId, SILENCE_ABORTED))
    .catch(logSystemMessageFailure);
}

/**
 * 这个会话此刻有没有常驻名额(issue #335)。已经常驻着的、以及还没满上限的都有;满了就回收
 * 最久空闲的那一个腾出来(它的上下文在库里),一个可回收的都没有时回 false——接口据此回 409。
 *
 * 空闲的定义与空闲回收闸同一份(spec #329):**没在跑、也没有排着的消息**。排着消息的那个
 * 会话还等着人回来让它接着跑,把它回收掉就是把别人的下一步推到重建之后(`rearm` 因此也不为
 * 它排回收闸)。
 */
export async function agentSessionSlot(sessionId: number): Promise<boolean> {
  if (registry.has(sessionId)) return true;
  // 正要自动接着跑的那几个占着名额。
  if (registry.size + reviving.size < MAX_RESIDENT_SESSIONS) return true;
  let idlest: { sessionId: number; entry: RuntimeEntry } | undefined;
  for (const [id, entry] of registry) {
    if (entry.status !== "idle" || entry.queue.length > 0) continue;
    if (idlest === undefined || entry.lastActiveAt < idlest.entry.lastActiveAt) {
      idlest = { sessionId: id, entry };
    }
  }
  if (idlest === undefined) return false;
  console.log(
    `[agent-session] 常驻名额已满,回收最久空闲的会话 ${idlest.sessionId} 给会话 ${sessionId} 腾位置`,
  );
  await reclaim(idlest.sessionId, idlest.entry);
  return true;
}

/**
 * 主进程自己往记录表里落一条 Pi 条目时,它的那三格底子(issue #337)。
 *
 * `parentId` 接在此刻最后一条记录上:重建时 Pi 顺着 `parentId` 上行,指空了就静默丢掉断点
 * 之前的全部历史(ADR 0031)。一次全量读记录在这里付得起——一个会话里主进程自己落记录只有
 * 几次,而面板每打开一次读的就是同一份。
 */
async function ownEntryBase(
  deps: AgentSessionRecordDeps,
  sessionId: number,
): Promise<{ id: string; parentId: string | null; timestamp: string }> {
  const store = deps.store;
  const last = (await store.listAgentSessionEntries(sessionId)).at(-1)?.entry as
    | { id?: unknown }
    | undefined;
  return {
    id: randomUUID(),
    parentId: typeof last?.id === "string" ? last.id : null,
    timestamp: new Date(deps.now()).toISOString(),
  };
}

/**
 * 基点更新之后的那两步(ADR 0034,issue #356):回收子进程,再落一条基点更新。调用方已经把会话
 * 基点换成新 sha、并判过会话空闲。
 *
 * **先回收再落**:活着的子进程要经 IPC 才接得上 Pi 内存里的链,而它马上要被杀掉,交给它的这一条
 * 可能来不及镜像回库。回收之后登记表上没有它,由主进程直接落库、`parentId` 接最后一条记录;
 * 下一条消息从记录惰性重建,工作树按新基点检出,这一条随整段记录进模型上下文。
 */
export async function recordAgentSessionBaselineUpdate(
  deps: AgentSessionRecordDeps,
  sessionId: number,
  update: { owner: string; repo: string; branch: string; from: string; to: string },
): Promise<void> {
  if (!registry.has(sessionId)) await closing.get(sessionId);
  const entry = registry.get(sessionId);
  if (entry !== undefined) await reclaim(sessionId, entry);
  await closing.get(sessionId);
  // 刚收拢的那个子进程还没落完的条目先落完:这一条要接在最后一条记录后面。
  await entry?.recording.catch(() => {});
  // 子进程早就没了而日志还在(进程崩过)时,照日志接着跑会漏掉这一条。
  await deps.store.deleteAgentSessionLog(sessionId);
  const repo = `${update.owner}/${update.repo}`;
  await recordEntry(deps.store, sessionId, {
    ...(await ownEntryBase(deps, sessionId)),
    type: "custom_message",
    customType: AGENT_SESSION_BASELINE_UPDATE_CUSTOM_TYPE,
    content: `${repo} 的会话基点从 ${update.from.slice(0, 7)} 更新到 ${update.to.slice(0, 7)}(分支 ${update.branch})。此前读过的这个仓库的代码已经换了,以新 commit 为准。`,
    details: { repo, branch: update.branch, from: update.from, to: update.to },
    display: true,
  });
}

/**
 * 回一次历史 Finding 查询(issue #338)。查询在这一侧做:子进程没有库连接,判断与落库都在
 * 这一层(ADR 0017 同律)。
 *
 * **恒回一条**——查不动时带上原因。子进程那边的工具调用在等这条消息,少回一次它就永远等
 * 下去。仓库在不在会话根内由子进程判(它手里就是那份清单),这里只查它问的那一个。
 */
async function answerFindingQuery(
  store: Store,
  child: SessionChild,
  requestId: string,
  query: RepoFindingQuery,
): Promise<void> {
  let result: SessionCommand;
  try {
    result = {
      kind: "finding-query-result",
      requestId,
      findings: await store.listRepoFindings(query, FINDING_QUERY_LIMIT),
    };
  } catch (error) {
    result = {
      kind: "finding-query-result",
      requestId,
      findings: [],
      failure: error instanceof Error ? error.message : String(error),
    };
  }
  child.send(result);
}

/**
 * 这个仓库生效知识集里两型各有多少条(issue #344)。进系统提示的目录那一行——陈述本身由
 * `query_knowledge` 按任务的范围取,子进程因此连这些文字都拿不到。
 */
async function repoKnowledgeCounts(
  store: Store,
  repoId: number,
): Promise<{ ruleCount: number; factCount: number }> {
  const entries = (await store.getRuleSet(repoId))?.rules ?? [];
  return {
    ruleCount: entries.filter((entry) => entry.type === "rule").length,
    factCount: entries.filter((entry) => entry.type === "fact").length,
  };
}

/**
 * 一次知识查询要回的两层条目(issue #344、#360)。
 *
 * 产品层按**名字**取:问到的术语名与决策标题各回整条,`relationships` 为真时仓库关系整段
 * 回——产品知识说的是这个产品是什么,没有仓库范围可收窄。仓库层取问到的那几个仓库的生效
 * 知识集,按作用范围与查询 glob 重叠筛(`scopesOverlap`)。
 *
 * 仓库层封顶在 `FINDING_QUERY_LIMIT`:与历史 Finding 查询同一个常量。产品层不封顶:它按
 * 名字取,问几个回几条(ADR 0035)。问到的仓库名不在这个会话的仓库里就当没问(子进程那一
 * 侧已经打回过)。
 */
export async function sessionKnowledge(
  store: Store,
  productId: number,
  repos: readonly ProductRepoRecord[],
  query: SessionKnowledgeQuery,
): Promise<SessionKnowledgeEntries> {
  const idByName = repoIdByName(repos);
  const askedIds = (query.repos ?? [])
    .map((name) => idByName.get(name))
    .filter((id): id is number => id !== undefined);
  const names = new Set(query.names ?? []);
  const nameById = repoNameById(repos);
  const nameOf = async (id: number): Promise<string> => {
    const known = nameById.get(id);
    if (known !== undefined) return known;
    const row = await store.getRepo(id);
    const name = row === undefined ? `#${id}` : `${row.owner}/${row.repo}`;
    nameById.set(id, name);
    return name;
  };
  const product = (await store.listProductKnowledge(productId))
    .filter((entry) =>
      entry.kind === "relationship" ? query.relationships === true : names.has(entry.name),
    )
    .map(toSessionKnowledge);
  // 问到的仓库按顺序取,与 `flatMap` 那一版同序:后面那道封顶砍的是末尾,顺序变了砍掉的
  // 就换了一批。
  const repoEntries: SessionKnowledgeEntries["repo"][number][] = [];
  for (const repoId of askedIds) {
    const matched = ((await store.getRuleSet(repoId))?.rules ?? []).filter((entry) =>
      scopesOverlap(entry.scope, query.pathGlob),
    );
    if (matched.length === 0) continue;
    const repo = await nameOf(repoId);
    for (const entry of matched) {
      repoEntries.push({
        repo,
        type: entry.type === "fact" ? ("fact" as const) : ("rule" as const),
        scope: entry.scope,
        statement: entry.statement,
      });
    }
  }
  return { product, repo: repoEntries.slice(0, FINDING_QUERY_LIMIT) };
}

/**
 * 写下、改写或撤回一条产品知识(issue #360)。形状在子进程那一侧判完,这里落库并把落库之后
 * 的那一条回给它——id 要回去,agent 之后按它改写或撤回。
 *
 * 改写与取代的目标不在这个产品下时回一句理由:那是 agent 抄错了 id,不是这一次写不进去。
 */
export async function writeSessionKnowledge(
  deps: AgentSessionRecordDeps,
  session: AgentSessionRecord,
  write: SessionKnowledgeWrite,
): Promise<{ entry?: SessionProductKnowledge; failure?: string }> {
  const store = deps.store;
  try {
    const entry = await store.writeProductKnowledge({
      productId: session.productId,
      kind: write.kind,
      name: write.kind === "relationship" ? "" : write.name,
      body: write.body,
      topic: write.kind === "term" ? write.topic : null,
      avoided: write.kind === "term" ? write.avoided : [],
      options: write.kind === "decision" ? write.options : null,
      consequences: write.kind === "decision" ? write.consequences : null,
      annotations: write.annotations,
      at: new Date(deps.now()).toISOString(),
      sessionId: session.id,
      ...(write.id === undefined ? {} : { id: write.id }),
      ...(write.supersedes === undefined ? {} : { supersedes: write.supersedes }),
    });
    return entry === undefined
      ? { failure: "no entry of this product has that id; read the ids back with query_knowledge" }
      : { entry: toSessionKnowledge(entry) };
  } catch (error) {
    // 同名那一条已经在(唯一索引)是 agent 唯一撞得到的那一档,换成它改得动的一句话;
    // 别的落库失败原样说出来。
    const message = error instanceof Error ? error.message : String(error);
    return {
      failure: message.includes("UNIQUE")
        ? `this product already has a ${write.kind} named ${write.name}; pass its entryId to rewrite it, or pick another name`
        : message,
    };
  }
}

/** 撤回一条产品知识(issue #360)。这个产品下没有这一条即一句理由。 */
export async function withdrawSessionKnowledge(
  deps: AgentSessionRecordDeps,
  session: AgentSessionRecord,
  entryId: number,
): Promise<{ failure?: string }> {
  const store = deps.store;
  return (await store.withdrawProductKnowledge(session.productId, entryId))
    ? {}
    : { failure: `no entry of this product has id ${entryId}; nothing was withdrawn` };
}

/**
 * 回一次知识查询(issue #344)。与历史 Finding 那一次同律:查询在这一侧做,**恒回一条**
 * ——查不动时带上原因,不然子进程那边的工具调用永远等下去。
 */
async function answerKnowledgeQuery(
  deps: { store: Store },
  child: SessionChild,
  productId: number,
  repos: readonly ProductRepoRecord[],
  requestId: string,
  query: SessionKnowledgeQuery,
): Promise<void> {
  let result: SessionCommand;
  try {
    result = {
      kind: "knowledge-query-result",
      requestId,
      entries: await sessionKnowledge(deps.store, productId, repos, query),
    };
  } catch (error) {
    result = {
      kind: "knowledge-query-result",
      requestId,
      entries: { product: [], repo: [] },
      failure: error instanceof Error ? error.message : String(error),
    };
  }
  child.send(result);
}

/**
 * 回一次产品 tracker 的读写(issue #361)。与上两对同律:判定、落库与措辞都在这一侧,
 * **恒回一条**——做不成时把原因说给模型,不然子进程那边的工具调用永远等下去。
 */
async function answerTrackerRequest(
  deps: AgentSessionRecordDeps,
  session: AgentSessionRecord,
  request: TrackerRequest,
): Promise<string> {
  const store = deps.store;
  try {
    return await runTrackerRequest(
      store,
      session.productId,
      session.id,
      request,
      new Date((deps.now ?? Date.now)()).toISOString(),
    );
  } catch (error) {
    return `could not reach this product's tracker: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** 写动作没做的理由,给模型看。 */
const NOT_RECORDED = "nothing was written: this conversation could not be saved. Tell the person to send the message again.";

/**
 * 等人说的那句话进了会话记录再动手。没进的话,服务一崩这句话会重跑,写动作就做了两遍;写不进去时
 * 因此不做,回 `refused`。
 */
async function afterRecorded<T>(entry: RuntimeEntry, act: () => Promise<T>, refused: T): Promise<T> {
  await entry.recording;
  return entry.unrecorded ? refused : act();
}

/** 这个仓库设置的默认分支(CONTEXT.md 默认分支,issue #350)。没设即 null。 */
async function configuredDefaultBranch(store: Store, repoId: number): Promise<string | null> {
  return (await store.getRepo(repoId))?.defaultBranch ?? null;
}

/**
 * 在会话根下按 `<owner>/<repo>` 各挂一棵一次性工作树。位置即工具面的判据——路径前缀就是
 * 仓库,圈根就是圈这个目录。会话根本身由 `boot` 先建:子进程拿它作 cwd,与这里并行起。
 *
 * 停在哪个 commit 由会话自己记的那一份说(issue #352):建会话时人按仓库选过基点,那一份
 * 就是这里检出的目标,空闲回收后重备因此停在同一个 commit 上,面板头部显示的与 agent 读的
 * 是同一份。会话上没记过的仓库(这一票之前建的会话)读生效的默认分支最新
 * (issue #350),读完一并记下来(issue #351):人与 agent 因此指得出读的是哪一份代码。
 *
 * **各仓库并行准备,等全部落定再判成败**(`allSettled` 而不是 `all`):一个仓库先失败时其余
 * 几棵可能还在检出,`all` 提前抛出之后才建出来的那几棵就没人收了。每棵建出来当场登记进
 * `entry.worktrees`,失败那条路上的 `letGo` 等 boot 落定之后一并放掉。
 */
async function prepareSessionRepos(
  deps: AgentSessionRuntimeDeps,
  session: AgentSessionRecord,
  repos: readonly ProductRepoRecord[],
  entry: RuntimeEntry,
  sessionRoot: string,
): Promise<{ repos: SessionRepoInput[] }> {
  const recorded = new Map(
    session.baselines.map((one) => [`${one.owner}/${one.repo}`, one] as const),
  );
  const prepareOne = async (repo: ProductRepoRecord) => {
    const ref = { owner: repo.owner, repo: repo.repo };
    const [repository, credentials] = await Promise.all([
      deps.forge.getRepository(ref),
      deps.forge.cloneCredentials(ref),
    ]);
    const clone = {
      cacheDir: deps.cacheDir,
      ref,
      cloneUrl: repository.cloneUrl,
      credentials,
    };
    // 没记过的仓库读生效默认分支的 head,来源种类因此是分支(issue #355)。
    const existing = recorded.get(`${repo.owner}/${repo.repo}`);
    let branch: string;
    let headSha: string;
    let kind: AgentSessionBaseline["kind"];
    if (existing !== undefined) {
      ({ branch, sha: headSha, kind } = existing);
    } else {
      const head = await defaultBranchHead(
        clone,
        repository,
        await configuredDefaultBranch(deps.store, repo.repoId),
      );
      branch = head.branch;
      headSha = head.sha;
      kind = "branch";
    }
    // agent-loop 的代码在沙箱里,由子进程按这份 commit 去取。
    if (!entry.agentLoop) {
      const worktree = await prepareWorktree({
        ...clone,
        headSha,
        baseSha: headSha,
        path: join(sessionRoot, repo.owner, repo.repo),
      });
      entry.worktrees.push(worktree);
    }
    return {
      input: {
        ...ref,
        role: repo.role,
        headSha,
        ...(await repoKnowledgeCounts(deps.store, repo.repoId)),
      } satisfies SessionRepoInput,
      baseline: { ...ref, sha: headSha, branch, kind } satisfies AgentSessionBaseline,
    };
  };
  const settled = await Promise.allSettled(repos.map(prepareOne));
  // 按输入顺序收:系统提示里的仓库清单顺序不变,报的是排在最前的那个失败原因。
  const done: Awaited<ReturnType<typeof prepareOne>>[] = [];
  for (const one of settled) {
    if (one.status === "rejected") throw one.reason;
    done.push(one.value);
  }
  // 整列一次写完:备到一半失败的那一次不落半份清单,下一条消息重试时从头再备一遍。
  const store = deps.store;
  await store.setAgentSessionBaselines(
    session.id,
    done.map((one) => one.baseline),
  );
  return { repos: done.map((one) => one.input) };
}

/**
 * 这个会话此前的全部记录,喂回子进程重建 Pi 会话用(ADR 0031,issue #335);另带上自检结论。
 *
 * 喂的是**全量**,不是「进上下文的那些」:`getSessionStats()` 按全部条目累加,只喂上下文视图
 * 会让用量在每次重建后从压缩点重新起算。链不完整时照样喂——Pi 按它自己的规则截断,会话上那个
 * 「前 N 条不在上下文」由读接口算给面板,不拒绝续谈。
 */
async function storedSession(
  store: Store,
  sessionId: number,
): Promise<{ entries: unknown[]; gap: number }> {
  return {
    entries: (await store.listAgentSessionEntries(sessionId)).map((record) => record.entry),
    gap: agentSessionContextGap(await store.agentSessionEntryLinks(sessionId)),
  };
}

/** 起这个会话的常驻子进程,建好 Pi 会话之后兑现。 */
async function boot(
  deps: AgentSessionRuntimeDeps,
  session: AgentSessionRecord,
  model: AgentSessionModel,
  repos: readonly ProductRepoRecord[],
  entry: RuntimeEntry,
): Promise<SessionChild> {
  // 会话根先建、随即 fork:子进程加载 Pi 模块的那两秒与下面准备仓库的那几秒重叠。子进程在
  // 收到 `open` 之前什么都不做(不读 cwd),而 IPC 消息在它挂上监听之前由 Node 缓着,`open`
  // 等仓库备好再发不会丢。
  const sessionRoot = mkdtempSync(join(tmpdir(), "multireviewer-session-root-"));
  entry.sessionRoot = sessionRoot;
  // 放在工作树之外,父进程在 close 后收掉;强杀同样不留子代理的任务与报告。
  const agentDir = mkdtempSync(join(tmpdir(), "multireviewer-session-agent-"));
  entry.agentDir = agentDir;
  const agentLoop = entry.agentLoop ? deps.agentLoop : undefined;
  const child: SessionChild =
    agentLoop === undefined
      ? fork(WORKER_PATH, {
          // cwd 是会话根。只设 Pi 的 cwd 不够:模型会拼出相对于编排进程目录的路径。
          cwd: sessionRoot,
          env: reviewerEnv(process.env, {
            [MODEL_API_KEY_ENV]: model.credential,
            [PI_AGENT_DIR_ENV]: agentDir,
          }),
          // 不继承父进程的 execArgv:worker 是普通脚本,在 `node --test` 下会被当成测试文件启动。
          execArgv: [],
          stdio: ["ignore", "inherit", "inherit", "ipc"],
        })
      : sessionHostsOf(agentLoop).seat();
  // 当场登记:准备仓库那几秒里收拢(删会话、排空、抢名额)要杀得到它。
  entry.child = child;
  child.once("close", () => {
    rmSync(agentDir, { recursive: true, force: true });
    // 收拢侧可能已经在等它(`closeAgentDir`),这一格因此只是让两边删的是同一份事实;
    // 谁先删都不报错,`force` 让后到的那一次是空操作。
    if (entry.agentDir === agentDir) entry.agentDir = undefined;
  });

  let ready: (() => void) | undefined;
  let failed: ((error: Error) => void) | undefined;
  const opened = new Promise<void>((resolve, reject) => {
    ready = resolve;
    failed = reject;
  });
  // 准备仓库那几秒里子进程就可能退出或 spawn 失败:那时还没人 await 它,不接住就是 unhandled
  // rejection。失败原因不丢——下面的 `await opened` 照样拿到它。
  opened.catch(() => {});

  child.on("message", (message: SessionWorkerMessage) => {
    // 每条回传都是活着的证据:静默闸从头再来(issue #335)。
    touch(session.id, entry);
    switch (message.kind) {
      case "ready":
        ready?.();
        return;
      case "entries": {
        // 图片块在这一步换成文件引用(issue #336):库里不存 base64,记录表因此不随图片长大。
        // **换在收到那一刻,不在落库那一刻**:`imageRefs` 是按投递顺序排的,而 `turn-end` 会
        // 把它清空——推迟到落库时换,这一批的图就被下一回合的消息认走了。
        // 是哪条消息也在此刻认:`turn-end` 要看还有谁没进记录。
        const batch = message.entries.map((one) => ({
          landed: landedMessage(entry, one),
          record: deflateImageBlocks(one, entry.imageRefs),
        }));
        // 接在这条链后面(spec #445):一批里顺序落,两批之间也不交错——条目的会话内序号由
        // 落库那一刻定,各自 `void` 出去就乱了。
        entry.recording = entry.recording
          .then(async () => {
            for (const { record, landed } of batch) {
              const stored = await recordEntry(deps.store, session.id, record, landed);
              if (!stored && landed !== undefined) entry.unrecorded = true;
            }
          })
          // 链断了就接不上下一批:`.then` 对一个已拒绝的 promise 直接跳过,这一条之后的条目
          // 会一条不落地全丢掉。`recordEntry` 自己兜住落库失败,这里兜的是它之外的(开库就
          // 开不起来),兜完让链回到可用。
          .catch((error: unknown) => {
            console.error(
              `[agent-session] 会话 ${session.id} 的记录链断了:`,
              error instanceof Error ? error.message : String(error),
            );
          });
        return;
      }
      case "survey-complete":
        void completeProductSurvey(deps, session).catch((error: unknown) =>
          console.error(`[agent-session] 会话 ${session.id} 记完成时刻失败:`, error),
        );
        return;
      case "queue":
        if (message.seq < entry.queueSeq) {
          console.debug(
            `[agent-session] 会话 ${session.id} 丢弃过期的队列现状(序号 ${message.seq} < ${entry.queueSeq})`,
          );
          return;
        }
        syncQueue(entry, message);
        return;
      case "log": {
        const landed = entry.sent.flatMap(({ id }) =>
          id !== undefined && message.rows.some((row) => row.data.includes(id)) ? [id] : [],
        );
        // 与 `entries` 同一条链:落完才回,子进程在那之前不往下走。
        entry.recording = entry.recording.then(async () => {
          let failure: string | undefined;
          try {
            const records = await deps.store.appendAgentSessionLog(
              session.id,
              message.rows,
              message.entries.map((one) => ({
                type: one.type,
                at: one.timestamp,
                entry: one,
                usage: agentSessionEntryUsage(one),
              })),
              landed,
            );
            if (landed.length > 0) entry.landed = true;
            entry.sent = entry.sent.filter(({ id }) => id === undefined || !landed.includes(id));
            for (const record of records) {
              publishAgentSessionRecord(agentSessionChannel(session.id), record);
            }
          } catch (error) {
            failure = error instanceof Error ? error.message : String(error);
            console.error(`[agent-session] 会话 ${session.id} 的提交日志落库失败:`, failure);
          }
          if (!child.connected) return;
          child.send(
            {
              kind: "log-stored",
              id: message.id,
              ...(failure === undefined ? {} : { failure }),
            } satisfies SessionCommand,
            () => {},
          );
        });
        return;
      }
      case "state":
        // 它之前的提交都在这条链上:链走到这里,确认的事已经落库。
        entry.recording = entry.recording.then(() =>
          confirm(entry, { seq: message.seq, idle: message.status !== "running" }),
        );
        // 过期判据与 `queue` 同一个。
        if (message.seq < entry.queueSeq) return;
        // 交出去的都落库了。
        entry.sent = [];
        entry.queue = [...message.queue].sort(
          (a, b) => Number(a.mode === "followUp") - Number(b.mode === "followUp"),
        );
        if (message.status === "running") return;
        // 在等人答题也是空闲:人发的下一条就是答案。
        entry.recording = entry.recording.then(() => {
          if (message.seq < entry.queueSeq) return;
          entry.status = "idle";
          entry.revived = false;
          rearm(session.id, entry);
          flushStream(session.id, entry);
        });
        return;
      case "delta":
        collectStream(session.id, entry, { text: message.text });
        return;
      case "tool":
        collectStream(session.id, entry, { tool: message.tool });
        return;
      case "subagent":
        collectStream(session.id, entry, { subagent: message.runs });
        return;
      case "retry":
        collectStream(session.id, entry, {
          retry: {
            attempt: message.attempt,
            maxAttempts: message.maxAttempts,
            delayMs: message.delayMs,
            errorMessage: message.errorMessage,
          },
        });
        return;
      case "retry-end":
        collectStream(session.id, entry, { retry: null });
        return;
      // 下面这几对请求-回应各自带 `requestId`,互相之间没有顺序:各走各的那一条链,不排队。
      case "finding-query":
        void answerFindingQuery(deps.store, child, message.requestId, message.query);
        return;
      case "knowledge-query":
        void answerKnowledgeQuery(
          deps,
          child,
          session.productId,
          repos,
          message.requestId,
          message.query,
        );
        return;
      case "knowledge-write":
        // 落库在这一侧(issue #360),与查询同律恒回一条:回不去的话那次工具调用永远等下去。
        void afterRecorded(entry, () => writeSessionKnowledge(deps, session, message.write), {
          failure: NOT_RECORDED,
        }).then((result) => {
          child.send({
            kind: "knowledge-write-result",
            requestId: message.requestId,
            ...result,
          });
        });
        return;
      case "knowledge-withdraw":
        void afterRecorded(entry, () => withdrawSessionKnowledge(deps, session, message.entryId), {
          failure: NOT_RECORDED,
        }).then((result) => {
          child.send({
            kind: "knowledge-write-result",
            requestId: message.requestId,
            ...result,
          });
        });
        return;
      case "tracker-request":
        void afterRecorded(entry, () => answerTrackerRequest(deps, session, message.request), NOT_RECORDED).then(
          (text) => child.send({ kind: "tracker-result", requestId: message.requestId, text }),
        );
        return;
      case "turn-end":
        // 接在记录链后面(spec #445 第二段):置成空闲的那一刻起下一条消息就开跑,而这一回合
        // 最后那一批条目还排在链上等着落库。库是异步的之后这两件事会真撞上——下一回合的条目
        // 会抢在上一回合前面拿到序号。
        entry.recording = entry.recording.then(() => {
          entry.status = "idle";
          // 没进记录又没在排队的:还没轮到它,这一回合就停了或者坏了。留在队里,下次开跑时投。
          entry.queue.unshift(...entry.sent.filter((sent) => !entry.queue.includes(sent)));
          confirm(entry, { seq: entry.queueSeq, idle: true });
          // 这一回合投出去的图都该被认领过了。没认领的不留到下一回合:那只会把图串到别的消息上。
          entry.imageRefs.length = 0;
          // 闸换档:执行中计静默,空闲计回收(issue #335)。
          rearm(session.id, entry);
          // 这一回合的最后一截流式内容该出去了:下一次开跑之前不会再有帧把窗口推开。
          flushStream(session.id, entry);
          if (message.failure !== undefined) {
            console.error(`[agent-session] 会话 ${session.id} 这一回合失败:${message.failure}`);
          }
        });
        return;
      case "failed":
        // 照日志开不起来(比如升级之后读不懂旧日志):收尾时丢掉它,下一条消息从会话记录重建。
        entry.unopenable = true;
        failed?.(new Error(message.failure));
        return;
      case "heartbeat":
        return;
    }
  });
  child.on("error", (error) => failed?.(error));
  child.on("exit", (code, signal) => {
    // 子进程没了就从登记表上摘掉:下一条消息从记录表惰性重建一个(issue #335)。
    if (registry.get(session.id) === entry) registry.delete(session.id);
    clearTimers(entry);
    confirm(entry, undefined);
    // 开起来之前就没了的那一种由 `coldStart` 收尾。
    if (entry.agentLoop && entry.opened && !entry.disposed) {
      entry.disposed = true;
      afterLoss(session.id, model, entry, WORKER_LOST);
      void letGo(entry).catch(() => {});
    }
    failed?.(
      new Error(
        signal === null ? `子进程退出,退出码 ${code}` : `子进程被信号 ${signal} 终止`,
      ),
    );
  });

  const prepared = await prepareSessionRepos(deps, session, repos, entry, sessionRoot);
  // 备工作树那段时间里这个会话被收拢了:这一个子进程没人再用得上。会话根与工作树由收拢那一路
  // 的 `letGo` 放掉(它等 boot 落定再动手)。监听早已挂上,`error` 不会成 uncaughtException。
  if (entry.disposed) {
    killChild(child);
    throw new Error("会话已经收拢");
  }

  /*
   * 大附件铺回会话根。会话根每次都是新的临时目录,而记录里的用户消息只写着 `attachments/`
   * 下的相对路径:不铺,重建之后那条消息指向的文件就不存在了。整份铺一遍——出过的附件都可能
   * 被历史消息指着,铺一份副本也不算贵。
   */
  const files = (await deps.store.listAgentSessionFiles(session.id)).map(agentSessionFileRef);
  if (agentLoop === undefined) provisionAgentSessionAttachments(sessionRoot, files);

  // 重建:整段记录原样喂回去(issue #335)。新会话那一次是空数组,与不给等价。
  const stored = await storedSession(deps.store, session.id);
  const productName = await productHeading(deps.store, session.productId);
  if (stored.gap > 0) {
    console.warn(
      `[agent-session] 会话 ${session.id} 的记录有缺损,重建后前 ${stored.gap} 条不在上下文里`,
    );
  }
  const log = agentLoop === undefined ? [] : await deps.store.loadAgentSessionLog(session.id);
  // 上一个进程没做完的那一步先接着做。
  if (log.length > 0) entry.landed = true;
  const command: SessionCommand = {
    kind: "open",
    request: {
      sessionRoot,
      productName,
      purpose: session.purpose,
      repos: prepared.repos,
      productKnowledge: await activeProductKnowledge(deps.store, session.productId),
      runtimeModel: model.runtimeModel,
      ...(model.thinkingLevel === undefined ? {} : { thinkingLevel: model.thinkingLevel }),
      ...(stored.entries.length === 0 ? {} : { entries: stored.entries }),
      ...(agentLoop === undefined
        ? {}
        : {
            agentLoop: {
              log,
              sandbox: { ...sandboxOf(agentLoop, session), files },
              apiKey: model.credential,
              agentDir,
            },
          }),
    },
  };
  child.send(command, (error) => {
    if (error !== null) failed?.(new Error(`无法向子进程投递任务: ${error.message}`));
  });
  await opened;
  return child;
}

/** 开跑:按给的顺序把这几条交给子进程,第一条立刻开跑,后面的进它的队列。 */
function startRun(
  sessionId: number,
  entry: RuntimeEntry,
  messages: readonly AgentSessionQueuedMessage[],
): void {
  entry.status = "running";
  entry.started = true;
  entry.landed = false;
  entry.unrecorded = false;
  // 闸换档:这一刻起计的是执行中的连续静默(issue #335)。
  touch(sessionId, entry);
  for (const message of messages) sendMessage(entry, message);
}

/** 把一条消息交给子进程。 */
function sendMessage(entry: RuntimeEntry, message: AgentSessionQueuedMessage): void {
  const { id = randomUUID() } = message;
  entry.delivered.add(id);
  // Pi 引擎停止之后重投的那几条已经在里面了。
  if (!entry.sent.includes(message)) entry.sent.push(message);
  sendCommand(entry, { kind: "prompt", ...message, id, seq: ++entry.queueSeq });
  entry.imageRefs.push(...(message.images ?? []));
}

/**
 * 会话空闲时把一条消息投出去并开跑。**同步登记「在跑」**:接口已经回了 202,而下一条消息要
 * 在这一刻就看得到它在跑——登记晚一拍,两条消息就会同时开跑。
 *
 * 子进程还没起来的那一次连带把它起出来(回收过、判死过与服务刚重启都走这一条,issue #335):
 * 开跑时按库里排着的顺序投,先前留着的在这一条前面;开跑之后、建好之前到的先攒着(`sendCommand`),
 * 建好之后按顺序补发。空闲时两种模式都等同直接开跑,`mode` 只在执行中才有分别(spec #329)。
 *
 * 几条消息同时到、各自都看到会话空闲时,只有头一条开跑,其余的与执行中到的同一待遇。
 *
 * 辅助模型每次开跑都取当前值(ADR 0029):与子进程此刻用的那一个不同时,落一条系统消息、
 * 回收它、用新模型重建——一个会话的上下文可以续,模型不能半路换着跑。
 */
export function deliverAgentSessionMessage(
  deps: AgentSessionRuntimeDeps,
  session: AgentSessionRecord,
  /** 已经受理:库里有它那一行。 */
  message: AgentSessionQueuedMessage,
  model: AgentSessionModel,
  repos: readonly ProductRepoRecord[],
  /** 这一条是等着人答的那一轮提问的答案(issue #406):它排在留存的排队消息前面。 */
  first = false,
): void {
  const key = modelKey(model);
  const name = modelName(model);
  const existing = registry.get(session.id);
  if (existing?.status === "running") return enqueue(existing, message);
  if (existing !== undefined && existing.modelKey === key) {
    // agent-loop 的子进程自己留着排队消息,再发一遍就成了两条。
    const held = existing.agentLoop ? [] : existing.queue.splice(0);
    startRun(session.id, existing, first ? [message, ...held] : [...held, message]);
    return;
  }
  // 换模型那一条系统消息要在重建**之前**落库:`boot` 把整段记录喂回去,晚一步它就进不了
  // 这一次的上下文。接在刚收拢那个子进程还没落完的条目后面,`parentId` 才指得对。
  let switched: Promise<unknown> | undefined;
  if (existing !== undefined) {
    // 收拢不等在这里:这个函数得同步登记「在跑」。登记表的摘除在 `reclaim` 第一个 `await`
    // 之前就跑完了,下面那一句 `registry.set` 因此仍是「先删后设」。
    switched = reclaim(session.id, existing)
      .then(() => existing.recording)
      .catch(() => {})
      .then(() =>
        recordSystemMessage(
          deps,
          session.id,
          existing.modelName === name
            ? `辅助模型 ${name} 的运行规格已更新,会话已重建。`
            : `辅助模型从 ${existing.modelName} 换成 ${name},会话已用新模型重建。`,
        ),
      );
  }
  coldStart(deps, session, model, repos, message, switched);
}

/**
 * 接着跑上一个进程没跑完的 agent-loop 会话:服务启动时对每个留着提交日志或排队消息的会话调一次。
 * 已经有人发了消息把它起起来的那个不动——那个子进程照的是同一份日志。
 */
export function resumeAgentSession(
  deps: AgentSessionRuntimeDeps,
  session: AgentSessionRecord,
  model: AgentSessionModel,
  repos: readonly ProductRepoRecord[],
): void {
  if (!registry.has(session.id)) coldStart(deps, session, model, repos, undefined, undefined);
}

/** 登记一个会话并把它的子进程起出来。`switched` 是还没收完的上一个子进程。 */
function coldStart(
  deps: AgentSessionRuntimeDeps,
  session: AgentSessionRecord,
  model: AgentSessionModel,
  repos: readonly ProductRepoRecord[],
  message: AgentSessionQueuedMessage | undefined,
  switched: Promise<unknown> | undefined,
  revived = false,
): void {
  const key = modelKey(model);
  const name = modelName(model);
  const entry: RuntimeEntry = {
    deps,
    agentLoop: usesAgentLoop(deps.agentLoop, session),
    status: "running",
    lastActiveAt: deps.now(),
    modelKey: key,
    modelName: name,
    cancelTimer: undefined,
    child: undefined,
    booting: undefined,
    sessionRoot: undefined,
    agentDir: undefined,
    worktrees: [],
    // 留存的那几条在下面那条链里补进来(取它要读库)。
    queue: [],
    queueSeq: 0,
    opened: false,
    started: false,
    sent: [],
    delivered: new Set(),
    trigger: message,
    landed: false,
    unrecorded: false,
    awaiting: new Set(),
    revived,
    unopenable: false,
    pending: [],
    imageRefs: [],
    disposed: false,
    retainedCleared: false,
    recording: Promise.resolve(),
    stream: { text: "", tool: undefined, subagent: undefined, retry: undefined, timer: undefined },
  };
  // **登记仍是同步的**:接口已经回了 202,下一条消息要在这一刻就看得到它在跑(状态在字面量
  // 里就是 `running`)。读库那几步排在下面那条链上——它们只欠一个微任务,而微任务在事件循环
  // 回到 I/O 之前就排空了,下一个 HTTP 请求插不进来。
  registry.set(session.id, entry);
  // 此刻就取:等的是上一个子进程的收尾,这一个自己也可能中途被收掉。
  const previous = closing.get(session.id);
  const booting = (async () => {
    await switched;
    await previous;
    // 库里排着的顺序就是投递的顺序。同时到的几条各有各的请求,谁先走到这里都一样。
    let waiting = message === undefined ? [] : [message];
    try {
      const rows = await deps.store.claimAgentSessionPendingMessages(session.id);
      // 服务启动时自己接着跑的那一种:人点了停止之后留着的不投。
      const last = message === undefined ? rows.findLastIndex(({ resume }) => resume) : rows.length;
      waiting = rows.slice(0, last + 1).map(queuedMessage);
      // 受理之后、登记之前人清空过:清的是排队的,触发的这一条照跑。
      if (message !== undefined && !rows.some(({ id }) => id === message.id)) waiting.push(message);
    } catch (error) {
      // 取不出来照样开跑(issue #463):那几条仍在库里,下一次冷启动再取——代价是这一次它们排到了
      // 这一条后面。
      console.error(
        `[agent-session] 会话 ${session.id} 的留存消息取不出来,先投这一条:`,
        error instanceof Error ? error.message : String(error),
      );
    }
    // 上面两次 `await` 里被收拢了:子进程不再起,这几条都还在库里。
    if (entry.disposed) throw new Error("会话已经收拢");
    // 取的途中人清空过:只剩触发的那一条与清空之后到的。
    if (entry.retainedCleared) {
      const kept = new Set([message?.id, ...entry.queue.map(({ id }) => id)]);
      waiting = waiting.filter(({ id }) => kept.has(id));
    }
    const read = new Set(waiting.map(({ id }) => id));
    const all = [...waiting, ...entry.queue.filter(({ id }) => !read.has(id))];
    // 触发的那一条之后的在镜像里看得见。
    const at = message === undefined ? all.length : all.findIndex(({ id }) => id === message.id);
    entry.queue = all.slice(at + 1);
    startRun(session.id, entry, all);
    return boot(deps, session, model, repos, entry);
  })();
  entry.booting = booting;
  void booting
    .then((child) => {
      entry.opened = true;
      const pending = entry.pending.splice(0, entry.pending.length);
      for (const command of pending) child.send(command);
    })
    .catch((error: unknown) => {
      // 起不来就把登记摘掉,下一条消息重试。已经备出来的工作树与会话根照样要放掉——备到一半
      // 失败的那一次留下的目录没人再来收。
      if (registry.get(session.id) === entry) registry.delete(session.id);
      clearTimers(entry);
      killChild(entry.child);
      void letGo(entry).catch(() => {
        // 放不掉就留着:这一条路上已经有一个失败原因要报,再盖一层只会把它埋掉。
      });
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`[agent-session] 会话 ${session.id} 的子进程起不来:`, reason);
      // 以系统消息记下这一条(与静默判死同一个写法):接口早在 202 那一刻就回了,失败原因
      // 只进日志的话,人看到的是一条发出去却永远没有回音的消息。**排空那一路不记**:那一下
      // 起不来是收拢本身,「被排空中止」已经说了同一件事。
      if (entry.disposed) return;
      if (entry.agentLoop) {
        entry.disposed = true;
        afterLoss(session.id, model, entry, `${BOOT_FAILED}${reason}`);
        return;
      }
      void recordSystemMessage(deps, session.id, `${BOOT_FAILED}${reason}`).catch(
        logSystemMessageFailure,
      );
    });
}

/**
 * 执行中把一条消息按模式排进队列(issue #334)。
 *
 * 这一条不解析仓库与辅助模型:子进程已经开着,那两样是开跑时取的值。会话不在跑时不会走到
 * 这里——接口按状态分流。受理那一笔写库的途中子进程可能没了,那时它留在库里,下次开跑时投递。
 */
export async function queueAgentSessionMessage(
  sessionId: number,
  /** 已经受理:库里有它那一行。 */
  message: AgentSessionQueuedMessage,
  at: number,
): Promise<void> {
  // 上一个子进程还在收尾时等它:它手上的消息是先说的。
  if (!registry.has(sessionId)) await closing.get(sessionId);
  const entry = registry.get(sessionId);
  if (entry === undefined) return;
  entry.lastActiveAt = at;
  enqueue(entry, message);
}

/**
 * 把一条消息排进在跑的会话。镜像先记上:接口已经回了 202,面板紧接着读排队列表就该看得到它,
 * 子进程的 `queue_update` 到了再对齐。
 */
function enqueue(entry: RuntimeEntry, message: AgentSessionQueuedMessage): void {
  // 开跑那一刻从库里读到了这一条:已经投过。
  if (message.id !== undefined && entry.delivered.has(message.id)) return;
  // 插话排在排队之前,与子进程报来的队列同一个次序(`syncQueue`):Pi 在回合边界先取插话,
  // 排队的要等 agent 本来要停的那一刻,这就是它们实际的投递顺序。
  const firstFollowUp = entry.queue.findIndex((queued) => queued.mode === "followUp");
  if (message.mode === "steer" && firstFollowUp !== -1) {
    entry.queue.splice(firstFollowUp, 0, message);
  } else {
    entry.queue.push(message);
  }
  // 还没开跑:只记镜像,开跑时连同库里排着的按顺序发出。
  if (entry.started) sendMessage(entry, message);
}

/** 子进程多久没确认停止或清空就不再等它。 */
const CONFIRM_TIMEOUT_MS = 10_000;

function confirm(entry: RuntimeEntry, state: { seq: number; idle: boolean } | undefined): void {
  for (const check of [...entry.awaiting]) check(state);
}

/**
 * 等子进程报来:序号 `seq` 为止的指令都做完并落了库,`idle` 还要求会话停下来了。子进程没了,或者开起来
 * 之后到时限还没报,回 false。
 */
function confirmation(entry: RuntimeEntry, wanted: { seq: number; idle: boolean }): Promise<boolean> {
  return new Promise((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    const settle = (confirmed: boolean) => {
      clearTimeout(timer);
      entry.awaiting.delete(check);
      resolve(confirmed);
    };
    const check = (state: { seq: number; idle: boolean } | undefined) => {
      if (state === undefined) settle(false);
      else if (state.seq >= wanted.seq && (state.idle || !wanted.idle)) settle(true);
    };
    entry.awaiting.add(check);
    void Promise.resolve(entry.booting)
      .catch(() => {})
      .then(() => {
        if (entry.awaiting.has(check)) timer = setTimeout(() => settle(false), CONFIRM_TIMEOUT_MS).unref();
      });
  });
}

/**
 * 整队清空(issue #334)。Pi 不支持单条撤回,因此只有这一个动作。
 *
 * 子进程已经被回收的那一档清的是落库的那一份(issue #335):不清它,下次发消息时这几条照样
 * 投出去,而人刚刚明明点了清空。
 *
 * agent-loop 的子进程没了而日志还在时,日志里排着的那几条也清掉,没做完的那一步不动。
 *
 * 返回时已经落库:日志由子进程写,因此等它确认;它没确认就没了的,由这一侧清日志。
 */
export async function clearAgentSessionQueue(store: Store, sessionId: number): Promise<void> {
  if (!registry.has(sessionId)) await closing.get(sessionId);
  const entry = registry.get(sessionId);
  if (entry === undefined) return whileClosing(sessionId, clearStoredQueue(store, sessionId));
  // 清掉的那几条带的图也不再等着被认领(issue #336):留着会被这一回合后面那条消息的图片块
  // 认走,对话里就配错了图。
  const dropped = new Set(entry.queue.flatMap((queued) => queued.images ?? []));
  entry.imageRefs = entry.imageRefs.filter((ref) => !dropped.has(ref));
  // 还没开起来时按排队的效果算:开跑那一条不动。
  const { queue, opened, started, trigger } = entry;
  const kept = entry.sent.filter((message, at) => (opened ? !queue.includes(message) : at === 0));
  const idsOf = (messages: readonly AgentSessionQueuedMessage[]) =>
    messages.flatMap(({ id }) => id ?? []);
  const which = started
    ? { only: idsOf([...queue, ...entry.sent.filter((message) => !kept.includes(message))]) }
    : // 还没开跑:留存还在库里或正被取出,镜像里没有它们。
      { except: idsOf([...kept, ...(trigger === undefined ? [] : [trigger])]) };
  entry.sent = kept;
  entry.queue = [];
  if (!started) entry.retainedCleared = true;
  // 队列空了:空闲着的这个会话从此刻起计回收(issue #335)。
  rearm(sessionId, entry);
  if (!entry.agentLoop) {
    sendCommand(entry, { kind: "clear-queue" });
    return store.dropAgentSessionPendingMessages(sessionId, which);
  }
  const seq = ++entry.queueSeq;
  const cleared = confirmation(entry, { seq, idle: false });
  sendCommand(entry, { kind: "clear-queue", seq });
  await store.dropAgentSessionPendingMessages(sessionId, which);
  // 还没开起来、又没有日志:排着的都在上面删掉的那张表里。
  if (!opened && !(await store.listUnfinishedAgentSessions({ logged: true })).includes(sessionId)) return;
  if (await cleared) return;
  await withoutChild(sessionId, entry, async () => {
    await settleLog(sessionId, entry, true);
    await clearStoredLog(store, sessionId);
  });
}

/** 子进程没确认就没了,或者不再等它:收掉它,等它收完尾,再由这一侧照库里的状态做 `work`。 */
function withoutChild(
  sessionId: number,
  entry: RuntimeEntry,
  work: () => Promise<void>,
): Promise<void> {
  if (registry.get(sessionId) === entry) registry.delete(sessionId);
  reviving.delete(sessionId);
  // 它自己没了的那一种已经在收尾。
  const settling = closing.get(sessionId);
  entry.disposed = true;
  clearTimers(entry);
  killChild(entry.child);
  void letGo(entry).catch(() => {});
  return whileClosing(sessionId, Promise.resolve(settling).then(work));
}

/** 清掉一个没有子进程的会话排着的消息。 */
async function clearStoredQueue(store: Store, sessionId: number): Promise<void> {
  await clearStoredLog(store, sessionId);
  await store.putAgentSessionPendingMessages(sessionId, []);
}

/** 清掉提交日志里排着的消息。 */
async function clearStoredLog(store: Store, sessionId: number): Promise<void> {
  const log = await store.loadAgentSessionLog(sessionId);
  if (log.length === 0) return;
  const { clearQueuedMessages } = await agentLoopTools();
  await clearQueuedMessages({
    load: async () => log,
    // 撤下排着的消息不产生会话记录。
    append: async (rows) => void (await store.appendAgentSessionLog(sessionId, rows, [])),
  });
}

/**
 * 停止(issue #334):只中止当前这一步。排队消息留着,人下次发消息时投递,服务重启也不自己跑;被中止的
 * 回复与「人点了停止」那条系统消息落进会话记录。
 *
 * 返回时已经落库。子进程还没开起来,或者没确认就没了,由这一侧照库里的状态停。
 *
 * 回 false 即空操作——会话空闲时没有「当前这一步」可中止,那不是错误,接口照样回 200。
 */
export async function stopAgentSession(sessionId: number): Promise<boolean> {
  const entry = registry.get(sessionId) ?? reviving.get(sessionId);
  if (entry === undefined || entry.status !== "running") return false;
  const { store } = entry.deps;
  // 没确认的那一刻就接手,中间不让下一条消息插进来照着旧日志开跑。
  const alive = entry.opened && registry.get(sessionId) === entry;
  const stopping = alive
    ? confirmation(entry, { seq: entry.queueSeq, idle: true }).then((stopped) =>
        stopped ? undefined : stopStored(sessionId, entry),
      )
    : stopStored(sessionId, entry);
  if (alive) sendCommand(entry, { kind: "stop" });
  await Promise.all([stopping, store.holdAgentSessionPendingMessages(sessionId)]);
  return true;
}

/**
 * 不靠子进程把一个会话停下来:丢掉日志里没做完的那一步,日志里排着的放回排队消息。当前那一条还没进
 * 会话记录的话由这一侧记上——人说过它,而它不该再跑。
 */
function stopStored(sessionId: number, entry: RuntimeEntry): Promise<void> {
  const { deps } = entry;
  return withoutChild(sessionId, entry, async () => {
    await settleLog(sessionId, entry, false);
    const current = entry.started
      ? entry.sent.find((sent) => !entry.queue.includes(sent))
      : entry.trigger;
    if (current !== undefined && !entry.landed) {
      const base = await ownEntryBase(deps, sessionId);
      const content = [{ type: "text", text: sentText(current) }, ...(current.images ?? [])];
      const message = { role: "user", content, timestamp: deps.now() };
      await recordEntry(deps.store, sessionId, { ...base, type: "message", message }, current.id);
    }
    await recordSystemMessage(deps, sessionId, STOPPED_BY_PERSON);
  });
}

/** 等这个子进程退出,或等到上限。回 true 即它自己退了。 */
function exited(child: SessionChild, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/**
 * 排空:停掉全部会话子进程并释放它们占的磁盘(issue #335)。SIGTERM 那一处与测试收尾都调它。
 *
 * 在跑的那些**立即中止**:经 IPC 下一条排空指令,子进程中止当前这一步、把被中止的回复镜像
 * 出来就退出;等它退出(有宽限期,退不掉就强杀),再落一条「被排空中止」的系统消息——发版不
 * 该被一段长对话拖住,而人第二天回来要看得见这一轮为什么断了。排着的消息先落库,重启后人
 * 下次发消息时一并投递。
 *
 * 子进程不随父进程退出:它的 IPC 通道会让父进程的事件循环活着,留着不收会让退出挂住。
 */
export async function disposeAgentSessions(): Promise<void> {
  reviving.clear();
  const entries = [...registry.entries()];
  registry.clear();
  // 先全部记成已收拢:轮到之前自己没了的那个不另收一次尾,它的消息只由下面那一处落库。
  for (const [, entry] of entries) {
    if (!entry.agentLoop) continue;
    entry.disposed = true;
    clearTimers(entry);
  }
  for (const [sessionId, entry] of entries) {
    entry.disposed = true;
    clearTimers(entry);
    if (entry.agentLoop) {
      // 在跑的不中止:停在此刻,日志与沙箱留给下一个进程接着跑。别的与空闲回收同一条路。
      if (entry.status !== "running") await closeAgentLoop(sessionId, entry, true);
      else {
        if (!(await drainChild(entry, true))) {
          console.warn(`[agent-session] 会话 ${sessionId} 的子进程没按时退出,强杀`);
        }
        await entry.booting?.catch(() => {});
        await settleLog(sessionId, entry, true).catch((error: unknown) =>
          console.error(`[agent-session] 会话 ${sessionId} 的提交日志没收尾:`, error),
        );
      }
      await letGo(entry);
      continue;
    }
    const child = entry.child;
    // 还没 `open` 的子进程手上没有回合可中止,直接强杀(与它还没 fork 时的收拢同一结局)。
    if (entry.status === "running" && entry.opened && child !== undefined) {
      child.send({ kind: "drain" } satisfies SessionCommand, () => {
        // 通道已经断了:下面的强杀兜住它。
      });
      if (!(await exited(child, DRAIN_EXIT_GRACE_MS))) {
        console.warn(`[agent-session] 会话 ${sessionId} 的子进程没按时退出,强杀`);
      }
      // 子进程临走前镜像回来的那几条先落完:这一条是这一轮的最后一条记录,插到它们前面会让
      // 重建时算出一段旁支。
      await entry.recording.catch(() => {});
      await recordSystemMessage(entry.deps, sessionId, DRAIN_ABORTED);
    }
    killChild(child);
    await letGo(entry);
  }
  // 刚好自己没了的那几个:没落库的消息还在收尾。
  await Promise.all(closing.values());
}
