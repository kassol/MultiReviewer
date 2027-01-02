/**
 * agent-loop 引擎里主进程与子进程都要用的那几件:会话的沙箱,以及排着的消息。
 *
 * 主进程只在会话没有子进程、而提交日志或沙箱还留着时用到它,因此按需加载:走 Pi 引擎的会话不该为
 * 它付加载 agent-loop 的代价。
 */
import {
  clearQueuedMessages,
  Deskbox,
  type LogRow,
  openSandbox,
  queuedMessages,
  type Sandbox,
  type SandboxFile,
  secretUrl,
  type SessionState,
} from "agent-loop";

import { imageRefOf } from "./session-entries.ts";
import type { AgentSessionImageRef } from "./session-images.ts";
import type { AgentSessionMessageMode, SessionSandbox } from "./session-protocol.ts";

/** 这个会话的沙箱。名字、仓库与 commit 都相同,找回的就是同一台。 */
export function sessionSandbox(
  { url, key, target, root }: Omit<SessionSandbox, "files">,
  token: string,
  repos: readonly { owner: string; repo: string; sha: string }[],
  files?: () => Promise<readonly SandboxFile[]>,
): Sandbox {
  return openSandbox({
    deskbox: new Deskbox(url, token),
    key,
    targets: [target],
    repos: repos.map(({ owner, repo, sha }) => ({
      path: `${owner}/${repo}`,
      url: secretUrl(target, `${owner}/${repo}`),
      commit: sha,
    })),
    ...(files === undefined ? {} : { files }),
    ...(root === undefined ? {} : { root }),
  });
}

type Queued = { mode: AgentSessionMessageMode; text: string; images?: AgentSessionImageRef[] };

/** 排着的消息换成主进程的形状。图片在循环里是文件引用。 */
export function queueOf(queued: SessionState["queued"]): Queued[] {
  return queued.map(({ mode, content }) => {
    if (typeof content === "string") return { mode, text: content };
    const images = content.flatMap((part) => (part.type === "image" ? [imageRefOf(part)] : []));
    return {
      mode,
      text: content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""),
      ...(images.length === 0 ? {} : { images }),
    };
  });
}

/** 一段没人在跑的日志里排着的消息。读不懂的日志里一条都没有。 */
export async function loggedQueue(rows: readonly LogRow[]): Promise<Queued[]> {
  try {
    return queueOf(await queuedMessages(rows));
  } catch (error) {
    console.error("[agent-session] 提交日志读不懂:", error);
    return [];
  }
}

export { clearQueuedMessages };
