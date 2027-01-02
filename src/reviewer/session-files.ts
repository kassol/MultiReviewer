/**
 * Agent 会话的文本文件附件(CONTEXT.md 附件)。与图片(`session-images.ts`)同一套形状:文件落在
 * data 目录下这个会话自己的目录里,记录里只存路径与几个数,base64 与全文都不进 IPC、不进库。
 *
 * 三处不同:
 *
 * - 准入按扩展名,再看内容是不是真 UTF-8 文本(解不开或含 NUL 字节即拒收)。图片靠 magic
 *   bytes 认类型,文本没有魔数,能判的只有「这段字节能解成文字」。
 * - 小文件(64KB 以内)把全文写进用户消息,大文件留在磁盘、消息里只给相对路径。模型读大文件
 *   走 `read` 的 offset / limit,与它读仓库里的文件同一条路。
 * - 大文件要在会话根下真的有一份:会话根是每次起子进程时新备的临时目录,`read` 按 realpath
 *   圈在根上,所以铺回去的是副本,硬链接与符号链接都不行(硬链接跨卷失败,符号链接指向根外)。
 *
 * 谁在哪一侧:
 *
 * - 主进程负责准入、落盘、铺副本(`storeAgentSessionFile` / `provisionAgentSessionAttachments`)。
 * - 子进程负责把文件引用拼成接在用户消息后面的那一段文字(`fileAttachmentText`)。
 */

import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentSessionImageDir } from "./session-images.ts";

/** 一条消息最多带几个文件。与图片同数,两样各自计数(issue #336 的图不占这里的名额)。 */
export const MAX_AGENT_SESSION_FILES = 4;

/** 单个文件的上限。超过即 413,与图片上传同一个数。 */
export const MAX_AGENT_SESSION_FILE_BYTES = 20 * 1024 * 1024;

/**
 * 内联与落盘的分界。这个数以下把全文写进用户消息;超过就留在磁盘、消息里只给路径。
 * 64KB 的文本大约两万 token,再多就不该占着每一轮的上下文。
 */
export const AGENT_SESSION_FILE_INLINE_BYTES = 64 * 1024;

/** 会话根下放大文件的那一级目录。消息里写的相对路径也以它为前缀。 */
export const AGENT_SESSION_ATTACHMENT_DIR = "attachments";

/**
 * 附件那一段开头那枚标记的前缀,后接一段 JSON 与 `-->`。面板据它把附件从用户气泡里拆出来
 * (`web/src/lib/agent-session-files.ts`):内联的全文只给模型看,气泡里画的是一张文件卡。
 */
export const AGENT_SESSION_FILE_MARKER = "<!-- multireviewer-file:";

/**
 * 收得下的扩展名。`.yml` 与 `.yaml` 是同一种东西,落盘统一用 `yaml` 作后缀,原文件名照旧记在
 * 库里、消息里写的也是它。
 */
const TEXT_EXTENSIONS: Record<string, string> = {
  md: "md",
  txt: "txt",
  json: "json",
  csv: "csv",
  yaml: "yaml",
  yml: "yaml",
};

/** 原始文件名认得出扩展名就回它的规范后缀,认不出(或没有)即 undefined。 */
export function agentSessionFileExtension(name: string): string | undefined {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return undefined;
  const extension = name.slice(dot + 1).toLowerCase();
  return Object.hasOwn(TEXT_EXTENSIONS, extension) ? TEXT_EXTENSIONS[extension] : undefined;
}

/** 面板与本文件共用的准入说法:哪些扩展名收得下。 */
export const AGENT_SESSION_FILE_EXTENSIONS = "md、txt、json、csv、yaml";

/**
 * 一段字节算不算文本。`fatal` 让解不开的序列抛错而不是换成 U+FFFD——能把二进制伪装成
 * UTF-8 的只有合法序列,而那正是我们收的;NUL 另行判一次,它在文本文件里没有任何用处,
 * 却能让解码照样成功。
 */
export type AgentSessionTextFile = {
  /** 全文。内联那一路直接写进用户消息。 */
  text: string;
  bytes: number;
  lines: number;
};

function countLines(text: string): number {
  if (text === "") return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

export function decodeAgentSessionText(bytes: Uint8Array): AgentSessionTextFile | undefined {
  if (bytes.includes(0)) return undefined;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
  return { text, bytes: bytes.byteLength, lines: countLines(text) };
}

/** 文件名过一道闸:空、超长、带路径分隔符或 NUL 的一律不收——它要进消息正文与下载的文件名。 */
export function agentSessionFileName(value: string): string | undefined {
  const name = value.trim();
  if (name === "" || name.length > 200) return undefined;
  if (name.includes("/") || name.includes("\\") || name.includes("\0")) return undefined;
  return name;
}

export type StoredAgentSessionFile = {
  fileId: string;
  name: string;
  /** 落盘的绝对路径。子进程读全文靠它,消息正文里只写相对路径。 */
  path: string;
  bytes: number;
  lines: number;
};

/**
 * 落一个文件进这个会话的目录。写失败回 undefined,由调用方回 400——与图片同律:处理不了就是
 * 处理不了,不往库里落一行指向不存在文件的记录。
 */
export function storeAgentSessionFile(
  dataDir: string,
  sessionId: number,
  name: string,
  file: AgentSessionTextFile,
): StoredAgentSessionFile | undefined {
  const extension = agentSessionFileExtension(name);
  if (extension === undefined) return undefined;
  const fileId = randomUUID();
  const dir = agentSessionImageDir(dataDir, sessionId);
  const path = join(dir, `${fileId}.${extension}`);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, file.text, "utf8");
  } catch {
    return undefined;
  }
  return { fileId, name, path, bytes: file.bytes, lines: file.lines };
}

/** 一条用户消息带的那几个文件。读那一侧只需要路径、名字与两个数。 */
export type AgentSessionFileRef = {
  type: "file-ref";
  fileId: string;
  name: string;
  path: string;
  bytes: number;
  lines: number;
};

export function agentSessionFileRef(file: StoredAgentSessionFile): AgentSessionFileRef {
  return {
    type: "file-ref",
    fileId: file.fileId,
    name: file.name,
    path: file.path,
    bytes: file.bytes,
    lines: file.lines,
  };
}

/** 这个文件在会话根下的相对路径。铺副本与写进消息用的是同一个算式。 */
export function agentSessionAttachmentPath(name: string, fileId: string): string {
  const extension = agentSessionFileExtension(name) ?? "txt";
  return `${AGENT_SESSION_ATTACHMENT_DIR}/${fileId}.${extension}`;
}

/**
 * 把大文件铺进刚备好的会话根。会话根每次起子进程都是新的临时目录,历史消息里写的路径要
 * 一直有效,就只能每次重新铺一份。
 *
 * 铺的是副本:硬链接跨卷会失败,符号链接指向根外会被 `read` 的 realpath 圈挡下。
 *
 * 单个文件铺不动只跳过:源文件是 data 目录里那一份,丢了的话这一条消息里的路径读不到,而
 * 整个会话不该因此起不来。
 */
export function provisionAgentSessionAttachments(
  sessionRoot: string,
  files: readonly AgentSessionFileRef[],
): void {
  const dir = join(sessionRoot, AGENT_SESSION_ATTACHMENT_DIR);
  mkdirSync(dir, { recursive: true });
  for (const file of files) {
    if (file.bytes <= AGENT_SESSION_FILE_INLINE_BYTES) continue;
    const destination = join(sessionRoot, agentSessionAttachmentPath(file.name, file.fileId));
    // 子进程常驻期间新发的大附件走 `sendCommand` 那一处补铺,可能已经铺过;重复铺一份没有意义。
    if (existsSync(destination)) continue;
    try {
      copyFileSync(file.path, destination);
    } catch {
      // 见上:这一份读不到就是读不到,不影响别的附件与这一次会话本身。
    }
  }
}

/** 这个文件大到不进消息正文、要放到 agent 读得到的地方。 */
export function isLargeAttachment(file: AgentSessionFileRef): boolean {
  return file.bytes > AGENT_SESSION_FILE_INLINE_BYTES;
}

/** 标记那一段 JSON。字段少、名字固定,面板按同一份形状解回来。 */
function markerPayload(file: AgentSessionFileRef): string {
  return JSON.stringify({
    id: file.fileId,
    name: file.name,
    bytes: file.bytes,
    lines: file.lines,
    inline: file.bytes <= AGENT_SESSION_FILE_INLINE_BYTES,
    ...(file.bytes <= AGENT_SESSION_FILE_INLINE_BYTES
      ? {}
      : { path: agentSessionAttachmentPath(file.name, file.fileId) }),
  });
}

/**
 * 接在用户消息后面的那一段:小文件给全文(围栏里,语言名取扩展名),大文件给相对路径、
 * 字节数、行数与分段读的提示。
 *
 * 每个附件先一行抬头、再一枚标记、再正文。抬头与标记都在 `text` 块里——面板据标记把整段
 * 拆掉,气泡里只画文件卡;模型读到的仍是这一段完整文字。
 */
export function fileAttachmentText(files: readonly AgentSessionFileRef[]): string {
  const sections: string[] = [];
  for (const file of files) {
    const header = `附件 ${file.name}`;
    const marker = `${AGENT_SESSION_FILE_MARKER}${markerPayload(file)} -->`;
    if (file.bytes <= AGENT_SESSION_FILE_INLINE_BYTES) {
      let text: string;
      try {
        text = readFileSync(file.path, "utf8");
      } catch {
        sections.push(`\n\n${header}：\n${marker}\n文件读不出来,内容缺失。`);
        continue;
      }
      const extension = agentSessionFileExtension(file.name) ?? "";
      sections.push(`\n\n${header}：\n${marker}\n\`\`\`${extension}\n${text}\n\`\`\``);
      continue;
    }
    const path = agentSessionAttachmentPath(file.name, file.fileId);
    sections.push(
      `\n\n${header}（${file.bytes} 字节，${file.lines} 行）：\n${marker}\n` +
        `全文保存在会话目录下的 ${path}（原文件名 ${file.name}）。` +
        `内容较长，用 read 工具的 offset / limit 分段读取。`,
    );
  }
  return sections.join("");
}

/**
 * 把附件那一段接在用户消息后面。没有附件时原样返回那条消息——空数组与不传都不改变一个字。
 */
export function withFileAttachments(
  text: string,
  files: readonly AgentSessionFileRef[] | undefined,
): string {
  if (files === undefined || files.length === 0) return text;
  return `${text}${fileAttachmentText(files)}`;
}

/** 附件那一段的抬头前缀。`fileAttachmentText` 拼的就是它,两者必须一致。 */
const ATTACHMENT_SECTION_HEADER = "\n\n附件 ";

/**
 * 去掉用户消息里的附件段,只留人自己写的那几句。会话标题(取首条用户消息)与面包屑用它:
 * 附件正文是给模型看的,标题里出现 `<!-- multireviewer-file:{…} -->` 那半截既占字数也读不懂。
 *
 * 每段以 `"\n\n附件 "` 抬头起、以段里那枚标记定位,截到下一段的抬头或文末。标记只在附件段里
 * 出现,认不出标记的文本原样返回。
 */
export function stripFileAttachments(text: string): string {
  const starts: number[] = [];
  for (let index = text.indexOf(AGENT_SESSION_FILE_MARKER); index !== -1; index = text.indexOf(AGENT_SESSION_FILE_MARKER, index + 1)) {
    const header = text.lastIndexOf(ATTACHMENT_SECTION_HEADER, index);
    starts.push(header === -1 ? index : header);
  }
  if (starts.length === 0) return text;
  let rest = "";
  let cursor = 0;
  for (const [position, start] of starts.entries()) {
    rest += text.slice(cursor, start);
    cursor = position + 1 < starts.length ? starts[position + 1]! : text.length;
  }
  return rest + text.slice(cursor);
}
