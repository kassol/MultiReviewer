import { Fragment } from "react";

import { noteBlocks, noteParts } from "@/lib/note-blocks";

/**
 * 只认粗体与行内代码,产出全是行内元素:Finding 正文按行数截断,放不得块级。
 */
export function NoteLine({ text }: { text: string }) {
  return noteParts(text).map((part, index) => {
    const body = part.code ? (
      // 与 `Statement`、`Markdown` 的行内 code 同值。
      <code className="rounded-chip bg-fill px-1 py-0.5 font-mono text-[0.9em]">{part.text}</code>
    ) : (
      part.text
    );
    return part.bold ? (
      <strong key={index} className="font-semibold">{body}</strong>
    ) : (
      <Fragment key={index}>{body}</Fragment>
    );
  });
}

/** agent 写的短说明:粗体、行内代码与列表(`lib/note-blocks.ts`)。字号与颜色跟着外层走。 */
export function Note({ text }: { text: string }) {
  return noteBlocks(text).map((block, index) => {
    if (block.kind === "paragraph") {
      return <p key={index} className="not-first:mt-1"><NoteLine text={block.text} /></p>;
    }
    const List = block.ordered ? "ol" : "ul";
    return (
      <List
        key={index}
        {...(block.ordered ? { start: block.start } : {})}
        className={`not-first:mt-1 ${block.ordered ? "list-decimal" : "list-disc"} ${block.depth === 0 ? "pl-5" : "pl-9"}`}
      >
        {block.items.map((item, row) => <li key={row}><NoteLine text={item} /></li>)}
      </List>
    );
  });
}
