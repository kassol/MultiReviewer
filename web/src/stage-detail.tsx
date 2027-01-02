import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEventHandler } from "react";

import {
  ArrowLeftIcon,
  CheckCircledIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  Cross2Icon,
  CrossCircledIcon,
  ExternalLinkIcon,
  ReaderIcon,
  StopwatchIcon,
} from "@radix-ui/react-icons";
import {
  Callout,
  Checkbox,
  Dialog as ThemedDialog,
  IconButton,
  Skeleton,
  Text,
  TextArea,
  Tooltip,
} from "@radix-ui/themes";
import { Collapsible, Dialog } from "radix-ui";

import { CommitChip } from "@/components/commit-chip";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { EmptyState } from "@/components/empty-state";
import { FeedbackCallout, LoadError } from "@/components/feedback-callout";
import { FilePath } from "@/components/file-path";
import { PageBody } from "@/components/page-body";
import { PageHeader } from "@/components/page-header";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/theme-button";
import {
  useDialogReturnFocus,
  visibleNavCurrentItem,
} from "@/components/use-dialog-return-focus";
import { lineAuthorNames } from "@/lib/finding-assignee";
import { briefContextOf } from "@/lib/finding-brief";
import { findingDiffSource } from "@/lib/finding-position";
import { parseStageListFilters, stageListSearch } from "@/lib/stage-list-filters";
import { isRepublishing } from "@/lib/republish";
import { parseStageFilters, stageFilterSearch, type StageFilters } from "@/lib/stage-filters";
/* 这一页那份详情查询的键、请求与保鲜时间与路由预取共用一份工厂(issue #439)。 */
import { stageDetailQuery, stageRunsSignature, type StageScope } from "@/lib/stage-queries";
import { roundNumbers, roundRange, timelineSegments } from "@/lib/stage-rounds";
import { durationText, localClock, localDay, localMinute } from "@/lib/time";

import { fetchJson, send } from "./api.ts";
import {
  AdvanceAction,
  CompleteAction,
  DailyIncrementAction,
  type RangeReview,
} from "./range-review-actions.tsx";
import {
  FULL_REVIEW_HINT,
  rerunRequest,
  RUN_DIRECTIVE_HINT,
  RUN_DIRECTIVE_PLACEHOLDER,
  type RerunMode,
} from "./repo-actions.tsx";
import { RepublishNotice, type StageFeedback } from "./republish-notice.tsx";
import { FilePatch } from "./run-diff.tsx";
import { RoundChanges, RunTrace } from "./run-trace.tsx";
import {
  rerunRangeReviewRequest,
  runStatus,
  stageLabel,
  StageAlertBadge,
  stageRef,
  StageStatusBadge,
  type RunItem,
  type StageItem,
} from "./runs.tsx";
import { loadPanelSession, pullRequestUrl } from "./session.ts";
import { type MinReportSeverity } from "./settings.tsx";
import {
  findingFocusTarget,
  partialFailure,
  rootCauseTriggerFor,
  StageRound,
  StageSummaryView,
  useStageSummary,
  type StageFinding,
  type StageTab,
  type StageTimelineEntry,
  TRIGGER_SOURCE_LABEL,
} from "./stage-summary.tsx";

/** 阶段详情的响应契约,与服务端投影是同一个符号(issue #426)。 */
import type { StageDetail, StageRunGroup } from "../../src/contracts/stages.ts";

/**
 * 字段与 `GET /api/stages/{stageId}` 逐字对应:阶段那一行与分组好的时间线就是服务端
 * 投影的契约(`StageDetail`,issue #426),另两格由 `server.ts` 拼在它之上,不属于投影。
 */
type StageDetailBody = StageDetail & {
  /** 范围审查阶段自己那条记录;pull request 阶段没有这一格(issue #176)。 */
  rangeReview?: RangeReview;
  /** 这个阶段所属仓库的生效最低报告等级(issue #274):仓库覆盖优先,缺则全局。 */
  minReportSeverity: MinReportSeverity;
};

/**
 * 这个阶段的汇总取哪一片:两种来源各一档,与 `GET /stage-summary` 的入参对应。
 * 一行只带自己那一个键(`GET /stages` 的行契约),另一个必为 null。
 */
function scopeOf(stage: StageItem): StageScope {
  return stage.pullNumber === null
    ? { kind: "range-review", rangeReviewId: stage.rangeReviewId! }
    : {
        kind: "pull-request",
        owner: stage.owner,
        repo: stage.repo,
        pullNumber: stage.pullNumber,
      };
}

/** 侧滑打开的是哪一样(issue #189):两者互斥,地址上都在时按 Finding 那一档算。 */
type OpenedDrawer = { kind: "finding"; id: number } | { kind: "trace"; id: number } | null;

function positiveId(value: unknown): number | null {
  const id = typeof value === "number" ? value : Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * 正文停在哪一页(issue #236)。显式的 `tab=` 说了算;没写时看侧滑参数——`trace=` 是
 * 时间线上的一次下钻,关掉它背景该是那条时间线,其余一律 Finding 页。
 */
function tabOf(search: Record<string, unknown>, trace: number | null): StageTab {
  if (search.tab === "timeline") return "timeline";
  if (search.tab === "findings") return "findings";
  return trace === null ? "findings" : "timeline";
}

/**
 * 来时那份评审记录列表的过滤(issue #189)。阶段页自己不读它们,只原样带在地址上再交
 * 还给返回链接:人回到的是自己来的那一片列表,而不是一份无过滤的全量。
 */
function listFilters(search: Record<string, unknown>) {
  const { owner, repo } = search;
  return {
    ...(typeof owner === "string" && typeof repo === "string" ? { owner, repo } : {}),
    ...stageListSearch(parseStageListFilters(search)),
  };
}

/**
 * 审查阶段的详情页(issue #175、#189)。一个阶段有自己的地址,两种来源共用这一页。
 * 正文分成 Finding 与时间线两页(issue #236),当前停在哪一页记在地址的 `tab=` 上;
 * 三个计数与页头的动作在两页之外,切 tab 不动它们。
 *
 * 下钻只有侧滑一种,在同一路由上由查询参数驱动:`finding=` 是那条 Finding 所在文件的
 * diff,`trace=` 是那一轮的审查轨迹。页顶只有一个返回,回到来时的那份列表。
 */
export function StageDetailPage({
  stageId,
  canDispose,
  canDisposeBatch,
  canAssign,
  canComplete,
  canAdvance,
  canRerun,
}: {
  stageId: string;
  /** 有 `finding:dispose` 权限时,列表与侧滑里都出现行内处置动作。 */
  canDispose: boolean;
  /** 有 `finding:dispose-batch` 权限时,工具行出现按阈值批量处置(issue #274)。 */
  canDisposeBatch: boolean;
  /** 有 `finding:assign` 权限时,列表与侧滑里都出现指派入口。 */
  canAssign: boolean;
  /** 有 `review:complete` 权限才出现审查完成。 */
  canComplete: boolean;
  /** 有 `review:advance` 权限才出现增量评审。 */
  canAdvance: boolean;
  /** 有 `review:rerun` 权限才出现重跑。 */
  canRerun: boolean;
}) {
  const navigate = useNavigate();
  const [feedback, setFeedback] = useState<StageFeedback>(null);
  const feedbackCallout = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (feedback?.takeFocus === true) feedbackCallout.current?.focus({ preventScroll: true });
  }, [feedback]);
  /*
   * 重跑与推进都是 202 就回:新一轮要等工作副本就绪才落库,那一刻的重取看到的还是
   * 「没有未完成的轮次」。动作成功后先按时间续查一段,轮次一出现就接回按状态续查。
   * ponytail: 固定 90 秒的窗口,大仓库 clone 更久时人得手动刷新一次。
   */
  const [pollUntil, setPollUntil] = useState(0);
  const detail = useQuery({
    // 路由在页面代码到齐之前就按同一份工厂预取过它(issue #439),这里直接命中那一份。
    ...stageDetailQuery<StageDetailBody>(stageId),
    // 还有轮次没跑完、刚推进的比较项还没有轮次、正在发布评论、或刚触发过动作,就每 10 秒
    // 续查,全部结束即停:人最想看结果的正是这几分钟。
    refetchInterval: (query) =>
      isRepublishing(query.state.data?.groups ?? []) ||
      (query.state.data?.groups ?? []).some(
        (group) =>
          group.runs.length === 0 ||
          group.runs.some((run) => run.finishedAt === null && !run.failed),
      ) || Date.now() < pollUntil
        ? 10_000
        : false,
  });
  const armPolling = () => setPollUntil(Date.now() + 90_000);
  /*
   * 阶段汇总不自己续查(issue #441),跟着这份详情走:续查到的轮次签名变了(新轮次出现、
   * 某一轮结束或失败)才让汇总失效重取一次。头一次拿到数据、或换到另一个阶段时只记下
   * 签名——那一刻的汇总路由已经预取过了。
   */
  const queryClient = useQueryClient();
  const runsSignature =
    detail.data === undefined ? null : stageRunsSignature(detail.data.groups);
  const seenSignature = useRef<{ stageId: string; signature: string } | null>(null);
  useEffect(() => {
    if (runsSignature === null) return;
    const seen = seenSignature.current;
    seenSignature.current = { stageId, signature: runsSignature };
    if (seen !== null && seen.stageId === stageId && seen.signature !== runsSignature) {
      void queryClient.invalidateQueries({ queryKey: ["stage-summary"] });
    }
  }, [stageId, runsSignature, queryClient]);
  /*
   * 侧滑开的是哪一条与来时的列表过滤都记在地址里:刷新仍停在同一条,链接发给同事打开
   * 的也是它。旧地址上的 `run=` 不再有读者,带着它进来就是一张普通的阶段页。
   */
  const location = useRouterState({
    select: (state) => {
      const search = state.location.search as Record<string, unknown>;
      const finding = positiveId(search.finding);
      const trace = positiveId(search.trace);
      const drawer: OpenedDrawer =
        finding !== null
          ? { kind: "finding", id: finding }
          : trace !== null
            ? { kind: "trace", id: trace }
            : null;
      return {
        drawer,
        filters: listFilters(search),
        tab: tabOf(search, trace),
        // Forge 评论尾行链进来的那个组(issue #308、#309):列表展开它并滚到它。
        rootCause: positiveId(search.rootCause),
        stageFilters: parseStageFilters(search),
      };
    },
    // 一次导航里路由状态要变好几回,而这里每次都返回新对象:不按内容比的话,换一条 Finding
    // 会让整页重渲染五遍。
    structuralSharing: true,
  });
  // 列表此刻的 Finding 顺序,由 `StageSummaryView` 报上来;侧滑的上一条 / 下一条按它走。
  const [findingOrder, setFindingOrder] = useState<number[]>([]);
  // 侧滑那条在列表里排第几。处置之后它可能被筛选滤掉(停在「待处置」时最常见):记住它原来
  // 的位置,「下一条」与关掉侧滑之后的焦点都落在滑进这个位置的那一条上。
  const drawerIndex = useRef(0);
  const visibleOrder = useRef(findingOrder);
  visibleOrder.current = findingOrder;
  const openFinding = (id: number): void => {
    void navigate({
      to: "/stages/$stageId",
      params: { stageId },
      search: (prev: Record<string, unknown>) => ({ ...prev, finding: id, trace: undefined }),
      replace: true,
    });
  };
  // 开关侧滑都走 replace:它是这一页里的一次下钻,不该往浏览器历史里塞一条。
  const closeDrawer = (): void => {
    void navigate({
      to: "/stages/$stageId",
      params: { stageId },
      search: (prev: Record<string, unknown>) => ({
        ...prev,
        finding: undefined,
        trace: undefined,
        // 裸 `?trace=` 深链接进来时 tab 只由 trace 兜底判出;清掉 trace 之前把它写实,
        // 否则关掉侧滑背景就翻回 Finding 页。
        tab: prev.tab ?? (positiveId(prev.trace) === null ? undefined : "timeline"),
      }),
      replace: true,
    });
  };
  /*
   * 切 tab 也走 replace:它与筛选、侧滑同一个口径,连点两下不该把返回键堵住。缺省的
   * Finding 页不写进地址;地址上带着 `trace=` 时缺省判的是时间线,这时才显式写上。
   */
  const selectTab = (next: StageTab): void => {
    void navigate({
      to: "/stages/$stageId",
      params: { stageId },
      search: (prev: Record<string, unknown>) => ({
        ...prev,
        tab: next === "findings" && positiveId(prev.trace) === null ? undefined : next,
      }),
      replace: true,
    });
  };
  // 筛选同样走 replace,而且一次导航里连 tab 一起换:它只在 Finding 页看得见(issue #236)。
  const changeFilters = (next: StageFilters): void => {
    void navigate({
      to: "/stages/$stageId",
      params: { stageId },
      search: (prev: Record<string, unknown>) => ({
        ...prev,
        ...stageFilterSearch(next),
        tab: positiveId(prev.trace) === null ? undefined : "findings",
      }),
      replace: true,
    });
  };
  // 关掉侧滑之后按查询参数找回同一条入口。路由更新会重建 Link,不能只保存旧 DOM 节点。
  const lastDrawer = useRef(location.drawer);
  if (location.drawer !== null) lastDrawer.current = location.drawer;
  const drawerFocusFallback = useCallback((): HTMLElement | null => {
    const drawer = lastDrawer.current;
    if (drawer !== null) {
      const parameter = drawer.kind === "finding" ? "finding" : "trace";
      const links = [...document.querySelectorAll<HTMLAnchorElement>("a[href]")].filter(
        (candidate) => new URL(candidate.href).searchParams.get(parameter) === String(drawer.id),
      );
      /*
       * 看得见的优先:导航那种靠断点显隐的重复入口 `focus()` 不动(见 `visibleNavCurrentItem`)。
       * 一条看得见的都没有时仍取第一条——卡片画出来了却滚出了视口时 `content-visibility`
       * 跳过它的布局,那一档它没有 client rect,而焦点落到它身上正是对的:`focus()` 会让浏览器
       * 把这一段重新画出来,总好过把焦点丢到导航项上。
       */
      const target = links.find((link) => link.getClientRects().length > 0) ?? links[0];
      if (target !== undefined) return target;
      /*
       * 一条入口链接都没有,而这条 Finding 是某个折起的同根因组的成员(issue #438):焦点
       * 还给那张组卡的展开按钮——它在 DOM 里、可聚焦,也正是通往这条成员的那一步。组折起时
       * Radix 的 `Collapsible` 把成员整片卸载,分享链接直接带 `?finding=` 进来、或者在侧滑里
       * 按 `J` / `K` 走到组里的成员,关掉侧滑时上面那圈查找因此一条都找不到。不展开组、也不
       * 滚列表:关一个侧滑不该顺手改列表的形状。组开着时成员自己的入口找得到,轮不到这里。
       */
      if (drawer.kind === "finding") {
        const trigger = rootCauseTriggerFor(drawer.id);
        if (trigger !== null) return trigger;
        // 在侧滑里处置完,这一条已经不在当前筛选的列表里了:给顶上它位置的那一张。
        const neighbour = findingFocusTarget(visibleOrder.current, drawerIndex.current);
        if (neighbour !== null) return neighbour;
      }
    }
    return visibleNavCurrentItem();
  }, []);
  const returnFocus = useDialogReturnFocus(drawerFocusFallback);

  const body = detail.data;
  return (
    <PageBody className="gap-3">
      <div>
        <Link
          to="/"
          search={location.filters}
          className="touch-link inline-flex items-center gap-1 text-base text-text-secondary outline-none hover:text-text focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <ArrowLeftIcon aria-hidden />
          评审记录
        </Link>
      </div>

      {detail.isError ? (
        <LoadError
          error={detail.error as Error}
          retrying={detail.isFetching}
          onRetry={() => void detail.refetch()}
        />
      ) : null}
      {detail.isPending ? (
        <div className="flex flex-col gap-3" role="status" aria-label="正在加载审查阶段" aria-busy="true">
          <Skeleton aria-hidden className="h-7 w-80 max-w-full" />
          <Skeleton aria-hidden className="h-4 w-56" />
          <Skeleton aria-hidden className="mt-5 h-4 w-full" />
          <Skeleton aria-hidden className="h-4 w-5/6" />
          <Skeleton aria-hidden className="h-4 w-2/3" />
        </div>
      ) : null}

      {body === undefined ? null : (
        <>
          <PageHeader
            visibleTitle
            title={stageLabel(body.stage)}
            // 来源、状态与警示跟仓库排在同一行(issue #428):它们都是「这是什么阶段」的答案,
            // 窄屏上也就排在动作格子之前,不被四颗按钮隔到下面去。
            description={
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
                <span>{body.stage.owner}/{body.stage.repo}</span>
                {/* 分隔点跟着后面那一项折行,行尾不剩孤立的点。 */}
                {[stageRef(body.stage), body.stage.creator].map((part) =>
                  part === null ? null : (
                    <span key={part} className="tabular-nums">
                      <span aria-hidden className="mr-2 text-text-faint">·</span>
                      {part}
                    </span>
                  ),
                )}
                <StageStatusBadge stage={body.stage} />
                {body.stage.latestRunAlert === null ? null : (
                  <StageAlertBadge alert={body.stage.latestRunAlert} />
                )}
              </span>
            }
            actions={
              <StageActions
                stage={body.stage}
                {...(body.rangeReview === undefined ? {} : { rangeReview: body.rangeReview })}
                minReportSeverity={body.minReportSeverity}
                canComplete={canComplete}
                canAdvance={canAdvance}
                canRerun={canRerun}
                canDisposeBatch={canDisposeBatch}
                republishing={isRepublishing(body.groups)}
                onFeedback={setFeedback}
                onTriggered={armPolling}
              />
            }
          />
          <RepublishNotice
            stageId={stageId}
            scope={scopeOf(body.stage)}
            groups={body.groups}
            canRerun={canRerun}
            onFeedback={setFeedback}
          />
          {feedback === null ? null : (
            <Callout.Root
              ref={feedbackCallout}
              tabIndex={-1}
              className="outline-none"
              role={feedback.isError ? "alert" : "status"}
              color={feedback.isError ? "red" : "green"}
              size="1"
            >
              <Callout.Icon>
                {feedback.isError ? <CrossCircledIcon aria-hidden /> : <CheckCircledIcon aria-hidden />}
              </Callout.Icon>
              <Callout.Text>{feedback.text}</Callout.Text>
            </Callout.Root>
          )}

          {/* 两个侧滑入口都是这一块里的链接:焦点来源在冒泡到这里时记下来。 */}
          <div>
            <StageSummaryView
              // 换一个阶段时整块重来(issue #434 的评审复核):这一页的路由没变,不按阶段
              // 重挂的话筛选条件、已渲染的段数与记着的落点会被带到另一个阶段上。
              key={stageId}
              scope={scopeOf(body.stage)}
              canDispose={canDispose}
              canDisposeBatch={canDisposeBatch}
              canAssign={canAssign}
              focusRootCause={location.rootCause}
              focusFinding={location.drawer?.kind === "finding" ? location.drawer.id : null}
              tab={location.tab}
              onTabChange={selectTab}
              filters={location.stageFilters}
              onFiltersChange={changeFilters}
              onFeedback={setFeedback}
              onDrawerTrigger={returnFocus.captureTrigger}
              onVisibleOrder={setFindingOrder}
              timeline={(entries, onShowFixed) => (
                <StageTimeline
                  stageId={stageId}
                  groups={body.groups}
                  entries={entries}
                  stage={body.stage}
                  openTrace={location.drawer?.kind === "trace" ? location.drawer.id : null}
                  onDrawerTrigger={returnFocus.captureTrigger}
                  onShowFixed={onShowFixed}
                />
              )}
            />
          </div>

          {location.drawer === null ? null : location.drawer.kind === "finding" ? (
            <FindingDrawer
              // 不按 Finding id 重挂:上一条 / 下一条换的只是侧滑里的内容,重挂会让整个浮层
              // 重放一次进场。
              key="finding"
              scope={scopeOf(body.stage)}
              findingId={location.drawer.id}
              order={findingOrder}
              lastIndex={drawerIndex}
              onNavigate={openFinding}
              canDispose={canDispose}
              canAssign={canAssign}
              onClose={closeDrawer}
              onCloseAutoFocus={returnFocus.onCloseAutoFocus}
            />
          ) : (
            <RoundDrawer
              key={location.drawer.id}
              runId={location.drawer.id}
              entry={body.groups
                .flatMap((group) => group.runs)
                .find((run) => run.runId === location.drawer?.id)}
              onClose={closeDrawer}
              onCloseAutoFocus={returnFocus.onCloseAutoFocus}
            />
          )}
        </>
      )}
    </PageBody>
  );
}

/**
 * 一个阶段的动作(issue #176):增量评审、审查完成与重跑,都在它自己的详情页做。
 *
 * 推进与审查完成只有范围审查阶段有,组件是 `range-review-actions.tsx`。重跑两种来源都
 * 有:pull request 阶段在最新 head 上再跑一轮,范围审查阶段在当前比较项上再跑一轮。
 * 审查完成之后的范围审查三个动作都留在页面上但不可用——服务端也一律拒绝,终态不再动。
 */
function StageActions({
  stage,
  rangeReview,
  minReportSeverity,
  canComplete,
  canAdvance,
  canRerun,
  canDisposeBatch,
  republishing,
  onFeedback,
  onTriggered,
}: {
  stage: StageItem;
  rangeReview?: RangeReview;
  /** 这个阶段所属仓库的生效最低报告等级:P2 即全报,批量处置这时无从谈起。 */
  minReportSeverity: MinReportSeverity;
  canComplete: boolean;
  canAdvance: boolean;
  canRerun: boolean;
  canDisposeBatch: boolean;
  /** 正在发布评论:服务端此时拒绝开新一轮,重跑与增量评审先禁用。 */
  republishing: boolean;
  onFeedback: (feedback: { text: string; isError: boolean } | null) => void;
  /** 重跑或推进已被服务端接下:新一轮还要过一会才出现,外层据此续查。 */
  onTriggered: () => void;
}) {
  /*
   * 已经审查完成的范围审查没有可动的容器 PR:比较项不再推进,也不再开新一轮。发起失败
   * 那一档同理。记录还没到手时先按不可用,免得点下去撞一个 409。
   */
  const frozen = stage.source === "range-review" && rangeReview?.state !== "in-progress";
  const stageName = stageLabel(stage);
  // 与页头那三个计数读同一份汇总;还没到手时用这份详情自带的那个数,不当成 0。
  const pending = useStageSummary(scopeOf(stage)).data?.counts.pending ?? stage.counts.pending;

  return (
    // 窄屏上范围审查的动作两个一行、等宽(每日增量占整行);pull request 只有一两颗,按字宽排:按各自文字宽度折行时是三排参差的按钮。
    // 用会撑满的 flex 而不是两列 grid:落单的那一颗(只有重跑、或排在每日增量前面)撑满
    // 整行,不留半行空格。`sm` 起这层是 `contents`,按钮照旧是页头那条 flex 的直接子项。
    <div
      // 只有一两颗键的 pull request 阶段:手机上跟在标题右边,不另占一行。
      {...(rangeReview === undefined ? { "data-inline-actions": "" } : {})}
      className={`contents max-sm:flex max-sm:w-full max-sm:flex-wrap max-sm:gap-2 ${
        rangeReview === undefined ? "" : "max-sm:[&>button]:grow max-sm:[&>button]:basis-[calc(50%-0.25rem)]"
      }`}
    >
      {/* 一条低等级项都没有时不摆一颗点不动的按钮:它只在阈值抬高后留下旧条目时才有事做。 */}
      {canDisposeBatch && minReportSeverity !== "P2" ? (
        <DisposeBelowThresholdAction
          stage={stage}
          minReportSeverity={minReportSeverity}
          onFeedback={onFeedback}
        />
      ) : null}
      {canRerun ? (
        <RerunAction
          stage={stage}
          disabled={frozen || republishing}
          onFeedback={onFeedback}
          onTriggered={onTriggered}
        />
      ) : null}
      {rangeReview === undefined ? null : (
        <>
          {/* 每日增量跟着阶段走(issue #313):结束的阶段没有明天,开关整个不显示。 */}
          {canAdvance && !frozen ? <DailyIncrementAction rangeReview={rangeReview} stageName={stageName} /> : null}
          {canComplete ? (
            <CompleteAction
              rangeReview={rangeReview}
              stageName={stageName}
              pending={pending}
              disabled={frozen}
            />
          ) : null}
          {canAdvance ? (
            <AdvanceAction
              rangeReview={rangeReview}
              stageName={stageName}
              disabled={frozen || republishing}
              onAdvanced={onTriggered}
            />
          ) : null}
        </>
      )}
    </div>
  );
}

/** 三档由高到低,与服务端 `SEVERITY_ORDER` 同序:排在阈值后面的即低于阈值。 */
const SEVERITY_ORDER: readonly MinReportSeverity[] = ["P0", "P1", "P2"];

/**
 * 这个阶段里低于生效最低报告等级的未处置项(issue #274)。判据与服务端逐字一致:未处置、
 * 有行级评论承载(只在 review 正文里的历史行处置不了)、严重度排在阈值之后。
 */
function belowThreshold(
  findings: readonly StageFinding[],
  threshold: MinReportSeverity,
): StageFinding[] {
  return findings.filter(
    (finding) =>
      (finding.disposition === "unknown" || finding.disposition === "unresolved") &&
      finding.commentId !== null &&
      SEVERITY_ORDER.indexOf(finding.severity) > SEVERITY_ORDER.indexOf(threshold),
  );
}

/**
 * 一键无需处理低于最低报告等级的未处置项(issue #274)。阈值抬高之后,阶段里还留着一批
 * 当初按旧阈值报出来的低等级条目,它们不该逐条点过去。
 *
 * 只在仓库的生效阈值不是 P2 时出现:P2 就是最低那一档,没有低于它的条目可谈。条数按这
 * 一页此刻的 Finding 集合算——与正文读的是同一份阶段汇总查询,弹窗里的数与列表里看到的
 * 是同一批行。走 AlertDialog:一次点下去把几十条 Finding 标成无需处理。
 */
function DisposeBelowThresholdAction({
  stage,
  minReportSeverity,
  onFeedback,
}: {
  stage: StageItem;
  minReportSeverity: MinReportSeverity;
  onFeedback: (feedback: { text: string; isError: boolean } | null) => void;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const summary = useStageSummary(scopeOf(stage));
  const targets = belowThreshold(summary.data?.findings ?? [], minReportSeverity);

  const dispose = useMutation({
    mutationFn: async (text: string | undefined) =>
      send<{ disposed: number[]; failed: number[] }>(
        `/stages/${encodeURIComponent(stage.stageId)}/findings/dispose-below-threshold`,
        "POST",
        text === undefined ? {} : { note: text },
      ),
    onSuccess: (result) => {
      const failure = partialFailure(result);
      if (failure === null) {
        setOpen(false);
        // 备注只属于刚发出去的这一批,留在框里下次会被顺手带上。
        setNote("");
        onFeedback({ text: `已标记无需处理 ${result.disposed.length} 条。`, isError: false });
      } else if (!open) {
        onFeedback({ text: failure, isError: true });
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

  // 标记进行中那几秒条数会先归零,按钮不能跟着消失,否则弹窗的触发器没了。
  if (targets.length === 0 && !open) return null;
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
          variant="outline"
          color="gray"
          highContrast
          size={{ initial: "3", sm: "2" }}
          disabled={targets.length === 0 || dispose.isPending}
          aria-label={`无需处理 ${targets.length} 条低等级项`}
        >
          {/* 按钮只说动作与条数;「低于最低报告等级」这层规则留给弹窗标题与说明讲。 */}
          <span>
            {`无需处理 ${targets.length} 条`}
            {/* `md` 以下只说条数:手机上半行装不下整句,会折成两行顶满键高;640px 上五颗键会被它
                挤出第二排。 */}
            <span className="max-md:hidden">低等级项</span>
          </span>
        </Button>
      }
      title={`把这个阶段里 ${targets.length} 条低于最低报告等级的未处置项一次标记为无需处理？`}
      titleSize="4"
      titleMb="2"
      maxWidth="480px"
      description={`这个仓库的最低报告等级是 ${minReportSeverity}，低于它的未处置 Finding 将逐条标记为无需处理（人工已处置），Forge 上对应的评论同步 resolve。已处置的与不低于该等级的都不动。`}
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
      <Text as="label" htmlFor="stage-dispose-batch-note" className="sr-only">
        无需处理的原因
      </Text>
      <TextArea
        id="stage-dispose-batch-note"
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
 * 重跑(issue #176)加本轮指令(issue #225)与模式(issue #242)。
 *
 * 走弹窗而不是在动作行里常驻一个输入框:指令是选填的,大多数重跑不带它,常驻一个空框
 * 会把「这一栏要填什么」的问题摆在每个人面前。与增量评审同一形状——同一行上的两个
 * 动作,一个点开弹窗一个直接跑,人得先记住哪个是哪个。
 *
 * 「完整审查」默认不勾:重跑要的多半是把修完的历史清掉,再审一遍整段范围会又多出几十
 * 条待处置。两种来源(pull request 阶段与范围审查阶段)同一个弹窗、同一套默认。
 */
function RerunAction({
  stage,
  disabled,
  onFeedback,
  onTriggered,
}: {
  stage: StageItem;
  disabled: boolean;
  onFeedback: (feedback: { text: string; isError: boolean } | null) => void;
  onTriggered: () => void;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [directive, setDirective] = useState("");
  const [fullReview, setFullReview] = useState(false);
  const rerun = useMutation({
    mutationFn: ({ text, mode }: { text: string | undefined; mode: RerunMode }) =>
      stage.source === "range-review"
        ? rerunRangeReviewRequest(stage.rangeReviewId!, text, mode)
        : rerunRequest({
            owner: stage.owner,
            repo: stage.repo,
            pullNumber: stage.pullNumber!,
            ...(text === undefined ? {} : { directive: text }),
            mode,
          }),
    onSuccess: (text) => {
      setOpen(false);
      // 指令只属于刚发出去的那一轮,留在框里下次会被顺手带上。
      setDirective("");
      // 模式同律:下一次重跑仍从「只复核」起步。
      setFullReview(false);
      onFeedback({ text, isError: false });
      onTriggered();
      void queryClient.invalidateQueries({ queryKey: ["stage-detail"] });
      // 汇总的时间线与计数同样要跟上新开的这一轮:它只在自己看得见未完成轮次时才轮询,
      // 而带保鲜时间之后窗口聚焦也不再替它重取(issue #439)。
      void queryClient.invalidateQueries({ queryKey: ["stage-summary"] });
    },
    // 失败写在弹窗里;请求还在路上时人已经关掉弹窗的那一档,才写到页头那条提示上。
    onError: (error: Error) => {
      if (!open) onFeedback({ text: error.message, isError: true });
    },
  });

  return (
    <ThemedDialog.Root
      open={open}
      onOpenChange={(next) => {
        if (next && !rerun.isPending) rerun.reset();
        setOpen(next);
      }}
    >
      <ThemedDialog.Trigger>
        {/* 窄屏排第一格:「无需处理 N 条低等级项」要等汇总到了才出现,它插在前面会把这一颗推走。 */}
        <Button variant="outline" color="gray" highContrast size={{ initial: "3", sm: "2" }} disabled={disabled} className="max-sm:-order-1">
          重跑
        </Button>
      </ThemedDialog.Trigger>
      <ThemedDialog.Content maxWidth="520px" size={{ initial: "2", sm: "3" }}>
        <ThemedDialog.Title size="4" mb="1">
          再跑一轮
          <span className="ml-2 break-words text-md font-normal text-text-secondary">
            {stageLabel(stage)}
          </span>
        </ThemedDialog.Title>
        <ThemedDialog.Description size="2" color="gray" mb="3">
          本轮指令只作用于这一轮，下一轮不带。要长期生效的要求请录进知识集。
        </ThemedDialog.Description>
        <form
          aria-busy={rerun.isPending}
          onSubmit={(event) => {
            event.preventDefault();
            onFeedback(null);
            const trimmed = directive.trim();
            rerun.mutate({
              text: trimmed === "" ? undefined : trimmed,
              mode: fullReview ? "full" : "verdict-only",
            });
          }}
        >
          <Text as="label" htmlFor="stage-rerun-directive" className="sr-only">
            本轮指令
          </Text>
          <TextArea
            id="stage-rerun-directive"
            size="2"
            rows={3}
            maxLength={500}
            placeholder={RUN_DIRECTIVE_PLACEHOLDER}
            value={directive}
            onChange={(event) => setDirective(event.target.value)}
          />
          <Text as="p" size="1" color="gray" className="mt-1">
            {RUN_DIRECTIVE_HINT}
          </Text>
          {/* 默认不勾:清历史是重跑的常态,整段范围再审一遍不是(issue #242)。 */}
          <Text
            as="label"
            size="2"
            className="mt-3 flex cursor-pointer items-center gap-2"
          >
            <Checkbox
              checked={fullReview}
              onCheckedChange={(checked) => setFullReview(checked === true)}
            />
            完整审查
            <Text size="1" color="gray">
              {FULL_REVIEW_HINT}
            </Text>
          </Text>
          {rerun.error === null ? null : (
            <div className="mt-3">
              <FeedbackCallout feedback={{ text: rerun.error.message, error: true }} />
            </div>
          )}
          <div className="mt-4 grid grid-cols-2 gap-2 sm:flex sm:justify-end">
            <ThemedDialog.Close>
              <Button
                type="button"
                variant="soft"
                color="gray"
                size={{ initial: "3", sm: "2" }}
                className="w-full sm:w-auto"
              >
                取消
              </Button>
            </ThemedDialog.Close>
            <Button
              type="submit"
              variant="solid"
              size={{ initial: "3", sm: "2" }}
              className="w-full sm:w-auto"
              disabled={rerun.isPending}
            >
              {rerun.isPending ? "触发中…" : "重跑"}
            </Button>
          </div>
        </form>
      </ThemedDialog.Content>
    </ThemedDialog.Root>
  );
}

/**
 * 阶段的时间线:全部轮次按时间排列,一次代码推进一组——pull request 是一个 head
 * commit,范围审查是一个比较项。左侧一根竖线把各组串成一条时间轴:一组是轴上的一个
 * 节点(最新那组实心蓝点,它就是当前比较项 / 当前 head),节点下一张卡,组内每一轮是卡里
 * 的一行——行首状态图标,然后是轮次序号与开跑时刻,再是这一轮做了什么,行尾是审查轨迹
 * 入口。轮次序号按阶段汇总的时间线数,与 Finding 页的「第 N 轮」是同一个数。点一行在
 * 侧滑里看它的审查轨迹(issue #189)。
 */
function StageTimeline({
  stageId,
  stage,
  groups,
  entries,
  openTrace,
  onDrawerTrigger,
  onShowFixed,
}: {
  stageId: string;
  stage: StageItem;
  groups: StageRunGroup[];
  /** 阶段汇总的时间线(升序),只用来给轮次编号:与 Finding 页写的「第 N 轮」同源。 */
  entries: StageTimelineEntry[];
  /** 侧滑此刻开着哪一轮的轨迹,没有即 null。 */
  openTrace: number | null;
  onDrawerTrigger: MouseEventHandler<HTMLAnchorElement>;
  onShowFixed: MouseEventHandler<HTMLAnchorElement>;
}) {
  if (groups.length === 0) {
    return <EmptyState title="该审查阶段尚无 Review Run" className="py-2" />;
  }
  const roundOf = roundNumbers(entries);
  // 范围审查最早那个比较项是发起时选定的,之后的每一个都是一次增量评审;组是新的在前。
  const initialSha = groups.filter((group) => group.recordedBy !== null).at(-1)?.sha;
  const renderGroup = (group: StageRunGroup) => (
    <TimelineGroup
      key={group.sha}
      stageId={stageId}
      stage={stage}
      group={group}
      initial={group.sha === initialSha}
      newest={group === groups[0]}
      oldest={group === groups.at(-1)}
      roundOf={roundOf}
      onDrawerTrigger={onDrawerTrigger}
      onShowFixed={onShowFixed}
    />
  );
  return (
    <ol className="flex flex-col">
      {timelineSegments(groups).map((segment) =>
        segment.kind === "group" ? (
          renderGroup(segment.group)
        ) : (
          <QuietRounds
            key={`quiet-${segment.key}`}
            count={segment.runIds.length}
            range={roundRange(segment.runIds, roundOf)}
            holdsOpenTrace={openTrace !== null && segment.runIds.includes(openTrace)}
          >
            {segment.groups.map(renderGroup)}
          </QuietRounds>
        ),
      )}
    </ol>
  );
}

/**
 * 时间轴上一个节点的容器与圆点。竖线画在每个节点自己身上、从圆点下沿到本节底边,节与节之间靠
 * padding 接起来;最早那一节不画,时间轴在那里收住。
 */
const TIMELINE_NODE =
  "relative pb-5 pl-7 before:absolute before:top-5 before:bottom-0 before:left-[7.5px] before:w-px before:bg-chrome-line";
const TIMELINE_DOT = "absolute top-0.5 left-0 size-4 rounded-full";
const TIMELINE_DOT_HOLLOW = "border-2 border-neutral-dot bg-surface";

/**
 * 相邻几次推进都没有变化时并成的一行(`lib/stage-rounds.ts`)。每天定时复核一次的阶段多半是
 * 这种轮次,逐个摊开会把有变化的那几轮隔得很远。展开后原来的组照原样排在它下面。
 */
function QuietRounds({
  count,
  range,
  holdsOpenTrace,
  children,
}: {
  count: number;
  range: { from: number; to: number } | null;
  /** 侧滑此刻开着的轨迹在这一段里:要展开着,关掉侧滑才有行可还焦点。 */
  holdsOpenTrace: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(holdsOpenTrace);
  useEffect(() => {
    if (holdsOpenTrace) setOpen(true);
  }, [holdsOpenTrace]);
  return (
    <Collapsible.Root asChild open={open} onOpenChange={setOpen}>
      <li>
        <div className={`${TIMELINE_NODE} flow-root`}>
          <span aria-hidden className={`${TIMELINE_DOT} ${TIMELINE_DOT_HOLLOW}`} />
          {/* 上移一截,文字与圆点对齐:这一行自己带上下内边距。外层 `flow-root` 挡住外边距合并。 */}
          <Collapsible.Trigger
            type="button"
            className="group/quiet -mt-2 flex w-full cursor-pointer items-center gap-1.5 rounded-lg px-4 py-2 text-left text-base text-text-secondary outline-none hover:bg-sunken focus-visible:ring-2 focus-visible:ring-ring/40 pointer-coarse:-mt-3 pointer-coarse:min-h-11"
          >
            <ChevronDownIcon
              aria-hidden
              className="size-4 shrink-0 transition-transform group-data-[state=open]/quiet:rotate-180"
            />
            <span>
              <span className="font-mono tabular-nums">{count}</span> 轮无变化
            </span>
            {range === null ? null : (
              <span className="ml-auto">
                第 <span className="font-mono tabular-nums">{range.from}–{range.to}</span> 轮
              </span>
            )}
          </Collapsible.Trigger>
        </div>
        <Collapsible.Content className="collapsible-motion">
          <ol className="flex flex-col">{children}</ol>
        </Collapsible.Content>
      </li>
    </Collapsible.Root>
  );
}

/** 一次代码推进与它的那几轮。 */
function TimelineGroup({
  stageId,
  stage,
  group,
  initial,
  newest,
  oldest,
  roundOf,
  onDrawerTrigger,
  onShowFixed,
}: {
  stageId: string;
  stage: StageItem;
  group: StageRunGroup;
  /** 发起时选定的那个比较项。 */
  initial: boolean;
  newest: boolean;
  oldest: boolean;
  roundOf: ReadonlyMap<number, number>;
  onDrawerTrigger: MouseEventHandler<HTMLAnchorElement>;
  onShowFixed: MouseEventHandler<HTMLAnchorElement>;
}) {
  return (
    <li className={oldest ? "relative pl-7" : TIMELINE_NODE}>
      <span
        aria-hidden
        className={`${TIMELINE_DOT} ${newest ? "bg-primary" : TIMELINE_DOT_HOLLOW}`}
      />
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-base text-text-secondary">
        <CommitChip sha={group.sha} />
        {group.recordedBy === null ? null : group.recordedBy === "" ? (
          // 记录人为空即这一次是定时检查推的(issue #314),没有人点它。
          <span>定时检查</span>
        ) : (
          <>
            <span className="break-all font-medium text-text">{group.recordedBy}</span>
            <span>{initial ? "发起" : "增量评审"}</span>
          </>
        )}
        {group.recordedAt === null ? null : (
          <>
            <span aria-hidden>·</span>
            <span className="text-text-muted tabular-nums">{localMinute(group.recordedAt)}</span>
          </>
        )}
      </div>
      <div className="mt-2 overflow-hidden rounded-lg border border-card-line bg-surface">
        {group.runs.length === 0 ? (
          <p className="px-4 py-3 text-base text-text-secondary">
            {stage.source === "range-review" ? "该比较项尚未运行审查" : "该 commit 尚未运行审查"}
          </p>
        ) : (
          group.runs.map((entry) => {
            const duration = runDuration(entry);
            const round = roundOf.get(entry.runId);
            return (
              /*
               * 整行点开都是轨迹,而「已修复 N」是另一条链接,链接里不能再套链接:轨迹链接只包
               * 标题,靠 `::after` 铺满整行,焦点环也画在那一层上。
               */
              <div
                key={entry.runId}
                className="relative grid grid-cols-[16px_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 border-t border-line px-4 py-2.5 transition-colors first:border-t-0 hover:bg-sunken sm:grid-cols-[16px_14rem_minmax(0,1fr)_auto]"
              >
                <RoundIcon entry={entry} />
                <span className="flex min-w-0 flex-col gap-0.5">
                  {/* 轨迹侧滑属于时间线页:链接发出去,对方关掉侧滑落回同一条时间线。 */}
                  <Link
                    to="/stages/$stageId"
                    params={{ stageId }}
                    search={(prev: Record<string, unknown>) => ({
                      ...prev,
                      trace: entry.runId,
                      finding: undefined,
                      tab: "timeline",
                    })}
                    replace
                    onClick={onDrawerTrigger}
                    aria-label={`第 ${round ?? "?"} 轮的审查轨迹`}
                    className="text-lg font-semibold outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-primary focus-visible:after:ring-inset"
                  >
                    第 <span className="font-mono tabular-nums">{round ?? "?"}</span> 轮
                    <span className="ml-1.5 font-mono text-sm font-normal tabular-nums text-text-secondary">
                      Run #{entry.runId}
                    </span>
                  </Link>
                  <span className="text-base text-text-muted tabular-nums">
                    {localMinute(entry.startedAt)}
                    {duration === null ? null : ` · 耗时 ${duration}`}
                  </span>
                </span>
                {/* 窄屏五个数落到第二行,宽屏与序号同一行:同一个节点,只换格子。 */}
                <div className="col-start-2 row-start-2 min-w-0 sm:col-start-3 sm:row-start-1">
                  <StageRound
                    entry={entry}
                    {...(round === undefined
                      ? {}
                      : { fixedLink: { stageId, round, onClick: onShowFixed } })}
                  />
                </div>
                <span
                  aria-hidden
                  className="col-start-3 row-start-1 inline-flex items-center gap-1 text-md font-medium text-primary sm:col-start-4"
                >
                  <ReaderIcon />
                  <span className="max-sm:hidden">审查轨迹</span>
                </span>
              </div>
            );
          })
        )}
      </div>
    </li>
  );
}

/**
 * 时间线行首的状态图标,与评审记录页 `runStatus` 的三档同一套词:运行中走主色,Reviewer
 * 失败与收尾失败走红,收尾正常是一枚中性勾——它说的是「这一轮结束了」,不是「这一轮
 * 没问题」,报出 90 条的一轮也是它。运行中与失败的文字在 `StageRound` 里,结束那一档
 * 没有可见文字,给读屏软件补一句。
 */
function RoundIcon({ entry }: { entry: StageTimelineEntry }) {
  if (entry.finishedAt === null && !entry.failed) {
    return <StopwatchIcon aria-hidden className="size-4 text-primary" />;
  }
  if (entry.failed || entry.failure !== null) {
    return <CrossCircledIcon aria-hidden className="size-4 text-danger" />;
  }
  return (
    <span className="inline-flex">
      <CheckCircledIcon aria-hidden className="size-4 text-text-muted" />
      <span className="sr-only">已结束</span>
    </span>
  );
}

const TABBABLE =
  "a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex='-1'])";

/**
 * 焦点在正文区本身时按 Tab 去哪:从眼前往下的第一个控件,下面没有了回到头部。浏览器自己会去
 * 正文区里的第一个,同文件有好几条 Finding 时它可能在几万行之上,一按就从当前这条跳走。
 */
function tabFromBody(event: React.KeyboardEvent<HTMLDivElement>): void {
  const body = event.currentTarget;
  if (event.key !== "Tab" || event.shiftKey || event.target !== body) return;
  const visibleTop = body.getBoundingClientRect().top;
  const next =
    [...body.querySelectorAll<HTMLElement>(TABBABLE)].find(
      (element) =>
        element.getClientRects().length > 0 && element.getBoundingClientRect().top >= visibleTop,
    ) ?? body.closest("[role=dialog]")?.querySelector<HTMLElement>(TABBABLE);
  if (next == null) return;
  event.preventDefault();
  next.focus();
}

/**
 * 阶段页唯一的下钻表面(issue #189):桌面从右侧滑入、固定宽度、内部独立滚动,窄视口
 * 从底部升起并保留阶段上下文。Esc、遮罩与关闭按钮三种关法都由 Radix 的对话框原语给,焦点回到触发它的
 * 那一行。用原语而不是 Themes 的 Dialog:后者是居中模态,改成侧边抽屉得深度覆写它的
 * 内部 DOM。
 */
function StageDrawer({
  title,
  headline,
  actions,
  pending = false,
  onClose,
  onCloseAutoFocus,
  bodyRef,
  children,
}: {
  title: string;
  /** 标题下面那一行元信息;还没读到内容时不给。 */
  headline?: React.ReactNode;
  /** 头部右侧、关闭键之前的动作(Finding 侧滑的上一条 / 下一条)。 */
  actions?: React.ReactNode;
  /** 内容还没读到。占位与内容各用一个滚动区:头部折几行要读到才知道,内容直接出现在最终位置。 */
  pending?: boolean;
  onClose: () => void;
  onCloseAutoFocus: (event: { preventDefault: () => void }) => void;
  /** 正文滚动区:焦点平时停在它上面,翻页键才滚得动。 */
  bodyRef: React.RefObject<HTMLDivElement | null>;
  children: React.ReactNode;
}) {
  const [portalHost, setPortalHost] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setPortalHost(document.getElementById("panel-portal"));
  }, []);
  if (portalHost === null) return null;

  return (
    <Dialog.Root
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Dialog.Portal container={portalHost}>
        <Dialog.Overlay className="fade-motion fixed inset-0 z-40 bg-scrim" />
        <Dialog.Content
          aria-describedby={undefined}
          // 打开时焦点落在正文滚动区:默认落到第一个可聚焦元素(「下一条 Finding」),每次开
          // 侧滑都会把它的 Tooltip 顶出来、键上挂一圈焦点环;停在浮层本身则翻页键滚不动。
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            bodyRef.current?.focus({ preventScroll: true });
          }}
          // 之后落到浮层本身的(持有焦点的控件被卸载、占位换成内容)同样转过去。点头部的字时等
          // 松手再转:按下那一刻就转走,拖选标题与路径的选区会被清掉。
          onFocus={(event) => {
            const drawer = event.currentTarget;
            if (event.target === drawer && !drawer.matches(":active")) {
              bodyRef.current?.focus({ preventScroll: true });
            }
          }}
          onClick={(event) => {
            if (document.activeElement === event.currentTarget) {
              bodyRef.current?.focus({ preventScroll: true });
            }
          }}
          onCloseAutoFocus={onCloseAutoFocus}
          // 用 clip 不用 hidden:hidden 的盒子仍能被脚本滚动,diff 滚到锚定行那一下会把外壳
          // 一起推上去,窄屏上标题就被裁掉一截。
          className="drawer-motion fixed inset-x-0 bottom-0 z-50 flex h-[92dvh] w-full flex-col overflow-clip rounded-t-3xl bg-surface shadow-modal outline-none md:inset-y-0 md:right-0 md:left-auto md:h-auto md:w-[min(960px,calc(100vw-120px))] md:rounded-none"
        >
          {/* 标题与动作一行,headline 另起一行铺满:文件路径与右侧那排键并排时,390px 上路径
              只剩半宽、折成五行。 */}
          <div className="flex flex-col gap-1 border-b border-overlay-line px-4 py-3 sm:px-5">
            <div className="flex items-center justify-between gap-3">
              <Dialog.Title className="min-w-0 break-all text-2xl font-semibold">
                {title}
              </Dialog.Title>
              <div className="flex shrink-0 items-center gap-2">
                {actions}
                <Dialog.Close asChild>
                  <IconButton
                    variant="ghost"
                    color="gray"
                    size="2"
                    aria-label={`关闭${title}`}
                  >
                    <Cross2Icon />
                  </IconButton>
                </Dialog.Close>
              </div>
            </div>
            {headline}
          </div>
          <div className="relative flex min-h-0 flex-1 flex-col">
            <div
              key={pending ? "pending" : "ready"}
              ref={bodyRef}
              tabIndex={-1}
              role="group"
              aria-label="正文"
              onKeyDown={tabFromBody}
              className="peer min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] outline-none sm:px-5 sm:py-4 md:pb-4"
            >
              {children}
            </div>
            {/* 正文区有键盘焦点时的记号:只亮头部下沿这一道,整圈焦点环会把一整屏代码框起来。 */}
            <span
              aria-hidden
              className="pointer-events-none absolute inset-x-0 top-0 h-0.5 bg-ring opacity-0 peer-focus-visible:opacity-100"
            />
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/**
 * 一条 Finding 的侧滑:它当前位置所属那一轮 Review Range 里、它所在文件的 diff,滚到并
 * 高亮它锚定的那一行,同文件的其它 Finding 挂在各自行下。处置就在卡片里做,与列表是同一
 * 个动作。
 *
 * 画哪一轮由位置说了算(issue #368):行号是在那一轮的 head 上算出来的,拿它去画后来
 * 某一轮的 diff 会静默高亮到别的代码。位置停在更早那一轮时头部标「已过期」。
 */
function FindingDrawer({
  scope,
  findingId,
  order,
  lastIndex,
  onNavigate,
  canDispose,
  canAssign,
  onClose,
  onCloseAutoFocus,
}: {
  scope: StageScope;
  findingId: number;
  /** 列表此刻从上到下的 Finding id。 */
  order: number[];
  /** 这一条在列表里的位置,离开列表之后仍是它原来那一格。 */
  lastIndex: React.RefObject<number>;
  onNavigate: (id: number) => void;
  canDispose: boolean;
  canAssign: boolean;
  onClose: () => void;
  onCloseAutoFocus: (event: { preventDefault: () => void }) => void;
}) {
  // 与阶段页正文同一份查询:处置之后两处一起变,侧滑也不再多发一次请求。
  const summary = useStageSummary(scope);
  const finding = summary.data?.findings.find((entry) => entry.id === findingId);
  // 下面几份都交给 `FilePatch`:引用不变它才不跟着这层重画。
  const findings = summary.data?.findings;
  const file = finding?.file;
  const sameFile = useMemo(
    () => (findings ?? []).filter((entry) => entry.file === file),
    [findings, file],
  );
  const assign = useMemo(
    () => (canAssign ? { authors: lineAuthorNames(findings ?? []) } : undefined),
    [canAssign, findings],
  );
  const source =
    finding === undefined
      ? null
      : findingDiffSource(finding.placedRunId, summary.data?.timeline ?? []);
  // 复制给 AI 的简报按这个阶段的时间线取 head:行号只对那一轮成立。
  const timeline = summary.data?.timeline;
  const briefFor = useMemo(() => {
    const headOf = new Map((timeline ?? []).map((entry) => [entry.runId, entry.headSha]));
    return (entry: StageFinding) => briefContextOf(entry, headOf);
  }, [timeline]);

  const bodyRef = useRef<HTMLDivElement>(null);
  const found = order.indexOf(findingId);
  if (found !== -1) lastIndex.current = found;
  const prevId = order[(found === -1 ? lastIndex.current : found) - 1];
  const nextId = found === -1 ? order[lastIndex.current] : order[found + 1];
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      // 正在打字(处置备注)时 j / k 是字,不是导航。
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, [contenteditable]") != null) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const id = event.key === "j" ? nextId : event.key === "k" ? prevId : undefined;
      if (id === undefined) return;
      event.preventDefault();
      // 焦点可能还在「下一条」那颗键上:换条之后接着按翻页键要滚得动。
      bodyRef.current?.focus({ preventScroll: true });
      onNavigate(id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [prevId, nextId, onNavigate]);

  // 鼠标点的把焦点还给正文区,接着按翻页键才滚得动;键盘按的留在键上,好连着按(`detail` 为 0)。
  const step = (event: React.MouseEvent, id: number | undefined): void => {
    if (id === undefined) return;
    if (event.detail > 0) bodyRef.current?.focus({ preventScroll: true });
    onNavigate(id);
  };

  return (
    <StageDrawer
      title="代码差异"
      bodyRef={bodyRef}
      pending={summary.isPending}
      actions={
        // 读取中也摆着(两颗都禁用):读到才出现的话,标题行会跟着长高变宽。
        order.length === 0 && !summary.isPending ? null : (
          <div className="flex items-center gap-1">
            <span className="px-1 text-sm whitespace-nowrap text-text-secondary tabular-nums">
              {found === -1 ? "—" : <span className="font-mono">{found + 1}</span>} /{" "}
              {summary.isPending ? "—" : <span className="font-mono">{order.length}</span>}
            </span>
            <Tooltip content="上一条 Finding（K）">
              <IconButton
                variant="soft"
                color="gray"
                size="2"
                disabled={prevId === undefined}
                onClick={(event) => step(event, prevId)}
                aria-label="上一条 Finding"
                aria-keyshortcuts="K"
              >
                <ChevronUpIcon />
              </IconButton>
            </Tooltip>
            <Tooltip content="下一条 Finding（J）">
              <IconButton
                variant="soft"
                color="gray"
                size="2"
                disabled={nextId === undefined}
                onClick={(event) => step(event, nextId)}
                aria-label="下一条 Finding"
                aria-keyshortcuts="J"
              >
                <ChevronDownIcon />
              </IconButton>
            </Tooltip>
          </div>
        )
      }
      {...(finding === undefined
        ? summary.isPending
          ? // 路径那一行先占住:宽屏通常一行,窄屏两行起。
            {
              headline: (
                <Skeleton aria-hidden className="h-[1lh] w-96 max-w-full text-base max-sm:h-[2lh]" />
              ),
            }
          : {}
        : {
            headline: (
              <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <FilePath file={finding.file} line={finding.line} className="text-base" />
                {source?.stale == null ? null : (
                  // 行内排而不是 flex:flex 的 gap 会在 sha 与全角逗号之间多塞一个空格。
                  <span className="text-sm text-warning">
                    已过期 · 代码差异基于第 {source.stale.round} 轮 <CommitChip sha={source.stale.headSha} />，
                    {scope.kind === "pull-request" ? "pull request 已推进" : "比较项已推进"}
                  </span>
                )}
              </span>
            ),
          })}
      onClose={onClose}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      {summary.isPending ? (
        <div role="status" aria-live="polite">
          <span className="sr-only">正在加载 Finding</span>
          <Skeleton className="h-40" />
        </div>
      ) : summary.isError ? (
        <Callout.Root role="alert" color="red" size="1">
          <Callout.Icon><CrossCircledIcon aria-hidden /></Callout.Icon>
          <Callout.Text>{(summary.error as Error).message}</Callout.Text>
        </Callout.Root>
      ) : finding === undefined || source === null ? (
        <EmptyState
          title="该 Finding 已不在当前审查阶段的汇总中"
          titleAs="h2"
          description="该 Finding 可能已延续至新位置。请返回列表查看承接记录。"
        />
      ) : (
        <FilePatch
          runId={source.runId}
          path={finding.file}
          findings={sameFile}
          canDispose={canDispose}
          {...(assign === undefined ? {} : { assign })}
          focusFindingId={finding.id}
          briefFor={briefFor}
        />
      )}
    </StageDrawer>
  );
}

/**
 * 一轮的侧滑:这一轮的审查轨迹,运行中的实时刷新。头部是它的结论、commit、触发来源、
 * 开跑时刻与耗时,下面是失败模型的原因与这一轮的 token 用量;末尾留一条去 pull request
 * 看原版的出口。
 */
function RoundDrawer({
  runId,
  entry,
  onClose,
  onCloseAutoFocus,
}: {
  runId: number;
  /** 时间线上的这一轮:头部那几个数与背后那一行同源,不等这一轮自己的请求。 */
  entry: StageTimelineEntry | undefined;
  onClose: () => void;
  onCloseAutoFocus: (event: { preventDefault: () => void }) => void;
}) {
  const bodyRef = useRef<HTMLDivElement>(null);
  // 只为拿 Forge 基址,好把这一轮指回它的 pull request。与壳共用同一份会话缓存。
  const session = useQuery({ queryKey: ["session"], queryFn: loadPanelSession });
  const run = useQuery({
    queryKey: ["run", runId],
    queryFn: () => fetchJson<{ run: RunItem }>(`/runs/${runId}`),
    // 还在跑的那一轮每 10 秒续查,跑完就停:人打开它正是想看它跑出什么。
    refetchInterval: (query) => (query.state.data?.run.finishedAt === null ? 10_000 : false),
  });
  const pullUrl =
    run.data === undefined || session.data === undefined || session.data === null
      ? null
      : pullRequestUrl(session.data, run.data.run);

  return (
    <StageDrawer
      title="审查轨迹"
      bodyRef={bodyRef}
      {...(run.isError ? {} : { headline: <RunHeadline run={run.data?.run} entry={entry} /> })}
      onClose={onClose}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      {run.isError ? (
        <Callout.Root role="alert" color="red" size="1">
          <Callout.Icon><CrossCircledIcon aria-hidden /></Callout.Icon>
          <Callout.Text>{(run.error as Error).message}</Callout.Text>
        </Callout.Root>
      ) : null}
      {run.isPending ? (
        <div role="status" aria-label="正在加载本轮 Review Run" aria-busy="true">
          <Skeleton aria-hidden className="h-56 w-full" />
        </div>
      ) : null}

      {run.data === undefined ? null : (
        <div className="flex flex-col gap-3">
          {/* 这一轮的模式(issue #242):与本轮指令并列,一起回答「这一轮为什么这么跑」。
              完整审查是常态,只在只复核那一档写出来。 */}
          {run.data.run.mode !== "verdict-only" ? null : (
            <section
              aria-label="本轮模式"
              className="rounded-lg bg-sunken px-3 py-2 text-base text-text"
            >
              <span className="text-sm text-text-secondary">本轮模式</span>
              <p className="mt-0.5">只复核：只复核历史 Finding，这一轮不新报</p>
            </section>
          )}
          {/* 发起这一轮时附的本轮指令(issue #225):这一轮为什么这么跑,答案只在这里。 */}
          {run.data.run.directive === null ? null : (
            <section
              aria-label="本轮指令"
              className="rounded-lg bg-accent-tint px-3 py-2 text-base text-text"
            >
              <span className="text-sm text-primary">本轮指令</span>
              <p className="mt-0.5 break-words whitespace-pre-wrap">{run.data.run.directive}</p>
            </section>
          )}
          {/* 轮次级的失败原因(issue #256):这一轮为什么没有正常收尾。改判的中断轮次与
              收尾失败的轮次都写在这里;逐模型那几条说的是 Reviewer 自己,分开列。 */}
          {run.data.run.failure === null ? null : (
            <Callout.Root role="alert" color="red" size="1">
              <Callout.Icon><CrossCircledIcon aria-hidden /></Callout.Icon>
              <Callout.Text>本轮未正常收尾：{run.data.run.failure}</Callout.Text>
            </Callout.Root>
          )}
          {/* 失败原因决定要不要重跑(区域封禁重跑也没用,超时重跑就好),所以整段摊开。 */}
          {run.data.run.models
            .filter((entry) => entry.failure !== null)
            .map((entry) => (
              <Callout.Root key={entry.model} role="alert" color="red" size="1">
                <Callout.Icon><CrossCircledIcon aria-hidden /></Callout.Icon>
                <Callout.Text>
                  <span className="break-all font-mono">{entry.model}</span> 本轮运行失败：{entry.failure}
                </Callout.Text>
              </Callout.Root>
            ))}
          {/* 这一轮的 token 用量:运行诊断信息,不折算金额(issue #188)。 */}
          {run.data.run.usage === undefined ? null : (
            <section
              aria-label="Token 用量"
              className="flex flex-wrap items-baseline gap-x-3 gap-y-1 rounded-lg bg-sunken px-3 py-2 text-sm text-text-secondary tabular-nums"
            >
              <span className="font-semibold text-text">
                总计 {run.data.run.usage.totalTokens.toLocaleString("zh-CN")}
              </span>
              <span>输入 {run.data.run.usage.inputTokens.toLocaleString("zh-CN")}</span>
              <span>输出 {run.data.run.usage.outputTokens.toLocaleString("zh-CN")}</span>
              <span>缓存读 {run.data.run.usage.cacheReadTokens.toLocaleString("zh-CN")}</span>
              <span>缓存写 {run.data.run.usage.cacheWriteTokens.toLocaleString("zh-CN")}</span>
            </section>
          )}
          <RunTrace
            run={run.data.run}
            footer={
              pullUrl === null ? null : (
                <div>
                  <Button
                    asChild
                    variant="soft"
                    color="gray"
                    size={{ initial: "3", sm: "2" }}
                  >
                    <a href={pullUrl} target="_blank" rel="noreferrer">
                      <ExternalLinkIcon aria-hidden />
                      在 Forge 查看 pull request
                    </a>
                  </Button>
                </div>
              )
            }
          />
        </div>
      )}
    </StageDrawer>
  );
}

/**
 * 侧滑头部那一行:这一轮是什么结论、跑的哪个 commit、谁触发的、什么时候跑了多久。开头
 * 带一枚 `Run #<id>`——日志与 API 都按这个全局 id 索引,口头排障时报的号要在面板上找得到。
 * 下面一行是这一轮对阶段做了什么。
 *
 * 请求回来之前先占住那一行的高度(窄屏折成两行):头部长高会把正文整片往下推。
 */
function RunHeadline({
  run,
  entry,
}: {
  run: RunItem | undefined;
  entry: StageTimelineEntry | undefined;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="min-h-6 max-sm:min-h-12">
        {run === undefined ? (
          <Skeleton aria-hidden className="h-6 w-96 max-w-full" />
        ) : (
          <RunFacts run={run} />
        )}
      </div>
      {entry === undefined ? null : <RoundChanges entry={entry} />}
    </div>
  );
}

function RunFacts({ run }: { run: RunItem }) {
  const duration = runDuration(run);
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-1.5 text-base text-text-secondary">
      <span className="shrink-0 font-mono text-sm tabular-nums text-text-secondary">
        Run #{run.id}
      </span>
      <RunPill run={run} />
      <CommitChip sha={run.headSha} />
      <span className="break-all">{triggerLabel(run)}</span>
      {/* 分隔点与它后面那一项同一个 span:窄屏折行时点跟着下一项走,不悬在行尾。 */}
      <span className="tabular-nums">
        <span aria-hidden className="mr-2">·</span>
        {localDay(run.startedAt)} {localClock(run.startedAt)}
      </span>
      {duration === null ? null : (
        <span>
          <span aria-hidden className="mr-2">·</span>
          耗时 {duration}
        </span>
      )}
    </span>
  );
}

/**
 * 一轮的结论徽章。部分模型失败不占这个位置:那一轮跑通的模型报出的 Finding 是真的、
 * 可处置的,结论得留着。失败挂在徽章的 Tooltip 上,徽章自己已经是警告样式。
 */
function RunPill({ run }: { run: RunItem }) {
  const status = runStatus(run);
  const badge = (
    <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
  );
  const down = run.models.filter((entry) => entry.failure !== null);
  if (down.length === 0) return badge;
  const failureSummary = `${down.length}/${run.models.length} 个模型失败，本轮审查结果不完整`;
  return (
    <Tooltip
      maxWidth="32rem"
      content={failureSummary}
    >
      <span
        tabIndex={0}
        className="inline-flex shrink-0 items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/30 focus-visible:ring-offset-1 focus-visible:ring-offset-background"
      >
        {badge}
        <span className="sr-only">{failureSummary}</span>
      </span>
    </Tooltip>
  );
}

/**
 * 侧滑头部那一格:这一轮是谁开出来的。叫法与时间线那枚来源标签同一套(投递 / 面板 /
 * 定时检查):同一轮在两处不该有两个名字。人点的那一轮再带上是谁。
 */
function triggerLabel(run: RunItem): string {
  const source = TRIGGER_SOURCE_LABEL[run.triggerSource];
  return run.triggeredBy === null ? source : `${source} · ${run.triggeredBy}`;
}

/** 还没跑完的一轮没有耗时可言,返回 null 让调用点整段省掉,而不是显示一个 0。 */
function runDuration(run: { startedAt: string; finishedAt: string | null }): string | null {
  if (run.finishedAt === null) return null;
  const elapsed = new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime();
  return !Number.isFinite(elapsed) || elapsed < 0 ? null : durationText(elapsed);
}
