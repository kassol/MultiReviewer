import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  CheckCircledIcon,
  Cross2Icon,
  CrossCircledIcon,
  DotsHorizontalIcon,
  PlusIcon,
} from "@radix-ui/react-icons";
import {
  Callout,
  Checkbox,
  Dialog,
  DropdownMenu,
  Flex,
  IconButton,
  Popover,
  Select,
  Skeleton,
  Text,
  TextArea,
  TextField,
  Tooltip,
} from "@radix-ui/themes";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { HelpTooltip } from "@/components/help-tooltip";
import { EmptyState } from "@/components/empty-state";
import { FeedbackCallout } from "@/components/feedback-callout";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/theme-button";
import { AuxiliaryModelLine } from "@/components/auxiliary-model-line";
import { AuxiliaryModelPicker } from "@/components/auxiliary-model-picker";
import { useDialogReturnFocus } from "@/components/use-dialog-return-focus";
import {
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { cn } from "@/lib/utils";
import {
  ModelComposer,
  type ModelComposerValidity,
} from "@/components/model-composer";
import {
  parseAutoReviewBranches,
  sameAutoReviewBranches,
  unknownBranches,
} from "@/lib/auto-review-branches";
import { localMinute } from "@/lib/time";
import { sameModelRef, sameModelRefs } from "@/lib/model-ref";

import { api, errorText, fetchJson, send } from "./api.ts";
import { useAuxiliaryModel } from "./auxiliary-model.ts";
import { useDebounced } from "./commit-picker.tsx";
import {
  fromModelRef,
  THINKING_LEVEL_LABEL,
  toModelRef,
  type ModelRef,
  type ThinkingLevel,
} from "./model-services.ts";
import { MIN_REPORT_SEVERITY_LABEL, type MinReportSeverity } from "./settings.tsx";
import { SETUP_STATUS_QUERY_KEY, useSetupStatus } from "./setup-checklist.tsx";

/**
 * 仓库注册表的管理动作(issue #195):注册、配置(模型组合 / 准入 Key / 工作副本)、移除,
 * 以及输 PR 号重跑。它们原先各占仓库页的一块,现在挂在首页左栏的行操作与右栏头部上——
 * 管仓库不再离开评审记录。接口一个没改。
 *
 * 这个模块不 import `runs.tsx`:首页要用的仓库契约类型与重跑请求都在这里,方向只有
 * `runs.tsx` → 这里一条,不成环。
 */

type Feedback = { text: string; isError: boolean };

type HookCheck = {
  expectedGenerations: number[];
  hooks: { id: number; generation: number; active: boolean }[];
  issues: { message: string; action: string }[];
};

/**
 * 工作副本的准备状态(issue #184)。`unknown` 是升级前注册的仓库与从没备过副本的那些
 * 行:副本可能在也可能不在,和失败一样给出准备入口。
 */
export type WorktreeStatus = {
  state: "unknown" | "preparing" | "ready" | "failed";
  failure: string | null;
  checkedAt: string | null;
};

export type ReviewerSpec = { provider: string; model: string; thinkingLevel?: ThinkingLevel };

/** `GET /repos` 的一行。服务端已按最近活动倒序给出,也已按仓库分配收窄。 */
export type RepoRow = {
  repoId: number;
  owner: string;
  repo: string;
  reviewers: ReviewerSpec[] | null;
  /** 辅助模型的仓库覆盖(issue #303),null 即跟随全局。 */
  auxiliaryModel: ReviewerSpec | null;
  /** 最低报告等级的仓库覆盖(issue #273),null 即跟随全局。 */
  minReportSeverity: MinReportSeverity | null;
  /** 眼下的全局最低报告等级。「跟随全局」跟的就是它,列表每行都带一份。 */
  globalMinReportSeverity: MinReportSeverity;
  /** 这个仓库的默认分支(issue #350),null 即跟随 Gitea 的默认分支。 */
  defaultBranch: string | null;
  /** 自动评审分支(ADR 0038),null 即所有分支。 */
  autoReviewBranches: string[] | null;
  /** 仓库配置的整块版本号(issue #302、#350)。保存时原样回传作期望版本。 */
  settingsVersion: number;
  runCount: number;
  findingCount: number;
  lastActivity: string | null;
  worktree: WorktreeStatus;
};

/**
 * 手动重新运行。首页右栏头部与阶段页共用这一个请求。
 *
 * `directive` 是本轮指令(issue #225),非必填:留空即不带这一格,只作用于这一轮。
 * `mode` 是这一轮的模式(issue #242),同样非必填:不带即只复核历史 Finding。
 */
export async function rerunRequest(run: {
  owner: string;
  repo: string;
  pullNumber: number;
  directive?: string;
  mode?: RerunMode;
}): Promise<string> {
  await send("/rerun", "POST", run);
  return `已触发 ${run.owner}/${run.repo} #${run.pullNumber} 的新一轮审查`;
}

/**
 * 本轮指令输入框的共同措辞:三处重审入口挂同一句,人不必分别理解一遍。
 * 字段名义与一次性语义由各处可见的 label 与提示承担,placeholder 只举例。
 */
export const RUN_DIRECTIVE_PLACEHOLDER = "如：只报 P0";

/**
 * 本轮指令的能力边界(issue #270)。四处指令输入框挂同一句:指令进的是 Reviewer 的
 * prompt,它改的只有这一轮看什么、报什么,处置一条 Finding 是面板动作,写在指令里不会
 * 发生。线上有过一句「P2 可以都关闭」的指令,评审方等来的是「指令没生效」。
 */
export const RUN_DIRECTIVE_HINT =
  "指令只影响本轮审查看什么、报什么，不会处置任何 Finding；处置请用面板动作。";

/**
 * 一次重跑的模式(CONTEXT.md 只复核,issue #242)。两处重跑入口共用一个类型与一句
 * 措辞:同一个勾选在两个地方读起来必须是同一件事。
 *
 * 它与阶段详情契约里那一轮的 `mode` 是同一个联合,因此直接引 `ReviewRunMode`(issue
 * #429),在这一页沿用 `RerunMode` 这个名字——读起来是「重跑时选的那一档」。
 */
import type { ReviewRunMode as RerunMode } from "../../src/contracts/stages.ts";

export type { RerunMode };

/** 「完整审查」勾选的说明。勾上才会新报;重跑与增量评审两处默认都不勾。 */
export const FULL_REVIEW_HINT = "不勾即只复核历史 Finding，不新报";

/**
 * 桌面左栏与窄视口那一行各挂一份注册入口,同一时刻只有一份真正占位——`display: none`
 * 的那个 `focus()` 静默无效,焦点会直接丢在 body 上。这里挑看得见的那一个。
 */
function visibleElement(selector: string): HTMLElement | null {
  for (const element of document.querySelectorAll<HTMLElement>(selector)) {
    if (element.getClientRects().length > 0) return element;
  }
  return null;
}

/** 键值行:配置弹窗里成对出现的那一行。左标签常规灰、右值默认常规黑,基线对齐。 */
function Kv({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
      <span className="text-text-muted">{label}</span>
      <span className="ml-auto text-right text-text">{children}</span>
    </div>
  );
}

/** 配置弹窗里的一个区块。区块之间一条分隔线,首个区块不画,分隔线上下留白统一。 */
function Section({
  title,
  action,
  children,
}: {
  title: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2.5 border-t border-line pt-4 first:border-t-0 first:pt-0">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <h3 className="flex items-center gap-1.5 text-lg font-semibold">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

/** 分段控件的一段。激活段是白底浮块,未激活段保持主文字色——降对比度会让它看着像禁用。 */
function SegmentButton({
  active,
  disabled,
  onClick,
  children,
}: {
  active: boolean;
  disabled: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "rounded-chip px-3.5 py-1 whitespace-nowrap outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-60 pointer-coarse:min-h-11 max-sm:px-4",
        active ? "bg-surface font-semibold shadow-control" : "text-text",
      )}
    >
      {children}
    </button>
  );
}

/**
 * 左栏顶部的「注册仓库」(issue #195):按钮加原仓库页那一份注册弹窗。审查配置未就绪时
 * 按钮禁用——首次配置检查单已经在指路去审查策略,这里不再重复一段说明。
 */
export function RegisterRepo({
  onRegistered,
  className,
  placement = "empty",
}: {
  onRegistered: (repo: { owner: string; repo: string }) => void;
  className?: string;
  /** 空状态里它是主按钮;左栏栏头与动作行里都是次要动作,长相跟着同一排的邻居走。 */
  placement?: "empty" | "rail" | "toolbar";
}) {
  const queryClient = useQueryClient();
  const setup = useSetupStatus();
  const [open, setOpen] = useState(false);
  const registrationReady = setup.data?.reviewConfigurationReady === true;

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger>
        <Button
          data-register-repo-trigger
          variant={placement === "rail" ? "ghost" : placement === "toolbar" ? "soft" : "solid"}
          {...(placement === "empty" ? {} : { color: "gray" as const })}
          size={placement === "rail" ? "1" : { initial: "3", sm: "2" }}
          disabled={!registrationReady}
          className={cn(placement === "rail" && "m-0", className)}
        >
          {placement === "rail" ? <PlusIcon aria-hidden /> : null}
          注册仓库
        </Button>
      </Dialog.Trigger>
      {/* 按需挂载:常驻会把上一次的输入与错误留在 state 里,下次打开回显的就不是当前值。 */}
      {registrationReady && open ? (
        <RegisterDialogContent
          onDone={(repo) => {
            setOpen(false);
            void queryClient.invalidateQueries({ queryKey: ["repos"] });
            // 注册不走 `useMutation`,`MutationCache` 那道失效够不着它(issue #439):首次
            // 配置状态带保鲜时间,不在这里点名失效的话「实例启用」那一步要等半分钟才变。
            void queryClient.invalidateQueries({ queryKey: SETUP_STATUS_QUERY_KEY });
            onRegistered(repo);
          }}
        />
      ) : null}
    </Dialog.Root>
  );
}

/**
 * 一行仓库的行操作(issue #195):「配置」开一个分三区块的弹窗,「移除」沿用二次确认。
 * 两项都是写动作,由调用方按 `repo:write` 决定渲不渲染这个菜单。
 */
export function RepoRowMenu({
  repo,
  canReadModels,
  onRemoved,
  onFeedback,
  className,
}: {
  repo: RepoRow;
  canReadModels: boolean;
  /** 移除成功。调用方据此把选中项退回「全部仓库」。 */
  onRemoved: () => void;
  onFeedback: (feedback: Feedback) => void;
  className?: string;
}) {
  const queryClient = useQueryClient();
  const [configuring, setConfiguring] = useState(false);
  const [confirmingRemoval, setConfirmingRemoval] = useState(false);
  // 配置表单有没有未保存改动(issue #302)。关弹窗的三条路(取消、遮罩、Esc)都汇到
  // `requestClose`,脏状态下先弹一次确认——误点遮罩不该把刚改的东西丢掉。
  const [dirty, setDirty] = useState(false);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const closeConfigure = (): void => {
    setConfirmingDiscard(false);
    setDirty(false);
    setConfiguring(false);
  };
  const requestClose = (): void => {
    if (dirty) setConfirmingDiscard(true);
    else closeConfigure();
  };
  // 菜单项一选中菜单就关,触发元素因此不是浮层自己记得住的那一个:选中菜单项时记下这个
  // 「…」,关闭后显式还回去。不在它自己的 `onClick` 里记——菜单在按下那一刻就打开并盖住整页,
  // 鼠标与键盘都等不到那次 click。这一行连同它的菜单被移除掉时退到注册按钮。
  const returnFocus = useDialogReturnFocus(() =>
    visibleElement("[data-register-repo-trigger]"),
  );

  const menuTrigger = useRef<HTMLButtonElement>(null);
  const captureMenuTrigger = (): void => {
    if (menuTrigger.current !== null) {
      returnFocus.captureTrigger({ currentTarget: menuTrigger.current });
    }
  };

  const remove = useMutation({
    mutationFn: async () => {
      await send(`/repos/${repo.repoId}`, "DELETE");
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["repos"] });
      onRemoved();
    },
    // 「移除被阻止」是这里最重要的一类失败,必须以错误的样子出现,不能混进普通提示。
    onError: (error: Error) => onFeedback({ text: error.message, isError: true }),
  });

  return (
    <>
      <DropdownMenu.Root>
        <DropdownMenu.Trigger>
          <IconButton
            ref={menuTrigger}
            variant="ghost"
            color="gray"
            size={{ initial: "3", sm: "1" }}
            className={className}
            aria-label={`${repo.owner}/${repo.repo} 的操作`}
          >
            <DotsHorizontalIcon aria-hidden />
          </IconButton>
        </DropdownMenu.Trigger>
        <DropdownMenu.Content align="end" size="2">
          <DropdownMenu.Item
            onSelect={() => {
              captureMenuTrigger();
              setConfiguring(true);
            }}
          >
            配置
          </DropdownMenu.Item>
          <DropdownMenu.Item
            color="red"
            onSelect={() => {
              captureMenuTrigger();
              setConfirmingRemoval(true);
            }}
          >
            移除
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Root>

      {/* 两个浮层都按需挂载:上一次的编辑态与错误不该在下次打开时回显。 */}
      <Dialog.Root
        open={configuring}
        onOpenChange={(next) => {
          if (next) setConfiguring(true);
          else requestClose();
        }}
      >
        {configuring ? (
          <ConfigureDialogContent
            repo={repo}
            canReadModels={canReadModels}
            onCloseAutoFocus={returnFocus.onCloseAutoFocus}
            onDirtyChange={setDirty}
            onRequestClose={requestClose}
          />
        ) : null}
      </Dialog.Root>

      <ConfirmDialog
        open={confirmingDiscard}
        onOpenChange={setConfirmingDiscard}
        title="放弃未保存的改动？"
        titleSize="4"
        maxWidth="440px"
        description="这个仓库的配置还没保存，关闭后改动会丢失。"
        cancelLabel="继续编辑"
        cancelVariant="soft"
        confirm={{ label: "放弃改动", color: "red", onClick: closeConfigure }}
      />

      <ConfirmDialog
        open={confirmingRemoval}
        onOpenChange={setConfirmingRemoval}
        title={`移除 ${repo.owner}/${repo.repo}?`}
        titleSize="4"
        titleMb="2"
        maxWidth="440px"
        maxHeight="calc(100dvh - 2rem)"
        onCloseAutoFocus={returnFocus.onCloseAutoFocus}
        description="将删除 Gitea 中的 Hook；后续审查请求会因仓库未注册而被拒绝。评审记录和历史模型选择会保留。"
        direction={{ initial: "column-reverse", sm: "row" }}
        cancelLabel="取消"
        cancelVariant="soft"
        confirm={{
          label: "移除",
          color: "red",
          disabled: remove.isPending,
          onClick: () => {
            setConfirmingRemoval(false);
            remove.mutate();
          },
        }}
      />
    </>
  );
}

/** 弹窗里五项配置的草稿(issue #302、#303、#350)。前三项 null 即跟随全局。 */
type RepoSettingsDraft = {
  models: ModelRef[] | null;
  auxiliary: ModelRef | null;
  minReportSeverity: MinReportSeverity | null;
  /** 默认分支(issue #350),null 即跟随 Gitea 的默认分支。 */
  defaultBranch: string | null;
  /** 自动评审分支的文本,一行一条;null 即所有分支。 */
  autoReviewBranches: string | null;
};

/** 服务端此刻的这五项与它们的整块版本号:载入与 409 换基线都读它。 */
type RepoSettingsSnapshot = {
  reviewers: ReviewerSpec[] | null;
  auxiliaryModel: ReviewerSpec | null;
  minReportSeverity: MinReportSeverity | null;
  defaultBranch: string | null;
  autoReviewBranches: string[] | null;
  settingsVersion: number;
};

const draftOf = (snapshot: {
  reviewers: ReviewerSpec[] | null;
  auxiliaryModel: ReviewerSpec | null;
  minReportSeverity: MinReportSeverity | null;
  defaultBranch: string | null;
  autoReviewBranches: string[] | null;
}): RepoSettingsDraft => ({
  models: snapshot.reviewers === null ? null : snapshot.reviewers.map(toModelRef),
  auxiliary: snapshot.auxiliaryModel === null ? null : toModelRef(snapshot.auxiliaryModel),
  minReportSeverity: snapshot.minReportSeverity,
  defaultBranch: snapshot.defaultBranch,
  autoReviewBranches: snapshot.autoReviewBranches?.join("\n") ?? null,
});

/** 五项各按各的比:模型组合与辅助模型走与审查策略页同一份规则(`lib/model-ref.ts`)。 */
const sameDraft = (a: RepoSettingsDraft, b: RepoSettingsDraft): boolean =>
  sameModelRefs(a.models, b.models) &&
  sameModelRef(a.auxiliary, b.auxiliary) &&
  a.minReportSeverity === b.minReportSeverity &&
  a.defaultBranch === b.defaultBranch &&
  sameAutoReviewBranches(a.autoReviewBranches, b.autoReviewBranches);

/**
 * 默认分支下拉里「跟随 Gitea 默认」那一项的值(issue #350)。
 *
 * Radix 的 `Select.Item` 不收空串,而这一项要表达的正是「没设」;带空格的值不可能是分支名
 * (git 的 ref 名不许有空格),因此它与任何一条真分支都撞不上。
 */
const FOLLOW_GITEA_BRANCH = "follow gitea default";

/** 一次保存的两种收场:写成了,或者被版本号拦下并带回服务端当前值。 */
type SaveOutcome =
  | { kind: "saved"; settingsVersion: number }
  | { kind: "conflict"; current: RepoSettingsSnapshot };

/**
 * 配置弹窗(issue #195):模型组合、最低报告等级、准入 Key 与工作副本四个区块。
 *
 * 前两块是配置,合成一张表单(issue #302):各自「跟随全局 / 自定义」两态,切到自定义从当前
 * 生效值起步,改动只留在表单里,底部固定的「保存」一次写两项、带整块版本号。后两块是动作,
 * 各有自己的按钮与端点,不进这张表单。结果与失败都落在弹窗顶上那一条提示里——它们说的是
 * 这个仓库的事,关掉弹窗就过去了。
 */
function ConfigureDialogContent({
  repo,
  canReadModels,
  onCloseAutoFocus,
  onDirtyChange,
  onRequestClose,
}: {
  repo: RepoRow;
  canReadModels: boolean;
  onCloseAutoFocus: (event: { preventDefault: () => void }) => void;
  /** 表单有没有未保存改动。调用方据它决定关弹窗前要不要先确认。 */
  onDirtyChange: (dirty: boolean) => void;
  onRequestClose: () => void;
}) {
  const queryClient = useQueryClient();
  // 打开仓库时拉一次核对。只展示差异与下一步动作，不自动修改 Hook。
  const check = useQuery({
    queryKey: ["repo-hooks", repo.repoId],
    queryFn: () => fetchJson<HookCheck>(`/repos/${repo.repoId}/hooks`),
  });
  // 审查策略在库里,「跟随全局」跟的就是它的 reviewers。
  const settings = useQuery({
    queryKey: ["settings"],
    queryFn: () => fetchJson<{ reviewers: ReviewerSpec[] }>("/settings"),
    enabled: canReadModels,
  });
  // 生效辅助模型的只读投影(issue #303):解析在服务端那一处,弹窗不自己算一遍。
  const effectiveAuxiliary = useAuxiliaryModel(repo.repoId);
  // 默认分支的候选(issue #350):与 commit 选择器读的是同一个端点,打开时同步一次远端,
  // 人因此选得到刚推上去的分支。设过的那一条由服务端标成默认、排在最前。
  const branches = useQuery({
    queryKey: ["repo-branches", repo.owner, repo.repo],
    queryFn: () =>
      fetchJson<{ branches: { name: string }[] }>(
        `/repo-branches?owner=${encodeURIComponent(repo.owner)}`
        + `&repo=${encodeURIComponent(repo.repo)}&refresh=1`,
      ),
    refetchOnWindowFocus: false,
  });
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  // 基线是服务端此刻那一份,草稿是人在表单里改出来的那一份;两者不等即有未保存改动。
  const [baseline, setBaseline] = useState<RepoSettingsDraft>(() => draftOf(repo));
  const [version, setVersion] = useState(repo.settingsVersion);
  const [draft, setDraft] = useState<RepoSettingsDraft>(() => draftOf(repo));
  // 辅助模型「自定义」但还没选出一处时,草稿里那一格仍是 null(与跟随全局同值),两态因此
  // 另用这一格分。全局与模型组合都空时,仓库管理员从空选择起步给自己这个仓库设一处。
  const [customAuxiliary, setCustomAuxiliary] = useState(() => repo.auxiliaryModel !== null);
  const [validity, setValidity] = useState<ModelComposerValidity>({
    ready: false,
    unavailable: [],
  });
  // 切到「所有分支」之前写的那份清单,切回来接着用:手写的几行不该因为点了一下就没了。
  const lastAutoBranches = useRef("");

  const dirty = !sameDraft(draft, baseline);
  const autoBranches = draft.autoReviewBranches === null
    ? null
    : parseAutoReviewBranches(draft.autoReviewBranches);
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);

  const refresh = (): void => {
    void queryClient.invalidateQueries({ queryKey: ["repos"] });
    void queryClient.invalidateQueries({ queryKey: ["repo-auxiliary-model", repo.repoId] });
    void queryClient.invalidateQueries({ queryKey: ["repo-hooks", repo.repoId] });
  };

  const rotate = useMutation({
    mutationFn: async () => send<{ generation: number }>(`/repos/${repo.repoId}/rotate`, "POST"),
    onSuccess: (data) => {
      setFeedback({ text: `已轮转到代次 ${data.generation}。`, isError: false });
      refresh();
    },
    onError: (error: Error) => setFeedback({ text: error.message, isError: true }),
  });

  // 备工作副本(issue #184)。注册时后台已经备过一次,这里是失败或从没备过时的入口。
  const prepareWorktree = useMutation({
    mutationFn: async () => {
      await send(`/repos/${repo.repoId}/worktree`, "POST");
    },
    onSuccess: () => {
      setFeedback({ text: "工作副本正在后台准备，完成后状态将更新为“就绪”。", isError: false });
      refresh();
    },
    onError: (error: Error) => setFeedback({ text: error.message, isError: true }),
  });

  // 整块保存(issue #302、#303):三项与期望版本一起发出去,服务端全量替换。
  const save = useMutation({
    mutationFn: async (): Promise<SaveOutcome> => {
      const response = await api(`/repos/${repo.repoId}/settings`, {
        method: "PUT",
        body: JSON.stringify({
          reviewers: draft.models === null ? null : draft.models.map(fromModelRef),
          auxiliaryModel: draft.auxiliary === null ? null : fromModelRef(draft.auxiliary),
          minReportSeverity: draft.minReportSeverity,
          defaultBranch: draft.defaultBranch,
          autoReviewBranches: autoBranches,
          expectedVersion: version,
        }),
      });
      if (response.status === 409) {
        const conflict = (await response.json()) as {
          error: string;
          current?: RepoSettingsSnapshot;
        };
        // 带当前值的那一档才是版本冲突;模型服务变化那一档没有当前值,照常报错。
        if (conflict.current === undefined) throw new Error(conflict.error);
        return { kind: "conflict", current: conflict.current };
      }
      if (!response.ok) throw new Error(await errorText(response));
      const { settingsVersion } = (await response.json()) as { settingsVersion: number };
      return { kind: "saved", settingsVersion };
    },
    onSuccess: (outcome) => {
      if (outcome.kind === "saved") {
        setBaseline(draft);
        setVersion(outcome.settingsVersion);
        setFeedback({ text: "配置已保存，下一次审查时生效。", isError: false });
      } else {
        // 换基线、接受新版本号,人的改动原样留在表单里,核对之后再保存一次。
        setBaseline(draftOf(outcome.current));
        setVersion(outcome.current.settingsVersion);
        setFeedback({
          text: "这个仓库的配置刚被改过，你的改动尚未保存，请核对后再保存。",
          isError: true,
        });
      }
      refresh();
    },
    onError: (error: Error) => setFeedback({ text: error.message, isError: true }),
  });

  const globalModels = settings.data?.reviewers.map(toModelRef);
  const view = effectiveAuxiliary.data;
  const effectiveAuxiliaryRef: ModelRef | null =
    view?.identity == null
      ? null
      : {
        identity: view.identity,
        ...(view.thinkingLevel === null ? {} : { thinkingLevel: view.thinkingLevel }),
      };
  const issues = check.data?.issues ?? [];
  const followingModels = draft.models === null;
  const followingAuxiliary = !customAuxiliary;
  const followingSeverity = draft.minReportSeverity === null;
  // 只读那一档展示的是生效值:跟随态即全局那一份。
  const shownModels = draft.models ?? globalModels;
  const effectiveSeverity = draft.minReportSeverity ?? repo.globalMinReportSeverity;
  // 候选里没有已选的那一条时(设过之后它在远端被删了)把它补在前面:下拉不该把一个存着的
  // 设置显示成空白,而人要么换一条、要么改回跟随 Gitea。
  const branchNames = branches.data?.branches.map((row) => row.name) ?? [];
  const branchOptions = draft.defaultBranch !== null && !branchNames.includes(draft.defaultBranch)
    ? [draft.defaultBranch, ...branchNames]
    : branchNames;
  // 分支列表取回来之前不提示,免得每条都被说成没有。
  const unknownAutoBranches = autoBranches === null || branches.data === undefined
    ? []
    : unknownBranches(autoBranches, branchNames);
  // 自定义态选空、或选中的组合含不可用模型时保存不了;跟随态与这两条无关。
  const modelsBlocked =
    draft.models !== null &&
    (draft.models.length === 0 || !validity.ready || validity.unavailable.length > 0);

  return (
    <Dialog.Content
      aria-describedby={undefined}
      maxWidth="760px"
      maxHeight="calc(100dvh - 2rem)"
      size={{ initial: "2", sm: "3" }}
      // 默认焦点落在第一个可聚焦元素——这里是关闭键,会把它的 Tooltip 顶出来。焦点改落
      // 浮层本身,与 stage-detail.tsx 的侧滑同一处理。
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        (event.currentTarget as HTMLElement).focus();
      }}
      onCloseAutoFocus={onCloseAutoFocus}
      className="flex flex-col overflow-hidden"
    >
      {/* 标题与关闭键钉在浮层顶上,只让中间那段滚:正文比窄屏高得多,整块一起滚时标题与
          关闭键会一并滚出视口,出口只剩 Esc 与动作条的「取消」(issue #378)。 */}
      <div className="flex shrink-0 items-start justify-between gap-3">
        <Dialog.Title size="4" mb="1" className="min-w-0 break-all">
          配置
          <span className="ml-2 break-all text-md font-normal text-text-secondary">
            {repo.owner}/{repo.repo}
          </span>
        </Dialog.Title>
        <Tooltip content="关闭配置">
          <IconButton
            variant="ghost"
            color="gray"
            size={{ initial: "3", sm: "1" }}
            className="shrink-0"
            aria-label="关闭配置"
            onClick={onRequestClose}
          >
            <Cross2Icon aria-hidden />
          </IconButton>
        </Tooltip>
      </div>
      <div className="-mr-2 mt-4 flex min-h-0 flex-col gap-4 overflow-y-auto pr-2">
        {feedback === null ? null : (
          <Callout.Root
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
        {settings.isError ? (
          <Callout.Root role="alert" color="red" size="1">
            <Callout.Icon><CrossCircledIcon aria-hidden /></Callout.Icon>
            <Callout.Text>{(settings.error as Error).message}</Callout.Text>
          </Callout.Root>
        ) : null}
        {check.isError ? (
          <Callout.Root role="alert" color="red" size="1">
            <Callout.Icon><CrossCircledIcon aria-hidden /></Callout.Icon>
            <Callout.Text>{(check.error as Error).message}</Callout.Text>
          </Callout.Root>
        ) : null}

        {/* 两态开关(issue #69):要么跟随全局,要么本仓库自定义。「一个都没选」这种既不是
            跟随、也不是有效覆盖的状态在界面上不存在。分段控件手写而不用 Radix
            SegmentedControl:那个组件点已激活项不回调,而这里点已激活的「自定义」正是
            重新打开编辑器的唯一入口。 */}
        <Section
          title="模型组合"
          action={
            <div className="flex shrink-0 rounded-sm bg-fill p-0.5 text-base" role="group" aria-label="模型组合来源">
              <SegmentButton
                active={followingModels}
                disabled={save.isPending}
                onClick={() => setDraft((current) => ({ ...current, models: null }))}
              >
                跟随全局
              </SegmentButton>
              <SegmentButton
                active={!followingModels}
                disabled={save.isPending}
                onClick={() =>
                  setDraft((current) => ({
                    ...current,
                    // 自定义从当前生效组合起步:人从一个已知跑得起来的组合上改。
                    models: current.models ?? baseline.models ?? globalModels ?? [],
                  }))
                }
              >
                自定义
              </SegmentButton>
            </div>
          }
        >
          {followingModels ? (
            <>
              <Kv label="跟随全局默认">
                {shownModels === undefined ? (
                  <span className="text-text-muted">使用全局组合</span>
                ) : (
                  <span><span className="tabular-nums">{shownModels.length}</span> 个</span>
                )}
              </Kv>
              {shownModels === undefined || shownModels.length === 0 ? null : (
                <div className="flex flex-wrap gap-2">
                  {shownModels.map(({ identity, thinkingLevel }) => (
                    <span
                      key={identity}
                      className="rounded-full bg-fill px-3 py-[3px] font-mono text-base break-all"
                    >
                      {identity}
                      {thinkingLevel === undefined ? null : (
                        <span className="ml-1.5 font-sans text-text-muted">
                          思考 {THINKING_LEVEL_LABEL[thinkingLevel]}
                        </span>
                      )}
                    </span>
                  ))}
                </div>
              )}
              <p className="text-base text-text-muted">
                审查策略更新后，本仓库将同步使用新组合。
              </p>
            </>
          ) : (
            <>
              <p className="text-base text-text-muted">
                本仓库覆盖会完全替换全局默认组合，至少选择一个模型。保存后下一次审查使用这组模型。
              </p>
              {/* 已落库但失效的标识原样留在编辑态里,移除不受阻;只有保存仍含不可用项时才门禁。 */}
              <ModelComposer
                value={draft.models ?? []}
                onChange={(next) => setDraft((current) => ({ ...current, models: next }))}
                onValidityChange={setValidity}
              />
              {draft.models !== null && draft.models.length === 0 ? (
                <span className="text-base text-text-muted">
                  至少选择一个模型才能保存。要改回全局默认，请点“跟随全局”。
                </span>
              ) : validity.unavailable.length > 0 ? (
                <span className="text-base text-danger">先恢复或移除不可用模型，再保存。</span>
              ) : !validity.ready ? (
                <span className="text-base text-text-muted">模型状态确认后即可保存。</span>
              ) : null}
            </>
          )}
        </Section>

        {/* 辅助模型(CONTEXT.md 辅助模型,issue #303)与模型组合同形的两态:Reviewer 之外的
            agent 工作用它。自定义从生效值起步,生效值由服务端那一处解析给出。 */}
        <Section
          title={
            <>
              辅助模型
              <HelpTooltip
                label="辅助模型说明"
                content="Reviewer 之外的全部 agent 工作用它：合并 agent、基点探索、知识整理、处置反哺与人工提议。跟随全局即用审查策略里的辅助模型；两处都没设时用这个仓库生效模型组合的第一个。"
              />
            </>
          }
          action={
            <div
              className="flex shrink-0 rounded-sm bg-fill p-0.5 text-base"
              role="group"
              aria-label="辅助模型来源"
            >
              <SegmentButton
                active={followingAuxiliary}
                disabled={save.isPending}
                onClick={() => {
                  setCustomAuxiliary(false);
                  setDraft((current) => ({ ...current, auxiliary: null }));
                }}
              >
                跟随全局
              </SegmentButton>
              <SegmentButton
                active={!followingAuxiliary}
                disabled={save.isPending}
                onClick={() => {
                  setCustomAuxiliary(true);
                  setDraft((current) => ({
                    ...current,
                    // 自定义从当前生效值起步:人从一处已知跑得起来的引用上改。三处都给不出
                    // 生效值时从空选择起步,那时这个仓库自己先设一处也是合法的下一步。
                    auxiliary: current.auxiliary ?? baseline.auxiliary ?? effectiveAuxiliaryRef,
                  }));
                }}
              >
                自定义
              </SegmentButton>
            </div>
          }
        >
          {followingAuxiliary ? (
            <>
              <Kv label="跟随全局默认">
                {/* 只读投影说的是库里此刻那一份。草稿刚把仓库覆盖清掉时它还指着那处覆盖,
                    那时不冒充「跟随后会用哪一处」——保存之后再读它才是真的。 */}
                {view?.source === "repo" || view?.identity == null ? (
                  <span className="text-text-muted">
                    {view?.source === "repo" ? "保存后跟随全局那一处" : "还没有可用的辅助模型"}
                  </span>
                ) : (
                  // 引用、档位与来源交给知识集弹窗那三处同一个组件,同一份只读投影。
                  <AuxiliaryModelLine view={view} />
                )}
              </Kv>
              <p className="text-base text-text-muted">
                {view === undefined || view.source === null
                  ? "到审查策略设一处辅助模型或配好模型组合，这个仓库的知识任务才发起得了。"
                  : view.source === "repo"
                  ? "跟随全局后用审查策略里的辅助模型，没设时用这个仓库生效模型组合的第一个。"
                  : "审查策略里的辅助模型改了，本仓库跟着换。"}
              </p>
            </>
          ) : (
            <>
              <p className="text-base text-text-muted">
                本仓库的辅助模型替换审查策略里的辅助模型，只对这个仓库生效。
              </p>
              <AuxiliaryModelPicker
                id={`repo-${repo.repoId}-auxiliary`}
                value={draft.auxiliary}
                disabled={save.isPending}
                onChange={(next) => setDraft((current) => ({ ...current, auxiliary: next }))}
              />
            </>
          )}
        </Section>

        {/* 最低报告等级(CONTEXT.md,issue #273)与模型组合同形的两态,同一张表单一起保存。 */}
        <Section
          title={
            <>
              最低报告等级
              <HelpTooltip
                label="最低报告等级说明"
                content="低于它的 Finding 不发出。它只管新报的问题：未处置的历史 Finding 照旧注入并复核，等级再低也一样。改了之后下一轮审查生效，已开跑的轮次沿用开跑时的值。"
              />
            </>
          }
          action={
            <div
              className="flex shrink-0 rounded-sm bg-fill p-0.5 text-base"
              role="group"
              aria-label="最低报告等级来源"
            >
              <SegmentButton
                active={followingSeverity}
                disabled={save.isPending}
                onClick={() => setDraft((current) => ({ ...current, minReportSeverity: null }))}
              >
                跟随全局
              </SegmentButton>
              <SegmentButton
                active={!followingSeverity}
                disabled={save.isPending}
                onClick={() =>
                  setDraft((current) => ({
                    ...current,
                    minReportSeverity: current.minReportSeverity ?? effectiveSeverity,
                  }))
                }
              >
                自定义
              </SegmentButton>
            </div>
          }
        >
          <Kv label={followingSeverity ? "跟随全局默认" : "本仓库覆盖"}>
            {MIN_REPORT_SEVERITY_LABEL[effectiveSeverity]}
          </Kv>
          {followingSeverity ? null : (
            <Select.Root
              value={effectiveSeverity}
              disabled={save.isPending}
              onValueChange={(next) =>
                setDraft((current) => ({
                  ...current,
                  minReportSeverity: next as MinReportSeverity,
                }))
              }
            >
              <Select.Trigger
                aria-label="本仓库的最低报告等级"
                className="w-full sm:w-auto"
              />
              <Select.Content>
                {(["P0", "P1", "P2"] as const).map((severity) => (
                  <Select.Item key={severity} value={severity}>
                    {MIN_REPORT_SEVERITY_LABEL[severity]}
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          )}
          <p className="text-base text-text-muted">
            {followingSeverity
              ? "审查策略更新后，本仓库将同步使用新的最低报告等级。"
              : "该等级仅对本仓库生效，不随审查策略变化。"}
          </p>
        </Section>

        {/* 默认分支(CONTEXT.md 默认分支,issue #350):首项是「跟随 Gitea 默认」,其后是这个
            仓库的真分支——人因此选不出一条不存在的分支。 */}
        <Section
          title={
            <>
              默认分支
              <HelpTooltip
                label="默认分支说明"
                content="拿不到基准的 agent 流程读它的最新代码：系统开的产品梳理、无锚点的人工提议与修订意图；面板上的 commit 选择器也默认开在它上面。跟随 Gitea 默认即用仓库在 Gitea 上的默认分支。"
              />
            </>
          }
        >
          <Select.Root
            value={draft.defaultBranch ?? FOLLOW_GITEA_BRANCH}
            disabled={save.isPending}
            onValueChange={(next) => {
              // 受控值刚换成一条真分支时 Radix 会回调一次空串,那不是人的选择。
              if (next === "") return;
              setDraft((current) => ({
                ...current,
                defaultBranch: next === FOLLOW_GITEA_BRANCH ? null : next,
              }));
            }}
          >
            <Select.Trigger
              aria-label="本仓库的默认分支"
              className="w-0 min-w-full"
            />
            <Select.Content>
              <Select.Item value={FOLLOW_GITEA_BRANCH}>跟随 Gitea 默认</Select.Item>
              {branchOptions.map((name) => (
                <Select.Item key={name} value={name}>{name}</Select.Item>
              ))}
            </Select.Content>
          </Select.Root>
          {branches.isError ? (
            <span className="text-base text-danger">
              {(branches.error as Error).message}
            </span>
          ) : (
            <p className="text-base text-text-muted">
              {draft.defaultBranch === null
                ? "跟随仓库在 Gitea 上的默认分支。"
                : "保存后这个仓库的 agent 流程读这条分支的最新提交。"}
            </p>
          )}
        </Section>

        {/* 自动评审分支(CONTEXT.md,ADR 0038):与上面几块同形的两态,同一张表单一起保存。 */}
        <Section
          title={
            <>
              自动评审分支
              <HelpTooltip
                label="自动评审分支说明"
                content="新开的 PR 或新提交要合入这些分支时自动审查，按目标分支判断。其他 PR 不自动审查，仍可手动重跑。"
              />
            </>
          }
          action={
            <div
              className="flex shrink-0 rounded-sm bg-fill p-0.5 text-base"
              role="group"
              aria-label="自动评审分支范围"
            >
              <SegmentButton
                active={draft.autoReviewBranches === null}
                disabled={save.isPending}
                onClick={() => {
                  lastAutoBranches.current = draft.autoReviewBranches ?? lastAutoBranches.current;
                  setDraft((current) => ({ ...current, autoReviewBranches: null }));
                }}
              >
                所有分支
              </SegmentButton>
              <SegmentButton
                active={draft.autoReviewBranches !== null}
                // 分支列表还没回来时没有可预填的那一条,点了只会立刻看到「至少填一条」。
                disabled={save.isPending || (draft.autoReviewBranches === null && branches.isPending)}
                onClick={() => {
                  const remembered = lastAutoBranches.current.trim() === ""
                    ? null
                    : lastAutoBranches.current;
                  setDraft((current) => ({
                    ...current,
                    autoReviewBranches:
                      current.autoReviewBranches ??
                      remembered ??
                      baseline.autoReviewBranches ??
                      // 生效的默认分支由服务端排在最前。
                      branchNames[0] ??
                      "",
                  }));
                }}
              >
                指定分支
              </SegmentButton>
            </div>
          }
        >
          {draft.autoReviewBranches === null ? (
            <p className="text-base text-text-muted">合入任何分支的 PR 都会自动审查。</p>
          ) : (
            <>
              <TextArea
                size="2"
                rows={Math.min(8, Math.max(3, draft.autoReviewBranches.split("\n").length))}
                aria-label="自动评审的目标分支，一行一条"
                aria-invalid={autoBranches?.length === 0}
                aria-describedby="auto-review-branches-hint auto-review-branches-status"
                className="font-mono"
                placeholder={"dev\nrelease/*"}
                spellCheck={false}
                autoCapitalize="none"
                disabled={save.isPending}
                value={draft.autoReviewBranches}
                onChange={(event) => {
                  const text = event.target.value;
                  setDraft((current) => ({ ...current, autoReviewBranches: text }));
                }}
              />
              <div>
                <div id="auto-review-branches-hint" className="text-base text-text-muted">
                  <p>只自动审查要合入这些分支的 PR，其他 PR 可手动重跑。</p>
                  <p>一行一条。* 匹配除 / 以外的任意字符，如 release/*；** 可以跨 /。</p>
                </div>
                {/* 容器常驻,里面的话出现时读屏才播报。 */}
                <div id="auto-review-branches-status" role="status" className="text-base">
                  {autoBranches?.length === 0 ? (
                    <p className="mt-1.5 text-danger">至少填一条分支，或改回“所有分支”。</p>
                  ) : null}
                  {unknownAutoBranches.length === 0 ? null : (
                    <p className="mt-1.5 text-warning">
                      仓库里目前没有这些分支：
                      {/* 一条一块:浏览器会在「-」后面折行,名字断成两截就不好核对拼写。标点跟着
                          名字走,不会掉到行首。 */}
                      {unknownAutoBranches.map((branch, index) => (
                        <span key={branch} className="inline-block max-w-full wrap-anywhere">
                          {branch}{index === unknownAutoBranches.length - 1 ? "。" : "、"}
                        </span>
                      ))}
                      请核对拼写，每行只写一条；分支建好后生效。
                    </p>
                  )}
                  {branches.isError ? (
                    <p className="mt-1.5 text-warning">分支列表读取失败，未核对分支是否存在。</p>
                  ) : null}
                </div>
              </div>
            </>
          )}
        </Section>

        <Section
          title={
            <>
              准入 Key
              <HelpTooltip label="准入 Key 说明" content="面板会自动维护 Hook 凭据，页面不会显示明文。" />
            </>
          }
          action={
            check.isPending ? (
              <StatusBadge tone="running">核对中…</StatusBadge>
            ) : check.isError ? (
              <StatusBadge tone="error">核对失败</StatusBadge>
            ) : issues.length === 0 ? (
              <StatusBadge tone="success">Hook 配置正常</StatusBadge>
            ) : (
              <StatusBadge tone="warning">{issues.length} 处差异</StatusBadge>
            )
          }
        >
          <Kv label="代次">
            <span className="font-mono tabular-nums">
              {check.data === undefined ? "…" : check.data.expectedGenerations.join(" / ")}
            </span>
          </Kv>
          {issues.map((issue) => (
            <Kv key={issue.message} label={issue.message}>
              <span className="text-text-muted">{issue.action}</span>
            </Kv>
          ))}
          <Button
            variant="soft"
            color="gray"
            size={{ initial: "3", sm: "2" }}
            className="mt-0.5 self-start"
            disabled={rotate.isPending}
            onClick={() => rotate.mutate()}
          >
            {rotate.isPending ? "轮转中…" : issues.length > 0 ? "轮转并修复" : "轮转 Key"}
          </Button>
        </Section>

        {/* 工作副本的状态(issue #184)。就绪即之后的审查与 diff 都不必等 clone。 */}
        <Section title="工作副本">
          <div>
            {repo.worktree.state === "preparing" ? (
              <StatusBadge tone="running">工作副本准备中…</StatusBadge>
            ) : repo.worktree.state === "ready" ? (
              <StatusBadge tone="success">工作副本就绪</StatusBadge>
            ) : repo.worktree.state === "failed" ? (
              <StatusBadge tone="error">工作副本准备失败</StatusBadge>
            ) : (
              <StatusBadge tone="warning">工作副本未准备</StatusBadge>
            )}
          </div>
          {/* 副本没备好时说清楚原因,并给出准备入口:权限与注册、移除同一格。 */}
          {repo.worktree.state === "failed" || repo.worktree.state === "unknown" ? (
            <>
              <p className="text-base text-text-muted">
                {repo.worktree.failure
                  ?? "该仓库尚未准备工作副本。准备完成后，审查、代码差异和分支列表可直接使用本地副本。"}
                {repo.worktree.checkedAt === null
                  ? null
                  : `(${localMinute(repo.worktree.checkedAt)})`}
              </p>
              <Button
                variant="solid"
                size={{ initial: "3", sm: "2" }}
                className="self-start"
                disabled={prepareWorktree.isPending}
                onClick={() => prepareWorktree.mutate()}
              >
                {prepareWorktree.isPending ? "准备中…" : "准备工作副本"}
              </Button>
            </>
          ) : null}
        </Section>
      </div>

      {/* 配置的动作条固定在底部:上面两块是表单,准入 Key 与工作副本是各自的动作。
          它是浮层这一列的末项,滚动只发生在中间那段,所以不再需要 `sticky`。取消在前、
          保存在后、整组靠右,与注册仓库、发起范围审查两处弹窗同一个顺序。 */}
      <div className="mt-4 flex shrink-0 flex-wrap items-center gap-3 border-t border-line pt-4">
        {dirty ? <span className="text-base text-text-muted">有未保存改动</span> : null}
        <div className="ml-auto flex shrink-0 gap-3">
          <Button
            variant="soft"
            color="gray"
            size={{ initial: "3", sm: "2" }}
            disabled={save.isPending}
            onClick={onRequestClose}
          >
            取消
          </Button>
          <Button
            variant="solid"
            size={{ initial: "3", sm: "2" }}
            disabled={!dirty || save.isPending || modelsBlocked || autoBranches?.length === 0}
            onClick={() => save.mutate()}
          >
            {save.isPending ? "保存中…" : "保存"}
          </Button>
        </div>
      </div>
    </Dialog.Content>
  );
}

/**
 * 右栏头部的「重跑 PR」(issue #195):输一个 PR 编号,在选中的这个仓库上再跑一轮。
 * 按 `review:rerun` 出现,由调用方决定渲不渲染。
 */
export function RerunPullRequest({
  repo,
  onFeedback,
}: {
  repo: { owner: string; repo: string };
  onFeedback: (feedback: Feedback) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pullNumber, setPullNumber] = useState("");
  const [directive, setDirective] = useState("");
  const [fullReview, setFullReview] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const content = useRef<HTMLDivElement>(null);
  const rerun = useMutation({
    mutationFn: rerunRequest,
    onSuccess: (text) => {
      onFeedback({ text, isError: false });
      setOpen(false);
      setPullNumber("");
      // 指令一并清空:它只属于刚发出去的那一轮,留在框里下次会被顺手带上。
      setDirective("");
      // 模式同律:下一次重跑仍从「只复核」起步。
      setFullReview(false);
    },
    // 失败写在浮层里;请求还在路上时人已经关掉浮层的那一档,才写到页面那条提示上。
    onError: (error: Error) => {
      if (!open) onFeedback({ text: error.message, isError: true });
    },
  });

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    const number = Number(pullNumber);
    const valid = Number.isSafeInteger(number) && number > 0;
    setInvalid(!valid);
    if (!valid) {
      rerun.reset();
      return;
    }
    const trimmed = directive.trim();
    // 提交键随即禁用,焦点留在它身上会掉到 body:先交给浮层本身,成功关闭后由浮层还给触发键。
    content.current?.focus();
    rerun.mutate({
      owner: repo.owner,
      repo: repo.repo,
      pullNumber: number,
      ...(trimmed === "" ? {} : { directive: trimmed }),
      mode: fullReview ? "full" : "verdict-only",
    });
  };

  const problem = invalid ? "PR 编号必须是正整数。" : (rerun.error?.message ?? null);

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setInvalid(false);
          if (!rerun.isPending) rerun.reset();
        }
        setOpen(next);
      }}
    >
      <Popover.Trigger>
        <Button variant="soft" color="gray" size={{ initial: "3", sm: "2" }}>
          重跑 PR
        </Button>
      </Popover.Trigger>
      {/* 工具行里只留这颗按钮:三个控件平铺会把整行挤到换行,而自由文本框贴着
          筛选 chips 会被读成筛选器。表单收进 Popover,字段名义由可见 label 承担。 */}
      <Popover.Content ref={content} width="300px" align="end">
        <form onSubmit={submit} className="flex flex-col gap-3" aria-busy={rerun.isPending}>
          <label className="flex flex-col gap-1.5">
            <Text size="1" color="gray">
              PR 编号
            </Text>
            <TextField.Root
              size={{ initial: "3", sm: "2" }}
              placeholder="如：42"
              inputMode="numeric"
              value={pullNumber}
              onChange={(event) => setPullNumber(event.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <Text size="1" color="gray">
              本轮指令（选填）
            </Text>
            <TextField.Root
              size={{ initial: "3", sm: "2" }}
              placeholder={RUN_DIRECTIVE_PLACEHOLDER}
              maxLength={500}
              value={directive}
              onChange={(event) => setDirective(event.target.value)}
            />
            <p className="text-sm text-text-muted">{RUN_DIRECTIVE_HINT}</p>
          </label>
          {/* 默认只复核历史(issue #242):清历史是重跑的常态,整段范围再审一遍不是。 */}
          <div className="flex flex-col gap-1.5">
            <Text
              as="label"
              size="2"
              className="flex cursor-pointer items-center gap-2"
            >
              <Checkbox
                checked={fullReview}
                onCheckedChange={(checked) => setFullReview(checked === true)}
              />
              完整审查
            </Text>
            <p className="text-sm text-text-muted">
              {FULL_REVIEW_HINT}。指令只作用于这一轮；要长期生效的要求请录进知识集。
            </p>
          </div>
          <FeedbackCallout feedback={problem === null ? null : { text: problem, error: true }} />
          {/* 触屏上点浮层外收起是唯一出口,人看不见它;给一个明说的「取消」(issue #378)。 */}
          <Flex justify="end" gap="2" mt="1">
            <Popover.Close>
              <Button type="button" variant="soft" color="gray" size={{ initial: "3", sm: "2" }}>
                取消
              </Button>
            </Popover.Close>
            <Button size={{ initial: "3", sm: "2" }} type="submit" disabled={rerun.isPending}>
              {rerun.isPending ? "触发中…" : "重新运行"}
            </Button>
          </Flex>
        </form>
      </Popover.Content>
    </Popover.Root>
  );
}

/** 搜索结果的一条。不可选的两类照样返回，`reason` 说明缺少的条件。 */
type RepoSearchResult = {
  repoId: number;
  owner: string;
  repo: string;
  registered: boolean;
  admin: boolean;
  reason?: string;
};

type RepoSearch = {
  state: "empty-query" | "no-match" | "ok";
  total: number;
  truncated: boolean;
  results: RepoSearchResult[];
};

/** 输入暂停一段时间后才发搜索请求，避免每次按键都触发 Gitea 查询。 */
const SEARCH_DEBOUNCE_MS = 250;

/**
 * 注册仓库(issue #70):输入关键词搜索当前凭据可访问的仓库并直接选择，不必先去 Gitea 上把
 * owner 与 repo 复制下来。手动输入已删除——当前凭据无法访问的仓库即使输入也无法通过注册时的
 * 权限检查,留个兜底只会把「搜不到」的问题推迟到注册那一刻才暴露。
 *
 * 搜索经本服务代理(`GET /api/repos/search`),浏览器不直连 Gitea。已注册与
 * 无 admin 权限两类照样列出、只是置灰:过滤掉会让人明知仓库存在却搜不到。
 */
function RegisterDialogContent({
  onDone,
}: {
  onDone: (repo: { owner: string; repo: string }) => void;
}) {
  const [query, setQuery] = useState("");
  const debounced = useDebounced(query, SEARCH_DEBOUNCE_MS);
  const [picked, setPicked] = useState<RepoSearchResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const search = useQuery({
    queryKey: ["repo-search", debounced],
    queryFn: () => fetchJson<RepoSearch>(`/repos/search?q=${encodeURIComponent(debounced)}`),
    enabled: debounced.trim() !== "",
  });

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (picked === null) return;
    setBusy(true);
    setError(null);
    try {
      // 入参一字未改:仍是 owner 与 repo,repoId 由服务端在权限检查那一次请求里读出。
      // 新仓库一律跟随全局,要自定义在行操作的「配置」里切两态开关。
      const response = await api("/repos", {
        method: "POST",
        body: JSON.stringify({ owner: picked.owner, repo: picked.repo }),
      });
      if (!response.ok) {
        setError(await errorText(response));
        return;
      }
      onDone({ owner: picked.owner, repo: picked.repo });
    } catch {
      setError("暂时无法连接服务，请稍后重试。");
    } finally {
      setBusy(false);
    }
  }

  const data = search.data;
  return (
    <Dialog.Content aria-describedby={undefined} maxWidth="640px" maxHeight="calc(100dvh - 2rem)" size={{ initial: "2", sm: "3" }}>
        <form onSubmit={submit} className="flex min-h-0 flex-col gap-3" aria-busy={busy}>
          <Dialog.Title size="4" mb="1" className="pr-9">注册仓库</Dialog.Title>
          {/* cmdk 自带的过滤按标签文本再筛一次,而结果已经是 Gitea 按关键字搜回来的。 */}
          <Command
            shouldFilter={false}
            aria-busy={search.isPending && debounced.trim() !== ""}
            className="rounded-md border border-card-line"
          >
            <CommandInput
              aria-label="搜索可访问的仓库"
              placeholder="搜索仓库（owner 或仓库名）"
              value={query}
              // 搜索词一变就丢掉选中项:留着的话改词到无结果再回车,提交的会是上一次
              // 选中的那个仓库,而列表里已经看不见它了。
              onValueChange={(next) => {
                setQuery(next);
                setPicked(null);
              }}
              autoFocus
            />
            <CommandList className="max-h-[300px]">
              {search.isError ? (
                <p role="alert" className="p-4 text-danger">
                  {(search.error as Error).message}
                </p>
              ) : search.isPending && debounced.trim() !== "" ? (
                <div className="flex flex-col gap-2 p-4" role="status" aria-live="polite" aria-busy="true">
                  <span className="sr-only">正在搜索仓库</span>
                  <Skeleton aria-hidden className="h-9" />
                  <Skeleton aria-hidden className="h-9" />
                  <Skeleton aria-hidden className="h-9" />
                </div>
              ) : data === undefined || debounced.trim() === "" ? (
                <Flex align="center" justify="center" className="min-h-40 px-4 py-6">
                  <p className="text-text-muted">输入关键词开始搜索可访问的仓库。</p>
                </Flex>
              ) : data.state === "no-match" ? (
                <Flex align="center" justify="center" className="min-h-40 py-6">
                  <EmptyState
                    title="没有匹配的仓库"
                    description="请确认 Gitea 中的 bot 账号已获得该仓库的访问权限。"
                    align="center"
                  />
                </Flex>
              ) : (
                <CommandGroup>
                  {data.results.map((row) => {
                    const identity = `${row.owner}/${row.repo}`;
                    const selectable = !row.registered && row.admin;
                    return (
                      <CommandItem
                        key={row.repoId}
                        value={identity}
                        disabled={!selectable}
                        onSelect={() => setPicked(row)}
                      >
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="break-all">
                            {identity}
                            {picked?.repoId === row.repoId ? (
                              <span className="ml-2 font-sans text-primary">已选</span>
                            ) : null}
                          </span>
                          {row.reason === undefined ? null : (
                            <span className="break-words text-sm text-text-muted">
                              {row.reason}
                            </span>
                          )}
                        </span>
                        <span className="shrink-0 text-sm text-text-muted">
                          仓库 ID {row.repoId}
                        </span>
                      </CommandItem>
                    );
                  })}
                </CommandGroup>
              )}
            </CommandList>
          </Command>
          {/* 只取第一页:剩下的靠继续输入缩小范围,面板不翻页。 */}
          {data?.truncated === true ? (
            <p className="text-sm text-warning">
              共 {data.total} 个匹配，当前显示前 {data.results.length} 个。继续输入以缩小范围。
            </p>
          ) : null}
          <p className="text-sm text-text-muted">
            新仓库默认使用审查策略中的模型组合；注册后可在行操作的「配置」中设置覆盖。
          </p>
          {error === null ? null : (
            <p role="alert" className="text-danger">
              {error}
            </p>
          )}
          <Flex gap="3" mt="1" justify="end" direction={{ initial: "column-reverse", sm: "row" }}>
            <Dialog.Close><Button type="button" variant="soft" color="gray" size={{ initial: "3", sm: "2" }}>
              取消
            </Button></Dialog.Close>
            <Button type="submit" variant="solid" size={{ initial: "3", sm: "2" }} disabled={busy || picked === null}>
              {busy ? "注册中…" : picked === null ? "注册" : `注册 ${picked.owner}/${picked.repo}`}
            </Button>
          </Flex>
        </form>
        <div className="absolute top-3 right-3">
          <Tooltip content="关闭注册仓库">
            <Dialog.Close>
              <IconButton
                variant="ghost"
                color="gray"
                size={{ initial: "3", sm: "1" }}
                className="pointer-coarse:box-border"
                aria-label="关闭注册仓库"
              >
                <Cross2Icon aria-hidden />
              </IconButton>
            </Dialog.Close>
          </Tooltip>
        </div>
      </Dialog.Content>
  );
}
