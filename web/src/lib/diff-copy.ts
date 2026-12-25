/**
 * 复制时没画出来的块由数据补上。选区先让浏览器照常序列化,没画的块在里面各占一个标记,再把标记
 * 换成这里拼的文本:首尾截断、Finding 卡片与 diff 之外的内容因此都是浏览器自己的结果。
 */

/** 第 `index` 块的标记。用私用区字符,不与代码撞。 */
export function blockMark(index: number): string {
  return `\uE000${index}\uE001`;
}

/**
 * 一块全画出来时浏览器会复制出的文本:一行一个换行,行号与 +/− 不可选、不在里面;hunk 头只在
 * 第一块有。空行不占行——空的单元格浏览器不输出,这里跟着它,同一份 diff 才不会因为哪几块画着
 * 而复制出两种结果。
 */
export function blockText(header: string | null, lines: readonly { text: string }[]): string {
  return [...(header === null ? [] : [header]), ...lines.map((line) => line.text)]
    .filter((text) => text !== "")
    .join("\n");
}

/**
 * 把标记换成各块的文本。整块都是空行时连同它后面那个换行一起去掉。不换行空格换成普通空格:
 * 浏览器写剪贴板时就是这么做的。
 */
export function fillMarks(text: string, textOf: (index: number) => string): string {
  return text
    .replace(/\uE000(\d+)\uE001(\n?)/g, (_mark, index: string, newline: string) => {
      const filled = textOf(Number(index));
      return filled === "" ? "" : filled + newline;
    })
    .replaceAll("\u00a0", " ");
}
