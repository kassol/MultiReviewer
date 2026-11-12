/**
 * Agent 会话的文本文件附件(issue #336 的文本那一半)。
 *
 * 缝与别的面板用例相同:真 HTTP、临时库、文件落在临时库所在的那个目录(部署里的 data 目录)。
 * 压的是票的验收:按扩展名与 UTF-8 准入、超限拒收、落点与库里只有路径与几个数、取回原文、
 * 一条消息最多四个且认不出的 id 被拒、只有创建者传得了、删会话与删产品连文件一起删。
 *
 * 小文件进模型请求、大文件铺进会话根并被 `read` 读到,那两条在
 * `agent-session-files-subprocess.test.ts`:那里有真子进程与假模型服务。
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { openStore } from "../src/review/store/index.ts";
import {
  AGENT_SESSION_FILE_EXTENSIONS,
  MAX_AGENT_SESSION_FILE_BYTES,
  stripFileAttachments,
  withFileAttachments,
  type AgentSessionFileRef,
} from "../src/reviewer/session-files.ts";
import {
  HARNESS_SPEC,
  scopedUser,
  seedAvailableModelService,
  seedRepo,
  startPanelHarness,
  type PanelHarness,
} from "./support/panel-harness.ts";

const PASSWORD = "panel-agent-session-files-password";
const AT = "2026-09-12T00:00:00.000Z";
const PURPOSE = "requirement-breakdown";
const REPO_ID = 4243;

function as(
  h: PanelHarness,
  cookie: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  return fetch(`${h.serverUrl}/api${path}`, {
    method,
    headers: {
      cookie,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** 上传一个附件:body 就是文件本身,原文件名走查询参数(接口不收 multipart)。 */
function upload(
  h: PanelHarness,
  cookie: string,
  sessionId: number,
  name: string,
  bytes: Buffer | string,
): Promise<Response> {
  return fetch(
    `${h.serverUrl}/api/agent-sessions/${sessionId}/files?name=${encodeURIComponent(name)}`,
    {
      method: "POST",
      headers: { cookie, "content-type": "text/plain; charset=utf-8" },
      body: typeof bytes === "string" ? bytes : new Uint8Array(bytes),
    },
  );
}

type UploadedFile = { fileId: string; name: string; bytes: number; lines: number };

async function uploaded(
  h: PanelHarness,
  cookie: string,
  sessionId: number,
  name: string,
  text: string,
): Promise<UploadedFile> {
  const response = await upload(h, cookie, sessionId, name, text);
  const body = await response.text();
  assert.equal(response.status, 201, body);
  return (JSON.parse(body) as { file: UploadedFile }).file;
}

/** 起一套 harness:仓库进注册表、产品挂上它、创建者有 `agent:chat`。 */
async function startFileHarness(
  input: readonly ("text" | "image")[] = ["text"],
): Promise<{ h: PanelHarness; cookie: string; productId: number; sessionId: number }> {
  const h = await startPanelHarness();
  await seedAvailableModelService(h, HARNESS_SPEC.provider, [HARNESS_SPEC.model], {
    input: [...input],
  });
  await seedRepo(h, REPO_ID, "acme", "widgets");
  const created = await h.api("POST", "/products", { name: "报销系统" });
  assert.equal(created.status, 201);
  const { product } = (await created.json()) as { product: { id: number } };
  assert.equal((await h.api("PUT", `/products/${product.id}/repos/${REPO_ID}`)).status, 204);
  const cookie = await scopedUser(h, "member", PASSWORD, AT, [REPO_ID], ["agent:chat"]);
  const sessionId = await createSession(h, cookie, product.id);
  return { h, cookie, productId: product.id, sessionId };
}

async function createSession(
  h: PanelHarness,
  cookie: string,
  productId: number,
): Promise<number> {
  const response = await as(h, cookie, "POST", `/products/${productId}/sessions`, {
    purpose: PURPOSE,
  });
  const body = await response.text();
  assert.equal(response.status, 201, body);
  return (JSON.parse(body) as { session: { id: number } }).session.id;
}

/** 这个会话的附件目录,与图片同处一个目录下。 */
function fileDir(h: PanelHarness, sessionId: number): string {
  return join(h.db.dataDir, "agent-sessions", String(sessionId));
}

test("传一个 .md:文件落 data 目录,库里只有路径与几个数,取回是原文", async () => {
  const { h, cookie, sessionId } = await startFileHarness();
  const text = "# 报销单\n\n可以撤回。\n";
  const file = await uploaded(h, cookie, sessionId, "notes.md", text);
  assert.deepEqual(
    { name: file.name, bytes: file.bytes, lines: file.lines },
    { name: "notes.md", bytes: Buffer.byteLength(text), lines: 3 },
  );

  // 落点:与图片同一个会话目录,文件名是附件 id 加扩展名。
  const path = join(fileDir(h, sessionId), `${file.fileId}.md`);
  assert.ok(existsSync(path), `附件没落在 ${path}`);
  assert.equal(readFileSync(path, "utf8"), text);

  // 库里只有路径与几个数:全文一个字节都不进库。
  const store = openStore(h.db.url);
  const row = await store.getAgentSessionFile(sessionId, file.fileId);
  assert.deepEqual(
    { name: row?.name, path: row?.path, bytes: row?.bytes, lines: row?.lines },
    { name: "notes.md", path, bytes: file.bytes, lines: 3 },
  );

  // 取回:创建者拿得到原文。
  const fetched = await as(h, cookie, "GET", `/agent-sessions/${sessionId}/files/${file.fileId}`);
  assert.equal(fetched.status, 200);
  assert.equal(fetched.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(await fetched.text(), text);

  // 认不出的附件 id 与会话不存在分开说。
  const missing = await as(
    h,
    cookie,
    "GET",
    `/agent-sessions/${sessionId}/files/00000000-0000-4000-8000-000000000000`,
  );
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: "没有这个附件" });
});

test("准入按扩展名与内容两道:.yml 与 .yaml 同样收,认不出的扩展名 415", async () => {
  const { h, cookie, sessionId } = await startFileHarness();
  const yaml = await uploaded(h, cookie, sessionId, "values.yml", "a: 1\nb: 2\n");
  assert.equal(yaml.name, "values.yml");
  // 落盘统一用 yaml 作后缀:原文件名照旧记着,磁盘上不必有第二个扩展名。
  assert.ok(existsSync(join(fileDir(h, sessionId), `${yaml.fileId}.yaml`)));
  assert.equal((await upload(h, cookie, sessionId, "config.yaml", "a: 1\n")).status, 201);

  const wrongType = await upload(h, cookie, sessionId, "script.sh", "#!/bin/sh\n");
  assert.equal(wrongType.status, 415);
  assert.deepEqual(await wrongType.json(), {
    error: `文本附件只收 ${AGENT_SESSION_FILE_EXTENSIONS}`,
  });

  // 没有文件名就判不了扩展名,与类型不对分开说。
  const nameless = await fetch(`${h.serverUrl}/api/agent-sessions/${sessionId}/files`, {
    method: "POST",
    headers: { cookie, "content-type": "text/plain" },
    body: "x",
  });
  assert.equal(nameless.status, 400);
  assert.deepEqual(await nameless.json(), {
    error: "上传文本附件要在查询参数里带文件名:?name=文件名",
  });
});

test("内容不是 UTF-8 文本的拒收:解不开的字节与含 NUL 的各一档", async () => {
  const { h, cookie, sessionId } = await startFileHarness();

  // 0xff 不是任何 UTF-8 序列的开头。
  const invalid = await upload(h, cookie, sessionId, "bad.txt", Buffer.from([0xff, 0xfe, 0x41]));
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), {
    error: "这个文件不是 UTF-8 文本:解不开,或者含 NUL 字节",
  });

  // 合法 UTF-8 里夹一个 NUL:二进制的常见痕迹,文本文件里没有它的用处。
  const nul = await upload(h, cookie, sessionId, "binary.txt", Buffer.from("前\0后", "utf8"));
  assert.equal(nul.status, 400);
  assert.deepEqual(await nul.json(), {
    error: "这个文件不是 UTF-8 文本:解不开,或者含 NUL 字节",
  });

  // 中文与 emoji 是合法 UTF-8,照收——判的是编码不是字符集。
  const chinese = await uploaded(h, cookie, sessionId, "中文.md", "账单😀\n");
  assert.equal(chinese.bytes, Buffer.byteLength("账单😀\n"));
});

test("单个文件超过 20MB 拒收,一条消息最多带四个附件,认不出的 id 也被拒", async () => {
  const { h, cookie, sessionId } = await startFileHarness();

  const oversized = Buffer.alloc(MAX_AGENT_SESSION_FILE_BYTES + 1, 0x61);
  // 服务端读到超限就回 413 并断开,客户端可能先收到响应、也可能在写 body 时撞上断开。
  const rejected = await upload(h, cookie, sessionId, "big.md", oversized).catch(
    (error: unknown) => error,
  );
  assert.ok(rejected instanceof Response, `超限上传没有回响应:${String(rejected)}`);
  assert.equal(rejected.status, 413);

  const ids: string[] = [];
  for (let index = 0; index < 5; index += 1) {
    ids.push((await uploaded(h, cookie, sessionId, `one-${index}.md`, "x\n")).fileId);
  }
  const tooMany = await as(h, cookie, "POST", `/agent-sessions/${sessionId}/messages`, {
    clientMessageId: "c1",
    text: "看这五份",
    files: ids,
  });
  assert.equal(tooMany.status, 400);
  assert.deepEqual(await tooMany.json(), {
    error: "files 是这个会话上传过的附件 id,最多 4 个",
  });

  const unknown = await as(h, cookie, "POST", `/agent-sessions/${sessionId}/messages`, {
    clientMessageId: "c2",
    text: "看这份",
    files: ["00000000-0000-4000-8000-000000000000"],
  });
  assert.equal(unknown.status, 400);
});

test("文本附件不受辅助模型能力限制:目录只声明 text 时照样传、照样发", async () => {
  const { h, cookie, sessionId } = await startFileHarness(["text"]);
  const read = await as(h, cookie, "GET", `/agent-sessions/${sessionId}`);
  assert.equal(((await read.json()) as { imageInput: boolean }).imageInput, false);

  const file = await upload(h, cookie, sessionId, "notes.md", "可以撤回\n");
  assert.equal(file.status, 201);
  const message = await as(h, cookie, "POST", `/agent-sessions/${sessionId}/messages`, {
    clientMessageId: "c1",
    text: "按这份改",
    files: [(await file.json() as { file: UploadedFile }).file.fileId],
  });
  assert.equal(message.status, 202);
});

test("上传只给创建者:系统管理员 403,同事连会话都看不到", async () => {
  const { h, cookie, sessionId } = await startFileHarness();

  const admin = await upload(h, h.cookie, sessionId, "notes.md", "x");
  assert.equal(admin.status, 403);
  assert.deepEqual(await admin.json(), { error: "只有会话的创建者能做" });

  const other = await scopedUser(h, "other", PASSWORD, AT, [REPO_ID], ["agent:chat"]);
  const stranger = await upload(h, other, sessionId, "notes.md", "x");
  assert.equal(stranger.status, 404);

  const file = await uploaded(h, cookie, sessionId, "notes.md", "x");
  const peek = await as(h, other, "GET", `/agent-sessions/${sessionId}/files/${file.fileId}`);
  assert.equal(peek.status, 404);
  assert.deepEqual(await peek.json(), { error: "没有这个 Agent 会话" });
});

test("删会话与删产品都连附件文件一起删", async () => {
  const { h, cookie, productId, sessionId } = await startFileHarness();
  const second = await createSession(h, cookie, productId);
  await uploaded(h, cookie, sessionId, "notes.md", "x");
  await uploaded(h, cookie, second, "notes.md", "x");
  assert.ok(existsSync(fileDir(h, sessionId)));
  assert.ok(existsSync(fileDir(h, second)));

  assert.equal((await as(h, cookie, "DELETE", `/agent-sessions/${sessionId}`)).status, 204);
  assert.equal(existsSync(fileDir(h, sessionId)), false);
  const store = openStore(h.db.url);
  assert.deepEqual(await store.listAgentSessionFiles(sessionId), []);

  const removed = await h.api("DELETE", `/products/${productId}`);
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { cascade: { sessions: 1 } });
  assert.equal(existsSync(fileDir(h, second)), false);
});

test("没有附件时那句原样返回,有附件时接在用户消息后面并带可识别的标记", () => {
  assert.equal(withFileAttachments("按这份改", []), "按这份改");
  assert.equal(withFileAttachments("按这份改", undefined), "按这份改");

  const text = withFileAttachments("按这份改", [
    {
      type: "file-ref",
      fileId: "one",
      name: "notes.md",
      path: "/nowhere/one.md",
      bytes: 1024 * 1024,
      lines: 40,
    },
  ]);
  // 大文件只给路径与几个数:全文不进消息。
  assert.match(text, /^按这份改\n\n附件 notes\.md（1048576 字节，40 行）：/);
  assert.ok(text.includes('<!-- multireviewer-file:{"id":"one","name":"notes.md"'));
  assert.ok(text.includes("attachments/one.md"));
  assert.ok(text.includes("offset / limit"));

  // 标题与面包屑取首条用户消息:附件段(小文件内联的那一段与只给路径的大文件那一段都算)
  // 整段切掉,只剩下人自己写的字;只有附件没有话的那条切完是空串。
  const inline: AgentSessionFileRef = {
    type: "file-ref",
    fileId: "two",
    name: "small.md",
    path: "/nowhere/two.md",
    bytes: 8,
    lines: 1,
  };
  const large: AgentSessionFileRef = {
    type: "file-ref",
    fileId: "three",
    name: "big.md",
    path: "/nowhere/three.md",
    bytes: 1024 * 1024,
    lines: 40,
  };
  assert.equal(stripFileAttachments("按这份改"), "按这份改");
  assert.equal(stripFileAttachments(""), "");
  assert.equal(stripFileAttachments(withFileAttachments("按这份改", [inline, large])).trim(), "按这份改");
  assert.equal(stripFileAttachments(withFileAttachments("", [large])).trim(), "");
});
