/*
 * 处置率的口径与页头那一枚总处置率。与处置率页分开放:评审记录页只要这一枚,从那一页引它会把
 * 日期组件一起带进首页。
 */
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ExclamationTriangleIcon } from "@radix-ui/react-icons";
import { Skeleton } from "@radix-ui/themes";

import { fetchJson } from "./api.ts";

/** 处置率矩阵的一格:仓库 × category(ADR 0015)。 */
export type Cell = {
  owner: string;
  repo: string;
  category: string;
  /** 分子的人工那一列:人在面板或 Gitea 上 resolve 的。 */
  resolved: number;
  /** 分子的自动那一列:「已修复」自动处置。 */
  fixed: number;
  unresolved: number;
  unknownClosed: number;
  unknownOpen: number;
};

/** 分母 = 已处置(人工 + 自动)+ 看过未 resolve + 已关闭 PR 上无人处置(ADR 0006)。 */
export function denominator(cell: Cell): number {
  return cell.resolved + cell.fixed + cell.unresolved + cell.unknownClosed;
}

/** 分子:人工与自动都算。两者的拆分在「按仓库统计」那一段单列。 */
export function disposed(cell: Cell): number {
  return cell.resolved + cell.fixed;
}

/**
 * 一组 cell 求和。总处置率与逐仓库处置率是同一个口径,只差过滤条件。
 *
 * `resolved` 是分子合计(人工 + 自动),`manual` 与 `auto` 是它的两列拆分。
 */
export function sum(cells: Cell[]): {
  resolved: number;
  manual: number;
  auto: number;
  total: number;
} {
  return cells.reduce(
    (acc, cell) => ({
      resolved: acc.resolved + disposed(cell),
      manual: acc.manual + cell.resolved,
      auto: acc.auto + cell.fixed,
      total: acc.total + denominator(cell),
    }),
    { resolved: 0, manual: 0, auto: 0, total: 0 },
  );
}

export function percent(part: { resolved: number; total: number }): number {
  return part.total === 0 ? 0 : Math.round((part.resolved / part.total) * 100);
}

/**
 * 总处置率一枚,给评审记录页的页头用。点进去就是处置率页的完整拆解——数字自己带路,
 * 不用人先记住它在哪一页。
 *
 * 窗口是服务端的默认窗口(近 30 天),与处置率页可调的时间窗互不影响,所以查询键分开。
 */
export function SummaryRate() {
  const stats = useQuery({
    queryKey: ["stats", "band"],
    queryFn: () => fetchJson<{ cells: Cell[] }>("/stats"),
  });
  if (stats.isError) {
    return (
      <Link
        to="/stats"
        className="flex items-center gap-1.5 rounded-sm border border-danger/30 bg-danger-tint px-2.5 py-1.5 text-danger outline-none transition-colors pointer-coarse:min-h-11 hover:border-danger/50 focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <ExclamationTriangleIcon className="size-4" aria-hidden />
        <span className="text-xs font-medium">处置率读取失败</span>
      </Link>
    );
  }
  if (stats.data === undefined) return (
    <span role="status" aria-label="正在读取处置率摘要" aria-busy="true">
      <Skeleton aria-hidden className="h-8 w-44" />
    </span>
  );
  const all = sum(stats.data.cells);
  return (
    <Link
      to="/stats"
      className="flex items-baseline gap-1.5 rounded-sm border border-card-line bg-surface px-2.5 py-1.5 outline-none transition-colors pointer-coarse:min-h-11 hover:border-primary/50 hover:text-primary focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      <b className="font-mono text-base font-semibold tabular-nums">{percent(all)}%</b>
      <span className="text-xs text-text-muted">
        全部仓库近 30 天处置率 {all.resolved}/{all.total}
      </span>
    </Link>
  );
}
