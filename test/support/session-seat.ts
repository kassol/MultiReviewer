/**
 * 不经主进程,直接在席位上开 agent-loop 会话:提交日志放在内存里。只属于子进程那一侧的事(隔离、
 * 一个会话出错、压测)用它;投递与恢复走 `agent-session.ts` 那套真实链路。
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LogRow } from "agent-loop";

import type { AgentSessionFileRef } from "../../src/reviewer/session-files.ts";
import type { SessionHosts } from "../../src/reviewer/session-host.ts";
import type {
  OpenSessionRequest,
  SessionCommand,
  SessionWorkerMessage,
} from "../../src/reviewer/session-protocol.ts";

/** 主进程那一侧替会话存着的东西。进程没了,拿它再开一次就接着跑。 */
export type Stored = {
  log: LogRow[];
  entries: { type: string; message?: { role: string; content: unknown } }[];
};

export type SeatOptions = {
  name: string;
  baseUrl: string;
  apiKey: string;
  deskbox: { url: string; target: string; root: string };
  repos: readonly { owner: string; repo: string; sha: string }[];
  purpose?: string;
  files?: readonly AgentSessionFileRef[];
  stored?: Stored;
};

export async function openSeat(hosts: SessionHosts, options: SeatOptions) {
  const stored: Stored = options.stored ?? { log: [], entries: [] };
  const agentDir = mkdtempSync(join(tmpdir(), "multireviewer-seat-"));
  const child = hosts.seat();
  const messages: SessionWorkerMessage[] = [];
  let status = "running";
  let seq = 0;
  const changed = new Set<() => void>();
  const command = (value: SessionCommand) => void child.send(value);

  child.on("message", (message: SessionWorkerMessage) => {
    if (message.kind === "log") {
      stored.log.push(...message.rows);
      stored.entries.push(...(message.entries as unknown as Stored["entries"]));
      command({ kind: "log-stored", id: message.id });
    } else {
      messages.push(message);
      if (message.kind === "state" && message.seq >= seq) status = message.status;
      if (message.kind === "finding-query") {
        command({ kind: "finding-query-result", requestId: message.requestId, findings: [] });
      }
    }
    for (const wake of changed) wake();
  });
  const gone = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once("exit", (code, signal) => {
      status = "gone";
      for (const wake of changed) wake();
      resolve({ code, signal });
    }),
  );
  child.once("close", () => rmSync(agentDir, { recursive: true, force: true }));

  /** 等到条件成立。会话没了而条件还不成立即抛错。 */
  const until = (ready: () => boolean) =>
    new Promise<void>((resolve, reject) => {
      const check = () => {
        if (ready()) resolve();
        else if (status === "gone") reject(new Error(`会话 ${options.name} 没了`));
        else return;
        changed.delete(check);
      };
      changed.add(check);
      check();
    });

  const { url, target, root } = options.deskbox;
  const request: OpenSessionRequest = {
    sessionRoot: agentDir,
    productName: options.name,
    purpose: options.purpose ?? "open-conversation",
    repos: options.repos.map(({ owner, repo, sha }) => ({
      owner, repo, headSha: sha, role: null, ruleCount: 0, factCount: 0,
    })),
    productKnowledge: [],
    runtimeModel: {
      provider: "stub",
      id: "stub-model",
      name: "stub-model",
      api: "openai-completions",
      baseUrl: options.baseUrl,
      input: ["text"],
      reasoning: false,
      contextWindow: 1_000_000,
      maxTokens: 16_000,
      sources: {
        name: "model-id",
        api: "service-target",
        baseUrl: "service-target",
        input: "runtime-baseline",
        reasoning: "runtime-baseline",
        contextWindow: "runtime-baseline",
        maxTokens: "runtime-baseline",
      },
    },
    agentLoop: {
      log: [...stored.log],
      sandbox: { url, target, root, key: options.name, files: options.files ?? [] },
      apiKey: options.apiKey,
      agentDir,
    },
  };
  command({ kind: "open", request });
  const opened = () => messages.some(({ kind }) => kind === "ready" || kind === "failed");
  await until(opened);

  return {
    child,
    stored,
    messages,
    gone,
    until,
    say: (text: string, id: string = randomUUID(), mode: "followUp" | "steer" = "followUp") => {
      status = "running";
      command({ kind: "prompt", id, text, mode, seq: ++seq });
    },
    stop: () => command({ kind: "stop" }),
    idle: () => until(() => status === "idle"),
    /** 与主进程回收一个会话同一条路。 */
    close: async () => {
      command({ kind: "drain" });
      await gone;
    },
  };
}
