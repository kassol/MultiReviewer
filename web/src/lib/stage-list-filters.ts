/**
 * 评审记录列表的筛选与地址之间的换算。默认只看进行中的,默认值一律不写进地址;认不出的值
 * 当作没筛,不报错。阶段页把这几格原样带在自己的地址上,返回时回到同一片列表,参数名因此
 * 要避开阶段页自己的那些(`stage-filters.ts`)。
 */
import type { StageSource, StageStatus } from "../../../src/contracts/stages.ts";

export type StageListFilters = {
  status: "all" | StageStatus;
  source: "all" | StageSource;
  /** 创建人的登录名;null 即全部。 */
  creator: string | null;
  /** 只看还有未处置 Finding 的。 */
  pending: boolean;
  /** 标题或编号的搜索词;空串即没搜。 */
  query: string;
};

export const DEFAULT_STAGE_LIST_FILTERS: StageListFilters = {
  status: "active",
  source: "all",
  creator: null,
  pending: false,
  query: "",
};

export function isDefaultStageList(filters: StageListFilters): boolean {
  return (
    filters.status === "active" &&
    filters.source === "all" &&
    filters.creator === null &&
    !filters.pending &&
    filters.query === ""
  );
}

/** 路由按 JSON 读查询参数,手写的 `q=123` 到手是一个数。 */
function text(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

export function parseStageListFilters(search: Record<string, unknown>): StageListFilters {
  const { status, source } = search;
  return {
    status: status === "all" || status === "closed" ? status : "active",
    source: source === "pull-request" || source === "range-review" ? source : "all",
    creator: text(search.creator) || null,
    pending: text(search.pending) === "1",
    query: text(search.q),
  };
}

/** 字符串的数写进地址会带上一对引号,能原样还原的就按数写。 */
function searchValue(value: string): string | number {
  return /^\d{1,9}$/.test(value) && String(Number(value)) === value ? Number(value) : value;
}

/** 写回地址的那几格。`undefined` 即从地址上拿掉。 */
export function stageListSearch(filters: StageListFilters) {
  return {
    status: filters.status === "active" ? undefined : filters.status,
    source: filters.source === "all" ? undefined : filters.source,
    creator: filters.creator === null ? undefined : searchValue(filters.creator),
    pending: filters.pending ? 1 : undefined,
    q: filters.query === "" ? undefined : searchValue(filters.query),
  };
}

/** `GET /stages` 的地址。筛选与分页都在服务端做,这里只负责拼准。 */
export function stageListPath(
  filters: StageListFilters,
  repository: { owner: string; repo: string } | null,
  offset: number,
): string {
  const params = new URLSearchParams();
  if (offset > 0) params.set("offset", String(offset));
  if (filters.status !== "all") params.set("status", filters.status);
  if (filters.source !== "all") params.set("source", filters.source);
  if (filters.creator !== null) params.set("creator", filters.creator);
  if (filters.pending) params.set("pending", "1");
  if (filters.query.trim() !== "") params.set("q", filters.query.trim());
  if (repository !== null) {
    params.set("owner", repository.owner);
    params.set("repo", repository.repo);
  }
  const search = params.toString();
  return search === "" ? "/stages" : `/stages?${search}`;
}
