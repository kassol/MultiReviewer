/**
 * 会话子进程里的一个 Agent 会话,循环用 agent-loop(ADR 0004 附记)。
 *
 * 与 `session-worker.ts` 说同一套消息,差别在三处:每次状态提交经 `log` 交主进程落库,进程没了
 * 照它接着跑;读代码的工具在 Deskbox 沙箱里执行,本机没有工作树;会话现状由 `state` 一条说完。
 * 这里没有任何读本机文件或执行本机命令的工具。
 *
 * 一个进程里可以有几个会话(`session-worker-l3.ts`),因此会话的状态全在 `runSession` 里面,这个
 * 文件没有模块级的可变状态。
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { inspect } from "node:util";

import {
  formatSkillsForPrompt,
  loadSkillsFromDir,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  type Entry,
  type LogRow,
  MAX_RETRIES,
  readOnlyTools,
  type Sandbox,
  SANDBOX_ROOT,
  type SandboxFile,
  Session,
  type SessionState,
  singleModel,
  type ToolRegistration,
} from "agent-loop";

import { redactModelCredential } from "./env.ts";
import { GIT_TIMEOUT_MS, READ_ONLY_GIT_ENV, repoGitTool, truncateOutput } from "./git-tool.ts";
import { ZERO_MODEL_COST } from "./model-runtime.ts";
import type { RuntimeModel } from "./model-service-runtime.ts";
import { imagePart, imageRefOf, toHistory, toSessionEntries } from "./session-entries.ts";
import {
  agentSessionAttachmentPath,
  type AgentSessionFileRef,
  isLargeAttachment,
  withFileAttachments,
} from "./session-files.ts";
import { resolveFindingQuery, sessionFindingTool } from "./session-finding-tool.ts";
import { imageBlock } from "./session-images.ts";
import { queueOf, sessionSandbox } from "./session-l3.ts";
import {
  resolveKnowledgeQuery,
  resolveKnowledgeWrite,
  sessionKnowledgeTool,
  sessionKnowledgeWriteTools,
} from "./session-knowledge-tool.ts";
import { sessionOutputTools } from "./session-output-tools.ts";
import { sessionSystemPrompt, writesTracker } from "./session-prompt.ts";
import type { OpenSessionRequest, SessionCommand, SessionWorkerMessage } from "./session-protocol.ts";
import {
  normalizeQuestionRound,
  type QuestionRound,
  questionRoundRejection,
  sessionQuestionRoundTool,
} from "./session-question-tool.ts";
import { installSessionSkills, sessionSkillsDir } from "./session-skills.ts";
import { sessionSubagentPrompt, SUBAGENT_TOOL } from "./session-subagent.ts";
import {
  resolveTrackerRequest,
  sessionTrackerTools,
  TRACKER_LIST_TOOL,
  TRACKER_READ_TOOL,
} from "./session-tracker-tools.ts";
import { sessionThinkingLevel } from "./worker-tools.ts";

/** 一趟子代理的时限。到点停掉它,主对话拿到一句「没跑完」。 */
const SUBAGENT_TIMEOUT_MS = 30 * 60_000;

/** 进程没了之后不能重跑的工具:重跑一遍就多写一条。别的都只读,或者写几遍都一样。 */
const WRITES = /^(write_knowledge|withdraw_knowledge|tracker_)/;
const TRACKER_READS = [TRACKER_LIST_TOOL, TRACKER_READ_TOOL];

const ABANDONED = "the session was abandoned";

/** 源文件丢了的那一份读不到就是读不到,不影响别的附件与这次会话。 */
function attachmentFile(file: AgentSessionFileRef): SandboxFile | undefined {
  try {
    return {
      path: agentSessionAttachmentPath(file.name, file.fileId),
      content: new Uint8Array(readFileSync(file.path)),
    };
  } catch {
    return undefined;
  }
}

/** 会话 skill 的清单,正文的位置换成沙箱里的那一份。 */
function skillsPrompt(skillsDir: string, root: string): string {
  const { skills } = loadSkillsFromDir({ dir: skillsDir, source: "session" });
  return formatSkillsForPrompt(
    skills.map((skill) => ({
      ...skill,
      filePath: `${root}/skills/${relative(skillsDir, skill.filePath)}`,
    })),
    "read",
  );
}

/** Pi 的工具定义换成 agent-loop 的。长输出由各工具自己截,这里只放宽默认的 50 KB。 */
function adapted(definition: unknown): ToolRegistration {
  const tool = definition as ToolDefinition;
  const writes = WRITES.test(tool.name) && !TRACKER_READS.includes(tool.name);
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    replay: writes ? "unsafe" : "safe",
    outputLimits: { maxBytes: 1024 * 1024, maxLines: 100_000, retain: "head" },
    execute: async (args, api) => {
      const result = await tool.execute(api.callId, args as never, undefined, undefined, undefined as never);
      return { output: result.content };
    },
  };
}

function chatModel(model: RuntimeModel): Parameters<typeof singleModel>[0] {
  const { sources: _sources, ...fields } = model;
  return { ...fields, cost: { ...ZERO_MODEL_COST } } as unknown as Parameters<typeof singleModel>[0];
}

/** 主进程对工具请求的那几种回应。 */
type Reply = Extract<SessionCommand, { requestId: string }>;

/** 把回应交给等着它的那次工具调用。 */
function resolveRequest(reply: Reply): void {
  switch (reply.kind) {
    case "finding-query-result":
      return resolveFindingQuery(reply.requestId, reply);
    case "knowledge-query-result":
      return resolveKnowledgeQuery(reply.requestId, {
        ...reply.entries,
        ...(reply.failure === undefined ? {} : { failure: reply.failure }),
      });
    case "knowledge-write-result":
      return resolveKnowledgeWrite(reply.requestId, reply);
    case "tracker-result":
      return resolveTrackerRequest(reply.requestId, reply.text);
  }
}

/** 会话被扔掉时替主进程回的那一条。不是工具请求即 undefined。 */
function abandonedReply(message: SessionWorkerMessage): Reply | undefined {
  const failure = "the session was closed";
  switch (message.kind) {
    case "finding-query":
      return { kind: "finding-query-result", requestId: message.requestId, findings: [], failure };
    case "knowledge-query":
      return {
        kind: "knowledge-query-result",
        requestId: message.requestId,
        entries: { product: [], repo: [] },
        failure,
      };
    case "knowledge-write":
    case "knowledge-withdraw":
      return { kind: "knowledge-write-result", requestId: message.requestId, failure };
    case "tracker-request":
      return { kind: "tracker-result", requestId: message.requestId, text: failure };
    default:
      return undefined;
  }
}

export type RunningSession = {
  handle: (command: SessionCommand) => void;
  /** 立刻扔掉:不再写日志,不再发消息,在跑的请求全部放弃。下一次照已经落库的日志接着跑。 */
  abandon: () => void;
  /** 把这个会话的密钥从一段要进日志的文字里抹掉。 */
  redact: (text: string) => string;
};

/** 开一个会话。`exit` 在它走完时调一次,此后它不再发消息。 */
export function runSession(
  request: OpenSessionRequest,
  deskboxToken: string,
  post: (message: SessionWorkerMessage) => void,
  exit: (code: number) => void,
): RunningSession {
  const { apiKey, agentDir } = request.agentLoop!;
  let closed = false;
  const redact = (text: string) => redactModelCredential(text, apiKey);
  /** 供应商的报错里可能带着密钥。 */
  const logError = (what: string, error: unknown): void => {
    if (!closed) console.error(redact(`[agent-session] ${what}: ${inspect(error)}`));
  };

  let session: Session | undefined;
  let sandbox: Sandbox | undefined;
  /** 沙箱里该有的大附件。沙箱没了重建时照它再放一遍。 */
  const attachments = new Map<string, AgentSessionFileRef>();
  /** 正往沙箱里放的附件。读文件的工具等它,消息不等:慢的是沙箱,不该拦着消息落库。 */
  let uploads: Promise<void> = Promise.resolve();

  const fileTools: readonly ToolRegistration[] = readOnlyTools.map((tool) => ({
    ...tool,
    execute: async (...args) => {
      await uploads;
      return tool.execute(...args);
    },
  }));

  /** 还没回应的工具请求,各记着会话被扔掉时该回的那一条。没有人回,等它的工具就停不下来。 */
  const requests = new Map<string, Reply>();

  function send(message: SessionWorkerMessage): void {
    const reply = abandonedReply(message);
    if (closed) {
      if (reply !== undefined) resolveRequest(reply);
      return;
    }
    if (reply !== undefined) requests.set(reply.requestId, reply);
    post(message);
  }

  /* ─────────────── 提交日志 ─────────────── */

  const appends = new Map<number, { stored: () => void; refused: (error: Error) => void }>();
  let appendCount = 0;
  /** 派出去的子代理各是什么任务。瞬时帧上的卡片要它。 */
  const subagentTasks = new Map<string, string>();

  function append(rows: readonly LogRow[], entries: readonly Entry[]): Promise<void> {
    for (const message of entries.flatMap((entry) => entry.model ?? [])) {
      if (message.role !== "assistant") continue;
      for (const part of message.content) {
        if (part.type !== "toolCall" || part.name !== SUBAGENT_TOOL) continue;
        subagentTasks.set(part.id, String((part.arguments as { task?: unknown }).task ?? ""));
      }
    }
    if (closed) return Promise.reject(new Error(ABANDONED));
    const id = ++appendCount;
    const now = Date.now();
    return new Promise((stored, refused) => {
      appends.set(id, { stored, refused });
      send({
        kind: "log",
        id,
        rows,
        entries: entries.flatMap((entry) => toSessionEntries(entry, now)),
      });
    });
  }

  /* ─────────────── 会话现状 ─────────────── */

  /** 已经交给会话的最后一条指令的序号。 */
  let handled = 0;
  let reporting: Promise<void> | undefined;
  let changed = false;
  let reported: SessionState | undefined;
  let reportedState = "";

  /**
   * 报一次现状。`onState` 给的可能比刚交出去的消息旧,因此每次先记下序号再现取一份:报出去的那份
   * 一定含有序号之前的全部指令。
   */
  function report(): Promise<void> {
    changed = true;
    reporting ??= (async () => {
      while (changed && session !== undefined) {
        changed = false;
        const seq = handled;
        publish(seq, await session.state());
      }
    })()
      .catch((error: unknown) => logError("取不到会话现状", error))
      .finally(() => {
        reporting = undefined;
      });
    return reporting;
  }

  function publish(seq: number, state: SessionState): void {
    const before = reported;
    reported = state;
    const text = before !== undefined && state.text.startsWith(before.text) ? state.text.slice(before.text.length) : state.text;
    if (text !== "") send({ kind: "delta", text });

    const known = new Set(before?.tools.map((tool) => tool.id));
    for (const tool of state.tools) if (!known.has(tool.id)) send({ kind: "tool", tool: tool.name });
    const runs = state.tools.flatMap((tool) => subagentTasks.get(tool.id) ?? []);
    if (runs.length > 0 && state.tools.some((tool) => !known.has(tool.id))) {
      send({
        kind: "subagent",
        runs: runs.map((task) => ({ task, status: "running", steps: 0, calls: [], conclusion: "" })),
      });
    }

    if (state.retry !== undefined && state.retry.at !== before?.retry?.at) {
      send({
        kind: "retry",
        attempt: state.retry.attempt,
        maxAttempts: MAX_RETRIES,
        delayMs: Math.max(0, state.retry.at - Date.now()),
        errorMessage: state.retry.error,
      });
    }
    if (state.retry === undefined && before?.retry !== undefined) {
      send({ kind: "retry-end", success: state.status === "running", attempt: before.retry.attempt });
    }

    const message: SessionWorkerMessage = {
      kind: "state",
      seq,
      status: state.status,
      queue: queueOf(state.queued),
    };
    const key = JSON.stringify(message);
    if (key !== reportedState) send(message);
    reportedState = key;
  }

  /* ─────────────── 开会话 ─────────────── */

  function openDeskbox(skillsDir: string): Sandbox {
    const { files, ...at } = request.agentLoop!.sandbox;
    const root = at.root ?? SANDBOX_ROOT;
    for (const file of files) if (isLargeAttachment(file)) attachments.set(file.fileId, file);
    return sessionSandbox(
      at,
      deskboxToken,
      request.repos.map(({ owner, repo, headSha }) => ({ owner, repo, sha: headSha })),
      async () => [
        ...readdirSync(skillsDir, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => join(entry.parentPath, entry.name))
          .map((path) => ({
            path: `${root}/skills/${relative(skillsDir, path)}`,
            content: new Uint8Array(readFileSync(path)),
          })),
        ...[...attachments.values()].flatMap((file) => attachmentFile(file) ?? []),
      ],
    );
  }

  async function open(): Promise<void> {
    const repos = request.repos.map((repo) => `${repo.owner}/${repo.repo}`);
    installSessionSkills(agentDir, request.purpose);
    const skillsDir = sessionSkillsDir(agentDir);
    const box = openDeskbox(skillsDir);
    sandbox = box;

    const git = repoGitTool(repos, async (repo, args) =>
      truncateOutput(
        await box.run(["git", "--no-pager", ...args], {
          cwd: repo,
          env: READ_ONLY_GIT_ENV,
          timeoutSec: GIT_TIMEOUT_MS / 1000,
        }),
      ),
    );
    const question = sessionQuestionRoundTool({ post: () => {} });
    const { runtimeModel } = request;
    const opened = await Session.open({
      log: { load: async () => request.agentLoop!.log, append },
      history: toHistory(request.entries ?? []),
      models: singleModel(chatModel(runtimeModel), apiKey),
      model: { provider: runtimeModel.provider, modelId: runtimeModel.id },
      thinkingLevel: sessionThinkingLevel(runtimeModel.reasoning, request.thinkingLevel),
      instructions:
        sessionSystemPrompt(request) +
        skillsPrompt(skillsDir, request.agentLoop!.sandbox.root ?? SANDBOX_ROOT),
      tools: [
        ...fileTools,
        ...[
          git,
          sessionFindingTool({ repos, send }),
          sessionKnowledgeTool({ repos, send }),
          ...sessionKnowledgeWriteTools({ send }),
          ...(writesTracker(request.purpose) ? sessionTrackerTools({ send }) : []),
          ...sessionOutputTools(request.purpose, { send }),
        ].map(adapted),
      ],
      question: {
        name: question.name,
        description: question.description,
        parameters: question.parameters as object,
        reject: (args) => questionRoundRejection(normalizeQuestionRound(args as QuestionRound)),
      },
      subagent: {
        name: SUBAGENT_TOOL,
        description:
          "Send a read-only investigator into the repositories of this session with one question. It sees nothing of this conversation. It reads the code and comes back with file:line evidence.",
        instructions: sessionSubagentPrompt(repos, true),
        tools: fileTools,
        timeoutMs: SUBAGENT_TIMEOUT_MS,
      },
      env: box.env,
      loadImage: async (image) => imageBlock(imageRefOf(image)),
      onState: () => void report(),
      onReport: (problem) => logError(problem.kind, problem.error),
    });
    session = opened;
    // 开到一半被扔掉了:那时还没有会话可关。
    if (closed) return opened.close();
    send({ kind: "ready" });
    await report();
  }

  async function prompt(command: Extract<SessionCommand, { kind: "prompt" }>): Promise<void> {
    const files = command.files ?? [];
    // 先让沙箱备着:模型通常第一步就要读代码。备不好也不耽误这条消息,下一次工具调用会说出原因。
    void sandbox!.run(["true"]).catch(() => {});
    for (const file of files.filter(isLargeAttachment)) {
      attachments.set(file.fileId, file);
      const content = attachmentFile(file);
      if (content === undefined) continue;
      uploads = uploads
        .then(() => sandbox!.writeFile(content))
        .catch((error: unknown) => {
          logError(`附件 ${file.name} 没放进沙箱`, error);
        });
    }
    const text = withFileAttachments(command.text, files);
    const images = (command.images ?? []).map(imagePart);
    await session!.send({
      id: command.id,
      content: images.length === 0 ? text : [{ type: "text", text }, ...images],
      mode: command.mode,
    });
  }

  /** 停在此刻走人。没做完的那一步由下一次打开照日志接着跑。 */
  async function drain(keepSandbox: boolean): Promise<void> {
    await Promise.allSettled([
      keepSandbox ? sandbox?.disconnect() : sandbox?.destroy(),
      session?.close(),
    ]);
    finish(0);
  }

  /** 改动会话的指令按到达顺序一条条来:紧跟在消息后面的停止要停得住它。 */
  async function run(command: SessionCommand): Promise<void> {
    switch (command.kind) {
      case "open":
        return open();
      case "prompt":
        await prompt(command);
        handled = command.seq;
        return report();
      case "stop":
        await session?.stop();
        return report();
      case "clear-queue":
        await session?.clearQueue();
        handled = command.seq ?? handled;
        return report();
      case "drain":
        return drain(command.keepSandbox === true);
    }
  }

  function abandon(): void {
    closed = true;
    for (const { refused } of appends.values()) refused(new Error(ABANDONED));
    appends.clear();
    for (const reply of requests.values()) resolveRequest(reply);
    requests.clear();
    void Promise.allSettled([sandbox?.disconnect(), session?.close()]);
  }

  function finish(code: number): void {
    if (closed) return;
    abandon();
    exit(code);
  }

  let running = Promise.resolve();

  function handle(command: SessionCommand): void {
    // 回应不排队:正在跑的那条指令等的就是它们。
    if (command.kind === "log-stored") {
      // 内存里的状态已经走在日志前面,不能再用。下一次打开从日志接着跑。
      if (command.failure !== undefined) return finish(1);
      appends.get(command.id)?.stored();
      appends.delete(command.id);
      return;
    }
    if ("requestId" in command) {
      // 只认这个会话自己发出去的请求。
      if (requests.delete(command.requestId)) resolveRequest(command);
      return;
    }
    running = running
      .then(() => run(command))
      .catch((error: unknown) => {
        if (command.kind !== "open") return logError(`${command.kind} 没做成`, error);
        send({ kind: "failed", failure: redact(String(error instanceof Error ? error.message : error)) });
      });
  }

  return { handle, abandon, redact };
}
