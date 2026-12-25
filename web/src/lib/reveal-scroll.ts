/**
 * 横向滚动的一栏要滚到哪,`item` 才整个露出来。已经整个看得见时不动;比一栏还宽时对齐起始边。
 * `item.offsetLeft` 要相对这一栏自己量(这一栏是它的定位祖先)。
 */
export function revealScrollLeft(
  list: { scrollLeft: number; clientWidth: number },
  item: { offsetLeft: number; offsetWidth: number },
): number {
  const end = item.offsetLeft + item.offsetWidth - list.clientWidth;
  return Math.min(Math.max(list.scrollLeft, end), item.offsetLeft);
}
