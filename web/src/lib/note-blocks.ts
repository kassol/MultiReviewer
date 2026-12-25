/**
 * agent 写的短说明里那一小撮 Markdown。修订意图的收尾认粗体、行内代码与列表(`noteBlocks`);
 * Finding 正文只认前两样(`noteParts`):它在卡片上按行数截断,拆成块级就截不住了。
 *
 * 不用 `Markdown` 组件:一个仓库有四百多条意图,页签一打开就要全部画出来,整套 GFM 解析
 * 光这一步就多占一百多毫秒主线程。引用按普通段落显示,认不出的写法(标题、表格)照原样
 * 当文字显示。
 */
import { statementParts } from "./products.ts";

/** 一行里的一段。粗体里可以有行内代码。 */
export type NotePart = { code: boolean; bold: boolean; text: string };

export type NoteBlock =
  | { kind: "paragraph"; text: string }
  /** 缩进层级不同的列表各成一块;`start` 让被子列表隔开的编号接着数。 */
  | { kind: "list"; ordered: boolean; start: number; depth: number; items: string[] };

const ITEM = /^(\s*)(?:[-*]|(\d+)[.)])\s+(.*)$/;

export function noteBlocks(text: string): NoteBlock[] {
  const blocks: NoteBlock[] = [];
  // 上一行还没断开:空行之后的普通文字另起一段。
  let open = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^(\s*)>(?:\s|$)/, "$1");
    if (line.trim() === "") {
      open = false;
      continue;
    }
    const last = blocks.at(-1);
    const item = ITEM.exec(line);
    if (item !== null) {
      const ordered = item[2] !== undefined;
      const depth = item[1]!.length >= 2 ? 1 : 0;
      if (last?.kind === "list" && last.ordered === ordered && last.depth === depth) {
        last.items.push(item[3]!);
      } else {
        blocks.push({ kind: "list", ordered, start: Number(item[2] ?? 1), depth, items: [item[3]!] });
      }
    } else if (last?.kind === "list" && (open || /^\s{2,}/.test(line))) {
      // 列表项的续行。
      last.items[last.items.length - 1] += `\n${line.trim()}`;
    } else if (last?.kind === "paragraph" && open) {
      last.text += `\n${line.trim()}`;
    } else {
      blocks.push({ kind: "paragraph", text: line.trim() });
    }
    open = true;
  }
  return blocks;
}

/**
 * 这一处 `**` 能不能起头、能不能收尾。`before` / `after` 是它两边的字符,到头是空串。
 *
 * 贴着 `/` 的是路径通配(`src/**`、`**` 后跟 `/`),夹在两个字母数字之间的是乘方,都不是粗体。
 * 起头的后面、收尾的前面不能是空白,与 Markdown 同一条规矩。
 */
function boldMark(before: string, after: string): { opens: boolean; closes: boolean } {
  const literal =
    before === "/" || after === "/" || (/[A-Za-z0-9_]/.test(before) && /[A-Za-z0-9_]/.test(after));
  return {
    opens: !literal && /\S/.test(after),
    closes: !literal && /\S/.test(before),
  };
}

/** 按反引号与 `**` 拆段。没配对的 `**` 原样留着。 */
export function noteParts(text: string): NotePart[] {
  const pieces = statementParts(text).filter((part) => part.text !== "");
  if (!text.includes("**")) return pieces.map((part) => ({ ...part, bold: false }));

  // 先配对:记下哪几处 `**` 是真的粗体边界。
  const marks = new Set<string>();
  let opened: string | null = null;
  pieces.forEach((piece, at) => {
    if (piece.code) return;
    for (const match of piece.text.matchAll(/\*\*/g)) {
      const end = match.index + 2;
      // 紧挨着行内代码的那一侧按有字算。
      const before = piece.text[match.index - 1] ?? (at > 0 ? "`" : "");
      const after = piece.text[end] ?? (at < pieces.length - 1 ? "`" : "");
      const { opens, closes } = boldMark(before, after);
      const key = `${at}:${match.index}`;
      if (opened !== null && closes) {
        marks.add(opened).add(key);
        opened = null;
      } else if (opened === null && opens) {
        opened = key;
      }
    }
  });

  const parts: NotePart[] = [];
  let bold = false;
  pieces.forEach((piece, at) => {
    const push = (chunk: string): void => {
      if (chunk !== "") parts.push({ code: piece.code, bold, text: chunk });
    };
    let from = 0;
    if (!piece.code) {
      for (const match of piece.text.matchAll(/\*\*/g)) {
        if (!marks.has(`${at}:${match.index}`)) continue;
        push(piece.text.slice(from, match.index));
        bold = !bold;
        from = match.index + 2;
      }
    }
    push(piece.text.slice(from));
  });
  return parts;
}
