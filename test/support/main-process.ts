/**
 * 进程入口 `main.ts` 的 spawn 骨架(issue #249)。
 *
 * 启动那一档的用例(`main-boot` 与 `drain`)都要做同三件事:起一个真进程、把 stdout 与
 * stderr 并成一条文本、等它打出监听行。三件事只有一份,各用例只写自己那部分收尾。
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const MAIN = fileURLToPath(new URL("../../src/main.ts", import.meta.url));
/** 服务起好之后打的那一行。用例据它判「起来了」。 */
export const LISTENING = "MultiReviewer webhook 监听";

export type MainProcess = {
  child: Awaited<ReturnType<typeof spawn>>;
  /** 到此刻为止的 stdout 加 stderr。 */
  output: () => string;
  /** 监听行首次出现时给出端口。进程没起来就退出时 reject,并带上它的输出。 */
  listening: Promise<number>;
};

export function spawnMain(cwd: string, env: NodeJS.ProcessEnv): MainProcess {
  const child = spawn(process.execPath, [MAIN], { cwd, env });
  let output = "";
  const { promise: listening, resolve, reject } = Promise.withResolvers<number>();
  listening.catch(() => {});
  const collect = (chunk: Buffer): void => {
    output += chunk.toString("utf8");
    const port = new RegExp(`${LISTENING} (\\d+)\\n`).exec(output);
    if (port !== null) resolve(Number(port[1]));
  };
  child.on("close", (code) => reject(new Error(`进程没开始监听就退出了,退出码 ${code}\n${output}`)));
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  return { child, output: () => output, listening };
}
