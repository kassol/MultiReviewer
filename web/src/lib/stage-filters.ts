/**
 * 阶段详情 Finding 列表的四个筛选与地址之间的换算。筛选写在查询参数上,刷新、前进后退与
 * 发出去的链接都还原同一份列表:`disposition=pending`、`severity=P1`、`round=3`、`author=张三`,
 * 没有筛的那一格不写。
 *
 * 地址是人能改、也会过时的东西,认不出的值一律当作没筛,不报错。阶段页的地址上另带着来时
 * 那份列表的 `status` 与 `source`,这里的参数名因此避开那两个。
 */
export type DispositionFilter = "all" | "pending" | "resolved" | "fixed";
export type SeverityFilter = "all" | "P0" | "P1" | "P2";

export type StageFilters = {
  disposition: DispositionFilter;
  severity: SeverityFilter;
  /** `all`,或这个阶段自己数的第几轮。 */
  round: string;
  /** `all`,或作者筛选的键(`authorFilterKey`)。 */
  author: string;
};

export const NO_STAGE_FILTERS: StageFilters = {
  disposition: "all",
  severity: "all",
  round: "all",
  author: "all",
};

const DISPOSITIONS: readonly unknown[] = ["pending", "resolved", "fixed"];
const SEVERITIES: readonly unknown[] = ["P0", "P1", "P2"];

export function parseStageFilters(search: Record<string, unknown>): StageFilters {
  const round = Number(search.round);
  // 路由按 JSON 读查询参数,手写的 `author=123` 到手是一个数;重复的参数是数组,不认。
  const author = typeof search.author === "number" ? String(search.author) : search.author;
  return {
    disposition: DISPOSITIONS.includes(search.disposition)
      ? (search.disposition as DispositionFilter)
      : "all",
    severity: SEVERITIES.includes(search.severity) ? (search.severity as SeverityFilter) : "all",
    round:
      (typeof search.round === "number" || typeof search.round === "string") &&
      Number.isSafeInteger(round) &&
      round > 0
        ? String(round)
        : "all",
    author: typeof author === "string" && author !== "" ? author : "all",
  };
}

/** 写回地址的那几格。`undefined` 即从地址上拿掉;轮次写成数,字符串的数会带上一对引号。 */
export function stageFilterSearch(filters: StageFilters): {
  disposition: string | undefined;
  severity: string | undefined;
  round: number | undefined;
  author: string | undefined;
} {
  return {
    disposition: filters.disposition === "all" ? undefined : filters.disposition,
    severity: filters.severity === "all" ? undefined : filters.severity,
    round: filters.round === "all" ? undefined : Number(filters.round),
    author: filters.author === "all" ? undefined : filters.author,
  };
}

/**
 * 轮次与作者认不认得出要看这个阶段的内容:时间线上没有的那一轮、这里从没出现过的人当作
 * 没筛——照着筛只会得到一张空列表,而下拉里也没有这一项可显示。
 */
export function recognizedFilters(
  filters: StageFilters,
  known: { rounds: number; authors: ReadonlySet<string> },
): StageFilters {
  return {
    ...filters,
    round: Number(filters.round) > known.rounds ? "all" : filters.round,
    author: known.authors.has(filters.author) ? filters.author : "all",
  };
}
