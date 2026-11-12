/**
 * 用户消息里那一段附件文字的拆分(issue #336 的文本那一半)。判错一次就是气泡里铺出几万字的
 * 文件正文,或者附件卡片整个消失,值得几条断言钉住。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  attachmentCaption,
  fileSize,
  splitAttachments,
  SESSION_FILE_ACCEPT,
} from "./agent-session-files.ts";

const marker = (value: Record<string, unknown>): string =>
  `<!-- multireviewer-file:${JSON.stringify(value)} -->`;

test("没有附件的消息原样返回", () => {
  assert.deepEqual(splitAttachments("帮我看看这个"), {
    text: "帮我看看这个",
    files: [],
  });
});

test("内联的附件从正文里切走,气泡里只剩那句话", () => {
  const inline = marker({ id: "a", name: "notes.md", bytes: 12, lines: 3, inline: true });
  const text = `读一下\n\n附件 notes.md：\n${inline}\n\`\`\`md\n# 标题\n\`\`\``;
  assert.deepEqual(splitAttachments(text), {
    text: "读一下",
    files: [{ fileId: "a", name: "notes.md", bytes: 12, lines: 3, inline: true }],
  });
});

test("大文件带相对路径,正文里一个字都不留", () => {
  const large = marker({
    id: "b",
    name: "data.csv",
    bytes: 70000,
    lines: 900,
    inline: false,
    path: "attachments/b.csv",
  });
  const text = `分析一下\n\n附件 data.csv（70000 字节，900 行）：\n${large}\n全文保存在会话目录下的 attachments/b.csv`;
  assert.deepEqual(splitAttachments(text), {
    text: "分析一下",
    files: [
      {
        fileId: "b",
        name: "data.csv",
        bytes: 70000,
        lines: 900,
        inline: false,
        path: "attachments/b.csv",
      },
    ],
  });
});

test("多个附件按顺序全部认出来", () => {
  const one = marker({ id: "a", name: "a.md", bytes: 1, lines: 1, inline: true });
  const two = marker({ id: "b", name: "b.txt", bytes: 2, lines: 1, inline: true });
  const { files } = splitAttachments(
    `看看\n\n附件 a.md：\n${one}\n\`\`\`md\nx\n\`\`\`\n\n附件 b.txt：\n${two}\n\`\`\`txt\ny\n\`\`\``,
  );
  assert.deepEqual(
    files.map((file) => file.fileId),
    ["a", "b"],
  );
});

test("认不出的标记跳过,不抛错", () => {
  const broken = "<!-- multireviewer-file:not json -->";
  const { text, files } = splitAttachments(`看看\n\n附件 x.md：\n${broken}`);
  assert.deepEqual(files, []);
  assert.equal(text, "看看");
});

test("大小与副标题按人读得懂的方式写", () => {
  assert.equal(fileSize(512), "512 B");
  assert.equal(fileSize(2048), "2.0 KB");
  assert.equal(fileSize(3 * 1024 * 1024), "3.0 MB");
  assert.equal(attachmentCaption({ bytes: 2048, lines: 0 }), "2.0 KB");
  assert.equal(attachmentCaption({ bytes: 2048, lines: 12 }), "2.0 KB · 12 行");
});

test("accept 收得下服务端那五种扩展名", () => {
  for (const extension of ["md", "txt", "json", "csv", "yaml", "yml"]) {
    assert.ok(SESSION_FILE_ACCEPT.includes(`.${extension}`));
  }
});
