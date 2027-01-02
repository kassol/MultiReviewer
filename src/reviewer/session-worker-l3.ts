/**
 * Agent 会话子进程的另一个入口,循环用 agent-loop(ADR 0004 附记)。
 *
 * 与 `session-worker.ts` 说同一套 IPC,差别在三处:每次状态提交经 `log` 交主进程落库,进程没了
 * 照它接着跑;读代码的工具在 Deskbox 沙箱里执行,本机没有工作树;会话现状由 `state` 一条说完。
 * 这个进程没有任何读本机文件或执行本机命令的工具。
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import {
  formatSkillsForPrompt,
  loadSkillsFromDir,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  Deskbox,
  type LogRow,
  MAX_RETRIES,
  openSandbox,
  readOnlyTools,
  type Sandbox,
  SANDBOX_ROOT,
  type SandboxFile,
  secretUrl,
  Session,
  type SessionState,
  singleModel,
  type ToolRegistration,
} from "agent-loop";

import { DESKBOX_TOKEN_ENV, MODEL_API_KEY_ENV, PI_AGENT_DIR_ENV, redactModelCredential } from "./env.ts";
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

const apiKey = process.env[MODEL_API_KEY_ENV] ?? "";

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

function send(message: SessionWorkerMessage): void {
  process.send?.(message);
}

/* ─────────────── 提交日志 ─────────────── */

const appends = new Map<number, (failure?: string) => void>();
let appendCount = 0;
/** 派出去的子代理各是什么任务。瞬时帧上的卡片要它。 */
const subagentTasks = new Map<string, string>();

function append(rows: readonly LogRow[], entries: Parameters<typeof toSessionEntries>[0][]): Promise<void> {
  for (const message of entries.flatMap((entry) => entry.model ?? [])) {
    if (message.role !== "assistant") continue;
    for (const part of message.content) {
      if (part.type !== "toolCall" || part.name !== SUBAGENT_TOOL) continue;
      subagentTasks.set(part.id, String((part.arguments as { task?: unknown }).task ?? ""));
    }
  }
  const id = ++appendCount;
  const now = Date.now();
  return new Promise((resolve, reject) => {
    appends.set(id, (failure) => (failure === undefined ? resolve() : reject(new Error(failure))));
    send({
      kind: "log",
      id,
      rows,
      entries: entries.flatMap((entry) =>
        toSessionEntries(
          entry.data === undefined ? entry : { ...entry, data: redacted(entry.data) },
          now,
        ),
      ),
    });
  });
}

/** 失败原因里可能回显请求凭据。 */
function redacted<T>(data: T): T {
  return JSON.parse(redactModelCredential(JSON.stringify(data), apiKey)) as T;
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
    .catch((error: unknown) => console.error("[agent-session] 取不到会话现状:", error))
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
      errorMessage: redactModelCredential(state.retry.error, apiKey),
    });
  }
  if (state.retry === undefined && before?.retry !== undefined) {
    send({ kind: "retry-end", success: state.status === "running", attempt: before.retry.attempt });
  }

  const message: SessionWorkerMessage = {
    kind: "state",
    seq,
    status: state.status,
    queue: state.queued.map(({ mode, content }) => {
      if (typeof content === "string") return { mode, text: content };
      const images = content.flatMap((part) => (part.type === "image" ? [imageRefOf(part)] : []));
      return {
        mode,
        text: content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""),
        ...(images.length === 0 ? {} : { images }),
      };
    }),
  };
  const key = JSON.stringify(message);
  if (key !== reportedState) send(message);
  reportedState = key;
}

/* ─────────────── 开会话 ─────────────── */

function openDeskbox(request: OpenSessionRequest, skillsDir: string): Sandbox {
  const { url, key, target, files, root = SANDBOX_ROOT } = request.agentLoop!.sandbox;
  for (const file of files) if (isLargeAttachment(file)) attachments.set(file.fileId, file);
  return openSandbox({
    deskbox: new Deskbox(url, process.env[DESKBOX_TOKEN_ENV] ?? ""),
    key,
    targets: [target],
    repos: request.repos.map(({ owner, repo, headSha }) => ({
      path: `${owner}/${repo}`,
      url: secretUrl(target, `${owner}/${repo}`),
      commit: headSha,
    })),
    files: async () => [
      ...readdirSync(skillsDir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
        .map((path) => ({
          path: `${root}/skills/${relative(skillsDir, path)}`,
          content: new Uint8Array(readFileSync(path)),
        })),
      ...[...attachments.values()].flatMap((file) => attachmentFile(file) ?? []),
    ],
    root,
  });
}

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

async function open(request: OpenSessionRequest): Promise<void> {
  const repos = request.repos.map((repo) => `${repo.owner}/${repo.repo}`);
  const agentDir = process.env[PI_AGENT_DIR_ENV]!;
  installSessionSkills(agentDir, request.purpose);
  const skillsDir = sessionSkillsDir(agentDir);
  const box = openDeskbox(request, skillsDir);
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
  session = await Session.open({
    log: { load: async () => request.agentLoop!.log, append: (rows, entries) => append(rows, [...entries]) },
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
      instructions: sessionSubagentPrompt(repos),
      tools: fileTools,
      timeoutMs: SUBAGENT_TIMEOUT_MS,
    },
    env: box.env,
    loadImage: async (image) => imageBlock(imageRefOf(image)),
    onState: () => void report(),
    onReport: (problem) => {
      console.error(`[agent-session] ${problem.kind}:`, problem.error);
      // 内存里的状态已经走在日志前面,不能再用。下一个进程从日志接着跑。
      if (problem.kind === "storage_failed") process.exit(1);
    },
  });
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
        console.error(`[agent-session] 附件 ${file.name} 没放进沙箱:`, error);
      });
  }
  const text = withFileAttachments(command.text, files);
  const images = (command.images ?? []).map(imagePart);
  await session!.send({
    id: crypto.randomUUID(),
    content: images.length === 0 ? text : [{ type: "text", text }, ...images],
    mode: command.mode,
  });
}

/** 停在此刻退出。没做完的那一步由下一个进程照日志接着跑。 */
async function drain(keepSandbox: boolean): Promise<void> {
  await Promise.allSettled([
    keepSandbox ? sandbox?.disconnect() : sandbox?.destroy(),
    session?.close(),
  ]);
  process.exit(0);
}

/** 改动会话的指令按到达顺序一条条来:紧跟在消息后面的停止要停得住它。 */
async function run(command: SessionCommand): Promise<void> {
  switch (command.kind) {
    case "open":
      return open(command.request);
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

let running = Promise.resolve();

process.on("message", (command: SessionCommand) => {
  switch (command.kind) {
    // 回应不排队:正在跑的那条指令等的就是它们。
    case "log-stored":
      appends.get(command.id)?.(command.failure);
      appends.delete(command.id);
      return;
    case "finding-query-result":
      return resolveFindingQuery(command.requestId, command);
    case "knowledge-query-result":
      return resolveKnowledgeQuery(command.requestId, {
        ...command.entries,
        ...(command.failure === undefined ? {} : { failure: command.failure }),
      });
    case "knowledge-write-result":
      return resolveKnowledgeWrite(command.requestId, command);
    case "tracker-result":
      return resolveTrackerRequest(command.requestId, command.text);
  }
  running = running
    .then(() => run(command))
    .catch((error: unknown) => {
      const failure = redactModelCredential(
        String(error instanceof Error ? error.message : error),
        apiKey,
      );
      if (command.kind === "open") send({ kind: "failed", failure });
      else console.error(`[agent-session] ${command.kind} 没做成:${failure}`);
    });
});

// 主进程没了就没人落库。沙箱的连接会让这个进程一直活着。
process.on("disconnect", () => process.exit(1));
