/** diff 一行不折行时的高度(`text-xs leading-5`)。折行与挂在行下的卡片只会更高。 */
const LINE_HEIGHT = 20;
/** hunk 头那一行:一行字加上下内边距与边线。 */
const HEADER_HEIGHT = 30;

/** 一个 hunk 最矮有多高。从中间切出来的那几块(`diff-blocks.ts`)没有 hunk 头。 */
export function hunkHeight(lineCount: number, withHeader = true): number {
  return (withHeader ? HEADER_HEIGHT : 0) + lineCount * LINE_HEIGHT;
}

/**
 * 打开一条 Finding 时哪几个 hunk 要先按真实高度排好,其余的由浏览器在屏幕外跳过。
 *
 * 跳过的 hunk 高度是按行数估的,画出来才变成真的。焦点那一行附近若有估的,滚过去之后它们
 * 一画出来就把正文顶开。所以从焦点行往上、往下各数到 `reach` 像素为止,碰到的 hunk 都先排好;
 * 一行按最矮的算,实际覆盖只多不少。
 *
 * `newLines` 是每个 hunk 各行的新侧行号(删除行为 null)。找不到焦点行时一个都不必先排。
 */
export function eagerHunks(
  newLines: readonly (readonly (number | null)[])[],
  focusLine: number | undefined,
  reach: number,
): { first: number; last: number } {
  const none = { first: 0, last: -1 };
  if (focusLine === undefined) return none;
  const focus = newLines.findIndex((lines) => lines.includes(focusLine));
  if (focus === -1) return none;
  const row = newLines[focus]!.indexOf(focusLine);

  let first = focus;
  for (let above = hunkHeight(row); first > 0 && above < reach; ) {
    first -= 1;
    above += hunkHeight(newLines[first]!.length);
  }
  let last = focus;
  for (
    let below = (newLines[focus]!.length - row) * LINE_HEIGHT;
    last < newLines.length - 1 && below < reach;

  ) {
    last += 1;
    below += hunkHeight(newLines[last]!.length);
  }
  return { first, last };
}
