/**
 * agent-loop 引擎的会话子进程入口:按席位编号分发消息,每个席位是一个互不相干的会话
 * (`session-l3-run.ts`)。主进程那一侧是 `session-host.ts`。
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { inspect } from "node:util";

import { DESKBOX_TOKEN_ENV } from "./env.ts";
import type { HostCommand, HostMessage } from "./session-host.ts";
import { type RunningSession, runSession } from "./session-l3-run.ts";
import type { SessionCommand, SessionWorkerMessage } from "./session-protocol.ts";

const deskboxToken = process.env[DESKBOX_TOKEN_ENV] ?? "";
const sessions = new Map<number, RunningSession>();
/** 正在跑的代码属于哪个席位。没接住的错误靠它找到主人。 */
const currentSeat = new AsyncLocalStorage<number>();

function post(message: HostMessage<SessionWorkerMessage>): void {
  process.send?.(message);
}

function leave(seat: number, code: number): void {
  sessions.delete(seat);
  post({ seat, exited: code });
}

process.on("message", (envelope: HostCommand<SessionCommand>) => {
  const { seat } = envelope;
  currentSeat.run(seat, () => {
    if ("abandon" in envelope) {
      sessions.get(seat)?.abandon();
      leave(seat, 1);
      return;
    }
    const { command } = envelope;
    if (command.kind === "open") {
      const session = runSession(
        command.request,
        deskboxToken,
        (message) => post({ seat, message }),
        (code) => leave(seat, code),
      );
      sessions.set(seat, session);
    }
    // 走掉的席位还可能收到迟到的回应。
    sessions.get(seat)?.handle(command);
  });
});

// 没接住的错误只带走它那个会话。说不出是谁的就整个退出,全部会话照日志接着跑。
process.on("uncaughtException", (error) => {
  const seat = currentSeat.getStore();
  const session = seat === undefined ? undefined : sessions.get(seat);
  // 已经走掉的会话留下的错误,不影响别人。它的密钥已经不在手上,原文因此不打出来。
  if (seat !== undefined && session === undefined) {
    console.error("[agent-session] 已经走掉的会话留下一个没接住的错误");
    return;
  }
  const text = [...sessions.values()].reduce((left, { redact }) => redact(left), inspect(error));
  console.error(`[agent-session] 没接住的错误: ${text}`);
  if (seat === undefined || session === undefined) process.exit(1);
  session.abandon();
  leave(seat, 1);
});

// 主进程没了就没人落库。沙箱的连接会让这个进程一直活着。
process.on("disconnect", () => process.exit(1));
