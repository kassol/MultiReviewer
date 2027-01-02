import { useQuery } from "@tanstack/react-query";
import { ChevronDownIcon, ExclamationTriangleIcon } from "@radix-ui/react-icons";
import { Callout, Card, Progress, Skeleton, Table } from "@radix-ui/themes";
import { Collapsible } from "radix-ui";
import { useState } from "react";

import { DateRangePicker } from "@/components/date-range-picker";
import { EmptyState } from "@/components/empty-state";
import { HelpTooltip } from "@/components/help-tooltip";
import { PageBody } from "@/components/page-body";
import { PageHeader } from "@/components/page-header";
import { daysBefore, localDay, localDayEnd, localDayStart } from "@/lib/time";
import { cn } from "@/lib/utils";

import { fetchJson } from "./api.ts";
import type { UsageSummary } from "./runs.tsx";
import { denominator, disposed, percent, sum, type Cell } from "./summary-rate.tsx";

/**
 * 一个模型报出过的 Finding 条数。模型这一维只剩这一个数:一条 Finding 由几个模型合报
 * 时它们各加一,而处置由人决定,拿处置率给模型打分读不出意义(ADR 0015)。
 */
export type ModelParticipation = {
  model: string;
  findings: number;
};

/** 时间窗里的用量:落了用量的 Review Run 数与它们的 token 之和。一轮都没有时 null。 */
type UsageStats = UsageSummary & { runs: number };

/**
 * 时间窗里的 Agent 会话用量(issue #333):会话数与它们的 token 之和。一个都没有时 null。
 * 它与 Review Run 分两行列,不相加——两类花费要分得清(spec #329)。
 */
type AgentSessionUsage = UsageSummary & { sessions: number };

type StatsResponse = {
  from: string;
  to: string;
  cells: Cell[];
  models: ModelParticipation[];
  usage: UsageStats | null;
  agentSessions: AgentSessionUsage | null;
  database: { fileBytes: number; tables: { name: string; rows: number }[] };
};

/** 矩阵那一维的显示名,也是行键。 */
function repoName(cell: Cell): string {
  return `${cell.owner}/${cell.repo}`;
}

function Bar({ pct }: { pct: number }) {
  return <Progress aria-hidden value={pct} size="1" />;
}

/** 比率永远带原始分子分母,读者自己判断样本够不够(ADR 0006)。 */
function Rate({ resolved, total }: { resolved: number; total: number }) {
  if (total === 0) {
    return <span className="text-sm tabular-nums text-text-muted">0/0</span>;
  }
  const pct = Math.round((resolved / total) * 100);
  return (
    <div className="flex flex-col gap-1">
      <b className="font-mono font-semibold tabular-nums">
        {resolved}/{total} ({pct}%)
      </b>
      <Bar pct={pct} />
    </div>
  );
}

/**
 * 矩阵表单元格的纯文本呈现(§7.8):不带进度条,分子分母永远同框,百分比压弱一档。
 * 分母为 0 时用「0/0 (—)」而不是空白——这一格确实有分类归属,只是这段时间没有样本,
 * 与「这个仓库 × 分类组合从未出现过」(单元格整体缺失,上层直接渲染「—」)是两回事。
 */
function RateText({
  resolved,
  total,
  emphasis = false,
}: {
  resolved: number;
  total: number;
  emphasis?: boolean;
}) {
  if (total === 0) {
    return (
      <span className="tabular-nums text-text-disabled">
        0/0 <span>(—)</span>
      </span>
    );
  }
  const pct = Math.round((resolved / total) * 100);
  return (
    <span className={cn("tabular-nums", emphasis ? "font-semibold text-text" : undefined)}>
      {resolved}/{total}{" "}
      <span className={emphasis ? undefined : "text-text-muted"}>({pct}%)</span>
    </span>
  );
}

/** 一种用途的用量:次数、总数与四个分项各占一列,两行上下可比;窄屏折成一段。 */
function UsageRow({
  name,
  count,
  unit,
  usage,
}: {
  name: string;
  count: number | undefined;
  unit: string;
  usage: UsageSummary | null;
}) {
  const n = (value: number): string => value.toLocaleString("zh-CN");
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-6 gap-y-1 px-5 py-3 md:grid-cols-[minmax(0,16rem)_9rem_minmax(0,1fr)]">
      <span className="text-md">
        {name}
        <span className="ml-2 text-sm text-text-muted tabular-nums">
          {count === undefined ? "没有用量" : `${n(count)} ${unit}`}
        </span>
      </span>
      <span className="text-right text-md font-semibold tabular-nums">{usage === null ? "—" : n(usage.totalTokens)}</span>
      {usage === null ? null : (
        <span className="text-sm text-text-muted tabular-nums max-md:col-span-full md:text-right">
          输入 {n(usage.inputTokens)} · 输出 {n(usage.outputTokens)} · 缓存读 {n(usage.cacheReadTokens)} · 缓存写{" "}
          {n(usage.cacheWriteTokens)}
        </span>
      )}
    </div>
  );
}

export function StatsPage() {
  const [from, setFrom] = useState(() => localDay(daysBefore(new Date(), 30)));
  const [to, setTo] = useState(() => localDay(new Date()));

  const stats = useQuery({
    queryKey: ["stats", from, to],
    queryFn: async () => {
      // 日期框被清空时不发空串——漏掉的那头由服务端默认窗口兜底。
      const params = new URLSearchParams();
      if (from) params.set("from", localDayStart(from));
      if (to) params.set("to", localDayEnd(to));
      return fetchJson<StatsResponse>(`/stats?${params}`);
    },
  });

  const cells = stats.data?.cells ?? [];
  const repos = [...new Set(cells.map(repoName))].sort();
  const categories = [...new Set(cells.map((cell) => cell.category))].sort();
  const byKey = new Map(cells.map((cell) => [`${repoName(cell)}\n${cell.category}`, cell]));
  const repoTotal = (repo: string) => sum(cells.filter((cell) => repoName(cell) === repo));
  // 矩阵合计行(全部仓库)的总计,与逐仓库合计同一口径,只是不按仓库过滤。
  const grandTotal = sum(cells);
  const participation = stats.data?.models ?? [];

  return (
    <>
      <PageBody className="gap-4 pb-5 sm:pb-5">
        <PageHeader
          title="处置率"
          description={
            <span className="inline-flex items-center gap-2">
              按仓库与分类统计
              <HelpTooltip
                label="处置率计算方式"
                content="处置率 = 已处置 Finding ÷ 可处置 Finding，按仓库与分类分列。已处置分人工与自动两列：人工是人点的 resolve，自动是系统判定已修复时处置的。同一处 Finding 只统计一次，不论几个模型报出；无法关联到行级评论的 Finding 与已延续的都不计入。"
              />
            </span>
          }
          actions={
            <DateRangePicker
              value={{ from, to }}
              onChange={(value) => {
                setFrom(value.from);
                setTo(value.to);
              }}
            />
          }
        />
        {stats.isError ? (
          <Callout.Root role="alert" color="red" size="1">
            <Callout.Icon><ExclamationTriangleIcon /></Callout.Icon>
            <Callout.Text>{(stats.error as Error).message}</Callout.Text>
          </Callout.Root>
        ) : null}

        {stats.isPending ? (
          <div
            className="flex flex-col gap-5 rounded-lg border border-card-line bg-surface px-5 py-5"
            role="status"
            aria-label="正在读取处置率统计"
            aria-busy="true"
          >
            <Skeleton aria-hidden className="h-9 w-28" />
            {[0, 1, 2, 3, 4].map((slot) => <Skeleton key={slot} aria-hidden className="h-4" />)}
          </div>
        ) : null}

        {repos.length > 0 ? (
          <section
            aria-labelledby="repo-rate-heading"
            className="overflow-hidden rounded-lg border border-card-line bg-surface"
          >
            <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-1 border-b border-line px-5 py-4">
              <div>
                <h2 id="repo-rate-heading" className="text-base font-medium text-text-muted">全部仓库</h2>
                <p className="text-6xl font-semibold tracking-[-0.02em] tabular-nums">{percent(grandTotal)}%</p>
              </div>
              <p className="text-base text-text-muted tabular-nums">
                {grandTotal.resolved}/{grandTotal.total} 条已处置 · 人工 {grandTotal.manual} · 自动 {grandTotal.auto}
              </p>
            </div>
            <ul className="divide-y divide-line">
              {repos.map((repo) => {
                const total = repoTotal(repo);
                const pct = percent(total);
                return (
                  <li
                    key={repo}
                    className="grid grid-cols-[minmax(0,1fr)_3rem] items-center gap-x-4 gap-y-1.5 px-5 py-2.5 md:grid-cols-[minmax(0,16rem)_minmax(0,1fr)_3rem_15rem]"
                  >
                    <span className="wrap-anywhere text-md">{repo}</span>
                    <div className="max-md:order-3 max-md:col-span-full"><Bar pct={pct} /></div>
                    <span className="text-right text-md font-semibold tabular-nums">{pct}%</span>
                    {/* 人工与自动分列(ADR 0016):resolve 衡量「人看过」的口径只对人工那一列
                        成立,合成一个数字会把两件事读成一件。 */}
                    <span className="text-sm text-text-muted tabular-nums max-md:order-4 max-md:col-span-full md:text-right">
                      {total.resolved}/{total.total} 条 · 人工 {total.manual} · 自动 {total.auto}
                    </span>
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}

        {repos.length === 0 && !stats.isPending && !stats.isError ? (
          <EmptyState
            title="当前时间范围暂无可统计的 Finding"
            titleAs="h2"
            description="统计只包含带行级评论的 Finding。当前时间范围可能没有评审记录，或 Finding 无法关联到变更行。请扩大时间范围后重试。"
            className="rounded-lg border border-card-line bg-surface p-4"
          />
        ) : null}

        {repos.length > 0 ? (
          <section aria-labelledby="rate-matrix-heading" className="flex flex-col gap-2">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 id="rate-matrix-heading" className="text-xl font-semibold">
                仓库与分类
              </h2>
              <p className="text-sm text-text-muted">每格显示已处置数量 / 分母（百分比）</p>
            </div>
            <div className="flex flex-col gap-2 lg:hidden">
              {repos.map((repo) => {
                const total = repoTotal(repo);
                return (
                  <Collapsible.Root
                    key={repo}
                    className="group/repo-rate overflow-hidden rounded-lg border border-card-line bg-surface"
                  >
                    <Collapsible.Trigger
                      type="button"
                      className="flex min-h-11 w-full cursor-pointer items-center gap-3 px-3 py-2.5 text-left outline-none hover:bg-sunken focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="wrap-anywhere text-md font-medium">{repo}</p>
                        <p className="mt-0.5 text-sm text-text-muted">展开查看全部分类</p>
                      </div>
                      <div className="w-32 shrink-0">
                        <span className="mb-1 block text-sm text-text-muted">合计</span>
                        <Rate resolved={total.resolved} total={total.total} />
                      </div>
                      <ChevronDownIcon
                        aria-hidden
                        className="size-4 shrink-0 text-text-muted transition-transform group-data-[state=open]/repo-rate:rotate-180"
                      />
                    </Collapsible.Trigger>
                    <Collapsible.Content>
                      <dl className="divide-y divide-line border-t border-line">
                        {categories.map((category) => {
                          const cell = byKey.get(`${repo}\n${category}`);
                          return (
                            <div key={category} className="grid grid-cols-[minmax(0,1fr)_8rem] items-start gap-3 px-3 py-2.5">
                              <dt className="break-words text-text-muted">{category}</dt>
                              <dd>
                                {cell === undefined ? (
                                  <span className="text-sm tabular-nums text-text-muted">—</span>
                                ) : (
                                  <Rate resolved={disposed(cell)} total={denominator(cell)} />
                                )}
                              </dd>
                            </div>
                          );
                        })}
                      </dl>
                    </Collapsible.Content>
                  </Collapsible.Root>
                );
              })}
            </div>
            {/* 桌面矩阵表(§7.8):首列 220px 粘性,合计行(全部仓库)走次级面。 */}
            <Card size="1" className="hidden min-w-0 max-w-full overflow-hidden lg:block">
              <div className="-m-3">
                <Table.Root size="2">
                  <caption className="sr-only">
                    逐仓库、逐类别的处置率。单元格内容为「已处置 / 可处置（处置率）」，末尾一行是全部仓库的合计。
                  </caption>
                  <Table.Header className="bg-sunken text-sm font-bold text-text-muted">
                    <Table.Row>
                      <Table.ColumnHeaderCell className="sticky left-0 z-20 w-[220px] min-w-[220px] border-r border-line bg-sunken">
                        仓库
                      </Table.ColumnHeaderCell>
                      {categories.map((category) => (
                        <Table.ColumnHeaderCell key={category} className="text-right">
                          {category}
                        </Table.ColumnHeaderCell>
                      ))}
                      <Table.ColumnHeaderCell className="w-[130px] min-w-[130px] text-right">
                        合计
                      </Table.ColumnHeaderCell>
                    </Table.Row>
                  </Table.Header>
                  <Table.Body>
                    {repos.map((repo) => {
                      const total = repoTotal(repo);
                      return (
                        <Table.Row key={repo} className="group">
                          {/* 行首是这一行的表头:屏幕阅读器念单元格时会带上仓库名。 */}
                          <Table.RowHeaderCell
                            className="sticky left-0 z-10 border-r border-line bg-surface font-medium whitespace-nowrap group-hover:bg-sunken"
                          >
                            {repo}
                          </Table.RowHeaderCell>
                          {categories.map((category) => {
                            const cell = byKey.get(`${repo}\n${category}`);
                            return (
                              <Table.Cell key={category} className="min-w-32 text-right text-base">
                                {cell === undefined ? (
                                  <span className="text-sm tabular-nums text-text-muted">
                                    —
                                  </span>
                                ) : (
                                  <RateText resolved={disposed(cell)} total={denominator(cell)} />
                                )}
                              </Table.Cell>
                            );
                          })}
                          <Table.Cell className="min-w-32 text-right text-base font-bold">
                            <RateText resolved={total.resolved} total={total.total} />
                          </Table.Cell>
                        </Table.Row>
                      );
                    })}
                    {/* 合计行(全部仓库):按分类对全部仓库求和,数据直接派生自已加载的 cells,不发新请求。 */}
                    <Table.Row className="bg-sunken">
                      <Table.RowHeaderCell className="sticky left-0 z-10 border-r border-line bg-sunken font-bold">
                        全部仓库
                      </Table.RowHeaderCell>
                      {categories.map((category) => {
                        const categoryTotal = sum(cells.filter((cell) => cell.category === category));
                        return (
                          <Table.Cell key={category} className="min-w-32 text-right text-base font-semibold">
                            <RateText resolved={categoryTotal.resolved} total={categoryTotal.total} />
                          </Table.Cell>
                        );
                      })}
                      <Table.Cell className="min-w-32 text-right text-md">
                        <RateText resolved={grandTotal.resolved} total={grandTotal.total} emphasis />
                      </Table.Cell>
                    </Table.Row>
                  </Table.Body>
                </Table.Root>
              </div>
            </Card>
          </section>
        ) : null}

        {/* 模型这一维只剩参与条数(ADR 0015):它回答「这个模型有没有在干活」,不回答
            「它报的问题值不值」——处置由人决定,拿处置率给模型打分读不出意义。 */}
        {participation.length > 0 ? (
          <section
            aria-labelledby="model-participation-heading"
            className="overflow-hidden rounded-lg border border-card-line bg-surface"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-line px-5 py-3">
              <h2
                id="model-participation-heading"
                className="text-xl font-semibold"
              >
                模型参与条数
              </h2>
              <p className="text-sm text-text-muted">该模型的参与条数；同一处 Finding 仅统计一次</p>
            </div>
            <dl className="divide-y divide-line">
              {participation.map((entry) => (
                <div
                  key={entry.model}
                  className="flex items-baseline justify-between gap-4 px-5 py-2.5"
                >
                  <dt className="min-w-0 wrap-anywhere text-md">
                    {entry.model}
                  </dt>
                  <dd className="shrink-0 text-md font-semibold tabular-nums">
                    {entry.findings}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ) : null}

        {stats.data === undefined ? null : (
          <section aria-labelledby="usage-heading" className="overflow-hidden rounded-lg border border-card-line bg-surface">
            <div className="border-b border-line px-5 py-3">
              <h2 id="usage-heading" className="text-xl font-semibold">Token 用量</h2>
            </div>
            <div className="divide-y divide-line">
              <UsageRow name="Review Run" count={stats.data.usage?.runs} unit="次" usage={stats.data.usage} />
              {/* Agent 会话单列一行,不与 Review Run 相加(issue #333)。 */}
              <UsageRow
                name="Agent 会话"
                count={stats.data.agentSessions?.sessions}
                unit="场"
                usage={stats.data.agentSessions}
              />
            </div>
          </section>
        )}
      </PageBody>
    </>
  );
}
