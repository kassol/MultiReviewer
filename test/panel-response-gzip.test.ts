/**
 * 面板 API 的响应压缩。打在真实 HTTP 上,用 `node:http` 发请求:`fetch` 会自己带
 * `Accept-Encoding` 并替人解压,看不到线上走的那几个字节。
 *
 * 出错、断开与排空几条要控制「压到一半」这个时刻,因此把 `zlib.gzip` 换成手动放行的一份;
 * 其余用例走真实压缩。
 */
import assert from "node:assert/strict";
import { request, type IncomingHttpHeaders } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { test, type TestContext } from "node:test";
import zlib from "node:zlib";

import { createDrain } from "../src/drain.ts";
import { openStore } from "../src/review/store/index.ts";
import {
  HARNESS_PR,
  startPanelHarness,
  type PanelHarness,
  type PanelHarnessOptions,
} from "./support/panel-harness.ts";

type RawResponse = { status: number; headers: IncomingHttpHeaders; body: Buffer };

function raw(
  h: PanelHarness,
  path: string,
  options: { method?: string; encoding?: string } = {},
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = request(
      `${h.serverUrl}/api${path}`,
      {
        method: options.method ?? "GET",
        headers: {
          cookie: h.cookie,
          ...(options.encoding === undefined ? {} : { "accept-encoding": options.encoding }),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () =>
          resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

const TEXT = "同一段说明反复出现,压得动。".repeat(400);

/** 起服务并播一轮正文远大于门槛的轨迹,返回读它的路径。 */
async function setup(options: PanelHarnessOptions = {}) {
  const h = await startPanelHarness(options);
  const store = openStore(h.db.url);
  const runId = await store.startRun({
    owner: HARNESS_PR.owner,
    repo: HARNESS_PR.repo,
    pullNumber: HARNESS_PR.number,
    headSha: "seeded-sha",
    startedAt: "2026-08-25T00:00:00.000Z",
    changedFiles: 1,
    changedLines: 1,
    batchCount: 1,
    reviewerPins: [],
  });
  await store.appendTrace(runId, {
    scope: "reviewer",
    reviewer: "test:global-model",
    kind: "assistant_message",
    payload: { text: TEXT },
  });
  return { h, path: `/runs/${runId}/trace` };
}

function assertTrace(body: Buffer): void {
  const { events } = JSON.parse(body.toString()) as { events: { payload: { text: string } }[] };
  assert.equal(events[0]!.payload.text, TEXT);
}

type GzipCallback = (error: Error | null, result: Buffer) => void;
type Gzip = (input: Buffer, options: zlib.ZlibOptions, callback: GzipCallback) => void;

/** 换掉 `zlib.gzip`。`node:` 内建模块的具名导入要同步一次才看得到替换。 */
function replaceGzip(t: TestContext, gzip: Gzip): void {
  t.mock.method(zlib, "gzip", gzip as never);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

/** 压缩停在半路,直到用例放行。 */
function heldGzip(t: TestContext, onHeld: () => void = () => {}) {
  let release!: () => void;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  replaceGzip(t, (input, _options, callback) => {
    release = () => callback(null, zlib.gzipSync(input));
    markStarted();
    onHeld();
  });
  return { started, release: () => release() };
}

test("客户端收 gzip:大响应压缩,长度与解压后的正文都对得上", async () => {
  const { h, path } = await setup();

  for (const encoding of ["gzip", "br, GZIP;q=0.5", "*", "deflate, gzip, br, zstd"]) {
    const response = await raw(h, path, { encoding });
    assert.equal(response.status, 200, encoding);
    assert.equal(response.headers["content-encoding"], "gzip", encoding);
    assert.equal(response.headers["vary"], "Accept-Encoding", encoding);
    assert.equal(response.headers["content-type"], "application/json; charset=utf-8", encoding);
    assert.equal(Number(response.headers["content-length"]), response.body.length, encoding);
    assertTrace(zlib.gunzipSync(response.body));
  }
});

test("压缩用固定的 3 级,不用默认级别", async () => {
  const { h, path } = await setup();
  const plain = (await raw(h, path)).body;
  const { body } = await raw(h, path, { encoding: "gzip" });

  assert.deepEqual(body, zlib.gzipSync(plain, { level: 3 }));
  // 夹具的正文分得出两档,上面那条才有意义。
  assert.notDeepEqual(body, zlib.gzipSync(plain));
});

test("客户端不收 gzip 时原样发,仍带 Vary 与正确的长度", async () => {
  const { h, path } = await setup();

  for (const encoding of [undefined, "br", "identity", "gzip;q=0", "gzip; q=0.0, *"]) {
    const response = await raw(h, path, encoding === undefined ? {} : { encoding });
    assert.equal(response.headers["content-encoding"], undefined, encoding);
    assert.equal(response.headers["vary"], "Accept-Encoding", encoding);
    assert.equal(Number(response.headers["content-length"]), response.body.length, encoding);
    assertTrace(response.body);
  }
});

test("1 KB 以下、HEAD 与 SSE 都不压缩", async () => {
  const { h, path } = await setup();

  const small = await raw(h, "/setup-status", { encoding: "gzip" });
  assert.equal(small.status, 200);
  assert.ok(small.body.length < 1024);
  assert.equal(small.headers["content-encoding"], undefined);

  // 面板 API 没有 HEAD 端点:回 404,只有头没有正文。
  const head = await raw(h, path, { method: "HEAD", encoding: "gzip" });
  assert.equal(head.status, 404);
  assert.equal(head.headers["content-encoding"], undefined);
  assert.equal(head.body.length, 0);

  const stream = await raw(h, `${path}/stream`, { encoding: "gzip" });
  assert.equal(stream.headers["content-type"], "text/event-stream; charset=utf-8");
  assert.equal(stream.headers["content-encoding"], undefined);
  assert.match(stream.body.toString(), /^id: /);
});

test("压缩的响应保留先前写下的 set-cookie", async () => {
  let ahead = 0;
  const { h, path } = await setup({ now: () => Date.now() + ahead });
  // 会话过半即续期,这一次的响应因此要带新的 cookie。
  ahead = 4 * 24 * 60 * 60 * 1000;

  const response = await raw(h, path, { encoding: "gzip" });
  assert.equal(response.headers["content-encoding"], "gzip");
  assert.match(response.headers["set-cookie"]?.[0] ?? "", /^multireviewer_session=/);
});

test("压缩出错时回落原文", async (t) => {
  const { h, path } = await setup();
  const logged = t.mock.method(console, "error", () => {});
  replaceGzip(t, (_input, _options, callback) => callback(new Error("线程池坏了"), Buffer.alloc(0)));

  const response = await raw(h, path, { encoding: "gzip" });
  assert.equal(response.status, 200);
  assert.equal(response.headers["content-encoding"], undefined);
  assert.equal(Number(response.headers["content-length"]), response.body.length);
  assertTrace(response.body);
  assert.equal(logged.mock.callCount(), 1);
});

test("压缩期间客户端断开:服务不抛错,后面的请求照常", async (t) => {
  const { h, path } = await setup();
  const held = heldGzip(t);
  const req = request(`${h.serverUrl}/api${path}`, {
    headers: { cookie: h.cookie, "accept-encoding": "gzip" },
  });
  const closed = new Promise<void>((resolve) => req.on("close", resolve));
  req.on("error", () => {});
  req.end();
  await held.started;
  req.destroy();
  await closed;
  // 走一趟别的请求,让服务端先处理完那条连接的断开。
  assert.equal((await raw(h, "/setup-status")).status, 200);

  held.release();
  assert.equal((await raw(h, "/setup-status")).status, 200);
});

test("压缩途中处理函数抛错:客户端只收到先答的那一份", async (t) => {
  const { h, path } = await setup();
  const logged = t.mock.method(console, "error", () => {});
  const held = heldGzip(t, () => {
    throw new Error("答完之后才出的错");
  });

  const pending = raw(h, path, { encoding: "gzip" });
  await held.started;
  // 等到兜底那一处记过日志再放行:它要是也回一份 500,抢先到的就是那一份。
  while (logged.mock.callCount() === 0) await new Promise((resolve) => setImmediate(resolve));
  held.release();

  const response = await pending;
  assert.equal(response.status, 200);
  assertTrace(zlib.gunzipSync(response.body));
});

test("排空等在途的压缩响应写完", async (t) => {
  const drain = createDrain();
  const { h, path } = await setup({ drain });
  const held = heldGzip(t);
  const pending = raw(h, path, { encoding: "gzip" });
  await held.started;

  drain.begin();
  let settled = false;
  const settling = drain.settle(60_000).then((abandoned) => {
    settled = true;
    return abandoned;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(settled, false);

  held.release();
  assertTrace(zlib.gunzipSync((await pending).body));
  assert.deepEqual(await settling, []);
});
