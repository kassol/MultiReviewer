import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { HLJSApi } from "highlight.js";
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import {
  CheckCircledIcon,
  ChevronDownIcon,
  CopyIcon,
  ExternalLinkIcon,
} from "@radix-ui/react-icons";
import { Badge, Skeleton, TextArea, Tooltip } from "@radix-ui/themes";
import { Collapsible } from "radix-ui";

import { CommitChip } from "@/components/commit-chip";
import { MetaRow } from "@/components/meta-row";
import { NoteLine } from "@/components/note";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/theme-button";
import { findingBrief, type FindingBriefContext } from "@/lib/finding-brief";
import { blockVisibility, diffBlocks, scrollShift } from "@/lib/diff-blocks";
import { blockMark, blockText, fillMarks } from "@/lib/diff-copy";
import { eagerHunks, hunkHeight } from "@/lib/eager-hunks";
import { findingDrafts } from "@/lib/finding-drafts";
import { hasText, originalSaidCount } from "@/lib/finding-entry";
import { isAnchorable } from "@/lib/finding-position";
import { languageOf, splitHighlightedLines, splitIndent } from "@/lib/highlight-lines";
import { localClock, localDay } from "@/lib/time";
import { useCopyFeedback } from "@/lib/use-copy-feedback";

import { fetchJson, send } from "./api.ts";
import { AssigneeLine, type AssignControl } from "./finding-assignee.tsx";
/*
 * 这几个组件渲染的一律是阶段汇总里的 Finding(issue #433):两个调用方(阶段汇总的列表
 * 与阶段详情的代码差异侧滑)传进来的都是它,而它带着行作者与 `placedRunId`——轮次自己
 * 那份投影没有这两格。直接引契约,不经 `stage-summary.tsx` 再导出一手:那个文件反过来
 * 引本文件。
 */
import type { StageSummaryFinding as StageFinding } from "../../src/contracts/stage-summary.ts";

/** `GET /runs/{id}/diff?file=` 的一个文件的 unified diff。 */
type RunFilePatch = { path: string; patch: string };

type DiffLine = {
  kind: "context" | "add" | "del";
  /** 旧文件一侧的行号;新增行为 null。 */
  oldLine: number | null;
  /** 新文件一侧的行号;删除行为 null。Finding 锚在这个号上。 */
  newLine: number | null;
  text: string;
};

type DiffHunk = { header: string; lines: DiffLine[] };

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * 解析一个文件的 unified diff。
 *
 * 自己解析而不引第三方:要的只是「每一行属于哪一侧、行号是多少」,这正是 hunk 头里
 * 那两个数字加逐行前缀的直接结果,而 Finding 锚定要的也只有新侧行号。
 */
function parseUnifiedDiff(patch: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | undefined;
  let oldLine = 0;
  let newLine = 0;

  for (const raw of patch.split("\n")) {
    const header = HUNK_HEADER.exec(raw);
    if (header !== null) {
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      current = { header: raw, lines: [] };
      hunks.push(current);
      continue;
    }
    // 第一个 hunk 之前是 `diff --git` 与两条路径行,渲染不需要它们。
    if (current === undefined) continue;
    // `\ No newline at end of file` 不占任何一侧的行。
    if (raw.startsWith("\\")) continue;
    if (raw.startsWith("+")) {
      current.lines.push({ kind: "add", oldLine: null, newLine, text: raw.slice(1) });
      newLine += 1;
      continue;
    }
    if (raw.startsWith("-")) {
      current.lines.push({ kind: "del", oldLine, newLine: null, text: raw.slice(1) });
      oldLine += 1;
      continue;
    }
    // 上下文行以一个空格起头;末尾那个空串来自收尾的换行,不是一行代码。
    if (raw === "") continue;
    current.lines.push({ kind: "context", oldLine, newLine, text: raw.slice(1) });
    oldLine += 1;
    newLine += 1;
  }

  return hunks;
}

/**
 * 面板处置一条 Finding。写 Forge 与落库都在服务端一次做完,备注为空即保留原有那条。
 */
async function disposeRequest(input: {
  id: number;
  disposition: "resolved" | "unresolved";
  note: string;
}): Promise<void> {
  const note = input.note.trim();
  await send(
    `/findings/${input.id}/${input.disposition === "resolved" ? "resolve" : "unresolve"}`,
    "POST",
    note === "" ? {} : { note },
  );
}

/** 面板处置写成了的那一刻告诉外层:卡片可能就此离开列表,列表要先记下焦点在不在它身上。 */
export type DisposedHandler = (id: number, disposition: "resolved" | "unresolved") => void;

const GUTTER_TINT = { add: "bg-success-tint", del: "bg-danger-tint", context: "" } as const;
const CODE_TINT = { add: "bg-success-tint/50", del: "bg-danger-tint/50", context: "" } as const;

const SEVERITY_COLOR = { P0: "red", P1: "amber", P2: "gray" } as const;

/** 已处置:人工与「已修复」自动处置都算。 */
export function findingDisposed(finding: StageFinding): boolean {
  return finding.disposition === "resolved" || finding.disposition === "fixed";
}

/**
 * 一个归属的原文(issue #278):谁说的挂谁的名下,整段留在「各模型原文」折叠区里。
 * 正文只呈现代表段那一份,这里是核对某个模型原话的地方,因此问题那一段照原样列出,
 * 不因为与代表段相同就省掉——省掉会让人以为这个模型没说过问题本身。
 */
function AttributionSaid({ said }: { said: StageFinding["attributions"][number] }) {
  return (
    <div className="flex flex-col gap-0.5 text-sm text-text-secondary">
      <span className="min-w-0 break-all font-mono">{said.model}</span>
      <p className="text-base leading-relaxed break-words">问题：<NoteLine text={said.description} /></p>
      {hasText(said.impact) ? <p className="text-base leading-relaxed break-words">影响：<NoteLine text={said.impact ?? ""} /></p> : null}
      {hasText(said.suggestion) ? <p className="text-base leading-relaxed break-words">建议：<NoteLine text={said.suggestion ?? ""} /></p> : null}
    </div>
  );
}

/**
 * 延续承接来的一段历史说法(issue #267):头一行写明是哪个模型在哪一轮的哪个 head 上说的、
 * 尚未针对新代码重新验证,再是它自己的问题、影响与建议。轮次写 Review Run 的 id:同一个
 * head 可以重跑出多轮,只写 head 定位不到那一轮。它不是本轮的归属,不署给给出新位置的
 * 模型。与 `AttributionSaid` 同一条规则:问题那一段照原样列出,影响与建议两段都没有内容
 * 也照样出块——正文是综合文本时,承接段的问题说法在这里是唯一能核对的原话。
 */
function CarriedSaid({ said }: { said: StageFinding["carried"][number] }) {
  return (
    <div className="flex flex-col gap-0.5 text-sm text-text-secondary">
      <p className="flex flex-wrap items-center gap-1.5">
        <span>沿用</span>
        <span className="min-w-0 break-all font-mono">{said.model}</span>
        <span>在 Review Run #{said.runId} /</span>
        <CommitChip sha={said.headSha} />
        <span>上的说法 · 尚未针对新代码重新验证</span>
      </p>
      <p className="text-base leading-relaxed break-words">问题：<NoteLine text={said.description} /></p>
      {hasText(said.impact) ? <p className="text-base leading-relaxed break-words">影响：<NoteLine text={said.impact ?? ""} /></p> : null}
      {hasText(said.suggestion) ? <p className="text-base leading-relaxed break-words">建议：<NoteLine text={said.suggestion ?? ""} /></p> : null}
    </div>
  );
}

/**
 * 各模型原文(issue #278):全部归属与延续承接来的历史说法,默认折叠。正文只有一份
 * 代表段,要核对某个模型的原话在这里展开。只有一条归属又没有承接段时不给这个入口
 * ——展开与正文逐字相同,是白按一下。
 */
function OriginalSaid({ finding }: { finding: StageFinding }) {
  if (originalSaidCount(finding) === 0) return null;
  return (
    <Collapsible.Root className="group/said flex flex-col gap-1.5">
      <Collapsible.Trigger
        type="button"
        className="flex cursor-pointer items-center gap-1.5 self-start text-sm text-text-secondary outline-none pointer-coarse:min-h-11 hover:text-text focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <span>各模型原文</span>
        <ChevronDownIcon
          aria-hidden
          className="size-4 shrink-0 transition-transform group-data-[state=open]/said:rotate-180"
        />
      </Collapsible.Trigger>
      <Collapsible.Content className="flex flex-col gap-1.5">
        {finding.attributions.map((said, index) => (
          <AttributionSaid key={`${said.model}-${index}`} said={said} />
        ))}
        {finding.carried.map((said, index) => (
          <CarriedSaid key={`carried-${said.runId}-${index}`} said={said} />
        ))}
      </Collapsible.Content>
    </Collapsible.Root>
  );
}

/**
 * 行作者(CONTEXT.md):这一行最后一次改动的 git author 与那次提交,「姓名 · 短 sha ·
 * 日期」一行。同名作者靠邮箱区分,邮箱放 Tooltip;判不出来时写明「无法追溯」,免得空
 * 白被读成页面坏了。短 sha 不做链接:本票不引入 Forge 的 commit 页地址。
 *
 * 作者取自相邻改动时在末尾补一句「相邻改动」(issue #241):落点这一行本身这一轮没改,
 * 不说明这一点,读的人会以为责任人指的是这一行。
 */
function LineAuthorLine({ lineAuthor }: { lineAuthor: StageFinding["lineAuthor"] }) {
  if (lineAuthor === null) {
    return <MetaRow label="行作者">无法追溯</MetaRow>;
  }
  return (
    <MetaRow label="行作者">
      <Tooltip content={lineAuthor.email}>
        <span tabIndex={0} className="break-all">
          {lineAuthor.name}
        </span>
      </Tooltip>
      <span aria-hidden>·</span>
      <CommitChip sha={lineAuthor.sha} />
      <span aria-hidden>·</span>
      <span className="tabular-nums">{localDay(lineAuthor.authoredAt)}</span>
      {lineAuthor.adjacent ? (
        <>
          <span aria-hidden>·</span>
          <span>相邻改动</span>
        </>
      ) : null}
    </MetaRow>
  );
}

/**
 * 严重度徽章与类别。已处置的那条把严重度换成绿勾:它不再等人排优先级。阶段列表的
 * 卡头与 diff 里的卡片共用这一份。
 */
export function FindingBadges({ finding }: { finding: StageFinding }) {
  return (
    <>
      {findingDisposed(finding) ? (
        <CheckCircledIcon className="size-4 shrink-0 text-success" aria-label="已处置" />
      ) : (
        <Badge color={SEVERITY_COLOR[finding.severity]} variant="soft" radius="small">
          {finding.severity}
        </Badge>
      )}
      <span className="text-sm text-text-muted">{finding.category}</span>
    </>
  );
}

/**
 * 正文的一段。正文是这张卡的内容,走主文字色;「影响」「建议」两个标签退一档。行宽封在
 * 56rem:内容轨不设上限之后,宽屏上一行一百多个汉字读不回行首。
 */
function BodyPart({
  label,
  text,
  resolved,
  struck = false,
}: {
  label?: string;
  text: string;
  resolved: boolean;
  /** 已处置的划线。只在没有标题可划时落到问题那一段上。 */
  struck?: boolean;
}) {
  return (
    <p
      className={`max-w-4xl text-md leading-relaxed break-words ${
        resolved ? "text-text-secondary" : "text-text"
      } ${struck ? "line-through" : ""}`}
    >
      {label === undefined ? null : (
        <span className="font-medium text-text-secondary">{label}：</span>
      )}
      <NoteLine text={text} />
    </p>
  );
}

/**
 * 「复制给 AI」:把这条 Finding 复制成一段能直接粘给外部 AI 的简报(`lib/finding-brief.ts`)。
 * 与处置分开放——复制是读出去,处置是写回来——也不跟 `commentId` 绑:只在 review 正文里
 * 发布过的那条同样值得拿去问。2 秒的反馈计时在 `useCopyFeedback`;剪贴板不可用时按钮写
 * 「复制失败」,旁边那枚徽章与读屏播报一起说结果。
 */
function CopyFindingBrief({
  finding,
  compact,
  primary,
  context,
}: {
  finding: StageFinding;
  /** 阶段列表收短的那张卡。 */
  compact: boolean;
  /** 侧滑里点进来的那一条:此刻屏上只有它在等人动手,复制给实心主色;列表里几十张卡一律次要。 */
  primary: boolean;
  /** 那一轮的 head:行号只对那一轮成立,简报里要说出来。 */
  context?: FindingBriefContext;
}) {
  const { copied, failed, copy } = useCopyFeedback({ resetFailed: true });

  return (
    <>
      <Button
        type="button"
        variant={primary && !copied && !failed ? "solid" : "soft"}
        {...(copied ? { color: "green" } : failed ? { color: "red" } : primary ? {} : { color: "gray" })}
        size={{ initial: "3", sm: "1" }}
        onClick={() => void copy(findingBrief(finding, context))}
        aria-label={`复制 ${finding.file}:${finding.line} 的 Finding 给 AI`}
      >
        {copied ? <CheckCircledIcon aria-hidden /> : <CopyIcon aria-hidden />}
        {copied ? "已复制" : failed ? "复制失败" : "复制给 AI"}
      </Button>
      {/* 键上的字只有两个字,2 秒一闪容易看漏;旁边多一枚状态徽章,颜色与图标一起说结果。收短
          的卡放不下,成功那一枚不画:它会把「无需处理」挤到下一行再弹回来。 */}
      {(copied && !compact) || failed ? (
        <span aria-hidden>
          <StatusBadge tone={copied ? "success" : "error"}>
            {copied ? "已复制到剪贴板" : "复制失败，请手动选择文本"}
          </StatusBadge>
        </span>
      ) : null}
      {/* 读屏只播报一次;上面那枚徽章是为了眼睛,不重复进无障碍树。 */}
      <span role="status" aria-live="polite" className="sr-only">
        {copied
          ? "简报到剪贴板了，可以直接粘给 AI。"
          : failed
            ? "复制失败，请手动选择文本。"
            : ""}
      </span>
    </>
  );
}

/** 焦点不在任何控件上:掉到了 body,或停在浮层容器本身。 */
function focusLost(): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || active.matches("[role=dialog]");
}

/**
 * 一条 Finding 的卡片:正文、严重度、类别、文件与行、跳到 Forge 看原版的链接,加上
 * 行内处置。它挂在 diff 的对应行下面,fallback 那一批则单独成段;阶段汇总把同一张
 * 卡片摆在自己的列表里——同一条 Finding 在两处显示成同一个样子,处置也是同一个动作。
 *
 * 处置成功后让轮次与阶段汇总那几份查询失效,进度条、列表与三个计数跟着一起变——它们
 * 是同一批 finding 行算出来的,只改本地状态会让几个数字对不上。
 */
export function FindingRow({
  finding,
  canDispose,
  assign,
  onDisposed,
  heading = true,
  compact = false,
  brief,
}: {
  finding: StageFinding;
  canDispose: boolean;
  /** 有 `finding:assign` 权限时给;不给时只显示已指派给谁。 */
  assign?: AssignControl;
  onDisposed?: DisposedHandler;
  /** 徽章与标题由卡片自己画。阶段列表的卡头已经画了这两样,那里传 false。 */
  heading?: boolean;
  /**
   * 只画动作那一段(阶段列表的窄屏卡):正文由卡头画,元信息在侧滑里读。与宽卡是同一个组件
   * 的两种画法,转屏时填到一半的原因因此还在。
   */
  compact?: boolean;
  /** 复制给 AI 时附带的场景信息(那一轮的 head),由调用页从阶段汇总的时间线里取。 */
  brief?: FindingBriefContext;
}) {
  const queryClient = useQueryClient();
  // 填到一半的原因不放在这张卡自己的状态里:侧滑里换条会把它卸载(`lib/finding-drafts.ts`)。
  const draft = useSyncExternalStore(findingDrafts.subscribe, () => findingDrafts.read(finding.id));
  useEffect(() => () => findingDrafts.leave(finding.id), [finding.id]);
  // 人工与自动两档都是已处置:划掉正文、给撤回动作。区别只在下面那行署名上。
  const autoDisposed = finding.disposition === "fixed";
  const resolved = findingDisposed(finding);
  // 草稿留着的这段时间里别人可能已经处置了它:那时只给撤回,再确认一次会盖掉人家的处置。
  const composing = draft !== undefined && !resolved;
  /*
   * 确认与取消那两颗键随填原因那一段一起消失,焦点会掉到 body(侧滑里是掉到浮层容器):收起
   * 之后还给「无需处理 / 撤回」那一颗。焦点此刻已经在别处的不抢。
   */
  const disposeButton = useRef<HTMLButtonElement>(null);
  const [collapsed, setCollapsed] = useState(0);
  useEffect(() => {
    if (collapsed === 0) return;
    const button = disposeButton.current;
    if (button !== null && (document.activeElement?.contains(button) ?? true)) {
      button.focus({ preventScroll: true });
    }
  }, [collapsed]);
  /*
   * 填原因那一段是这张卡上的动作展开的才聚焦输入框;因草稿还在而重新挂载的不抢焦点。触屏不聚焦:
   * 软键盘会盖住内容。撤回之后展开的(留着一份草稿),焦点还在原来那颗键上才接过来——那颗键此刻
   * 变成了「取消」,再按一次回车草稿就没了。
   */
  const noteInput = useRef<HTMLTextAreaElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const expandedBy = useRef<"open" | "undo" | null>(null);
  useLayoutEffect(() => {
    if (!composing) return;
    const by = expandedBy.current;
    expandedBy.current = null;
    if (by === null || window.matchMedia("(pointer: coarse)").matches) return;
    if (by === "open" || focusLost() || document.activeElement === cancelButton.current) {
      noteInput.current?.focus({ preventScroll: true });
    }
  }, [composing]);
  // 等结果时按过的那颗键是禁用的,焦点掉到 body:失败之后还给它,人已经放到别处的不抢。
  const confirmButton = useRef<HTMLButtonElement>(null);
  const [failures, setFailures] = useState(0);
  useEffect(() => {
    if (failures === 0 || !focusLost()) return;
    (confirmButton.current ?? disposeButton.current)?.focus({ preventScroll: true });
  }, [failures]);
  const dispose = useMutation({
    mutationFn: disposeRequest,
    onMutate: ({ id, disposition }) => findingDrafts.request(id, disposition, "sending"),
    onError: (error, { id, disposition }) => {
      findingDrafts.request(id, disposition, error);
      setFailures((count) => count + 1);
    },
    onSuccess: (_result, { id, disposition }) => {
      onDisposed?.(id, disposition);
      setCollapsed((count) => count + 1);
      if (disposition === "unresolved") expandedBy.current = "undo";
      findingDrafts.request(id, disposition, "succeeded");
      // 评审记录列表的行上带阶段汇总三个数,阶段页另读阶段汇总与打开的那一轮,处置改
      // 的是同一批行。
      for (const key of [
        ["stages"],
        ["stage-detail"],
        ["run"],
        ["stage-summary"],
      ]) {
        void queryClient.invalidateQueries({ queryKey: key });
      }
    },
  });

  // 确认那一步的失败跟着草稿走;撤回没有草稿,看这一次请求自己。
  const failure =
    (composing ? draft.error : null) ??
    (dispose.isError && dispose.variables.disposition === "unresolved" ? dispose.error.message : null);

  const forgeLink =
    compact || finding.commentHtmlUrl === null ? null : (
      <a
        href={finding.commentHtmlUrl}
        target="_blank"
        rel="noreferrer"
        aria-label={`在 Forge 查看 ${finding.file}:${finding.line} 的原始评论`}
        className="touch-link mr-1 inline-flex items-center gap-1 text-sm max-sm:basis-full text-text-secondary underline-offset-4 outline-none hover:text-text hover:underline focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        Forge 原评论
        <ExternalLinkIcon aria-hidden />
      </a>
    );

  return (
    // 正文在上,元信息与动作并成底下一行:归属与作者是核对时才看的,不该撑高一张卡。
    <div className={compact ? "px-4 pt-2 pb-3" : "px-4 pt-1.5 pb-3"}>
      <div className={`flex flex-col ${heading ? "gap-3 pt-1.5" : "gap-2.5"}`}>
        {compact ? null : (
          <div className="flex min-w-0 flex-col gap-1.5">
            {heading ? (
              <div className="flex flex-col gap-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <FindingBadges finding={finding} />
                </div>
                {finding.title === "" ? null : (
                  <p className={`text-lg font-semibold break-words ${resolved ? "text-text-secondary line-through" : ""}`}>
                    {finding.title}
                  </p>
                )}
              </div>
            ) : null}

            {/* 正文是代表段那一份问题 / 影响 / 建议(issue #278):几个模型报同一处时人要读的
                是一份说清楚的说法,谁报的退到下面那一行。 */}
            <BodyPart
              text={finding.description}
              resolved={resolved}
              struck={resolved && finding.title === ""}
            />
            {hasText(finding.impact) ? (
              <BodyPart label="影响" text={finding.impact ?? ""} resolved={resolved} />
            ) : null}
            {hasText(finding.suggestion) ? (
              <BodyPart label="建议" text={finding.suggestion ?? ""} resolved={resolved} />
            ) : null}

            <OriginalSaid finding={finding} />
          </div>
        )}
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-6 gap-y-2">
          {compact ? null : (
            <div className="flex min-w-0 flex-[1_1_24rem] flex-wrap items-center gap-x-4 gap-y-1">
              {/* 口头或在日志、API 里提到一条 Finding 时用的号,与地址上的 `finding=` 是同一个。放在
                  这一列而不放卡头:卡头整块是链接,里面的字选不中、复制不了。 */}
              <MetaRow label="编号">
                <span className="font-mono text-sm tabular-nums select-all">#{finding.id}</span>
              </MetaRow>

              {/* 归属一行(ADR 0015):报出它的模型全列出来,一个都不藏,但不再抢正文。 */}
              <MetaRow label="报出模型">
                {finding.models.map((model) => (
                  // 只写 model id:服务名前缀占掉一半宽度,全名在 `title` 与「各模型原文」里。
                  <span key={model} title={model} className="min-w-0 rounded-chip bg-fill px-1.5 py-px font-mono text-xs wrap-anywhere">
                    {model.slice(model.indexOf(":") + 1)}
                  </span>
                ))}
              </MetaRow>

              <LineAuthorLine lineAuthor={finding.lineAuthor} />
              <AssigneeLine finding={finding} {...(assign === undefined ? {} : { assign })} />

              {finding.continuedFrom === null ? null : (
                <MetaRow label="延续">
                  <a
                    href={finding.continuedFrom}
                    target="_blank"
                    rel="noreferrer"
                    className="touch-link text-primary underline underline-offset-4"
                  >
                    延续自上一处评论
                  </a>
                  <span>原位置代码已改写；复核判定该 Finding 仍在</span>
                </MetaRow>
              )}

              {/* 交接未完成(ADR 0025):旧评论还留在 Forge 上待关闭。摆在处置状态旁,读的人知道
                  这条在 Forge 上还有一条打开的旧评论,可以去处置;下一轮收尾会自动重试关闭。 */}
              {finding.handoffPending ? (
                <p className="text-sm text-warning">
                  交接未完成 · 旧评论尚未关闭，仍可在 Forge 上处置；下一轮 Review Run 收尾时重试关闭
                </p>
              ) : null}

              {autoDisposed ? (
                <MetaRow label="处置">
                  已修复 · 自动处置
                  {finding.disposedAt === null ? null : (
                    <>
                      {" · "}
                      <span className="tabular-nums">
                        {localDay(finding.disposedAt)} {localClock(finding.disposedAt)}
                      </span>
                    </>
                  )}
                </MetaRow>
              ) : finding.disposedBy === null ? null : (
                <MetaRow label="处置">
                  {resolved ? "无需处理" : "恢复为待处置"} · {finding.disposedBy} ·{" "}
                  <span className="tabular-nums">{localDay(finding.disposedAt!)} {localClock(finding.disposedAt!)}</span>
                </MetaRow>
              )}
              {finding.note === null ? null : (
                <MetaRow label="备注">
                  {/* 普通正文:套一层圆角底色时它看着像一颗能点的按钮。 */}
                  <span className="break-words text-text">{finding.note}</span>
                </MetaRow>
              )}
            </div>
          )}

          {/* 复制给 AI 与「无需处理」是一对:一条拿去改,一条决定不改。两者并排,复制在前。 */}
          {finding.commentId === null ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <CopyFindingBrief finding={finding} compact={compact} primary={heading} {...(brief === undefined ? {} : { context: brief })} />
              </div>
              <p className="basis-full text-sm text-text-secondary">
                {/* 两种没有行级评论:本来就只进正文的,与该有而这一轮还没发出去的(正在发布,或等补发)。 */}
                {finding.placement === "body"
                  ? "该 Finding 仅发布在 pull request review 正文中，未生成可处置的行级评论。"
                  : "该 Finding 的行级评论还没有发到 Forge，暂时不能在面板处置。"}
              </p>
            </>
          ) : (
            <div className={`flex flex-col gap-2 ${composing ? "basis-full" : ""}`}>
              {canDispose && composing ? (
                // 多行框:单行框里这句提示读到一半就被截掉。
                <TextArea
                  ref={noteInput}
                  size="1"
                  rows={2}
                  value={draft.text}
                  onChange={(event) => findingDrafts.write(finding.id, event.target.value)}
                  maxLength={500}
                  placeholder="只写为什么不用改（可选，只存面板）；代码已改的留给下一轮评审自动处置"
                  aria-label="无需处理的原因"
                />
              ) : null}
              <div className="flex flex-wrap items-center gap-2">
                {canDispose && composing ? (
                  <>
                    <Button
                      ref={confirmButton}
                      variant="solid"
                      size={{ initial: "3", sm: "1" }}
                      disabled={draft.sending}
                      onClick={() => dispose.mutate({ id: finding.id, disposition: "resolved", note: draft.text })}
                      aria-label={`确认将 ${finding.file}:${finding.line} 的 Finding 标记为无需处理`}
                    >
                      {draft.sending ? "确认中…" : "确认无需处理"}
                    </Button>
                    <Button
                      ref={cancelButton}
                      variant="ghost"
                      color="gray"
                      size={{ initial: "3", sm: "1" }}
                      highContrast
                      onClick={() => { findingDrafts.drop(finding.id); setCollapsed((count) => count + 1); }}
                      aria-label={`取消标记 ${finding.file}:${finding.line} 的 Finding 为无需处理`}
                    >
                      取消
                    </Button>
                  </>
                ) : (
                  <>
                    {forgeLink}
                    <CopyFindingBrief finding={finding} compact={compact} primary={heading} {...(brief === undefined ? {} : { context: brief })} />
                    {canDispose ? (
                      resolved ? (
                        <Button
                          ref={disposeButton}
                          variant="soft"
                          color="gray"
                          size={{ initial: "3", sm: "1" }}
                          highContrast
                          disabled={dispose.isPending}
                          onClick={() => dispose.mutate({ id: finding.id, disposition: "unresolved", note: "" })}
                          aria-label={`撤回 ${finding.file}:${finding.line} 的 Finding 的无需处理标记`}
                        >
                          撤回「无需处理」
                        </Button>
                      ) : (
                        <Button
                          ref={disposeButton}
                          variant="soft"
                          color="gray"
                          size={{ initial: "3", sm: "1" }}
                          highContrast
                          onClick={() => { expandedBy.current = "open"; findingDrafts.open(finding.id); }}
                          aria-label={`将 ${finding.file}:${finding.line} 的 Finding 标记为无需处理`}
                        >
                          无需处理
                        </Button>
                      )
                    ) : null}
                  </>
                )}
              </div>
            </div>
          )}

          {failure === null ? null : (
            <p role="alert" className="basis-full text-sm break-words text-danger">
              {failure}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * 一行代码的正文。行首缩进单独一截:窄屏按半宽画(见 `splitIndent`),桌面照原样。
 */
function CodeText({ text, html }: { text: string; html: string | undefined }) {
  const [indent, rest] = splitIndent(html ?? text);
  return (
    <>
      <span className="max-sm:text-[0.5em]">{indent}</span>
      {html === undefined ? (
        rest
      ) : (
        // highlight.js 的产出:源码里的 < > & 已由它转义,标签只有它自己加的 span。
        <span className="diff-code" dangerouslySetInnerHTML={{ __html: rest }} />
      )}
    </>
  );
}

/**
 * 挂在某一行下面的 Finding 卡片。焦点那一条(打开侧滑时点的那条)描一圈主色,
 * 人一眼看得出滚到的是哪一条。
 */
function FindingCells({
  findings,
  canDispose,
  assign,
  focusFindingId,
  briefFor,
}: {
  findings: readonly StageFinding[];
  canDispose: boolean;
  assign?: AssignControl;
  focusFindingId?: number;
  briefFor?: (finding: StageFinding) => FindingBriefContext;
}) {
  return (
    <>
      {findings.map((finding) => (
        <tr key={finding.id}>
          {/* 表格是 font-mono text-xs 的代码面,卡片是正文:字体与字号在这一格换回来,
              否则 Finding 的中文正文会被等宽字体撑开。卡片内嵌成一张独立的卡,读的人
              分得清哪里是代码、哪里是评论。 */}
          <td colSpan={3} className="bg-sunken px-3 py-2 max-sm:px-1.5 font-sans text-base whitespace-normal">
            {focusFindingId === undefined || finding.id === focusFindingId ? (
              <div
                className={`overflow-hidden rounded-lg border shadow-control [&>div]:border-t-0 ${
                  finding.id === focusFindingId
                    ? "border-primary bg-surface"
                    : "border-overlay-line bg-surface"
                }`}
              >
                <FindingRow
                  finding={finding}
                  canDispose={canDispose}
                  {...(assign === undefined ? {} : { assign })}
                  {...(briefFor === undefined ? {} : { brief: briefFor(finding) })}
                />
              </div>
            ) : (
              // 同文件的其它 Finding 收成一行(徽章 + 标题):侧滑回答的是「点进来的这一条指
              // 哪几行」,别的几条整张摊开会把代码挤出视野。点开仍是同一张卡,处置照旧行内做。
              <Collapsible.Root className="group/anchored overflow-hidden rounded-lg border border-overlay-line bg-surface shadow-control">
                <Collapsible.Trigger
                  type="button"
                  className="flex w-full cursor-pointer items-center gap-1.5 px-4 py-2 text-left outline-none pointer-coarse:min-h-11 hover:bg-sunken focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <FindingBadges finding={finding} />
                  <span
                    className={`min-w-0 flex-1 truncate pl-1 text-md font-medium ${
                      findingDisposed(finding) ? "text-text-secondary line-through" : ""
                    }`}
                  >
                    {hasText(finding.title) ? finding.title : <NoteLine text={finding.description} />}
                  </span>
                  <ChevronDownIcon
                    aria-hidden
                    className="size-4 shrink-0 text-text-secondary transition-transform group-data-[state=open]/anchored:rotate-180"
                  />
                </Collapsible.Trigger>
                <Collapsible.Content>
                  <FindingRow
                    finding={finding}
                    canDispose={canDispose}
                    {...(assign === undefined ? {} : { assign })}
                    heading={false}
                    {...(briefFor === undefined ? {} : { brief: briefFor(finding) })}
                  />
                </Collapsible.Content>
              </Collapsible.Root>
            )}
          </td>
        </tr>
      ))}
    </>
  );
}

/** 与自己无关的那几格一律收 `undefined`,`memo` 才挡得住换条时的整片重画。 */
type DiffRowsProps = {
  /** hunk 头;不是这个 hunk 的第一块时为 null。 */
  header: string | null;
  lines: readonly DiffLine[];
  /** 这一块的第一行在 hunk 里排第几,`highlighted` 按它取。 */
  firstLine: number;
  /** 整个 hunk 逐行的高亮结果。 */
  highlighted: readonly string[] | null;
  wholeFileAdded: boolean;
  /** 焦点行的行号,只给它所在的那一块。 */
  focusLine: number | undefined;
  focusRow: React.Ref<HTMLTableRowElement>;
  /** 按行号取 Finding,只给挂着 Finding 的块。 */
  byLine: ReadonlyMap<number, readonly StageFinding[]> | undefined;
  canDispose: boolean;
  assign: AssignControl | undefined;
  focusFindingId: number | undefined;
  briefFor: ((finding: StageFinding) => FindingBriefContext) | undefined;
};

/**
 * 一块 diff:一张表,挂在它里面的 Finding 各在自己锚定的那一行下面。
 *
 * 每一块一张表:一张大表的布局要把全部行算一遍,分表之后跳过的那些不参与。各表共用同一份
 * colgroup 加 table-fixed,列宽因此对齐。行号列的宽度是外层的 `--gutter`(按这个文件最大
 * 行号的位数算),不折行。
 */
const DiffRows = memo(function DiffRows({
  header,
  lines,
  firstLine,
  highlighted,
  wholeFileAdded,
  focusLine,
  focusRow,
  byLine,
  canDispose,
  assign,
  focusFindingId,
  briefFor,
}: DiffRowsProps) {
  return (
    <table className="w-full table-fixed border-collapse font-mono text-xs leading-5">
      <colgroup>
        {/* 窄屏收掉旧行号列:390px 上两列行号占掉四分之一,深缩进的代码一行折五六段。
            Finding 只锚新侧行号,删除行靠红底与 − 认。 */}
        <col className="w-[var(--gutter)] max-sm:w-0" />
        <col className="w-[var(--gutter)]" />
        <col />
      </colgroup>
      <tbody>
        {header === null ? null : (
          <tr className="bg-sunken">
            {/* hunk 头拆成两截:`@@ … @@` 的范围是机器读的,次级色;后面那段是 git 给的
                所在函数或类,人靠它认这一段在哪,走主文字色。 */}
            <td colSpan={3} className="border-y border-overlay-line px-3 py-1 whitespace-pre-wrap break-words text-text-secondary">
              {header.slice(0, header.indexOf("@@", 2) + 2)}
              <span className="text-text">{header.slice(header.indexOf("@@", 2) + 2)}</span>
            </td>
          </tr>
        )}
        {lines.map((line, index) => (
          <Fragment key={index}>
            <tr
              {...(line.newLine !== null && line.newLine === focusLine
                ? { ref: focusRow }
                : {})}
              // 细指针上悬停的那一行整行提一档:侧滑九百多像素宽,行号与代码隔得远。
              className="max-sm:scroll-mt-24 pointer-fine:hover:[&>td]:bg-accent-tint"
            >
              {/* 底色分两档:行号槽铺满 tint,代码格减半——改动在哪靠槽认,代码本身
                  保持好读。 */}
              <td className={`px-1.5 text-right align-top whitespace-nowrap tabular-nums text-text-secondary select-none max-sm:px-0 ${GUTTER_TINT[line.kind]}`}>
                {/* 列宽收到 0 而不是 display:none:整格拿掉会让后两格各往前挪一列,
                    代码落进 48px 的行号列里。 */}
                <span className="max-sm:hidden">{line.oldLine ?? ""}</span>
              </td>
              {/* 点进来的那条 Finding 锚的就是这一行:行号换主色底,卡片指哪一行不用猜。 */}
              <td
                className={`px-1.5 text-right align-top whitespace-nowrap tabular-nums select-none ${
                  line.newLine !== null && line.newLine === focusLine
                    ? "bg-accent-track font-semibold text-primary"
                    : `text-text-secondary ${GUTTER_TINT[line.kind]}`
                }`}
              >
                {line.newLine ?? ""}
              </td>
              <td
                className={`pr-2 pl-[calc(0.5rem+2ch)] -indent-[2ch] align-top whitespace-pre-wrap break-words max-sm:break-all text-text ${
                  wholeFileAdded ? "" : CODE_TINT[line.kind]
                }`}
              >
                <span className="inline-block w-[2ch] indent-0 select-none text-text-secondary">
                  {line.kind === "add" ? "+" : line.kind === "del" ? "−" : " "}
                </span>
                <CodeText
                  text={line.text}
                  html={highlighted?.[firstLine + index]}
                />
              </td>
            </tr>
            {line.newLine === null || byLine === undefined ? null : (
              <FindingCells
                findings={byLine.get(line.newLine) ?? []}
                canDispose={canDispose}
                {...(assign === undefined ? {} : { assign })}
                {...(focusFindingId === undefined ? {} : { focusFindingId })}
                {...(briefFor === undefined ? {} : { briefFor })}
              />
            )}
          </Fragment>
        ))}
      </tbody>
    </table>
  );
});

/** 往上找到真正在滚的那一层。 */
function scrollerOf(node: HTMLElement): HTMLElement | null {
  for (let parent = node.parentElement; parent !== null; parent = parent.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(parent).overflowY)) return parent;
  }
  return null;
}

/**
 * 上方的块从估的高度变成真的时,视口里的内容要留在原处。多数浏览器自己会做(overflow-anchor),
 * 不会的(Safari)在这里补:ResizeObserver 在排版之后、画出来之前回调,人看不到那一下跳动。
 */
function holdScroll(scroller: HTMLElement, elements: readonly Element[]) {
  const heights = new Map<Element, number>();
  // 已经按真实高度画出来的。占位与浏览器跳过的不在里面。
  const drawn = new Set<Element>();
  const sync = (): void => {
    for (const element of elements) {
      heights.set(element, element.getBoundingClientRect().height);
      if ((element as HTMLElement).style.contentVisibility === "visible") drawn.add(element);
    }
  };
  sync();
  const observer = new ResizeObserver((entries) => {
    const changes = entries.flatMap(({ target }) => {
      const { top, height: after } = target.getBoundingClientRect();
      const before = heights.get(target)!;
      if (before === after) return [];
      heights.set(target, after);
      return [{ target, top, before, after, drawn: drawn.has(target) }];
    });
    changes.sort((a, b) => a.top - b.top);
    const shift = scrollShift(scroller.getBoundingClientRect().top, changes);
    if (shift !== 0) scroller.scrollTop += shift;
    for (const { target } of changes) if (target.childElementCount > 0) drawn.add(target);
  });
  for (const element of elements) observer.observe(element);
  return {
    /** 刚主动滚到了某一行:以此刻的高度为准,不把它当成要补的变化。 */
    sync,
    near: (element: Element, inside: boolean): void => {
      if (!inside) drawn.delete(element);
      else if (element.childElementCount > 0) drawn.add(element);
    },
    disconnect: () => observer.disconnect(),
  };
}

/** 切出来的一块:属于哪个 hunk、从它的第几行起。 */
type PatchBlock = {
  hunk: DiffHunk;
  start: number;
  lines: readonly DiffLine[];
  newLines: readonly (number | null)[];
};

/**
 * 选区碰到没画的块时接管这一次复制,不接管的话中间那一截会静默丢掉。选区里的块全画着时不插手。
 * 规则在 `lib/diff-copy.ts`。
 *
 * 听在 document 上:Ctrl+A 与从侧滑标题起选的,事件不经过 diff 这一层。只写 `text/plain`:带格式
 * 的那一份得把没画的块真画出来,而粘代码的地方要的是纯文本。
 */
function copyWithPlaceholders(
  event: ClipboardEvent,
  elements: readonly HTMLElement[],
  blocks: readonly PatchBlock[],
): void {
  const selection = window.getSelection();
  if (event.defaultPrevented || event.clipboardData === null) return;
  if (selection === null || selection.isCollapsed) return;
  // 输入框里复制的是框里的字,与页面上的选区无关。
  if (event.target instanceof Element && event.target.closest("input, textarea") !== null) return;
  const missing = elements.flatMap((element, index) =>
    element.childElementCount === 0 && selection.containsNode(element, true)
      ? [
          {
            element,
            index,
            style: element.getAttribute("style") ?? "",
            height: element.getBoundingClientRect().height,
          },
        ]
      : [],
  );
  if (missing.length === 0) return;

  // 放标记、取文本、撤标记在同一次回调里做完,画面上看不到。高度先钉住,滚动位置才不动。
  for (const { element, index, height } of missing) {
    element.style.height = `${height}px`;
    element.style.contentVisibility = "visible";
    const table = document.createElement("table");
    table.insertRow().insertCell().textContent = blockMark(index);
    element.append(table);
  }
  const text = selection.toString();
  for (const { element, style } of missing) {
    element.replaceChildren();
    element.setAttribute("style", style);
  }

  event.clipboardData.setData(
    "text/plain",
    fillMarks(text, (index) => {
      const { hunk, start, lines } = blocks[index]!;
      return blockText(start === 0 ? hunk.header : null, lines);
    }),
  );
  event.preventDefault();
}

const NO_BLOCKS: ReadonlySet<number> = new Set();

/**
 * 滚动位置上下各一屏半之内的是哪几块(`lib/diff-blocks.ts`)。`container` 挂在各块的父节点上,
 * 主动滚到某一行之后调一次 `settled`。
 *
 * 滚远的退出去:一路滚到底而全留着的话,四万行最后还是都在页面上,关侧滑又要等几秒。占位沿用
 * 浏览器记下的实测高度,收回不动版面。选区起点与终点所在的块留着(只点了一下、还没拖出选区的
 * 也算:人可能滚远了再按住 Shift 点终点),收回会让那一端跳走;夹在中间的照收,复制时由
 * `copyWithPlaceholders` 补上。
 */
function useNearBlocks(enabled: boolean, blocks: readonly PatchBlock[]) {
  // 连同它算自哪一份 `blocks` 一起记:换了文件,旧的序号就不作数。
  const [near, setNear] = useState({ blocks, indexes: NO_BLOCKS });
  const hold = useRef<ReturnType<typeof holdScroll> | null>(null);
  const settled = useCallback(() => hold.current?.sync(), []);
  const container = useCallback(
    (node: HTMLDivElement | null) => {
      if (!enabled || node === null) return;
      const scroller = scrollerOf(node);
      const elements = [...node.children] as HTMLElement[];
      const indexOf = new Map<Element, number>(elements.map((element, index) => [element, index]));
      const inside = new Set<number>();
      if (scroller !== null && !CSS.supports("overflow-anchor", "auto")) {
        hold.current = holdScroll(scroller, elements);
      }
      const observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const index = indexOf.get(entry.target)!;
            if (entry.isIntersecting) inside.add(index);
            else inside.delete(index);
            hold.current?.near(entry.target, entry.isIntersecting);
          }
          const selection = window.getSelection();
          const ends = [selection?.anchorNode ?? null, selection?.focusNode ?? null];
          setNear((current) => {
            const indexes = new Set(inside);
            if (current.blocks === blocks) {
              for (const index of current.indexes) {
                if (ends.some((end) => elements[index]!.contains(end))) indexes.add(index);
              }
            }
            return { blocks, indexes };
          });
        },
        { root: scroller, rootMargin: "150% 0px" },
      );
      for (const element of elements) observer.observe(element);
      const onCopy = (event: ClipboardEvent): void => copyWithPlaceholders(event, elements, blocks);
      document.addEventListener("copy", onCopy);
      return () => {
        observer.disconnect();
        document.removeEventListener("copy", onCopy);
        hold.current?.disconnect();
        hold.current = null;
      };
    },
    [enabled, blocks],
  );

  return { container, settled, near: near.blocks === blocks ? near.indexes : NO_BLOCKS };
}

/**
 * 一个文件在某一轮 Review Range 里的 unified diff,同一文件的 Finding 各挂在自己锚定的
 * 那一行下面(issue #189 的 Finding 侧滑)。
 *
 * 只取这一个文件:侧滑回答的是「这条 Finding 指的是哪几行代码」,整轮几百个文件的列表
 * 在这里没有用处。锚不上的写明原因——把卡片藏起来等于把一条真实的 Finding 从面板上抹掉:
 * 只在 review 正文里的那些由卡片自己说明,文件不在这次改动里与行号落在 diff 之外的收在
 * 最上面一段。历史轮次的工作副本被清掉时服务端回 409,那句话同样摊在这里。
 *
 * 整个文件的 diff 一次全渲染,渲染成本按 hunk 隔离:每个 hunk 自成一张表,屏幕外的那些
 * 由浏览器跳过布局与绘制(`content-visibility: auto`)。当条 Finding 所在的那一个与它附近
 * 的不跳过(`lib/eager-hunks.ts`):它们的高度在滚动之前就是真的,落点一次到位。
 *
 * 超过 3000 行的另切成块(`lib/diff-blocks.ts`),滚到附近才画:几万行光是建出来就要几秒,
 * 跳过布局救不了,拆掉它们时还要再卡一次。
 *
 * `memo`:一个大文件上千行,换一条时页面会重渲染好几遍,而 diff 只该跟着焦点那一格重画一次。
 */
export const FilePatch = memo(function FilePatch({
  runId,
  path,
  findings,
  canDispose,
  assign,
  focusFindingId,
  briefFor,
}: {
  runId: number;
  path: string;
  /** 这个文件下的全部 Finding,含锚不上的那些。 */
  findings: readonly StageFinding[];
  canDispose: boolean;
  /** 有 `finding:assign` 权限时给,原样交给每张卡。 */
  assign?: AssignControl;
  /** 打开侧滑时点的那一条:滚到它锚定的行并高亮它。 */
  focusFindingId?: number;
  /** 复制给 AI 时附带的场景信息,按这一轮的阶段汇总算;给不出就只复制 Finding 本身。 */
  briefFor?: (finding: StageFinding) => FindingBriefContext;
}) {
  const patch = useQuery({
    queryKey: ["run-diff", runId, path],
    queryFn: () =>
      fetchJson<RunFilePatch>(`/runs/${runId}/diff?file=${encodeURIComponent(path)}`),
  });
  // patch 到手才有行可滚:锚定行是它渲染出来之后才存在的 DOM。
  const focusRow = useRef<HTMLTableRowElement>(null);

  const hunks = useMemo(
    () => (patch.data === undefined ? [] : parseUnifiedDiff(patch.data.patch)),
    [patch.data],
  );
  // 语法高亮:highlight.js 只在认得出语言的文件上按需加载(独立 chunk),到手之前与认不出的
  // 文件一样显示纯文本。一个 hunk 整段高亮再按行拆,跨行注释的第二行起仍是注释;hunk 的
  // 开头若落在一段跨行注释中间,那几行会被当成代码——hunk 之外的内容这里拿不到。
  const language = languageOf(path);
  const [hljs, setHljs] = useState<HLJSApi | null>(null);
  useEffect(() => {
    if (language === undefined) return;
    let live = true;
    void import("highlight.js/lib/common").then((module) => {
      if (live) setHljs(module.default);
    });
    return () => {
      live = false;
    };
  }, [language]);
  // 用到哪个 hunk 才高亮哪个:切了块的文件里,没滚到的不必算。
  const highlightedOf = useMemo(() => {
    const done = new Map<DiffHunk, string[] | null>();
    return (hunk: DiffHunk): string[] | null => {
      if (hljs === null || language === undefined) return null;
      let lines = done.get(hunk);
      if (lines === undefined) {
        // ponytail: 同步高亮,超过 3000 行的 hunk 直接不高亮;要覆盖它得挪进 worker。
        lines =
          hunk.lines.length > 3000
            ? null
            : splitHighlightedLines(
                hljs.highlight(hunk.lines.map((line) => line.text).join("\n"), {
                  language,
                  ignoreIllegals: true,
                }).value,
              );
        done.set(hunk, lines);
      }
      return lines;
    };
  }, [hljs, language, hunks]);
  const { rendered, wholeFileAdded, gutterDigits } = useMemo(() => {
    const newLines = new Set<number>();
    let onlyAdded = true;
    let maxLine = 0;
    for (const hunk of hunks) {
      for (const line of hunk.lines) {
        if (line.newLine !== null) newLines.add(line.newLine);
        if (line.kind !== "add") onlyAdded = false;
        maxLine = Math.max(maxLine, line.oldLine ?? 0, line.newLine ?? 0);
      }
    }
    return {
      rendered: newLines,
      // 整个文件都是新增(新文件)时,「哪几行是新的」不携带信息:代码格不铺绿,只留行号槽那
      // 一道,免得一整屏绿底。
      wholeFileAdded: onlyAdded,
      // 行号槽的宽度跟着这个文件最大的行号走:定宽 48px 装得下四位,两万多行的文件五位行号
      // 会在槽里折成两行。最少按四位留,小文件之间槽宽不跳。
      gutterDigits: Math.max(4, String(maxLine).length),
    };
  }, [hunks]);
  // 可锚定的判据同一份(issue #368 追加修复):行号落在这一轮渲染范围内,且位置就属于
  // 这一轮——位置属于别的轮次时行号即使落在范围内也不算,那是另一轮代码上的巧合。
  const byLine = useMemo(() => {
    const anchored = new Map<number, StageFinding[]>();
    for (const finding of findings) {
      if (!isAnchorable(finding, runId, rendered)) continue;
      anchored.set(finding.line, [...(anchored.get(finding.line) ?? []), finding]);
    }
    return anchored;
  }, [findings, runId, rendered]);
  const unanchored = findings.filter((finding) => !isAnchorable(finding, runId, rendered));
  const focusLine = findings.find((finding) => finding.id === focusFindingId)?.line;
  const { split, blocks } = useMemo(() => {
    const cut = diffBlocks(hunks.map((hunk) => hunk.lines.length));
    return {
      split: cut.split,
      blocks: cut.blocks.map(({ hunk, start, end }) => {
        const lines = hunks[hunk]!.lines.slice(start, end);
        return { hunk: hunks[hunk]!, start, lines, newLines: lines.map((line) => line.newLine) };
      }),
    };
  }, [hunks]);
  // 浏览器给屏幕上下各一屏半之内的 hunk 都做布局,焦点行在屏幕里,最远隔两屏半。
  const eager = useMemo(() => {
    // 切了块而焦点锚不上时停在文件开头:那几块也得一开始就在。
    const [first] = split ? rendered : [];
    return eagerHunks(
      blocks.map((block) => block.newLines),
      focusLine !== undefined && rendered.has(focusLine) ? focusLine : first,
      window.innerHeight * 2.5,
    );
  }, [split, blocks, rendered, focusLine]);
  const { container, settled, near } = useNearBlocks(split, blocks);
  // 画出来之前就滚好:放在 `useEffect` 里会先画一帧文件开头,再跳到那一行。
  useLayoutEffect(() => {
    // 窄屏落在上部(`scroll-mt` 在那一行上):影响与建议只在它下面这张卡里读得到,居中的话
    // 卡片从屏幕一半以下才开始。
    const narrow = window.matchMedia("(width < 40rem)").matches;
    focusRow.current?.scrollIntoView({ block: narrow ? "start" : "center" });
    settled();
    // 上一条 / 下一条落在同一个文件里时 patch 不变,变的只有焦点。
  }, [patch.data, focusFindingId, settled]);

  if (patch.isPending) {
    return (
      <div role="status" aria-live="polite">
        <span className="sr-only">正在加载文件代码差异</span>
        <Skeleton className="h-40" />
      </div>
    );
  }
  if (patch.isError) {
    return (
      <div className="overflow-hidden rounded-lg border border-overlay-line bg-surface shadow-control">
        <p className="bg-warning-tint px-3 py-1.5 text-sm text-warning">
          无法读取本轮代码差异：{(patch.error as Error).message}。以下 Finding 无法锚定到代码行。
        </p>
        {findings.map((finding) => (
          <FindingRow
            key={finding.id}
            finding={finding}
            canDispose={canDispose}
            {...(assign === undefined ? {} : { assign })}
            {...(briefFor === undefined ? {} : { brief: briefFor(finding) })}
          />
        ))}
      </div>
    );
  }

  return (
    <div className="overflow-hidden rounded-lg border border-overlay-line bg-surface shadow-control">
      {unanchored.length === 0 ? null : (
        <div className="border-b border-overlay-line">
          <p className="bg-warning-tint px-3 py-1.5 text-sm text-warning">
            {hunks.length === 0
              ? "该文件不在本轮变更范围内，以下 Finding 无法锚定到代码行。"
              : "以下 Finding 指向的代码行不在本轮变更范围内。"}
          </p>
          {unanchored.map((finding) => (
            <FindingRow
              key={finding.id}
              finding={finding}
              canDispose={canDispose}
              {...(assign === undefined ? {} : { assign })}
              {...(briefFor === undefined ? {} : { brief: briefFor(finding) })}
            />
          ))}
        </div>
      )}
      {hunks.length === 0 ? null : (
        <div
          ref={container}
          className="min-w-0"
          role="group"
          aria-label={`${path} 的代码差异`}
          style={{ "--gutter": `calc(${gutterDigits}ch + 0.75rem)` } as React.CSSProperties}
        >
          {blocks.map(({ hunk, start, lines, newLines }, index) => {
            const anchored = newLines.some((line) => line !== null && byLine.has(line));
            const visibility = blockVisibility({
              split,
              eager: index >= eager.first && index <= eager.last,
              near: near.has(index),
              anchored,
            });
            return (
              <div
                key={index}
                // 屏幕外的由浏览器跳过布局与绘制,滚到时再渲染;预留高度按行数乘一行的高度估,
                // `auto` 让它渲染过一次后改用实测值。不跳过的那几个也写预留高度:之后转成跳过
                // 或占位的,用的就是刚才的实测值。
                style={{
                  contentVisibility: visibility,
                  containIntrinsicSize: `auto ${hunkHeight(lines.length, start === 0)}px`,
                }}
                {...(visibility === "hidden" ? { "aria-hidden": true } : {})}
              >
                {visibility === "hidden" ? null : (
                  <DiffRows
                    header={start === 0 ? hunk.header : null}
                    lines={lines}
                    firstLine={start}
                    highlighted={highlightedOf(hunk)}
                    wholeFileAdded={wholeFileAdded}
                    focusLine={
                      focusLine !== undefined && newLines.includes(focusLine) ? focusLine : undefined
                    }
                    focusRow={focusRow}
                    byLine={anchored ? byLine : undefined}
                    canDispose={canDispose}
                    assign={anchored ? assign : undefined}
                    focusFindingId={anchored ? focusFindingId : undefined}
                    briefFor={anchored ? briefFor : undefined}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
});
