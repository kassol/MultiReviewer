/**
 * Reviewer、规则 agent 与合并 agent 三个子进程共用的会话构件(issue #209)。
 *
 * 三条链路的会话形状不同,读文件这件事却是同一件:只认工作副本里的路径,每行带号交给
 * 模型。规则条目在 prompt 里的行格式同样共用一份——几边写的是同一个 `[id] (scope)`,
 * 分成几份只会让某一天其中一边悄悄改掉。会话跑起来之前那一套运行时、以及从建会话到
 * 进程退出的那一段同理。
 */
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

import {
  type AgentSession,
  type AgentSessionEventListener,
  createAgentSession,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  DefaultResourceLoader,
  defineTool,
  type InlineExtension,
  type ModelRuntime,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import type { ThinkingLevel } from "../config.ts";
import type {
  ProductKnowledgeContents,
  ProjectFact,
  ReviewerUsage,
  ReviewRule,
} from "../review/finding.ts";
import { MODEL_API_KEY_ENV, PI_AGENT_DIR_ENV, redactModelCredential } from "./env.ts";
import { isolatedPinnedModelRuntime } from "./model-runtime.ts";
import type { RuntimeModel } from "./model-service-runtime.ts";

/**
 * 只读靠允许清单强制:未列出的工具 Pi 不会注册,模型没有写入的调用路径。两个子进程与
 * 取证子代理的工具面同以这四样为基础,分成三份只会让某一天其中一处悄悄多出一个能写的
 * 工具。Reviewer 在此之上另有受控 git 工具(`git-tool.ts`),它是自定义工具,进不了
 * 取证子代理的工具面——那是 pi-subagents 另建的一个会话,只认自己 agent 定义里的清单。
 *
 * `read` 在清单里,但两个子进程实际注册的是下面那个带行号的自定义实现——customTools
 * 同名覆盖内建。取证子会话没有这份 customTools,拿到的是 Pi 的内建 `read`。
 */
export const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"] as const;

/**
 * worktree 内文件的行数组。路径出圈或读不出来返回 undefined,交给调用方措辞。
 *
 * 包含判定按 realpath 之后的真实位置做,不是词法路径:被审仓库可以提交一个指向圈外的
 * 符号链接,词法上它就在 worktree 里,`readFileSync` 却会跟着链接读到圈外的文件。根也要
 * realpath——macOS 的 tmpdir 本身就是符号链接,只解析一侧会把全部合法路径误拒。
 */
export function fileLines(worktreePath: string, file: string): string[] | undefined {
  let root: string;
  let abs: string;
  try {
    root = realpathSync(resolve(worktreePath));
    abs = realpathSync(resolve(root, file));
  } catch {
    // 文件不存在时 realpath 就抛:与"读不出来"同一档,被删的文件本来就该走 undefined。
    return undefined;
  }
  if (!abs.startsWith(root + sep)) return undefined;
  let content: string;
  try {
    content = readFileSync(abs, "utf8");
  } catch {
    return undefined;
  }
  const lines = content.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** 与 Pi 内建 read 的默认截断同一量级,防止一次读取撑爆审查会话的上下文。 */
const MAX_LINES = 1000;
const MAX_BYTES = 48 * 1024;

/**
 * 把文件内容渲染成 `N: content` 的带号文本。`offset` 是 1-indexed 起始行。
 *
 * Pi 内建的 `read` 返回裸内容,模型报 Finding 时只能自己数行,实测在 55 行的文件上就会
 * 数偏(PR #3 里 RCE 评论挂到了别的函数上)。成熟实现的共同做法是让行号可抄不可数:
 * pr-agent 与 ai-pr-reviewer 在 diff 每行预打行号,claude-code-action 靠 Read 工具自带的
 * cat -n 前缀。这里取后一种,worker 用它注册同名工具覆盖内建。
 *
 * 行号前缀不对齐、不补零:模型抄号不需要对齐,少一格是一格 token。
 */
export function numberedRead(content: string, offset?: number, limit?: number): string {
  const lines = content.split("\n");
  // 结尾换行符 split 出的尾部空串是幽灵行,cat -n 也不数它。
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();

  const start = offset === undefined ? 1 : offset;
  if (!Number.isInteger(start) || start < 1) {
    throw new Error(`offset 必须是 1 起的整数: ${offset}`);
  }
  if (start > lines.length) {
    throw new Error(`Offset ${start} is beyond end of file (${lines.length} lines total)`);
  }

  const requestedEnd =
    limit === undefined ? lines.length : Math.min(start + limit - 1, lines.length);
  const cappedEnd = Math.min(requestedEnd, start + MAX_LINES - 1);

  const out: string[] = [];
  let bytes = 0;
  let end = start - 1;
  for (let n = start; n <= cappedEnd; n += 1) {
    const numbered = `${n}: ${lines[n - 1]}`;
    bytes += Buffer.byteLength(numbered, "utf8") + 1;
    if (bytes > MAX_BYTES && out.length > 0) break;
    out.push(numbered);
    end = n;
  }

  if (end < lines.length) {
    // 措辞照 Pi 内建工具:模型见过这个提示,知道怎么续读。
    out.push("", `[Showing lines ${start}-${end} of ${lines.length}. Use offset=${end + 1} to continue.]`);
  }
  return out.join("\n");
}

/**
 * 覆盖 Pi 内建的 read:内建实现返回裸内容,模型只能自己数行,行号漂移就从这来。
 * schema 与内建一致,模型的使用习惯不变,唯一区别是每行带 `N: ` 前缀。
 *
 * `extraRoots` 是除工作副本之外也放行的几个根(issue #364):会话 skill 铺在 agentDir 里,
 * 而 Pi 在系统提示里给的是它们的绝对路径并叮嘱「用 read 打开」——不放行这一段,模型看得见
 * skill 的名字却读不到正文。一个根一个根试,命中哪个就读哪个。
 */
export function numberedReadTool(worktreePath: string, extraRoots: readonly string[] = []) {
  const roots = [worktreePath, ...extraRoots];
  return defineTool({
    name: "read",
    label: "Read",
    description:
      "Read the contents of a text file. Every line is prefixed with its 1-indexed line number, like `12: code`. Output is truncated for large files; use offset/limit to continue.",
    parameters: Type.Object({
      path: Type.String({ description: "Path to the file to read (relative or absolute)" }),
      offset: Type.Optional(
        Type.Number({ description: "Line number to start reading from (1-indexed)" }),
      ),
      limit: Type.Optional(Type.Number({ description: "Maximum number of lines to read" })),
    }),
    execute: async (_id, { path, offset, limit }) => {
      const lines = roots.reduce<string[] | undefined>(
        (found, root) => found ?? fileLines(root, path),
        undefined,
      );
      if (lines === undefined) {
        throw new Error(`cannot read ${path}: not a readable file inside the repository`);
      }
      const text = numberedRead(lines.join("\n"), offset, limit);
      return { content: [{ type: "text", text }], details: {} };
    },
  });
}

/**
 * 这个路径出不出会话根。
 *
 * 先按词法判:绝对路径与含 `..` 的路径在这一步就拒。再按 realpath 判一次——仓库里可以提交
 * 一个指向圈外的符号链接,词法上它就在根里面。解析不出来的路径(不存在)按词法那一判的
 * 结论放行,让工具自己说「路径不存在」:把写错的路径说成出根只会让模型改错地方。
 */
export function outsideSessionRoot(sessionRoot: string, path: string): boolean {
  const root = realpathSync(resolve(sessionRoot));
  const contains = (candidate: string): boolean =>
    candidate === root || candidate.startsWith(root + sep);
  const lexical = resolve(root, path);
  if (!contains(lexical)) return true;
  try {
    return !contains(realpathSync(lexical));
  } catch {
    return false;
  }
}

/**
 * 把 Pi 的一个内建工具定义圈在会话根上:执行之前判一次 `path` 参数,出根当场打回。
 *
 * 同名覆盖内建(与 `numberedReadTool` 同做法),schema 与措辞因此一个字不改,模型的使用
 * 习惯不变。打回走抛错而不是正常返回:出根不是「换个参数再试」的摩擦,而是这个会话读不到
 * 的东西,该让它在工具结果里看到错误。
 */
export function rootedTool(
  sessionRoot: string,
  definition: ToolDefinition<never, never>,
): ToolDefinition<never, never> {
  return {
    ...definition,
    execute: async (id, params, signal, onUpdate, ctx) => {
      const path = (params as { path?: unknown } | null)?.path;
      if (typeof path === "string" && outsideSessionRoot(sessionRoot, path)) {
        throw new Error(
          `cannot use ${path}: it is outside the working directory; pass a path inside it`,
        );
      }
      return definition.execute(id, params, signal, onUpdate, ctx);
    },
  };
}

/**
 * 会话根上的四个只读工具:`read` 是带号读那一份,其余三个是圈过根的内建。四个 worker 都
 * 注册这一份(issue #328):Pi 内建的 grep / find / ls 接受任意绝对路径与 `~`,不查根。
 *
 * `extraReadRoots` 只放宽 `read`(issue #364):会话 skill 的正文要读得到,而搜与列目录没有
 * 一个用得着它——圈子开得越小越好。
 */
export function sessionReadOnlyTools(
  sessionRoot: string,
  extraReadRoots: readonly string[] = [],
): ToolDefinition<never, never>[] {
  const builtins = [
    createGrepToolDefinition(sessionRoot),
    createFindToolDefinition(sessionRoot),
    createLsToolDefinition(sessionRoot),
  ] as unknown as ToolDefinition<never, never>[];
  return [
    numberedReadTool(sessionRoot, extraReadRoots) as unknown as ToolDefinition<never, never>,
    ...builtins.map((definition) => rootedTool(sessionRoot, definition)),
  ];
}

/**
 * 陈述压成单行再进 prompt:录入侧是多行输入框,而注入是一行一条的列表,
 * 换行会把一条陈述拆成几条残句。
 */
export function oneLine(statement: string): string {
  return statement.replace(/\s*\n+\s*/g, " ");
}

/**
 * `1 review rule` / `3 review rules`:计数进 prompt 时名词随数量变形(issue #344)。会话提示的
 * 知识目录与知识查询工具的结果各用它一次,两处的措辞因此不会分叉。
 */
export function countOf(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/** 一次工具调用只回一段文字:打回理由、查询结果都是这一种形状。 */
export function toolText(
  body: string,
): { content: [{ type: "text"; text: string }]; details: object } {
  return { content: [{ type: "text", text: body }], details: {} };
}

/**
 * 产品知识目录那三行(CONTEXT.md 产品知识,issue #362)。Reviewer 的每批提示与每个会话
 * 提示渲染的是同一份:一句定位、术语名清单、生效决策标题清单,写下过的那几行才出现。
 *
 * **只有名字**:正文按名字走 `query_knowledge` 取整条。一批审查不该为用不上的条目付
 * token,而没有这份目录,模型连「该不该花一次调用」都判不出来。
 */
export function knowledgeContentsLines(contents: ProductKnowledgeContents): string[] {
  const lines: string[] = [];
  if (contents.positioning !== undefined) {
    lines.push(`- Positioning: ${oneLine(contents.positioning)}`);
  }
  if (contents.terms.length > 0) lines.push(`- Glossary terms: ${contents.terms.join("、")}`);
  if (contents.decisions.length > 0) {
    lines.push(`- Decision records: ${contents.decisions.join("、")}`);
  }
  return lines;
}

/** 一条规则:标识在最前,模型自报命中时抄的就是它;作用范围空串即全仓库。 */
export function ruleBullet(rule: ReviewRule): string {
  const scope = rule.scope === "" ? "whole repository" : rule.scope;
  return `- [${rule.id}] (${scope}) ${oneLine(rule.statement)}`;
}

/**
 * 一条项目事实(issue #221):只有作用范围与那一句陈述,**不给标识**。事实不是 `ruleId`
 * 的合法取值,列出标识只会请模型编一个填进来。
 */
export function factBullet(fact: ProjectFact): string {
  const scope = fact.scope === "" ? "whole repository" : fact.scope;
  return `- (${scope}) ${oneLine(fact.statement)}`;
}

/**
 * 模型自报的规则标识指向了一条项目事实时的打回理由(issue #221)。事实是判断依据,
 * 本身不构成 Finding,拿它当命中的规则报出来说明这条 Finding 的依据就不成立——静默置空
 * 会让模型以为自己报对了,理由要回给它,让它改报或不报。
 *
 * 与锚定打回同一条口径:返回一句话交给模型,`report_finding` 本身不抛错。
 */
export function factRuleIdRejection(
  ruleId: number | undefined,
  factIds: ReadonlySet<number>,
): string | undefined {
  if (ruleId === undefined || !factIds.has(ruleId)) return undefined;
  return `rejected: ${ruleId} is a project fact, not a review rule. Facts are grounds for judgement and are never findings by themselves. Report this problem without ruleId, or cite the review rule it actually violates.`;
}

/**
 * 复核工具收到一个本次没注入过的历史 id 时的打回理由(issue #235)。编出来的 id 与
 * 落在别的批次里的 id 同一口径:这一次注入的清单是它唯一的合法取值——静默收下会让一条
 * 真实的历史 Finding 少一个结论,而这个模型这一批压根没看过那条历史所在的文件。
 *
 * 与 `factRuleIdRejection` 同一条口径:返回一句话交给模型,工具本身不抛错。
 */
export function priorFindingRejection(
  id: number,
  historyById: ReadonlyMap<number, unknown>,
): string | undefined {
  if (historyById.has(id)) return undefined;
  return `no prior finding with id ${id}; use one of the ids listed in the prompt`;
}

/**
 * 这次会话实际用的思考档位。模型不声明推理能力时落回 `off` 照常跑:档位挂在模型引用处,
 * 而同一处引用可能在模型信息更新后不再声明推理能力——那时该跑的仍然要跑,不是配置错误。
 */
export function sessionThinkingLevel(
  reasoning: boolean,
  level: ThinkingLevel | undefined,
): ThinkingLevel {
  if (!reasoning) return "off";
  return level ?? "off";
}

/**
 * 心跳的最小间隔。子进程的静默闸计的是连续静默(`subprocess.ts`),心跳只要密到闸合不上
 * 就够,再密就只是往 IPC 里灌噪音。
 */
const HEARTBEAT_INTERVAL_MS = 30_000;

/**
 * 会话还活着的心跳。三个子进程共用这一个。
 *
 * 静默闸每收到一条 IPC 消息就重置,而回传的消息只来自 `message_end` 与两个
 * `tool_execution_*`(见 `trace-events.ts`)。高思考档位下,模型可以流式吐几分钟思考而
 * 一条完整消息、一次工具调用都还没产生——2026-09-08 线上的知识整理就是这样在五分钟整
 * 被判卡死,而网关侧那次请求跑了 7 分 14 秒、输出 37k token。`message_update` 是流式
 * delta,每个 token 一次,拿它当活着的证据;按间隔节流,不然一次思考就是几千条 IPC。
 *
 * 第一条立即发:上一次真消息之后可能已经沉默了一会儿,等满一个间隔才发会白丢那段时间。
 *
 * Pi 的自动重试(`auto_retry_start` / `auto_retry_end`)也算活着:十二次退避加上失败的请求
 * 可能超过 5 分钟,而这期间一条 `message_update` 都没有。这两个事件稀疏,不节流。
 */
export function streamHeartbeat(
  send: (message: { kind: "heartbeat" }) => void,
  intervalMs: number = HEARTBEAT_INTERVAL_MS,
  now: () => number = Date.now,
): (event: { type: string }) => void {
  let lastSentAt: number | undefined;
  return (event) => {
    if (event.type === "auto_retry_start" || event.type === "auto_retry_end") {
      lastSentAt = now();
      send({ kind: "heartbeat" });
      return;
    }
    if (event.type !== "message_update") return;
    const at = now();
    if (lastSentAt !== undefined && at - lastSentAt < intervalMs) return;
    lastSentAt = at;
    send({ kind: "heartbeat" });
  };
}

/**
 * 会话收尾时的失败原因:先取跑 prompt 时抛出的异常,再取 agent 状态里的错误,最后取
 * 末条 assistant 消息上的 `stopReason=error`;凭据一律先抹掉。三个子进程收尾同一句话,
 * 分三份只会让某一天其中一处悄悄改掉。
 */
function sessionFailure(
  session: {
    messages: readonly { role: string; stopReason?: string; errorMessage?: string }[];
    agent: { state: { errorMessage?: string } };
  },
  thrown: string | undefined,
  apiKey: string,
): string | undefined {
  const lastAssistant = session.messages.findLast((m) => m.role === "assistant");
  const stopReasonFailure =
    lastAssistant?.stopReason === "error"
      ? (lastAssistant.errorMessage ?? "stopReason=error")
      : undefined;
  const rawFailure = thrown ?? session.agent.state.errorMessage ?? stopReasonFailure;
  return rawFailure === undefined ? undefined : redactModelCredential(rawFailure, apiKey);
}

/** 会话跑起来所需的那一套。两个子进程各自的 `createAgentSession` 从这里取。 */
export type AgentRuntime = {
  agentDir: string;
  apiKey: string;
  model: NonNullable<ReturnType<ModelRuntime["getModel"]>>;
  modelRuntime: ModelRuntime;
  settingsManager: SettingsManager;
  resourceLoader: DefaultResourceLoader;
};

/**
 * 备好会话运行时:空的 agentDir、只认本轮快照那一项模型的私有运行时、以及会话设置与
 * 资源加载器。两条链路对这几样的要求逐字相同,分成两份只会让某一天其中一边悄悄改掉。
 *
 * 备不成时回 `{ failure }` 而不自己发消息:两个子进程的 `done` 消息形状不同,措辞由
 * 调用方给。
 */
export async function prepareAgentRuntime(options: {
  /** 临时目录前缀,只为在 `tmpdir` 里认得出是哪条链路留下的。 */
  agentDirPrefix: string;
  worktreePath: string;
  runtimeModel: RuntimeModel;
  systemPrompt: string;
  /**
   * 额外铺进这个会话的扩展(issue #226)。空 agentDir 的隔离对它开一个受控例外:路径由
   * 调用方给出、指向镜像里 vendor 好的包,不来自宿主机的全局扩展目录。
   */
  extensionPaths?: readonly string[];
  /**
   * 与上面那些扩展一起装进会话的进程内扩展(issue #262):由本项目代码构造,不读任何
   * 目录。取证契约在工具边界的那一道钩子从这里进。
   */
  extensionFactories?: readonly InlineExtension[];
  /**
   * 往 agentDir 里铺东西的时机(issue #262):模型运行时已建好、扩展还没加载。pi-subagents
   * 在扩展注册时读一次自己的 config 并捕获,之后不再读——要生效的配置必须在
   * `resourceLoader.reload()` 之前就位;而 `models.json` 又要在运行时建好之后再写,免得
   * 反过来盖掉内存里注册的那一项模型。两条约束只有这一个窗口同时满足。
   */
  installKit?: (agentDir: string) => void;
  /**
   * 这次会话认不认 agentDir 下的 `skills/`(issue #364)。Pi 自己扫的全局 skill 位置不只有
   * agentDir——`~/.agents/skills` 也在里面,开发机上那一堆宿主机 skill 会因此渗进会话,而空
   * agentDir 的隔离本来就是为了挡住它们。这里一律关掉 Pi 的默认扫描,只认 `installKit` 铺
   * 进 agentDir 的那一份:缺席即一个 skill 都没有,三条跑一次即退出的链路走的就是这一档。
   */
  skills?: boolean;
  /**
   * 开 Pi 的自动 compaction(issue #335)。缺席即关着:跑一次即退出的三条链路把上下文
   * 撑满就是这一批切得太大,压缩只会把证据压掉。常驻的 Agent 会话反过来——它按天续谈,
   * 不压就会撞上上下文上限,压缩条目随记录落库、历史一条不删(ADR 0031)。
   * 预留与保留两格取 Pi 的默认(16384 / 20000)。
   */
  compaction?: boolean;
}): Promise<AgentRuntime | { failure: string }> {
  // 空的 agentDir:不让宿主机上的全局扩展、skill、设置与凭据渗进会话。
  const agentDir = process.env[PI_AGENT_DIR_ENV] ?? mkdtempSync(join(tmpdir(), options.agentDirPrefix));
  process.env[PI_AGENT_DIR_ENV] = agentDir;

  const apiKey = process.env[MODEL_API_KEY_ENV];
  if (apiKey === undefined || apiKey === "") return { failure: "缺少模型凭据" };

  // 只从 IPC 里的本轮快照注册这一项运行模型。子进程不读共享的当前模型投影，因此模型服务
  // 在 Review Run 中途切版也不会改掉后续批次的地址、协议或模型字段。
  const runtime = options.runtimeModel;
  const modelRuntime = await isolatedPinnedModelRuntime(agentDir, runtime);
  await modelRuntime.setRuntimeApiKey(runtime.provider, apiKey);

  const model = modelRuntime.getModel(runtime.provider, runtime.id);
  if (!model) return { failure: `固定运行模型无法加载: ${runtime.provider}/${runtime.id}` };

  options.installKit?.(agentDir);

  const settings: Parameters<typeof SettingsManager.inMemory>[0] = {
    compaction: { enabled: options.compaction === true },
    // 上游模型服务时有 429 / 5xx / 网关 502,只重试一次时线上 14 天里 12 个批次因此失败。
    // 网关 502 多半隔一会儿就好,退避因此从 0.5s 起(Pi 默认 2s),每次翻倍、封顶 60s:十二次的
    // 间隔依次是 0.5、1、2、4、8、16、32、60×5 秒,累计约 363 秒,超过子进程 5 分钟的
    // 静默判死阈值——重试的开始与结束因此各发一次心跳(`streamHeartbeat`);用量与配额类报错
    // Pi 判为不可重试,不会白等。
    retry: { enabled: true, maxRetries: 12, baseDelayMs: 500 },
    // Pi 默认在两次请求之间(空闲时最长 30 分钟)重发请求保住提示缓存,每次都花钱。注册的
    // 运行模型不带缓存时长,今天走不到;写死是不跟着上游的默认值变。
    cacheWarming: "off",
  };
  // cwd 是半可信的仓库内容,项目一律不信任:不信任时 Pi 不读 `.pi/settings.json`(它的 `npmCommand`
  // 与 `packages` 能在这个持有模型凭据的进程里执行命令),也不加载 `.pi` 下的扩展、提示模板与主题。
  // 取证与会话子代理另建的 SettingsManager 沿用父会话的这一格。
  const settingsManager = SettingsManager.inMemory(settings, { projectTrusted: false });
  const resourceLoader = new DefaultResourceLoader({
    cwd: options.worktreePath,
    agentDir,
    settingsManager,
    noSkills: true,
    // cwd 是被审仓库的工作副本,它的 AGENTS.md / CLAUDE.md / .pi/APPEND_SYSTEM.md 是半可信内容,不进系统提示;
    // 空数组即不去找 APPEND_SYSTEM(取证子会话同理,见 evidence.ts 的 `inheritProjectContext: false`)。
    noContextFiles: true,
    appendSystemPrompt: [],
    ...(options.skills === true ? { additionalSkillPaths: [join(agentDir, "skills")] } : {}),
    ...(options.extensionPaths === undefined || options.extensionPaths.length === 0
      ? {}
      : { additionalExtensionPaths: [...options.extensionPaths] }),
    ...(options.extensionFactories === undefined || options.extensionFactories.length === 0
      ? {}
      : { extensionFactories: [...options.extensionFactories] }),
    systemPromptOverride: () => options.systemPrompt,
  });
  await resourceLoader.reload();

  return { agentDir, apiKey, model, modelRuntime, settingsManager, resourceLoader };
}

/** 建一个会话要给的那几样。跑一次即退出与常驻会话给的是同一份(issue #340)。 */
export type AgentSessionOptions = {
  runtime: AgentRuntime;
  worktreePath: string;
  thinkingLevel: ThinkingLevel;
  tools: string[];
  customTools: ToolDefinition[];
  /** 会话事件的去处。心跳排在它之后,IPC 上仍是先转发事件、再发心跳。 */
  onEvent: AgentSessionEventListener;
  /** 心跳的出口,与调用方回传别的消息走同一条。 */
  send: (message: { kind: "heartbeat" }) => void;
  /**
   * 从外部条目重建会话(ADR 0031,issue #335):原样喂给 `SessionManager.inMemory` 的
   * 第三个参数。缺席即新会话。**喂的必须是全量**:`parentId` 链断了或 compaction 的
   * `firstKeptEntryId` 指不到,Pi 只静默截断历史,不报错。
   */
  entries?: readonly unknown[];
};

/**
 * 只建会话那一段(issue #340):按备好的运行时建 Pi 会话、订阅事件、挂上心跳,返回会话
 * 本身作句柄。跑一次即退出的 `runAgentWorker` 从这里建会话,常驻会话在同一进程里反复
 * prompt / steer / followUp / abort 的也是它——建会话与跑一次原先写在一起,拆开之后三条
 * worker 链路与常驻会话共用同一处建法,会话形状不会有第二份。
 */
export async function openAgentSession(options: AgentSessionOptions): Promise<AgentSession> {
  const { session } = await createAgentSession({
    cwd: options.worktreePath,
    agentDir: options.runtime.agentDir,
    model: options.runtime.model,
    thinkingLevel: options.thinkingLevel,
    modelRuntime: options.runtime.modelRuntime,
    tools: options.tools,
    customTools: options.customTools,
    resourceLoader: options.runtime.resourceLoader,
    sessionManager: SessionManager.inMemory(
      options.worktreePath,
      undefined,
      options.entries === undefined
        ? undefined
        : ([...options.entries] as Parameters<typeof SessionManager.inMemory>[2]),
    ),
    settingsManager: options.runtime.settingsManager,
  });

  // 长思考档位下,几分钟内可能一条完整消息、一次工具调用都没有,静默闸会把它当卡死;
  // 流式 delta 因此另发一路节流过的心跳(`streamHeartbeat`)。
  const heartbeat = streamHeartbeat(options.send);
  session.subscribe((event) => {
    options.onEvent(event);
    heartbeat(event);
  });

  return session;
}

/**
 * 三个子进程从建会话到退出的那一段:建会话(`openAgentSession`)、跑 prompt、读用量、
 * 销毁、回传收尾消息、显式退出。三条链路的差别只有工具面、事件怎么转发与收尾消息的形状,
 * 它们由参数与回调给出;各自的 IPC 消息序列与退出行为因此一格未动。
 *
 * `process.exit(0)` 是显式的:`dispose()` 之后 Pi 仍可能留着未关闭的 handle,加上 IPC
 * 通道本身会让事件循环存活,进程不会自己结束,主进程就一直等不到 exit。
 */
export async function runAgentWorker(
  options: AgentSessionOptions & {
    prompt: string;
    /** 收尾消息由调用方拼:三条协议的 `done` 形状各不相同,用量也不是三条都记。 */
    done: (outcome: {
      usage: ReviewerUsage;
      failure?: string;
      /** 末条 assistant 消息的停止原因,一条 assistant 消息都没有时缺席(issue #408)。 */
      stopReason?: string;
      /** 这次会话的回合数(assistant 消息条数,issue #408)。 */
      turns: number;
    }) => void;
  },
): Promise<void> {
  const session = await openAgentSession(options);

  let thrown: string | undefined;
  try {
    await session.prompt(options.prompt);
  } catch (error) {
    thrown = String(error instanceof Error ? error.message : error);
  }

  // `session.prompt()` 在模型调用失败时也正常返回,失败只在这两处可见。
  const failure = sessionFailure(session, thrown, options.runtime.apiKey);

  // 回合数与末回合的停止原因从会话自己的消息列表取(issue #408),不依赖事件流:
  // 「读完一次工具结果就无声结束」这种收工不报错、不留文本,停止原因是它唯一的线索。
  const assistants = session.messages.filter((message) => message.role === "assistant");
  const stopReason = assistants.at(-1)?.stopReason;

  // 用量必须在 dispose 之前读:会话销毁后统计随之消失。只取 token 明细,`stats.cost`
  // 是 Pi 按自带价目表折算的估算,产品不记账,读它没有意义。
  //
  // 取证子会话的用量已经在这份统计里(issue #260):pi-subagents 把子会话的汇总 Usage
  // 挂在 `subagent` 工具返回上,Pi 把它记进那条 toolResult 消息,`getSessionStats`
  // 按消息累加时一并算入。这里不再从 transcript 补算——补一次就是重复计一次。
  const stats = session.getSessionStats();
  const usage = {
    inputTokens: stats.tokens.input,
    outputTokens: stats.tokens.output,
    cacheReadTokens: stats.tokens.cacheRead,
    cacheWriteTokens: stats.tokens.cacheWrite,
    totalTokens: stats.tokens.total,
  };

  session.dispose();
  options.done({
    usage,
    turns: assistants.length,
    ...(stopReason === undefined ? {} : { stopReason }),
    ...(failure === undefined ? {} : { failure }),
  });
  process.exit(0);
}
