/**
 * Agent 会话的文本附件进了模型请求与落进会话根(issue #336 的文本那一半)。
 *
 * 缝与 `agent-session-subprocess.test.ts` 相同:真子进程、本机假模型服务、临时库。这里压的
 * 是三件事——小文件全文接在用户消息后面进模型请求;大文件不进消息正文,而是铺进会话根、
 * 模型用 `read` 读得到;子进程回收之后重新备的会话根里,大文件仍铺得回来,历史消息里写的
 * 相对路径照样有效。
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { disposeAgentSessions } from "../src/webhook/agent-session.ts";
import {
  bodyOf,
  idle,
  messagesAtLeast,
  NEVER,
  queueOf,
  requestsAtLeast,
  startSessionHarness,
  stop,
  systemMessageMatching,
  test,
} from "./support/agent-session.ts";
import type { StubTurn } from "./support/model-stub.ts";
import type { PanelHarness } from "./support/panel-harness.ts";
import { pngBytes } from "./support/png.ts";

const MESSAGE = "按这份说明改";

type UploadedFile = { fileId: string; name: string; bytes: number; lines: number };

async function upload(
  h: PanelHarness,
  cookie: string,
  sessionId: number,
  name: string,
  text: string,
): Promise<UploadedFile> {
  const response = await fetch(
    `${h.serverUrl}/api/agent-sessions/${sessionId}/files?name=${encodeURIComponent(name)}`,
    {
      method: "POST",
      headers: { cookie, "content-type": "text/plain; charset=utf-8" },
      body: text,
    },
  );
  const body = await response.text();
  assert.equal(response.status, 201, body);
  return (JSON.parse(body) as { file: UploadedFile }).file;
}

function send(
  h: PanelHarness,
  cookie: string,
  sessionId: number,
  clientMessageId: string,
  text: string,
  files: readonly string[],
  images: readonly string[] = [],
): Promise<Response> {
  return fetch(`${h.serverUrl}/api/agent-sessions/${sessionId}/messages`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ clientMessageId, text, files, images }),
  });
}

/**
 * 这个附件在不在 agent 的工作目录里。Pi 引擎的会话根是每次起子进程时新备的临时目录,按附件 id
 * 在临时目录里找;agent-loop 引擎在沙箱里。
 */
function attachmentInSessionRoot(
  { deskbox, sessionId }: Awaited<ReturnType<typeof startSessionHarness>>,
  fileId: string,
): boolean {
  const roots =
    deskbox === undefined
      ? readdirSync(tmpdir())
          .filter((name) => name.startsWith("multireviewer-session-root-"))
          .map((name) => join(tmpdir(), name))
      : [join(deskbox.root(sessionId), "work")];
  return roots.some((root) => existsSync(join(root, "attachments", `${fileId}.md`)));
}

test("小文件全文接在用户消息后面进模型请求", async () => {
  const turns: StubTurn[] = [{ text: "收到", usage: { input: 40, output: 8 } }];
  const started = await startSessionHarness(turns);
  const { h, cookie, sessionId, requests, close } = started;
  try {
    const text = "# 抬头\n\nINLINE-NEEDLE:这一行只该出现在模型请求里。\n";
    const file = await upload(h, cookie, sessionId, "notes.md", text);
    assert.deepEqual({ name: file.name, lines: file.lines }, { name: "notes.md", lines: 3 });

    const accepted = await send(h, cookie, sessionId, "c1", MESSAGE, [file.fileId]);
    const acceptedText = await accepted.text();
    assert.equal(accepted.status, 202, acceptedText);

    await requestsAtLeast(requests, 1);
    const body = bodyOf(requests[0]!);
    // 一并发出:那句话与附件段在同一个用户消息里。
    assert.ok(body.includes(MESSAGE));
    assert.match(body, /附件 notes\.md：/);
    assert.ok(body.includes("INLINE-NEEDLE"));
    // 围栏的语言名取扩展名,模型读得懂这是 Markdown。
    assert.ok(body.includes("```md"));
    // 内联那一路不往会话根里铺文件。
    assert.equal(attachmentInSessionRoot(started, file.fileId), false);

    await messagesAtLeast(h.db.url, sessionId, 2);
    await idle(h, cookie, sessionId);
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("大文件进会话根、消息里只给相对路径,模型用 read 读得到;重建后仍读得到", async () => {
  const lines: string[] = [];
  for (let index = 1; index <= 2000; index += 1) {
    lines.push(
      index === 2
        ? "BIG-FILE-EARLY"
        : index === 1500
          ? "BIG-FILE-LATE"
          : `第 ${index} 行 ${"说明文字".repeat(12)}`,
    );
  }
  const text = `${lines.join("\n")}\n`;
  assert.ok(text.length > 64 * 1024, "这一份要超过内联分界");

  // 第一次:读开头几行(证明会话根里读得到)。重建后再读第 1500 行附近(证明铺回来了)。
  const turns: StubTurn[] = [
    {
      text: "先看看附件",
      toolCall: { name: "read", args: { path: "", limit: 5 } },
      usage: { input: 60, output: 10 },
    },
    { text: "看完了", usage: { input: 70, output: 10 } },
    {
      text: "再读后面",
      toolCall: { name: "read", args: { path: "", offset: 1495, limit: 8 } },
      usage: { input: 80, output: 10 },
    },
    { text: "还在", usage: { input: 90, output: 10 } },
  ];
  const started = await startSessionHarness(turns);
  const { h, cookie, sessionId, requests, close } = started;
  try {
    const file = await upload(h, cookie, sessionId, "spec.md", text);
    const relative = `attachments/${file.fileId}.md`;
    // 脚本里要写死路径,而路径带附件 id:先上传再按 id 把第一处工具调用的参数填上。
    (turns[0]!.toolCall!.args as { path: string }).path = relative;
    (turns[2]!.toolCall!.args as { path: string }).path = relative;

    assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE, [file.fileId])).status, 202);
    await requestsAtLeast(requests, 2);
    await idle(h, cookie, sessionId);

    // 消息里只有相对路径、字节数与行数,正文一个字都不进。
    const body = bodyOf(requests[0]!);
    assert.ok(body.includes(`附件 spec.md（${Buffer.byteLength(text)} 字节，2000 行）`));
    assert.ok(body.includes(relative));
    assert.ok(body.includes("offset / limit"));
    assert.doesNotMatch(body, /BIG-FILE-EARLY/);
    assert.doesNotMatch(body, /BIG-FILE-LATE/);

    // 会话根下真的有一份副本,模型那次 read 读到了它。
    assert.equal(attachmentInSessionRoot(started, file.fileId), true);
    assert.ok(bodyOf(requests[1]!).includes("BIG-FILE-EARLY"));

    // 回收子进程(会话根随之消失)后再发一条:重建的会话根里要重新铺一份。
    await disposeAgentSessions();
    assert.equal((await send(h, cookie, sessionId, "c2", "再读一份", [file.fileId])).status, 202);
    await requestsAtLeast(requests, 4);
    await idle(h, cookie, sessionId);

    assert.equal(requests.length, 4, `脚本四次响应,实际发了 ${requests.length} 次请求`);
    // 重建后第一次请求接着历史:那一份早先的 read 结果在里面,而后面的那一行不在——它只可能
    // 来自这一次新读到的文件。
    assert.ok(bodyOf(requests[2]!).includes("BIG-FILE-EARLY"));
    assert.doesNotMatch(bodyOf(requests[2]!), /BIG-FILE-LATE/);
    assert.ok(bodyOf(requests[3]!).includes("BIG-FILE-LATE"));
    assert.equal(attachmentInSessionRoot(started, file.fileId), true);
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("子进程已经常驻时新传的大附件,也铺进它此刻的会话根", async () => {
  const lines: string[] = [];
  for (let index = 1; index <= 2000; index += 1) {
    lines.push(index === 2 ? "LATE-ON-DEMAND" : `第 ${index} 行 ${"说明文字".repeat(12)}`);
  }
  const text = `${lines.join("\n")}\n`;
  assert.ok(text.length > 64 * 1024, "这一份要超过内联分界");

  const turns: StubTurn[] = [
    { text: "在的", usage: { input: 30, output: 5 } },
    {
      text: "读一下这个附件",
      toolCall: { name: "read", args: { path: "", limit: 5 } },
      usage: { input: 60, output: 10 },
    },
    { text: "读到了", usage: { input: 70, output: 10 } },
  ];
  const started = await startSessionHarness(turns);
  const { h, cookie, sessionId, requests, close } = started;
  try {
    // 先发一条不带附件的普通消息:子进程就此起来,会话根此刻已备好,而里面没有任何附件。
    assert.equal((await send(h, cookie, sessionId, "c1", "先看看代码", [])).status, 202);
    await requestsAtLeast(requests, 1);
    await idle(h, cookie, sessionId);

    // 子进程常驻之后再上传一份大附件、发出去:这条路不经过 boot,铺副本要发生在这里。
    const file = await upload(h, cookie, sessionId, "late.md", text);
    const relative = `attachments/${file.fileId}.md`;
    (turns[1]!.toolCall!.args as { path: string }).path = relative;

    assert.equal((await send(h, cookie, sessionId, "c2", MESSAGE, [file.fileId])).status, 202);
    await requestsAtLeast(requests, 3);
    await idle(h, cookie, sessionId);

    assert.equal(attachmentInSessionRoot(started, file.fileId), true);
    // 消息里只有路径;那一行字只可能是模型真读到了当前会话根里的那份副本。
    assert.ok(bodyOf(requests[1]!).includes(relative));
    assert.doesNotMatch(bodyOf(requests[1]!), /LATE-ON-DEMAND/);
    assert.ok(bodyOf(requests[2]!).includes("LATE-ON-DEMAND"));
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

for (const how of ["启动失败", "发版排空"]) {
  test(`子进程还没起好就遇上${how}:留下的消息带着它的附件,下次一并投递`, async () => {
    let failing = false;
    const { h, cookie, sessionId, requests, close } = await startSessionHarness(
      [1, 2].map((turn) => ({ text: `第 ${turn} 次回答`, usage: { input: 40, output: 8 } })),
      {
        wrapForge: (forge) => ({
          ...forge,
          getRepository: async (ref) => {
            if (failing) throw new Error("仓库取不回来");
            return forge.getRepository(ref);
          },
        }),
      },
    );
    try {
      const file = await upload(h, cookie, sessionId, "notes.md", "INLINE-NEEDLE\n");
      failing = how === "启动失败";
      assert.equal((await send(h, cookie, sessionId, "c1", MESSAGE, [file.fileId])).status, 202);
      if (failing) await systemMessageMatching(h, cookie, sessionId, /仓库取不回来/);
      else await disposeAgentSessions();
      failing = false;
      // 收尾与那条系统消息先后不定,等消息真的留下来。
      for (let wait = 0; wait < 200 && (await queueOf(h, cookie, sessionId)).length === 0; wait += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.deepEqual(await queueOf(h, cookie, sessionId), [{ mode: "followUp", text: MESSAGE }]);

      assert.equal((await send(h, cookie, sessionId, "c2", "接着说", [])).status, 202);
      await requestsAtLeast(requests, 2);
      await idle(h, cookie, sessionId);
      assert.match(bodyOf(requests[0]!), new RegExp(`${MESSAGE}[^]*INLINE-NEEDLE`));
    } finally {
      await disposeAgentSessions();
      await close();
    }
  });
}

test("排着的一条同时带图片与附件:列表里只有人写的话,停止后再开跑两样都还在", async () => {
  const { h, cookie, sessionId, requests, close } = await startSessionHarness(
    [
      { text: "没机会说完", usage: { input: 40, output: 8 }, release: NEVER },
      { text: "第二次回答", usage: { input: 40, output: 8 } },
      { text: "第三次回答", usage: { input: 40, output: 8 } },
    ],
    { input: ["text", "image"] },
  );
  try {
    const file = await upload(h, cookie, sessionId, "notes.md", "INLINE-NEEDLE\n");
    const uploaded = await fetch(`${h.serverUrl}/api/agent-sessions/${sessionId}/images`, {
      method: "POST",
      headers: { cookie, "content-type": "image/png" },
      body: pngBytes(24, 16),
    });
    const { image } = (await uploaded.json()) as { image: { imageId: string } };
    assert.equal((await send(h, cookie, sessionId, "c1", "第一句", [])).status, 202);
    await requestsAtLeast(requests, 1);
    const queued = await send(h, cookie, sessionId, "c2", MESSAGE, [file.fileId], [image.imageId]);
    assert.equal(queued.status, 202);
    // 子进程报过一次队列现状之后再读。
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual(await queueOf(h, cookie, sessionId), [{ mode: "followUp", text: MESSAGE }]);

    await stop(h, cookie, sessionId);
    await idle(h, cookie, sessionId);
    await disposeAgentSessions();
    assert.deepEqual(await queueOf(h, cookie, sessionId), [{ mode: "followUp", text: MESSAGE }]);
    assert.equal((await send(h, cookie, sessionId, "c3", "第三句", [])).status, 202);
    await requestsAtLeast(requests, 3);
    await idle(h, cookie, sessionId);
    const carried = requests[1]!.messages.find((message) => message.content.includes(MESSAGE));
    assert.equal(carried?.images?.length, 1, "图片丢了");
    assert.equal(carried.content.split("INLINE-NEEDLE").length, 2, "附件该恰好出现一次");
  } finally {
    await disposeAgentSessions();
    await close();
  }
});

test("两条排着的消息带同一个附件、前一条的话是后一条的开头:前一条投出去之后,留下的是后一条", async () => {
  const first = Promise.withResolvers<void>();
  const usage = { input: 40, output: 8 };
  const { h, cookie, sessionId, requests, close } = await startSessionHarness([
    { text: "第一次回答", usage, release: first.promise },
    { text: "没机会说完", usage, release: NEVER },
    { text: "第三次回答", usage },
    { text: "第四次回答", usage },
  ]);
  try {
    const file = await upload(h, cookie, sessionId, "notes.md", "INLINE-NEEDLE\n");
    const start = MESSAGE.slice(0, 1);
    assert.equal((await send(h, cookie, sessionId, "c1", "第一句", [])).status, 202);
    await requestsAtLeast(requests, 1);
    assert.equal((await send(h, cookie, sessionId, "c2", start, [file.fileId])).status, 202);
    assert.equal((await send(h, cookie, sessionId, "c3", MESSAGE, [file.fileId])).status, 202);
    // 子进程报过两条都在排队之后再放行。
    await new Promise((resolve) => setTimeout(resolve, 500));
    first.resolve();
    await requestsAtLeast(requests, 2);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual(await queueOf(h, cookie, sessionId), [{ mode: "followUp", text: MESSAGE }]);

    await stop(h, cookie, sessionId);
    await idle(h, cookie, sessionId);
    await disposeAgentSessions();
    assert.equal((await send(h, cookie, sessionId, "c4", "最后一句", [])).status, 202);
    await requestsAtLeast(requests, 4);
    await idle(h, cookie, sessionId);
    const said = requests[3]!.messages.filter((message) => message.role === "user").map(({ content }) => content);
    assert.deepEqual(said.map((content) => content.split("\n")[0]), ["第一句", start, MESSAGE, "最后一句"]);
    assert.ok(said[2]!.includes("INLINE-NEEDLE"));
  } finally {
    first.resolve();
    await disposeAgentSessions();
    await close();
  }
});
