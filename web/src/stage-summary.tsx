import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEventHandler,
} from "react";

import { ChevronDownIcon, ChevronRightIcon, CrossCircledIcon, FileTextIcon } from "@radix-ui/react-icons";
import { Badge, Callout, Select, Skeleton, Tabs, Text, TextArea } from "@radix-ui/themes";
import { Collapsible } from "radix-ui";

import { CommitChip } from "@/components/commit-chip";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { EmptyState } from "@/components/empty-state";
import { FeedbackCallout } from "@/components/feedback-callout";
import { FilePath } from "@/components/file-path";
import { Statement } from "@/components/statement";
import { Button } from "@/components/theme-button";
import { TAB_TRIGGER } from "@/components/tab-trigger";
import { authorFilterKey, authorFilterOptions, lineAuthorNames } from "@/lib/finding-assignee";
import { briefContextOf } from "@/lib/finding-brief";
import { findingEntryLabel } from "@/lib/finding-entry";
import { renderedCovering } from "@/lib/paged-list";
import {
  disposableInGroup,
  foldByRootCause,
  rootCauseRowKey,
  rowIndexOfFinding,
} from "@/lib/root-cause";
import {
  NO_STAGE_FILTERS,
  recognizedFilters,
  stageFilterSearch,
  type DispositionFilter,
  type SeverityFilter,
  type StageFilters,
} from "@/lib/stage-filters";
import { firstReportedFrom, roundFilterOptions, roundNumbers } from "@/lib/stage-rounds";
import { localMinute } from "@/lib/time";
import { useMediaQuery } from "@/lib/use-media-query";

import { send } from "./api.ts";
import { ASSIGNEE_POPOVER_ATTRIBUTE, type AssignControl } from "./finding-assignee.tsx";
import { FindingBadges, FindingRow, findingDisposed, type DisposedHandler } from "./run-diff.tsx";

/*
 * 阶段片与这一页那份汇总查询的键、请求与保鲜时间都在 `lib/stage-queries.ts`(issue #439):
 * 路由要在这一页的代码到齐之前就按同一份工厂预取,而它引不得这个模块——静态引一下,
 * 整页代码就回到入口包里,懒加载白做。
 */
import { stageIdOf, stageSummaryQuery, type StageScope } from "@/lib/stage-queries";

/*
 * 阶段汇总整份响应与时间线那一轮都是契约(issue #426、#429),从 `src/contracts/` 引来
 * 再导出:面板读的与服务端投影出去的是同一个符号。汇总里的那条 Finding 在这一页沿用
 * `StageFinding` 这个名字,来源沿用 `TriggerSource`。
 */
import type {
  ReviewTriggerSource as TriggerSource,
  StageTimelineEntry,
} from "../../src/contracts/stages.ts";
import type { StageSummaryFinding as StageFinding } from "../../src/contracts/stage-summary.ts";

export type { StageFinding, StageTimelineEntry, TriggerSource };

/** 时间线上每一轮的来源标签。三档都标:只标其中一档,另外两档就得靠人猜。 */
export const TRIGGER_SOURCE_LABEL: Record<TriggerSource, string> = {
  delivery: "投递",
  panel: "面板",
  scheduled: "定时检查",
};

/**
 * 一个审查阶段的当前状态。阶段页的正文与 Finding 侧滑读的是同一份(issue #189):
 * 侧滑要的「这条 Finding 在哪个文件、同文件还有哪几条」就在这份里,查询键相同,
 * React Query 因此只发一次请求,两处看到的也永远是同一批行。路由预取的也是这一份
 * (issue #439),组件挂载时直接命中它,不再重发。
 */
export function useStageSummary(scope: StageScope) {
  // 不自己续查(issue #441):阶段页按详情续查到的轮次签名让它失效,见 `stage-detail.tsx`。
  return useQuery(stageSummaryQuery(scope));
}

/** 阶段详情正文的两页(issue #236):Finding 列表与时间线。 */
export type StageTab = "findings" | "timeline";

const DISPOSITION_LABEL: Record<Exclude<DispositionFilter, "all">, string> = {
  pending: "待处置",
  resolved: "人工已处置",
  fixed: "已修复",
};

/** 三个计数前的状态点:待处置是要人动手的那一档,已修复是成了的那一档。 */
const COUNT_DOT: Record<Exclude<DispositionFilter, "all">, string> = {
  pending: "bg-warning-icon",
  resolved: "bg-neutral-dot",
  fixed: "bg-success-icon",
};

/**
 * Finding 列表一段渲染多少项(issue #434)。384 条的阶段一次画全要花两秒、留下两万多个 DOM
 * 节点,而人一屏看得到的只有头几条。首段与之后每一段同一个数,不做成配置——它是这一页的
 * 渲染节奏,不是要人调的旋钮。
 */
const FINDING_PAGE = 50;

/** 汇总还没到手时的空列表。固定同一个引用,派生出来的那几份才不会每次渲染都换新。 */
const NO_FINDINGS: StageFinding[] = [];
const NO_ENTRIES: StageTimelineEntry[] = [];

/** 一条 Finding 现在落在三档里的哪一档。已延续不会出现在汇总里,那不是处置。 */
function bucketOf(finding: StageFinding): Exclude<DispositionFilter, "all"> {
  if (finding.disposition === "fixed") return "fixed";
  if (finding.disposition === "resolved") return "resolved";
  return "pending";
}

/**
 * 窄屏卡的上半块:标题与问题各截到几行,其余在侧滑里读。整块点得开侧滑,而链接只包标题那几个
 * 字(没有标题的旧数据包问题),命中区由它的 `::after` 铺满——链接包住整块、或给它写 `aria-label`,
 * 读屏都念不到问题正文。
 */
function CompactFindingHead({
  finding,
  stageId,
  onDrawerTrigger,
}: {
  finding: StageFinding;
  stageId: string;
  onDrawerTrigger?: MouseEventHandler<HTMLAnchorElement>;
}) {
  const titled = finding.title !== "";
  const disposed = findingDisposed(finding);
  const link = (
    <Link
      to="/stages/$stageId"
      params={{ stageId }}
      search={(prev: Record<string, unknown>) => ({
        ...prev,
        finding: finding.id,
        trace: undefined,
      })}
      replace
      onClick={onDrawerTrigger}
      className="outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring/40 focus-visible:after:ring-inset"
    >
      {titled ? finding.title : <Statement text={finding.description} />}
    </Link>
  );
  return (
    <div className="relative px-4 pt-3 hover:bg-sunken">
      <div className="flex items-center gap-2">
        <span className="flex shrink-0 items-center gap-1.5">
          <FindingBadges finding={finding} />
        </span>
        {/* 放不下时只截文件名,行号不丢;目录与全名在侧滑头部。 */}
        <span className="flex min-w-0 flex-1 font-mono text-sm">
          <span className="min-w-0 truncate font-medium text-text">
            {finding.file.slice(finding.file.lastIndexOf("/") + 1)}
          </span>
          <span className="shrink-0 text-text-secondary">:{finding.line}</span>
        </span>
      </div>
      {titled ? (
        <p
          className={`mt-1.5 line-clamp-3 text-lg font-semibold break-words ${
            disposed ? "text-text-secondary line-through" : ""
          }`}
        >
          {link}
        </p>
      ) : null}
      <p
        className={`line-clamp-4 text-base leading-relaxed break-words ${titled ? "mt-1" : "mt-1.5"} ${
          disposed ? "text-text-secondary" : "text-text"
        } ${disposed && !titled ? "line-through" : ""}`}
      >
        {titled ? <Statement text={finding.description} /> : link}
      </p>
      <p className="flex items-center gap-1 pt-1.5 text-base font-medium text-primary">
        {findingEntryLabel(finding)}
        <ChevronRightIcon aria-hidden className="shrink-0" />
      </p>
    </div>
  );
}

/**
 * 列表里的一条 Finding:卡头是侧滑入口,卡身是与轮次页共用的那张 Finding 卡。
 * 组卡里的成员用的是同一个组件——入组不改变一条 Finding 的任何事实(ADR 0030)。
 *
 * `memo` 要靠调用方给稳定的 props:侧滑换一条、列表报一次次序都会让这一页重渲染,而几十张卡
 * 一张都没变。
 */
const FindingCard = memo(function FindingCard({
  finding,
  stageId,
  canDispose,
  assign,
  onDisposed,
  roundOf,
  headOf,
  compact,
  rowKey,
  onDrawerTrigger,
}: {
  finding: StageFinding;
  stageId: string;
  canDispose: boolean;
  assign?: AssignControl;
  onDisposed: DisposedHandler;
  roundOf: Map<number, number>;
  /** 轮次 → 那一轮的 head,复制给 AI 时随行号一起给出。 */
  headOf: Map<number, string>;
  /** 窄屏上收短的那种画法。 */
  compact: boolean;
  /**
   * 这张卡当的那一列表项的标识(`rootCauseRowKey`)。只有顶层那几张带它:组卡里的成员
   * 不是列表项,切 tab 回来按卡片摆回原位时找的是顶层那一层。
   */
  rowKey?: string;
  onDrawerTrigger?: MouseEventHandler<HTMLAnchorElement>;
}) {
  return (
    // 一段 50 张:屏幕外的那些由浏览器跳过布局与绘制,预留高度渲染过一次后改用实测值。
    <section
      data-row-key={rowKey}
      data-finding-card={finding.id}
      className="overflow-hidden rounded-lg border border-overlay-line bg-surface shadow-control [contain-intrinsic-size:auto_320px] [content-visibility:auto] max-sm:[contain-intrinsic-size:auto_250px]"
    >
      {compact ? (
        <CompactFindingHead
          finding={finding}
          stageId={stageId}
          {...(onDrawerTrigger === undefined ? {} : { onDrawerTrigger })}
        />
      ) : (
        <>
          {/*
            点一条 Finding 就在侧滑里看它的 diff(issue #189):卡头整块是那个入口,
            地址上多一个 `finding=`,关掉侧滑就回到这一页本身。
          */}
          <Link
            to="/stages/$stageId"
            params={{ stageId }}
            search={(prev: Record<string, unknown>) => ({
              ...prev,
              finding: finding.id,
              trace: undefined,
            })}
            replace
            onClick={onDrawerTrigger}
            aria-label={`查看 ${finding.file}:${finding.line} 对应的代码差异`}
            className="group block px-4 pt-3 pb-2.5 outline-none hover:bg-sunken focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            {/* 等级排在最前:几百条里往下扫,先看到的是轻重,再是哪个文件。窄屏上路径独占第二
                行(order 调到入口之后),不被徽章与入口夹成三行。 */}
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="flex shrink-0 items-center gap-1.5">
                <FindingBadges finding={finding} />
              </span>
              <FilePath
                file={finding.file}
                line={finding.line}
                className="order-3 basis-full text-sm sm:order-none sm:flex-1 sm:basis-0"
              />
              {/* 入口写出名字:光一颗图标看不出点了是开侧滑。窄屏只留图标。 */}
              <span
                className="ml-auto inline-flex h-7 shrink-0 items-center justify-center gap-1 rounded-md bg-accent-tint-strong px-1.5 text-sm font-medium text-primary transition-colors group-hover:bg-accent-track"
                aria-hidden
              >
                <FileTextIcon />
                <span className="hidden sm:inline">代码差异</span>
              </span>
            </span>
            {finding.title === "" ? null : (
              <span
                className={`block pt-1.5 text-lg font-semibold break-words ${
                  bucketOf(finding) === "pending" ? "" : "text-text-secondary line-through"
                }`}
              >
                {finding.title}
              </span>
            )}
            <span className="block pt-1 text-sm text-text-secondary tabular-nums">
              {/* 只报过一轮的写一句:「第 6 轮首次报出 · 第 6 轮最近一次」是同一件事说两遍。 */}
              {finding.firstRunId === finding.lastRunId
                ? `第 ${roundOf.get(finding.firstRunId) ?? "?"} 轮报出`
                : `第 ${roundOf.get(finding.firstRunId) ?? "?"} 轮首次报出 · 第 ${roundOf.get(finding.lastRunId) ?? "?"} 轮最近一次`}
              {" · "}
              {localMinute(finding.lastReportedAt)}
            </span>
          </Link>
        </>
      )}
      <FindingRow
        finding={finding}
        canDispose={canDispose}
        {...(assign === undefined ? {} : { assign })}
        onDisposed={onDisposed}
        heading={false}
        compact={compact}
        brief={briefContextOf(finding, headOf)}
      />
    </section>
  );
});

/** 批量处置写成了一部分、另有几条没写成的那句话;全写成了、或还没有结果时是 null。 */
export function partialFailure(
  result: { disposed: number[]; failed: number[] } | undefined,
): string | null {
  return result === undefined || result.failed.length === 0
    ? null
    : `已标记无需处理 ${result.disposed.length} 条，${result.failed.length} 条失败，可以再点一次重试。`;
}

/**
 * 「整组无需处理」(CONTEXT.md 同根因组,issue #309):对组内当前未处置的成员写同一句
 * 无需处理与备注。走 AlertDialog 与按阈值批量处置同一套弹窗与输入——一次点下去改的是
 * 几十条 Finding 的处置状态,而两处要人填的东西本来就是同一件(一句不需要修改的原因)。
 *
 * 已处置的成员由服务端跳过,不覆盖人已经做过的决定;组内一条未处置都没有时按钮点不动。
 */
function DisposeRootCauseGroupAction({
  scope,
  groupId,
  memberCount,
  pending,
  onFeedback,
}: {
  scope: StageScope;
  groupId: number;
  memberCount: number;
  /** 组内还有未处置成员时才点得动。 */
  pending: boolean;
  onFeedback: (feedback: { text: string; isError: boolean } | null) => void;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const dispose = useMutation({
    mutationFn: async (text: string | undefined) =>
      send<{ disposed: number[]; skipped: number[]; failed: number[] }>(
        `/stages/${encodeURIComponent(stageIdOf(scope))}/root-cause-groups/${groupId}/dispose`,
        "POST",
        text === undefined ? {} : { note: text },
      ),
    onSuccess: (result) => {
      const problem = partialFailure(result);
      if (problem === null) {
        setOpen(false);
        // 备注只属于刚发出去的这一组,留在框里下次会被顺手带上。
        setNote("");
        onFeedback({
          text: `已标记无需处理 ${result.disposed.length} 条，跳过已处置的 ${result.skipped.length} 条。`,
          isError: false,
        });
      } else if (!open) {
        onFeedback({ text: problem, isError: true });
      }
      // 标记完的那些立刻从待处置里退出去:计数在详情上,列表在汇总里,两份都失效。
      void queryClient.invalidateQueries({ queryKey: ["stage-detail"] });
      void queryClient.invalidateQueries({ queryKey: ["stage-summary"] });
    },
    // 失败写在弹窗里;请求还在路上时人已经关掉弹窗的那一档,才写到页头那条提示上。
    onError: (error: Error) => {
      if (!open) onFeedback({ text: error.message, isError: true });
    },
  });
  const problem = dispose.error?.message ?? partialFailure(dispose.data);

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        // 上一次的失败不留到下次打开;还在路上的那一次不能清,清了按钮会重新点得动。
        if (next && !dispose.isPending) dispose.reset();
        setOpen(next);
      }}
      trigger={
        <Button
          variant="soft"
          color="gray"
          size={{ initial: "3", sm: "2" }}
          disabled={!pending || dispose.isPending}
        >
          整组无需处理
        </Button>
      }
      title="把这个同根因组里未处置的成员一次标记为无需处理？"
      titleSize="4"
      titleMb="2"
      maxWidth="480px"
      description={`这一组有 ${memberCount} 处。组内未处置的成员将逐条标记为无需处理（人工已处置），Forge 上对应的评论同步 resolve；已处置的成员不动。`}
      direction={{ initial: "column-reverse", sm: "row" }}
      cancelLabel="取消"
      cancelVariant="soft"
      confirm={{
        label: dispose.isPending ? "确认中…" : "确认无需处理",
        disabled: dispose.isPending,
        onClick: () => {
          onFeedback(null);
          const trimmed = note.trim();
          dispose.mutate(trimmed === "" ? undefined : trimmed);
        },
      }}
    >
      <Text as="label" htmlFor={`root-cause-note-${groupId}`} className="sr-only">
        无需处理的原因
      </Text>
      <TextArea
        id={`root-cause-note-${groupId}`}
        size="2"
        rows={2}
        maxLength={500}
        className="mt-3"
        placeholder="只写为什么不用改（可选，只存面板）；代码已改的留给下一轮评审自动处置"
        value={note}
        onChange={(event) => setNote(event.target.value)}
      />
      {problem === null ? null : (
        <div className="mt-3">
          <FeedbackCallout feedback={{ text: problem, error: true }} />
        </div>
      )}
    </ConfirmDialog>
  );
}

/**
 * 一个同根因组的卡片(CONTEXT.md 同根因组,issue #309):标题就是合并 agent 写的那句根因
 * 说明,成员收在里面,默认折起——列表变短而信息不丢。展开之后成员用与组外条目完全相同
 * 的那张卡,入组不改变一条 Finding 的任何呈现。
 *
 * Forge 评论尾行链进来时地址上带 `?rootCause=`(issue #308):那一组开着,并滚到视野正中。
 */
function RootCauseGroupCard({
  scope,
  group,
  rowKey,
  defaultOpen,
  focused,
  pendingScroll,
  onScrolled,
  canDispose,
  assign,
  onDisposed,
  canDisposeBatch,
  pending,
  roundOf,
  headOf,
  compact,
  onFeedback,
  onDrawerTrigger,
}: {
  scope: StageScope;
  group: { id: number; reason: string; memberCount: number; members: StageFinding[] };
  /** 这张卡当的那一列表项的标识(`rootCauseRowKey`)。 */
  rowKey: string;
  defaultOpen: boolean;
  /** 地址指的正是这一组:卡片高亮。 */
  focused: boolean;
  /**
   * 地址指的正是这一组,而且这一次深链接还没滚过去:挂上就滚到它,滚完回报一声。
   * 「滚过没有」记在上层(issue #434 的评审复核):这张卡在换筛选条件与切 tab 时都会重挂,
   * 每次重挂都再滚一次的话,「换筛选回到顶部」与「切回来停在原位」都会被它当场抵消。
   */
  pendingScroll: boolean;
  onScrolled: () => void;
  canDispose: boolean;
  assign?: AssignControl;
  onDisposed: DisposedHandler;
  canDisposeBatch: boolean;
  pending: boolean;
  roundOf: Map<number, number>;
  headOf: Map<number, string>;
  compact: boolean;
  onFeedback: (feedback: { text: string; isError: boolean } | null) => void;
  onDrawerTrigger?: MouseEventHandler<HTMLAnchorElement>;
}) {
  const card = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!pendingScroll) return;
    // 卡片比视口高,居中会把根因说明与「处置整组」滚出视野,落点要停在卡头——停在吸顶
    // 工具条与顶栏之下的那条线上,贴到滚动容器顶就钻到这两层底下去了(issue #435)。
    if (card.current !== null) scrollCardIntoView(card.current);
    onScrolled();
  }, [pendingScroll, onScrolled]);

  return (
    <Collapsible.Root
      defaultOpen={defaultOpen}
      // 背景是模板字符串拼接、未经 cn/twMerge 去重:两个 bg-* 都写进类名时由编译后 CSS 的顺序决定胜负,
      // 因此每种状态只留一个背景类,写法与下面 counts 按钮那处二选一分支一致。
      className={`group/root-cause overflow-hidden rounded-lg border shadow-control ${
        focused ? "border-primary bg-accent-tint" : "border-overlay-line bg-surface"
      }`}
      asChild
    >
      <section ref={card} data-row-key={rowKey} aria-label={`同根因组：${group.reason}`}>
        <div className="flex flex-wrap items-start justify-between gap-2 px-4 py-2.5">
          <Collapsible.Trigger
            type="button"
            // 这一组眼下有哪几条(issue #438):组折起时成员卡不在 DOM 里,关掉侧滑要把焦点
            // 还给这颗按钮,`rootCauseTriggerFor` 按这一格找它。列的是筛选之后剩下的那几条
            // ——侧滑的上一条 / 下一条走的也是这一份,两边说的是同一批成员。
            data-root-cause-members={group.members.map((member) => member.id).join(" ")}
            className="flex min-w-0 flex-1 cursor-pointer items-start gap-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <ChevronDownIcon
              aria-hidden
              className="mt-1 size-4 shrink-0 text-text-secondary transition-transform group-data-[state=open]/root-cause:rotate-180"
            />
            <span className="min-w-0">
              <span className="block text-lg font-semibold break-words">{group.reason}</span>
              <span className="block pt-1 text-sm text-text-secondary tabular-nums">
                同一根因 {group.memberCount} 处
                {group.members.length === group.memberCount
                  ? null
                  : ` · 当前筛选下 ${group.members.length} 处`}
              </span>
            </span>
          </Collapsible.Trigger>
          {/* 窄屏上按钮另起一行、对齐到标题下:并排时一句根因说明被挤成五六行的窄条。 */}
          {canDisposeBatch ? (
            <div className="max-sm:basis-full max-sm:pl-5.5">
              <DisposeRootCauseGroupAction
                scope={scope}
                groupId={group.id}
                memberCount={group.memberCount}
                pending={pending}
                onFeedback={onFeedback}
              />
            </div>
          ) : null}
        </div>
        <Collapsible.Content className="flex flex-col gap-2 px-2 pb-2">
          {group.members.map((finding) => (
            <FindingCard
              key={finding.id}
              finding={finding}
              stageId={stageIdOf(scope)}
              canDispose={canDispose}
              {...(assign === undefined ? {} : { assign })}
              onDisposed={onDisposed}
              roundOf={roundOf}
              headOf={headOf}
              compact={compact}
              {...(onDrawerTrigger === undefined ? {} : { onDrawerTrigger })}
            />
          ))}
        </Collapsible.Content>
      </section>
    </Collapsible.Root>
  );
}

/** 列表所在的滚动容器:外壳那一个(main.tsx 的 `panel-main-scroll`),不是视口本身。 */
function listScroller(): HTMLElement | null {
  return document.getElementById("panel-main-scroll");
}

/** 这一页那条吸顶工具条(三个计数与 tab 栏,issue #435)。列表要知道它占掉了哪一截。 */
const STAGE_TOOLS_ID = "stage-sticky-tools";

/**
 * 内容真正露得出来的那条线离视口顶多远(issue #435)。滚动容器顶上压着两层 sticky:外壳
 * 那条毛玻璃顶栏,与这一页的吸顶工具条。量落点、摆落点与深链接滚到哪三处按同一条基线算
 * ——按容器顶算会把压在这两层底下的卡当成「视口里第一张」,摆回去时也摆到看不见的地方。
 *
 * 顶栏是滚动容器的头一个子节点又 `sticky top-0`,它的下沿因此滚没滚都在同一处;工具条按
 * 高度算而不按它此刻的位置:切到时间线那一页比列表矮,浏览器把 scrollTop 夹到 0,那一刻
 * 它并没有吸着,位置说明不了这条线在哪,而高度与吸没吸着无关。
 */
function listTop(): number {
  const chrome = document.getElementById("panel-top-bar")?.getBoundingClientRect().bottom ?? 0;
  return chrome + (document.getElementById(STAGE_TOOLS_ID)?.offsetHeight ?? 0);
}

/**
 * 把一张卡摆到吸顶工具条正下面。`scrollIntoView({ block: "start" })` 贴的是滚动容器顶,
 * 那正是两层 sticky 底下,得另给 `scroll-mt`;按同一条基线自己算就不必再维护那个像素值。
 */
function scrollCardIntoView(card: HTMLElement): void {
  const container = listScroller();
  if (container === null) return;
  container.scrollTop += card.getBoundingClientRect().top - listTop();
}

/**
 * 一条 Finding 所属那张组卡的展开按钮(issue #438)。组折起时 Radix 的 `Collapsible` 把成员
 * 整片卸载,按 `?finding=` 在 DOM 里找入口链接因此找不着;这颗按钮在 DOM 里、可聚焦,也
 * 正是通往那条成员的那一步。组开着时成员自己的入口找得到,轮不到这里。
 */
export function rootCauseTriggerFor(findingId: number): HTMLElement | null {
  // `~=` 按空白分词整词匹配:找 12 不会命中列着 121 的那一组。
  return document.querySelector<HTMLElement>(`[data-root-cause-members~="${findingId}"]`);
}

/**
 * 一条 Finding 离开列表之后焦点该去哪:`ids` 是离开之后的次序,`index` 是它原来排第几。顶上来
 * 的那张优先;离开的是最后一张时退到它前面那张;一张都不剩就给列表容器自己。
 */
export function findingFocusTarget(ids: readonly number[], index: number): HTMLElement | null {
  const next = ids[index] ?? ids.at(-1);
  return next === undefined
    ? (listScroller()?.querySelector<HTMLElement>('[role="tabpanel"]') ?? null)
    : (document.querySelector<HTMLElement>(`[data-finding-card="${next}"] a[href]`) ??
        rootCauseTriggerFor(next));
}

/** 作者筛选那颗下拉:列表被指派清空之后焦点落在它上面。 */
const AUTHOR_FILTER_ID = "stage-author-filter";

/** 焦点此刻在这张卡里(含它开着的指派弹层),或者已经没有着落。 */
function focusOnCard(findingId: number): boolean {
  const active = document.activeElement;
  return (
    active === null ||
    active === document.body ||
    active.closest(`[data-finding-card="${findingId}"], [${ASSIGNEE_POPOVER_ATTRIBUTE}]`) !== null
  );
}

/** 切 tab 之前记下的落点:视口里第一张卡是谁、它的卡头离那条露得出来的线多远。 */
type ListAnchor = { key: string; offset: number };

/**
 * 量一次当前的落点。列表停在顶上(或者容器还没挂)时不记——那一档切回来什么都不用摆。
 *
 * 记卡片而不记 scrollTop(issue #434 的评审复核):`Tabs.Content` 切走就卸载,切回来整列
 * 卡片都是新挂的,`content-visibility` 替屏幕外那些记下的实测高度跟着没了,它们退回预留
 * 的高度,同一个 scrollTop 落到的是另一张卡上。按卡片锚定与这些高度无关。
 */
function measureListAnchor(): ListAnchor | null {
  const container = listScroller();
  if (container === null || container.scrollTop === 0) return null;
  const top = listTop();
  for (const card of container.querySelectorAll<HTMLElement>("[data-row-key]")) {
    const box = card.getBoundingClientRect();
    // 第一张还没被整个滚过去的卡。`offset` 因此可以是负的:它正被滚到一半。
    if (box.bottom > top) {
      const key = card.dataset.rowKey;
      return key === undefined ? null : { key, offset: box.top - top };
    }
  }
  return null;
}

/**
 * 一个审查阶段的主视图(issue #168):顶部三个计数,正文分成 Finding 与时间线两页
 * (issue #236)——一个阶段跑到几百条待处置之后,时间线不该被压在列表底下。
 *
 * 范围审查阶段与 pull request 阶段共用这一份——「这个阶段还剩什么没处置」是同一个
 * 问题,两条链路不该显示成两个样子。
 */
export function StageSummaryView({
  scope,
  canDispose,
  canDisposeBatch,
  canAssign,
  focusRootCause,
  focusFinding,
  tab,
  onTabChange,
  filters: addressFilters,
  onFiltersChange,
  timeline,
  onFeedback,
  onDrawerTrigger,
  onVisibleOrder,
}: {
  scope: StageScope;
  /** 有 `finding:dispose` 权限时行内出现处置动作。 */
  canDispose: boolean;
  /** 有 `finding:dispose-batch` 权限时组卡上出现「处置整组」(issue #309)。 */
  canDisposeBatch: boolean;
  /** 有 `finding:assign` 权限时卡片上出现指派入口。 */
  canAssign: boolean;
  /** 地址上 `?rootCause=` 指的那个组:进来时展开并滚到它。没有即 null。 */
  focusRootCause: number | null;
  /**
   * 侧滑此刻开着的那条 Finding(地址上的 `?finding=`)。列表不跟着它滚,只保证它那一项画
   * 得出来:侧滑的上一条 / 下一条走到首段之外时,关掉侧滑要把焦点还给它那张卡的入口链接,
   * 而卡片不在 DOM 里就找不着那条链接,焦点会掉到导航项上(issue #434 的评审复核)。
   */
  focusFinding: number | null;
  /** 组级处置的结果写到页头的那条提示上,与按阈值批量处置同一处。 */
  onFeedback: (feedback: { text: string; isError: boolean } | null) => void;
  /** 当前在哪一页。tab 记在地址上,由阶段页读写(issue #236)。 */
  tab: StageTab;
  onTabChange: (tab: StageTab) => void;
  /** 筛选也记在地址上,由阶段页读写(`lib/stage-filters.ts`)。 */
  filters: StageFilters;
  /** 换筛选。筛选只在 Finding 页看得见,停在时间线页时点计数也因此切回来。 */
  onFiltersChange: (filters: StageFilters) => void;
  /**
   * 时间线怎么摆由页面定:范围审查按比较项分组,PR 那条直接一列。`onShowFixed` 挂在每一轮
   * 「已修复 N」那条链接上,地址由链接自己换,这边只管滚动与焦点。
   */
  timeline?: (
    entries: StageTimelineEntry[],
    onShowFixed: MouseEventHandler<HTMLAnchorElement>,
  ) => React.ReactNode;
  /** 侧滑打开前记录触发链接,关闭后恢复焦点。 */
  onDrawerTrigger?: MouseEventHandler<HTMLAnchorElement>;
  /** 列表此刻从上到下的 Finding id(筛选与同根因折叠之后):侧滑的上一条 / 下一条按它走。 */
  onVisibleOrder?: (ids: number[]) => void;
}) {
  const summary = useStageSummary(scope);
  const stageId = stageIdOf(scope);
  // 按这一格只画一种卡,不两种都画再靠 CSS 藏:填到一半的原因是卡里的 state,两份会各有一份。
  const compact = useMediaQuery("(width < 40rem)");

  const findings = summary.data?.findings ?? NO_FINDINGS;
  const entries = summary.data?.timeline ?? NO_ENTRIES;
  // 他名下最后一条刚被指派走的那个人此刻可能哪儿都不在了,但那是人自己选中的,照样认。
  const chosenAuthor = useRef("all");
  const filters =
    summary.data === undefined
      ? addressFilters
      : recognizedFilters(addressFilters, {
          rounds: entries.length,
          authors: new Set([
            ...lineAuthorNames(findings),
            ...findings.map(authorFilterKey),
            chosenAuthor.current,
          ]),
        });
  if (summary.data !== undefined) chosenAuthor.current = filters.author;
  const { disposition, round, fixedRound, author, severity } = filters;
  const authors = authorFilterOptions(findings, author === "all" ? null : author);
  // 轮次序号按这个阶段自己数:一条 Finding「第几轮首次报出」比一个库 id 有意义。
  const roundOf = useMemo(() => roundNumbers(entries), [entries]);
  // 复制给 AI 的简报要把行号钉在它所属那一轮的 head 上:行号是那一版代码上的行号。
  const headOf = useMemo(
    () => new Map(entries.map((entry) => [entry.runId, entry.headSha])),
    [entries],
  );
  // 时间线与 Finding 上的轮次都按 id 认,序号只写在地址与界面上。
  const fixedRunId = fixedRound === "all" ? null : entries[Number(fixedRound) - 1]?.runId;
  const matches = (finding: StageFinding): boolean =>
    (disposition === "all" || bucketOf(finding) === disposition) &&
    (fixedRunId === null || finding.fixedRunId === fixedRunId) &&
    firstReportedFrom(round, finding.firstRunId, roundOf) &&
    (author === "all" || authorFilterKey(finding) === author) &&
    (severity === "all" || finding.severity === severity);
  const visible = findings.filter(matches);
  // 「处置整组」按整组算,不按筛选后看得见的那几条:筛掉的成员照样会被写进去。判据用
  // 服务端跳过的那一份,没有评论载体的成员不算待处置——否则按钮点得动而一条都写不进去。
  const pendingGroups = new Set(
    findings.flatMap((finding) =>
      finding.rootCause !== null && disposableInGroup(finding) ? [finding.rootCause.id] : [],
    ),
  );
  const counts = summary.data?.counts ?? { pending: 0, resolved: 0, fixed: 0 };
  const rows = foldByRootCause(visible);
  // 拼成一个串当依赖:数组每次渲染都是新的,按它报会每次渲染都往上报一遍。
  const order = rows
    .flatMap((row) => (row.kind === "finding" ? [row.finding.id] : row.members.map((m) => m.id)))
    .join(",");
  useEffect(() => {
    onVisibleOrder?.(order === "" ? [] : order.split(",").map(Number));
  }, [order, onVisibleOrder]);

  /*
   * 指派或处置之后这张卡不再符合筛选,就地离开列表,下面的卡顶上来。焦点原在它身上的话会随它
   * 掉到 body,键盘用户被扔回页顶:离开前记下它排第几,离开后把焦点给顶上来的那张卡。
   * 指派当场改缓存,处置要等汇总重取回来才离开,因此记着的是哪一条、等到它真的不在次序里。
   */
  const leaving = useRef<{ id: number; index: number; emptyFocus: string | null } | null>(null);
  // 两个回调只在动作做完那一刻读最新的列表,自己不随列表换:换了就等于让每张卡重渲染。
  const latest = useRef({ findings, order, matches });
  latest.current = { findings, order, matches };
  const noteLeaving = useCallback(
    (id: number, change: Partial<StageFinding>, emptyFocus: string | null): void => {
      const now = latest.current;
      const finding = now.findings.find((entry) => entry.id === id);
      const index = now.order === "" ? -1 : now.order.split(",").indexOf(String(id));
      leaving.current =
        finding !== undefined &&
        index !== -1 &&
        !now.matches({ ...finding, ...change }) &&
        focusOnCard(id)
          ? { id, index, emptyFocus }
          : null;
    },
    [],
  );
  const onDisposed = useCallback<DisposedHandler>(
    (id, disposition) => noteLeaving(id, { disposition }, null),
    [noteLeaving],
  );
  const assign = useMemo<AssignControl | undefined>(
    () =>
      canAssign
        ? {
            authors: lineAuthorNames(findings),
            onAssigned: (id, assignee) => noteLeaving(id, { assignee }, AUTHOR_FILTER_ID),
          }
        : undefined,
    [canAssign, findings, noteLeaving],
  );
  useEffect(() => {
    const left = leaving.current;
    const ids = order === "" ? [] : order.split(",").map(Number);
    if (left === null || ids.includes(left.id)) return;
    leaving.current = null;
    // 等重取的那一会儿人已经把焦点移去别处了,不抢。
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    const target =
      ids.length === 0 && left.emptyFocus !== null
        ? document.getElementById(left.emptyFocus)
        : findingFocusTarget(ids, left.index);
    target?.focus({ preventScroll: true });
  }, [order]);

  /*
   * 列表按滚动逐段渲染(issue #434):画出来的是 `rows` 的前 `rendered` 项——一张组卡算一项,
   * 组内成员随组卡一起画。筛选、三个计数与上面那份 `order` 仍然对全量算,逐段渲染只管这一页
   * 此刻往 DOM 里放几张卡:侧滑的上一条 / 下一条因此照样走得到还没画出来的那些条目。
   *
   * 段数是这个组件的 state,不在 Finding 那一页里面——Radix 的 `Tabs.Content` 切走就卸载,
   * 放在里面的话切一趟时间线回来就回到首段了。
   */
  const [rendered, setRendered] = useState(FINDING_PAGE);
  // 筛选换了就回到首段(见 `refilter`)。跟着筛选值走而不在点击时改:筛选写进地址要晚一拍才
  // 回来,点击时就缩段会让旧列表先重画一遍。
  const filterKey = `${disposition}|${severity}|${round}|${fixedRound}|${author}`;
  const [renderedFor, setRenderedFor] = useState(filterKey);
  if (renderedFor !== filterKey) {
    setRenderedFor(filterKey);
    setRendered(FINDING_PAGE);
  }
  const renderedRows = rows.slice(0, rendered);
  const more = rendered < rows.length;
  const shown = renderedRows.reduce(
    (count, row) => count + (row.kind === "finding" ? 1 : row.members.length),
    0,
  );

  /*
   * 切到时间线再切回来时回到列表原来看的那张卡。外壳只在换一级页面时才把滚动容器摆回顶部
   * (main.tsx),但时间线那一页比列表矮得多,浏览器会顺手把 scrollTop 夹到那一页的高度上,
   * 切回来人就停在列表顶上了。离开 Finding 页那一刻量一次落点,回来时把那张卡摆回原位。
   */
  const listAnchor = useRef<ListAnchor | null>(null);
  const restoreAttempts = useRef(0);
  const [restoreTick, setRestoreTick] = useState(0);
  const changeTab = (next: StageTab): void => {
    if (tab === "findings" && next !== "findings") listAnchor.current = measureListAnchor();
    onTabChange(next);
  };
  useLayoutEffect(() => {
    const anchor = listAnchor.current;
    if (tab !== "findings" || anchor === null) return;
    const index = rows.findIndex((row) => rootCauseRowKey(row) === anchor.key);
    // 那一项不在了(这段时间里被处置掉、或者重取之后换了内容):摆不回去就停在顶上。
    if (index === -1) {
      listAnchor.current = null;
      return;
    }
    // 先画到它。范围一变这个 effect 自己会再来一遍,那一遍才摆。
    const covering = renderedCovering(rendered, index, FINDING_PAGE);
    if (covering !== rendered) {
      setRendered(covering);
      return;
    }
    const container = listScroller();
    const card = [...(container?.querySelectorAll<HTMLElement>("[data-row-key]") ?? [])].find(
      (element) => element.dataset.rowKey === anchor.key,
    );
    /*
     * 卡片此刻可能还不在 DOM 里:Radix 的 `Tabs.Content` 经 Presence 挂内容,要到 tab 变了
     * 之后的下一次渲染才画出来,而这个 effect 在 tab 刚变的那一次提交里就跑。下一帧再来
     * 一遍,试几次还找不到就放弃——落点留着不清会在之后哪次追加时把人突然拽走。
     */
    if (container === null || card === undefined) {
      if (restoreAttempts.current < 5) {
        restoreAttempts.current += 1;
        const frame = requestAnimationFrame(() => setRestoreTick((tick) => tick + 1));
        return () => cancelAnimationFrame(frame);
      }
      restoreAttempts.current = 0;
      listAnchor.current = null;
      return;
    }
    restoreAttempts.current = 0;
    listAnchor.current = null;
    /*
     * 按差值挪,不按绝对位置:这张卡上面那些屏幕外的卡此刻是预留高度,与离开时
     * 的实测高度对不上,而差值只问「它现在离那条线多远、当初离多远」。基线两处同取
     * `listTop()`,顶栏与吸顶工具条占掉的那一截因此在量与摆两处抵消,不必另扣。
     */
    const settle = (): number => card.getBoundingClientRect().top - listTop() - anchor.offset;
    container.scrollTop += settle();
    /*
     * 摆完之后再盯几帧:滚到位那一刻,落点上方靠近视口的那几张卡才被 `content-visibility`
     * 真正排版,高度从预留值换成实测值,落点随之被顶开(部署实例实测偏了 144px)。
     * 每帧按同一条基线补差,盯满一秒半才停:实测摆稳之后约 0.8 秒还会再来一次约 34px 的
     * 位移(卡里的正文晚一拍才排完),只盯几帧会漏掉它。人一动滚轮、触屏或按键就立刻让手。
     */
    const until = performance.now() + 1_500;
    let frame = 0;
    const stop = (): void => {
      cancelAnimationFrame(frame);
      container.removeEventListener("wheel", stop);
      container.removeEventListener("touchstart", stop);
      window.removeEventListener("keydown", stop);
    };
    const follow = (): void => {
      if (!card.isConnected || performance.now() > until) return stop();
      const drift = settle();
      if (Math.abs(drift) > 1) container.scrollTop += drift;
      frame = requestAnimationFrame(follow);
    };
    container.addEventListener("wheel", stop, { passive: true });
    container.addEventListener("touchstart", stop, { passive: true });
    window.addEventListener("keydown", stop);
    frame = requestAnimationFrame(follow);
    return stop;
  }, [tab, rendered, restoreTick]);

  /*
   * 换筛选条件就回到首段,并把列表起点滚回吸顶工具条下沿。不滚回去的话:范围缩到首段、内容
   * 跟着变矮,浏览器把 scrollTop 夹到新的底部,哨兵正好落进视口——它会一段接一段补到与原来
   * 那个滚动位置齐平为止,等于没缩。记着的那个落点一并清掉:此刻人要看的是筛出来的头几条。
   *
   * 只滚到工具条那条线,不滚回页顶(issue #444):工具条吸顶之后,滚回页顶那一下它先脱开再
   * 落回原处,整页跳一截。列表起点(第一张卡)还没滚过那条线——人就在页顶附近——就一格不动。
   * 在新筛选落地之前量:第一张卡以上是页头与筛选那一排,换筛选不改它们的高度。
   * 停在时间线页时点计数会切回 Finding 页,那一刻 DOM 里没有卡,改量当前那一页 tab 内容的
   * 起点——两页从同一处开始。
   */
  const toListStart = (): void => {
    const container = listScroller();
    // 没选中的那一页容器也在 DOM 里,只是 `hidden`、量出来全是 0。
    const first =
      container?.querySelector<HTMLElement>("[data-row-key]")
      ?? container?.querySelector<HTMLElement>('[role="tabpanel"]:not([hidden])');
    if (container != null && first != null) {
      const past = first.getBoundingClientRect().top - listTop();
      if (past < 0) container.scrollTop += past;
    }
    listAnchor.current = null;
    leaving.current = null;
  };
  const refilter = (change: Partial<StageFilters>): void => {
    toListStart();
    onFiltersChange({ ...filters, ...change });
  };

  /*
   * 时间线上点「已修复 N」:链接自己把地址换成那一档筛选,这边照换筛选那样滚到列表起点。时间线
   * 随即卸载,焦点跟着那条链接一起没了,交给 Finding 那一页。带修饰键的点击是开新标签页,不动。
   */
  const focusFindings = useRef(false);
  const onShowFixed: MouseEventHandler<HTMLAnchorElement> = (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    toListStart();
    focusFindings.current = true;
  };
  useEffect(() => {
    if (tab !== "findings" || !focusFindings.current) return;
    focusFindings.current = false;
    // 下一帧再给:这一刻那一页的容器可能还带着 `hidden`,聚焦不上。
    const frame = requestAnimationFrame(() =>
      listScroller()
        ?.querySelector<HTMLElement>('[role="tabpanel"]:not([hidden])')
        ?.focus({ preventScroll: true }),
    );
    return () => cancelAnimationFrame(frame);
  }, [tab]);

  /*
   * `?rootCause=` 指的那一组进来时展开并滚到它,而这一滚一个组只做一次:组卡在换筛选条件
   * (范围缩回首段)与切 tab 时都会重挂,重挂一次就再滚一次的话,上面那两处刚摆好的滚动位置
   * 会被它当场抵消。地址换成另一个组时照常滚那一个。
   */
  const scrolledTo = useRef<number | null>(null);
  const focusPending = focusRootCause !== null && scrolledTo.current !== focusRootCause;
  const markScrolled = useCallback(() => {
    scrolledTo.current = focusRootCause;
  }, [focusRootCause]);

  /*
   * 深链接指的那一项落在已渲染的范围之外时先把范围扩到包含它:组卡不渲染,它那句「滚到我
   * 这里」的 effect 就永远不会跑,点进来看着像链接失效了;侧滑那条不渲染则是关掉侧滑之后
   * 焦点无处可还。两个目标取下标大的那个即可——扩出来的范围只增不减,装得下远的就装得下近的。
   */
  const focusIndex = focusPending
    ? rows.findIndex((row) => row.kind === "group" && row.id === focusRootCause)
    : -1;
  const findingIndex = focusFinding === null ? -1 : rowIndexOfFinding(rows, focusFinding);
  useEffect(() => {
    setRendered((current) =>
      renderedCovering(current, Math.max(focusIndex, findingIndex), FINDING_PAGE),
    );
  }, [focusIndex, findingIndex]);

  /*
   * 滚到列表底部附近就追加一段。追加完 effect 重挂一次:哨兵还留在视口里时要接着补下一段,
   * 而 IntersectionObserver 只在相交状态变化时回调,不重挂就停在这一段上不动了。`tab` 也在
   * 依赖里——哨兵随 `Tabs.Content` 一起卸载,切回来要重新观察。
   */
  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const target = sentinel.current;
    if (target === null) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setRendered((current) => current + FINDING_PAGE);
        }
      },
      // 提前一张卡的高度开始补,人滚到底时下一段已经在那儿了。
      { root: listScroller(), rootMargin: "0px 0px 320px 0px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [rendered, rows.length, tab]);

  return (
    <div className="flex flex-col gap-3">
      {summary.isError ? (
        <Callout.Root role="alert" color="red" size="1">
          <Callout.Icon><CrossCircledIcon aria-hidden /></Callout.Icon>
          <Callout.Text>{(summary.error as Error).message}</Callout.Text>
        </Callout.Root>
      ) : null}

      <Tabs.Root value={tab} onValueChange={(next) => changeTab(next as StageTab)}>
        {/*
          三个计数与 tab 栏吸在顶栏之下(issue #435)。几百条的阶段里往下看一段之后,切到
          时间线与改处置状态筛选都得先滚回页顶才够得着——而三个计数正是处置状态筛选的唯一
          入口。页头其余部分(标题、来源与状态、动作)照常滚走,它们读一次就够了。

          底色实心:内容从它底下滚过去,半透明会让卡片的字透出来。下边线由 `Tabs.List` 自带
          的那道 inset 阴影当,不另画一条。层级压在顶栏(z-30)与侧滑(z-40 / z-50)之下。

          `sm` 以下压矮(issue #444):上留白、两行之间的间距、计数键的上下内边距与数字字号
          各收一档,内容一样不少,估算从约 128px 收到约 109px(计数键 53px + tab 栏在粗指针
          下的 44px 命中区 + 间距)。计数键收完仍高于 44px,tab 的 44px 由 styles.css 的
          coarse 块给,两处命中区都不破。`sm` 起一格不变。
        */}
        <div
          id={STAGE_TOOLS_ID}
          className="sticky top-[var(--v8-top-chrome)] z-20 -mx-1 flex flex-col gap-3 bg-background px-1 pt-2 max-sm:gap-2 max-sm:pt-1"
        >
          {/* 三个计数是这个阶段的进度:待处置在最前,人看的就是它。 */}
          <div className="grid grid-cols-3 gap-2 sm:flex">
            {(
              [
                ["pending", counts.pending],
                ["resolved", counts.resolved],
                ["fixed", counts.fixed],
              ] as const
            ).map(([id, value]) => (
              <button
                key={id}
                type="button"
                aria-pressed={disposition === id}
                // 计数兼任处置状态筛选,筛选只在 Finding 页可见:停在时间线页时点它先切回去,
                // 否则改的是一个看不见的筛选(issue #236)。
                onClick={() =>
                  refilter({ disposition: disposition === id ? "all" : id, fixedRound: "all" })
                }
                className={`flex cursor-pointer flex-col items-start gap-0.5 rounded-lg border px-3 py-2 text-left max-sm:py-1 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 sm:min-w-40 ${
                  disposition === id
                    ? "border-primary bg-accent-tint"
                    : "border-card-line bg-surface hover:bg-sunken"
                }`}
              >
                <span className="flex items-center gap-1.5 text-sm text-text-secondary">
                  <span aria-hidden className={`size-1.5 rounded-full ${COUNT_DOT[id]}`} />
                  {DISPOSITION_LABEL[id]}
                </span>
                <span className="font-mono text-3xl font-bold tabular-nums max-sm:text-xl">{value}</span>
              </button>
            ))}
          </div>

          {/* 与知识集弹窗同一套 tab 语法:3px 圆头指示条,底线通栏。 */}
          <Tabs.List size="2" className="shadow-[inset_0_-1px_0_0_var(--v8-border-chrome)]">
            <Tabs.Trigger value="findings" className={TAB_TRIGGER}>Finding</Tabs.Trigger>
            <Tabs.Trigger value="timeline" className={TAB_TRIGGER}>
              时间线
              <Badge
                color={tab === "timeline" ? "blue" : "gray"}
                variant="soft"
                radius="full"
                size="1"
                className="ml-1.5 tabular-nums"
              >
                {entries.length}
              </Badge>
            </Tabs.Trigger>
          </Tabs.List>
        </div>

        {/* 三个筛选只属于 Finding 页;筛选值记在地址上,切到时间线再切回来仍在。 */}
        <Tabs.Content value="findings" className="flex flex-col gap-3 pt-3">
          <div className="flex flex-wrap items-center gap-2">
            {/*
              轮次筛选(issue #369):选中第 N 轮即「首次报出在第 N 轮或之后」。每天看一次
              的人要的是这几天新出的那批,与「待处置」叠起来就是当天的工作集。
            */}
            <Select.Root
              value={fixedRound === "all" ? round : `fixed-${fixedRound}`}
              onValueChange={(next) => refilter({ round: next, fixedRound: "all" })}
              size="1"
            >
              <Select.Trigger aria-label="按首次报出轮次筛选" />
              <Select.Content>
                <Select.Item value="all">全部轮次</Select.Item>
                {/* 从时间线点「已修复 N」进来的那一档,只在生效时有这一项。 */}
                {fixedRound === "all" ? null : (
                  <Select.Item value={`fixed-${fixedRound}`}>第 {fixedRound} 轮已修复</Select.Item>
                )}
                {/* 汇总到手之前先认地址上那一轮,否则这一格先空着。 */}
                {(summary.data === undefined && round !== "all"
                  ? [{ value: round, label: `第 ${round} 轮` }]
                  : roundFilterOptions(entries)
                ).map((option) => (
                  <Select.Item key={option.value} value={option.value}>{option.label}</Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
            <Select.Root
              value={author}
              onValueChange={(next) => refilter({ author: next })}
              size="1"
            >
              <Select.Trigger id={AUTHOR_FILTER_ID} aria-label="按作者筛选，已指派的归到被指派的人" />
              <Select.Content>
                <Select.Item value="all">全部作者</Select.Item>
                {authors.map((name) => (
                  <Select.Item key={name} value={name}>{name}</Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
            <Select.Root
              value={severity}
              onValueChange={(next) => refilter({ severity: next as SeverityFilter })}
              size="1"
            >
              <Select.Trigger aria-label="按问题等级筛选" />
              <Select.Content>
                <Select.Item value="all">全部等级</Select.Item>
                <Select.Item value="P0">P0</Select.Item>
                <Select.Item value="P1">P1</Select.Item>
                <Select.Item value="P2">P2</Select.Item>
              </Select.Content>
            </Select.Root>
            {summary.data === undefined ? null : (
              <span className="text-sm text-text-secondary">
                <span className="font-mono tabular-nums">{visible.length}</span> / {findings.length} 条
              </span>
            )}
            {/* 处置状态由上面三个计数键筛,不在这一排重复一个下拉;全部筛选一处清。
                「第 N 轮已修复」只与已修复那一档一起成立,不必另判。 */}
            {disposition === "all" && round === "all" && author === "all" && severity === "all" ? null : (
              <Button
                variant="ghost"
                color="gray"
                size={{ initial: "3", sm: "1" }}
                onClick={() => refilter(NO_STAGE_FILTERS)}
              >
                清除筛选
              </Button>
            )}
          </div>

          {summary.isPending ? (
            <div className="flex flex-col gap-2" role="status" aria-live="polite">
              <span className="sr-only">正在加载审查阶段汇总</span>
              {[0, 1, 2].map((slot) => <Skeleton key={slot} className="h-16" />)}
            </div>
          ) : null}

          {summary.data !== undefined && findings.length === 0 ? (
            <EmptyState title="当前审查阶段暂无 Finding" className="py-2" />
          ) : null}
          {summary.data !== undefined && findings.length > 0 && visible.length === 0 ? (
            <p className="rounded-lg border border-dashed border-card-line px-4 py-6 text-center text-text-secondary">
              没有符合筛选条件的 Finding。
            </p>
          ) : null}

          {renderedRows.map((row) =>
            row.kind === "finding" ? (
              <FindingCard
                key={rootCauseRowKey(row)}
                rowKey={rootCauseRowKey(row)}
                finding={row.finding}
                stageId={stageId}
                canDispose={canDispose}
                {...(assign === undefined ? {} : { assign })}
                onDisposed={onDisposed}
                roundOf={roundOf}
                headOf={headOf}
                compact={compact}
                {...(onDrawerTrigger === undefined ? {} : { onDrawerTrigger })}
              />
            ) : (
              <RootCauseGroupCard
                key={rootCauseRowKey(row)}
                rowKey={rootCauseRowKey(row)}
                scope={scope}
                group={row}
                defaultOpen={row.id === focusRootCause}
                focused={row.id === focusRootCause}
                pendingScroll={focusPending && row.id === focusRootCause}
                onScrolled={markScrolled}
                canDispose={canDispose}
                {...(assign === undefined ? {} : { assign })}
                onDisposed={onDisposed}
                canDisposeBatch={canDisposeBatch}
                pending={pendingGroups.has(row.id)}
                roundOf={roundOf}
                headOf={headOf}
                compact={compact}
                onFeedback={onFeedback}
                {...(onDrawerTrigger === undefined ? {} : { onDrawerTrigger })}
              />
            ),
          )}

          {/*
            还没画完时说清楚看得到的是哪一截(issue #434):浏览器的页内查找只搜得到已经画出来
            的这些,不写出来的话人会以为筛完就这么多。哨兵挨着它,滚到这儿就补下一段。
          */}
          {more ? (
            <>
              <div ref={sentinel} />
              <p className="text-center text-sm text-text-muted" aria-live="polite">
                已显示 <span className="font-mono tabular-nums">{shown}</span> /{" "}
                <span className="font-mono tabular-nums">{visible.length}</span>{" "}
                条，向下滚动加载其余；页内查找只搜得到已显示的条目
              </p>
            </>
          ) : null}
        </Tabs.Content>

        <Tabs.Content value="timeline" className="flex flex-col gap-3 pt-3">
          {timeline === undefined ? (
            entries.length === 0 ? (
              <EmptyState title="该审查阶段尚无 Review Run" className="py-2" />
            ) : (
              [...entries].reverse().map((entry) => (
                <div key={entry.runId} className="flex flex-col gap-1.5">
                  <div className="flex flex-wrap items-center gap-x-1.5 text-base text-text-secondary">
                    <CommitChip sha={entry.headSha} />
                    <span className="tabular-nums">{localMinute(entry.startedAt)}</span>
                  </div>
                  <div className="rounded-lg border border-overlay-line bg-surface px-4 py-2.5 shadow-control">
                    <StageRound entry={entry} />
                  </div>
                </div>
              ))
            )
          ) : (
            timeline(entries, onShowFixed)
          )}
        </Tabs.Content>
      </Tabs.Root>
    </div>
  );
}

/**
 * 时间线里一轮的几个数(issue #168)。轮次降为历史之后,一轮要说的只剩「它做了什么」:
 * 报出了几条新的、折叠了几条旧的、自动修掉几条、交接几条,以及有几条没拿到结论。
 *
 * 没拿到结论的分三档说(issue #412、#413):模型跑了那一批却没给、那一批没跑成、本轮
 * 没有哪一批读到它那个文件。排障方向不同——头一档看模型,后两档分别看模型服务与覆盖缺口。
 * 升级前的轮次说不出由来,整份落在头一档,与升级前那个总数一致。
 *
 * 为零的不列——读者要的是这一轮做了什么,一排零只让人多数几个零。全零的那一轮
 * 显式写一句,免得看起来像还没渲染出来。
 *
 * 只画内容不画容器:阶段页把它嵌进时间线的行里,平铺那版自己包一张卡。
 */
export function StageRound({
  entry,
  fixedLink,
}: {
  entry: StageTimelineEntry;
  /** 给了就把「已修复 N」画成链接,点开是这一轮修好的那几条。 */
  fixedLink?: {
    stageId: string;
    /** 第几轮:筛选按序号写在地址上。 */
    round: number;
    onClick: MouseEventHandler<HTMLAnchorElement>;
  };
}) {
  const cells = (
    [
      ["新报出", entry.reported, "text-text"],
      ["折叠", entry.folded, "text-text-secondary"],
      ["已修复", entry.fixed, "text-success"],
      ["已延续", entry.continued, "text-text-secondary"],
      ["漏复核", entry.missedVerdicts, "text-warning"],
      ["批次没跑成", entry.batchFailedVerdicts, "text-warning"],
      ["本轮没审到", entry.uncoveredVerdicts, "text-warning"],
    ] as const
  ).filter(([, value]) => value > 0);
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-base">
      {/* 来源(issue #312):这一轮是投递带来的、人点的,还是每日增量自己跑的。 */}
      <Badge color="gray" variant="outline" radius="full">
        {TRIGGER_SOURCE_LABEL[entry.triggerSource]}
      </Badge>
      {/* 只复核那一轮标出来(issue #242):看到「新报 0」时那不是审查空跑。 */}
      {entry.mode !== "verdict-only" ? null : (
        <Badge color="gray" variant="soft" radius="full">
          只复核
        </Badge>
      )}
      {entry.finishedAt === null && !entry.failed ? (
        <span className="text-text-secondary">运行中…</span>
      ) : entry.failed ? (
        <span className="text-danger">本轮 Review Run 失败</span>
      ) : (
        <>
          {/* 收尾失败(issue #256):Reviewer 都跑通了,五个数是真的,只是这一轮没有正常
              收场——与「Reviewer 失败」分开写,读的人才知道 Finding 还在不在。 */}
          {entry.failure === null ? null : <span className="text-danger">本轮收尾失败</span>}
          {entry.republish !== "running" ? null : (
            <span className="text-text-secondary">正在发布评论…</span>
          )}
          {cells.length === 0 ? (
            <span className="text-text-secondary">本轮未产生 Finding 状态变化</span>
          ) : (
            cells.map(([label, value, tone]) => {
              const text = (
                <>
                  {label} <span className="font-mono font-bold tabular-nums">{value}</span>
                </>
              );
              return label === "已修复" && fixedLink !== undefined ? (
                // `z-10`:整行的命中区是轨迹链接的 `::after`,这一条要浮在它上面。
                <Link
                  key={label}
                  to="/stages/$stageId"
                  params={{ stageId: fixedLink.stageId }}
                  search={(prev: Record<string, unknown>) => ({
                    ...prev,
                    ...stageFilterSearch({
                      ...NO_STAGE_FILTERS,
                      disposition: "fixed",
                      fixedRound: String(fixedLink.round),
                    }),
                    finding: undefined,
                    trace: undefined,
                    tab: undefined,
                  })}
                  replace
                  onClick={fixedLink.onClick}
                  aria-label={`查看第 ${fixedLink.round} 轮修复的 ${value} 条 Finding`}
                  className="touch-link relative z-10 rounded-sm text-success underline decoration-success/40 underline-offset-4 outline-none hover:decoration-success focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  {text}
                </Link>
              ) : (
                <span key={label} className={tone}>
                  {text}
                </span>
              );
            })
          )}
          {/* 「批次没跑成」与审查轨迹上那一批的「复核结论 N/M」对不上是有意的(issue #420):
              失败的批次在倒下之前给过的结论一律丢掉,库里这几条因此记成没复核,而轨迹如实
              记它给过几条。差额不当面说清会被当成其中一个数算错(issue #425)。写成可见的
              一句而不是 title:触屏上悬停读不到,而这正是排障时要读的那句。 */}
          {entry.batchFailedVerdicts === 0 ? null : (
            <span className="basis-full text-sm text-text-secondary">
              「批次没跑成」的那几条所在的批次半路倒下，那一批即便给过复核结论也不作数，这一轮按没复核记。
            </span>
          )}
        </>
      )}
      {/* 原因整句摊开,列表上就看得到为什么;改判的那一轮与收尾失败的那一轮同一个位置。 */}
      {entry.failure === null ? null : (
        <span className="basis-full break-words text-sm text-text-secondary">{entry.failure}</span>
      )}
    </div>
  );
}
