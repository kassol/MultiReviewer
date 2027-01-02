/**
 * agent-loop 会话子进程的压测:同一份负载,比较每个进程放几个会话。只在 Linux 开发机上跑。
 *
 *   node scripts/bench-session-hosts.ts load  <每进程会话数> <会话数> <long|chat>
 *   node scripts/bench-session-hosts.ts churn <每进程会话数> <轮数>
 *   node scripts/bench-session-hosts.ts kill  <每进程会话数> <会话数>
 *
 * 模型与 Deskbox 都是假的,跑在另一个进程里,不算进读数。量的是会话子进程:内存取
 * `/proc/<pid>/smaps_rollup` 的 PSS,每 100 毫秒一次;事件循环延迟由子进程自己量。提交日志放在
 * 内存里,不经数据库。每次打印一行 JSON。
 *
 * long 是一条消息读 60 次文件(每次约 25 KB)再答一句;chat 是 5 条消息各答一段。
 */
import { execFileSync, fork } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startFakeDeskbox } from "agent-loop/testing";

import { DESKBOX_TOKEN_ENV } from "../src/reviewer/env.ts";
import { SessionHosts } from "../src/reviewer/session-host.ts";
import { openSeat, type Stored } from "../test/support/session-seat.ts";

const WORKER = new URL("../src/reviewer/session-worker-l3.ts", import.meta.url).pathname;
const TOKEN = "bench-token";
const READS = 60;
const CHAT_TURNS = 5;
/** 一段回答分多少块流出来、隔多久一块。 */
const CHUNKS = 40;
const CHUNK_MS = 20;
const IDLE_MS = 10_000;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/* ─────────────── 假模型与假 Deskbox ─────────────── */

/** 读过几次由请求里的工具结果数得出,因此进程没了之后重发同一个请求,得到同一个回答。 */
async function serveFakes(repoDir: string): Promise<void> {
  const answer = async (response: ServerResponse, reads: number, long: boolean) => {
    const chunk = (body: object) =>
      response.write(`data: ${JSON.stringify({ id: "bench", object: "chat.completion.chunk", ...body })}\n\n`);
    response.writeHead(200, { "content-type": "text/event-stream" });
    const calls = long && reads < READS;
    for (let at = 0; at < (calls ? 5 : CHUNKS); at += 1) {
      chunk({ choices: [{ index: 0, delta: { role: "assistant", content: `这是第 ${at} 段回答。` }, finish_reason: null }] });
      await wait(CHUNK_MS);
    }
    if (calls) {
      const call = {
        index: 0, id: `call-${reads}`, type: "function",
        function: { name: "read", arguments: JSON.stringify({ path: `acme/bench/src/file-${reads}.ts` }) },
      };
      chunk({ choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: null }] });
    }
    chunk({ choices: [{ index: 0, delta: {}, finish_reason: calls ? "tool_calls" : "stop" }] });
    chunk({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
    response.end("data: [DONE]\n\n");
  };
  const model = createServer((request, response) => {
    const body: Buffer[] = [];
    request.on("data", (part: Buffer) => body.push(part));
    request.on("end", () => {
      const { messages } = JSON.parse(Buffer.concat(body).toString()) as { messages: { role: string; content: unknown }[] };
      const reads = messages.filter(({ role }) => role === "tool").length;
      const long = JSON.stringify(messages.findLast(({ role }) => role === "user")).includes("读完");
      void answer(response, reads, long).catch(() => response.destroy());
    });
  });
  model.keepAliveTimeout = 0;
  await new Promise<void>((resolve) => void model.listen(0, "127.0.0.1", resolve));
  const deskbox = await startFakeDeskbox(TOKEN, { "bench/acme/bench": `file://${repoDir}` });
  process.send!({ model: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`, deskbox: deskbox.url });
  process.on("disconnect", () => {
    deskbox.close();
    process.exit(0);
  });
}

/* ─────────────── 读数 ─────────────── */

function workers(): number[] {
  return execFileSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8" })
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((words) => Number(words[1]) === process.pid && words.join(" ").includes("session-worker-l3"))
    .map((words) => Number(words[0]));
}

function pssMb(pids: readonly number[]): number {
  let total = 0;
  for (const pid of pids) {
    try {
      total += Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"))![1]);
    } catch {
      // 刚退出的进程。
    }
  }
  return Math.round(total / 1024);
}

/** 由 `--import` 装进会话子进程:把它自己的事件循环延迟每秒写一次文件。 */
const PROBE = `
import { monitorEventLoopDelay } from "node:perf_hooks";
import { writeFileSync } from "node:fs";
if (process.argv[1]?.includes("session-worker-l3")) {
  const whole = monitorEventLoopDelay({ resolution: 10 });
  const running = monitorEventLoopDelay({ resolution: 10 });
  whole.enable();
  running.enable();
  process.on("SIGUSR2", () => running.reset());
  const ms = (value) => Math.round(value / 1e5) / 10;
  setInterval(() => writeFileSync(process.env.BENCH_PROBE_DIR + "/" + process.pid, JSON.stringify({
    p99: ms(whole.percentile(99)), runP99: ms(running.percentile(99)), runMax: ms(running.max), cpu: Math.round(process.cpuUsage().user / 1000 + process.cpuUsage().system / 1000),
  })), 1000).unref();
}`;

async function main(): Promise<void> {
  const [mode = "load", perProcess = "1", count = "1", kind = "long"] = process.argv.slice(2);
  const dir = mkdtempSync(join(tmpdir(), "multireviewer-bench-"));
  const repoDir = join(dir, "repo");
  const probes = join(dir, "probes");
  mkdirSync(join(repoDir, "src"), { recursive: true });
  mkdirSync(probes);
  for (let at = 0; at < READS; at += 1) {
    const lines = Array.from({ length: 400 }, (_, line) => `export const value_${at}_${line} = "一段代码 ${at * line}";`);
    writeFileSync(join(repoDir, `src/file-${at}.ts`), lines.join("\n"));
  }
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repoDir, "-c", "user.name=b", "-c", "user.email=b@b", ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "bench");
  const sha = git("rev-parse", "HEAD");

  const fakes = fork(process.argv[1]!, ["fakes", repoDir]);
  // 每个假沙箱固定占 20 个线程,十几个就能顶到容器的进程数上限。
  fakes.once("exit", (code) => code === 0 || process.exit(1));
  const urls = await new Promise<{ model: string; deskbox: string }>((resolve) => void fakes.once("message", resolve));
  process.env["BENCH_PROBE_DIR"] = probes;
  process.env["NODE_OPTIONS"] = `--import=data:text/javascript,${encodeURIComponent(PROBE)}`;
  const hosts = new SessionHosts(WORKER, { [DESKBOX_TOKEN_ENV]: TOKEN }, Number(perProcess));
  let opened = 0;
  const open = (stored?: Stored, name = `bench-${++opened}`) =>
    openSeat(hosts, {
      name, baseUrl: urls.model, apiKey: `bench-key-${name}`,
      deskbox: { url: urls.deskbox, target: "bench", root: join(dir, name) },
      repos: [{ owner: "acme", repo: "bench", sha }],
      ...(stored === undefined ? {} : { stored }),
    });
  const run = async (seat: Awaited<ReturnType<typeof openSeat>>, load: string) => {
    for (let turn = 0; turn < (load === "long" ? 1 : CHAT_TURNS); turn += 1) {
      seat.say(load === "long" ? "读完全部文件" : `聊第 ${turn} 句`);
      await seat.idle();
    }
  };
  const report = (result: object) => console.log(JSON.stringify({ mode, perProcess: Number(perProcess), count: Number(count), ...result }));

  if (mode === "load") {
    let peak = 0;
    const seats = await Promise.all(Array.from({ length: Number(count) }, () => open()));
    const pids = workers();
    const openedMb = pssMb(pids);
    const sampling = setInterval(() => (peak = Math.max(peak, pssMb(pids))), 100);
    for (const pid of pids) process.kill(pid, "SIGUSR2");
    const started = Date.now();
    await Promise.all(seats.map((seat) => run(seat, kind)));
    const seconds = Math.round((Date.now() - started) / 100) / 10;
    await wait(1100);
    const loops = readdirSync(probes).map((file) => JSON.parse(readFileSync(join(probes, file), "utf8")) as { p99: number; runP99: number; runMax: number; cpu: number });
    await wait(IDLE_MS);
    clearInterval(sampling);
    report({
      kind, processes: pids.length, openedMb, peakMb: peak, idleMb: pssMb(pids), seconds,
      // `p99Ms` 连同加载与打开会话,`run` 两格从第一条消息算起。都取最差的那个进程。
      p99Ms: Math.max(...loops.map(({ p99 }) => p99)),
      runP99Ms: Math.max(...loops.map(({ runP99 }) => runP99)),
      runMaxMs: Math.max(...loops.map(({ runMax }) => runMax)),
      cpuSeconds: Math.round(loops.reduce((sum, { cpu }) => sum + cpu, 0) / 100) / 10,
    });
    await Promise.all(seats.map((seat) => seat.close()));
  } else if (mode === "churn") {
    // 一个会话一直开着,进程因此不退;另外 3 个一轮轮地开、读 60 次文件、关。
    const keeper = await open();
    const [pid] = workers();
    const idle: number[] = [];
    for (let round = 0; round < Number(count); round += 1) {
      const seats = await Promise.all([1, 2, 3].map(() => open()));
      await Promise.all(seats.map((seat) => run(seat, "long")));
      await Promise.all(seats.map((seat) => seat.close()));
      await wait(2000);
      idle.push(pssMb([pid!]));
    }
    report({ sessions: opened - 1, idleMbAfterEachRound: idle });
    await keeper.close();
  } else {
    const names = Array.from({ length: Number(count) }, (_, at) => `bench-kill-${at}`);
    const seats = await Promise.all(names.map((name) => open(undefined, name)));
    for (const seat of seats) seat.say("读完全部文件", "only-message");
    // 各会话读到一半时杀掉全部进程。
    const results = (stored: Stored) => stored.entries.filter(({ message }) => message?.role === "toolResult").length;
    await Promise.all(seats.map((seat) => seat.until(() => results(seat.stored) >= READS / 2)));
    const before = seats.map(({ stored }) => results(stored));
    const started = Date.now();
    for (const pid of workers()) process.kill(pid, "SIGKILL");
    await Promise.all(seats.map(({ gone }) => gone));
    const again = await Promise.all(seats.map((seat, at) => open(seat.stored, names[at]!)));
    const reopenedMs = Date.now() - started;
    // 已经落进日志的那一条再投一次,不该多出一条。
    for (const seat of again) seat.say("读完全部文件", "only-message");
    await Promise.all(again.map((seat) => seat.idle()));
    const whole = again.filter(({ stored }) => {
      const roles = stored.entries.map(({ message }) => message?.role);
      return roles.filter((role) => role === "user").length === 1 && results(stored) === READS && roles.at(-1) === "assistant";
    });
    report({ killedAtReads: [Math.min(...before), Math.max(...before)], resumedWhole: whole.length, reopenedMs });
    await Promise.all(again.map((seat) => seat.close()));
  }
  fakes.disconnect();
  await wait(500);
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

if (process.argv[2] === "fakes") await serveFakes(process.argv[3]!);
else await main();
