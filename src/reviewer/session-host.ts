/**
 * 会话子进程的席位:一个进程里放一个或几个会话,主进程拿到的每个席位用起来就像一个独占的子进程。
 *
 * 席位的消息带着它的编号过 IPC。编号每次开会话都换新的,同一个会话重开之后因此收不到上一次的
 * 迟到消息。这个文件不认识消息内容,也不引用业务模块:以后可以连同子进程一起搬走。
 */
import { type ChildProcess, fork, type Serializable } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PI_AGENT_DIR_ENV, reviewerEnv } from "./env.ts";

/** 主进程投给子进程的。`abandon` 是不再要这个会话:立刻扔掉,不收尾。 */
export type HostCommand<Command> = { seat: number } & ({ command: Command } | { abandon: true });

/** 子进程回传的。`exited` 是这个席位的最后一条。 */
export type HostMessage<Message> = { seat: number } & ({ message: Message } | { exited: number });

/** 主进程用到的那几样子进程接口。独占的子进程与席位都满足它。 */
export interface SessionChild extends EventEmitter {
  readonly pid?: number | undefined;
  readonly connected: boolean;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  send(message: Serializable, callback?: (error: Error | null) => void): boolean;
  kill(signal?: NodeJS.Signals): boolean;
  /** 与别的会话同在的进程没了:错不一定在这个会话。只有席位有它。 */
  readonly lostWithHost?: boolean;
}

/** 扔掉一个席位之后,等进程回一声的时限。不回就是整个进程卡住了。 */
const ABANDON_TIMEOUT_MS = 5000;

type HostProcess = {
  child: ChildProcess;
  seats: Map<number, Seat>;
  /** 扔掉了、进程还没回话的席位。 */
  abandoned: Map<number, NodeJS.Timeout>;
};

class Seat extends EventEmitter implements SessionChild {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  connected = true;
  lostWithHost = false;
  readonly #id: number;
  readonly #host: HostProcess;
  readonly #leave: () => void;

  constructor(id: number, host: HostProcess, leave: () => void) {
    super();
    this.#id = id;
    this.#host = host;
    this.#leave = leave;
  }

  get pid(): number | undefined {
    return this.#host.child.pid;
  }

  send(command: Serializable, callback: (error: Error | null) => void = () => {}): boolean {
    if (!this.connected || !this.#host.child.connected) {
      callback(new Error("会话子进程已经断开"));
      return false;
    }
    return this.#host.child.send({ seat: this.#id, command } satisfies HostCommand<Serializable>, callback);
  }

  /** 这个席位从此刻起作废:之后到的消息一律不认,没落库的提交因此等于没发生过。 */
  kill(signal: NodeJS.Signals = "SIGKILL"): boolean {
    if (!this.connected || this.exitCode !== null || this.signalCode !== null) return false;
    const { child, abandoned } = this.#host;
    if (child.connected) {
      abandoned.set(
        this.#id,
        setTimeout(() => {
          console.error(`[agent-session] 会话子进程 ${child.pid} 没有回应,强杀`);
          child.kill("SIGKILL");
        }, ABANDON_TIMEOUT_MS).unref(),
      );
      child.send({ seat: this.#id, abandon: true } satisfies HostCommand<never>, () => {});
    }
    this.end(null, signal);
    return true;
  }

  /** 席位走完了:与子进程同一组事件,同样不在调用它的那一刻发出。 */
  end(code: number | null, signal: NodeJS.Signals | null): void {
    this.connected = false;
    this.exitCode = code;
    this.signalCode = signal;
    this.#leave();
    process.nextTick(() => {
      this.emit("exit", code, signal);
      this.emit("disconnect");
      this.emit("close", code, signal);
    });
  }
}

export type { Seat };

/** 同一份环境的会话子进程。最后一个席位走了,进程就退出。 */
export class SessionHosts {
  readonly #workerPath: string;
  readonly #env: Readonly<Record<string, string>>;
  readonly #seatsPerProcess: number;
  /** 还收得下新会话的与坐满了的都在;没了的、正在退的不在。 */
  readonly #processes = new Set<HostProcess>();
  #lastSeat = 0;

  constructor(workerPath: string, env: Readonly<Record<string, string>>, seatsPerProcess: number) {
    this.#workerPath = workerPath;
    this.#env = env;
    this.#seatsPerProcess = seatsPerProcess;
  }

  /** 要一个席位:先坐进有空位的进程,都满了再起一个。 */
  seat(): Seat {
    const host =
      // 有席位扔掉了还没回话的那个可能卡住了,不再往里放。
      [...this.#processes].find(
        ({ seats, abandoned }) => seats.size < this.#seatsPerProcess && abandoned.size === 0,
      ) ?? this.#start();
    const id = ++this.#lastSeat;
    const seat = new Seat(id, host, () => {
      host.seats.delete(id);
      if (host.seats.size > 0) return;
      this.#processes.delete(host);
      for (const timer of host.abandoned.values()) clearTimeout(timer);
      if (host.child.pid !== undefined) host.child.kill("SIGKILL");
    });
    host.seats.set(id, seat);
    return seat;
  }

  #start(): HostProcess {
    // 进程自己的目录:不落在任何一个会话的目录里,也不让 Pi 去读宿主机上的那一份。
    const dir = mkdtempSync(join(tmpdir(), "multireviewer-session-host-"));
    const child = fork(this.#workerPath, {
      cwd: dir,
      env: reviewerEnv(process.env, { ...this.#env, [PI_AGENT_DIR_ENV]: dir }),
      // 不继承父进程的 execArgv:在 `node --test` 下会被当成测试文件启动。
      execArgv: [],
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    const host: HostProcess = { child, seats: new Map(), abandoned: new Map() };
    this.#processes.add(host);

    child.on("message", (envelope: HostMessage<Serializable>) => {
      const seat = host.seats.get(envelope.seat);
      if ("message" in envelope) {
        seat?.emit("message", envelope.message);
        return;
      }
      clearTimeout(host.abandoned.get(envelope.seat));
      host.abandoned.delete(envelope.seat);
      seat?.end(envelope.exited, null);
    });
    child.on("error", (error) => {
      this.#processes.delete(host);
      for (const seat of host.seats.values()) seat.emit("error", error);
    });
    child.on("exit", (code, signal) => {
      this.#processes.delete(host);
      for (const timer of host.abandoned.values()) clearTimeout(timer);
      // 先全部记好再通知:第一个收到的人可能当场来问别的席位。
      for (const seat of host.seats.values()) {
        seat.lostWithHost = this.#seatsPerProcess > 1;
        seat.exitCode = code;
        seat.signalCode = signal;
      }
      for (const seat of host.seats.values()) seat.emit("exit", code, signal);
    });
    // 退出之后管道里可能还有没读出来的消息,读完才断开。
    child.on("disconnect", () => {
      for (const seat of host.seats.values()) {
        seat.connected = false;
        seat.emit("disconnect");
      }
    });
    child.on("close", (code, signal) => {
      rmSync(dir, { recursive: true, force: true });
      for (const seat of host.seats.values()) seat.emit("close", code, signal);
      host.seats.clear();
    });
    return host;
  }
}
