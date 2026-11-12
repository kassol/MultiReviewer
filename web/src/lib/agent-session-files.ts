/**
 * 用户消息里的文本附件(issue #336 的文本那一半)。
 *
 * 附件那一段是服务端拼在用户消息后面的文字:小文件给全文,大文件只给一行路径。全文不该铺进
 * 对话气泡——一条 60KB 的 Markdown 会把整个对话流撑成一篇文档,而人要看的是「我发了哪个文件」。
 * 服务端在每段开头落一枚标记,这里按标记把附件拆出来,气泡里只画文件卡。
 *
 * 纯函数,单测在 `agent-session-files.test.ts`。
 */

/** 服务端写进消息的标记前缀。与 `src/reviewer/session-files.ts` 是同一个字面量。 */
const MARKER = /<!-- multireviewer-file:([^\n]*?) -->/g;

/** 附件那一段开头那一行抬头的开头几个字。拆正文时从它前面切。 */
const HEADER = "\n\n附件 ";

/** 一条消息带的一个附件。字段就是服务端那枚标记里的东西。 */
export type SessionAttachment = {
  fileId: string;
  name: string;
  bytes: number;
  lines: number;
  /** 内联的那一档:全文在消息里,磁盘上没有会话根下的路径。 */
  inline: boolean;
  /** 大文件在会话根下的相对路径。内联那一档缺席。 */
  path?: string;
};

/** 标记里那段 JSON 解不出来(后端换了形状,或者人自己在正文里写了半截标记)即跳过。 */
function parseAttachment(raw: string): SessionAttachment | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const { id, name, bytes, lines, inline, path } = record;
  if (typeof id !== "string" || id === "") return undefined;
  if (typeof name !== "string" || name === "") return undefined;
  if (typeof bytes !== "number" || typeof lines !== "number") return undefined;
  return {
    fileId: id,
    name,
    bytes,
    lines,
    inline: inline === true,
    ...(typeof path === "string" ? { path } : {}),
  };
}

/**
 * 把一条用户消息拆成「人写的那句话」与「带的附件」。没有标记时原样返回那段文字——这一条
 * 与加附件之前逐字一致。
 */
export function splitAttachments(text: string): {
  text: string;
  files: SessionAttachment[];
} {
  const files: SessionAttachment[] = [];
  let first: number | undefined;
  for (const match of text.matchAll(MARKER)) {
    first ??= match.index;
    const file = parseAttachment(match[1] ?? "");
    if (file !== undefined) files.push(file);
  }
  if (first === undefined) return { text, files: [] };
  // 抬头那一行也在附件那一段里:整段从第一个标记前面最近的「附件 」抬头处切掉。
  const header = text.lastIndexOf(HEADER, first);
  const visible = header === -1 ? text.slice(0, first) : text.slice(0, header);
  return { text: visible.trim(), files };
}

/** 文件大小的人读形式。与列表里那些字节数同一个口径,只到一位小数。 */
export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 附件卡片上那一行副标题:大小与行数。行数为 0(空文件)时不写行数。 */
export function attachmentCaption(file: { bytes: number; lines: number }): string {
  return file.lines === 0 ? fileSize(file.bytes) : `${fileSize(file.bytes)} · ${file.lines} 行`;
}

/** 上传接口收得下的扩展名。`accept` 与服务端的白名单同一份。 */
export const SESSION_FILE_ACCEPT = ".md,.txt,.json,.csv,.yaml,.yml";
