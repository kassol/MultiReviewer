/** 整份 diff 超过这么多行才分块;不超过的整份画出来,由浏览器按 hunk 跳过屏幕外的。 */
export const BLOCK_THRESHOLD = 3000;
/** 一块多少行。 */
export const BLOCK_LINES = 200;

/** 一个 hunk 的第 `start` 行到第 `end` 行(不含)。`start` 为 0 的那块带 hunk 头。 */
export type DiffBlock = { hunk: number; start: number; end: number };

/**
 * 把 diff 切成渲染的最小单位。没过门槛时一个 hunk 就是一块;过了门槛,超过 `BLOCK_LINES` 行
 * 的 hunk 按这个数切开,一块不跨两个 hunk。
 */
export function diffBlocks(hunkLengths: readonly number[]): { split: boolean; blocks: DiffBlock[] } {
  const split = hunkLengths.reduce((sum, length) => sum + length, 0) > BLOCK_THRESHOLD;
  const blocks = hunkLengths.flatMap((length, hunk) => {
    const size = split ? BLOCK_LINES : Math.max(length, 1);
    // 空 hunk 也占一块:它的头照样要画。
    return Array.from({ length: Math.max(1, Math.ceil(length / size)) }, (_, index) => ({
      hunk,
      start: index * size,
      end: Math.min(length, (index + 1) * size),
    }));
  });
  return { split, blocks };
}

/**
 * 一块此刻怎么画:
 * - `visible`:画出来并按真实高度排版;
 * - `auto`:画出来,在屏幕外时由浏览器跳过排版;
 * - `hidden`:不画,只留占位。
 *
 * 挂着 Finding 的块不收回:卡片展开没有、处置备注填到哪里都在组件状态里,收回就丢了。
 */
export function blockVisibility(block: {
  split: boolean;
  /** 焦点行附近,第一次画就要排好。 */
  eager: boolean;
  /** 滚动位置附近。 */
  near: boolean;
  /** 有 Finding 锚在这一块里。 */
  anchored: boolean;
}): "visible" | "auto" | "hidden" {
  if (block.eager || block.near) return "visible";
  return !block.split || block.anchored ? "auto" : "hidden";
}

/**
 * 几块的高度变了之后滚动位置要补多少,视口里的内容才留在原处。`changes` 从上到下排,`top` 是
 * 变了之后的位置,`edge` 是视口顶端。
 *
 * 整块在视口上方的一律补;跨着视口顶端的只在它刚画出来时补——已经画好的变高,是人在里面展开了
 * 一张卡,该往下长。
 */
export function scrollShift(
  edge: number,
  changes: readonly { top: number; before: number; after: number; drawn: boolean }[],
): number {
  let above = 0;
  let shift = 0;
  for (const { top, before, after, drawn } of changes) {
    const topBefore = top - above;
    const delta = after - before;
    if (topBefore + before <= edge || (topBefore < edge && !drawn)) shift += delta;
    above += delta;
  }
  return shift;
}
