import { CheckIcon, ChevronDownIcon } from "@radix-ui/react-icons";
import { Popover, Spinner } from "@radix-ui/themes";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { MetaRow } from "@/components/meta-row";
import { Button } from "@/components/theme-button";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { assigneeCandidates, withAssignee } from "@/lib/finding-assignee";
import { localMinute } from "@/lib/time";
import { useMediaQuery } from "@/lib/use-media-query";

import type { FindingAssignment } from "../../src/contracts/finding.ts";
import type { StageSummary, StageSummaryFinding } from "../../src/contracts/stage-summary.ts";
import { send } from "./api.ts";

/** 弹层挂在 body 下,不在卡片的 DOM 里;列表判「焦点原在这张卡里」时按这一格认它。 */
export const ASSIGNEE_POPOVER_ATTRIBUTE = "data-assignee-popover";

/** 指派入口要的两样;没有 `finding:assign` 时整个不给,卡片只显示已指派给谁。 */
export type AssignControl = {
  /** 这个阶段出现过的全部行作者(`lineAuthorNames`)。 */
  authors: readonly string[];
  /** 服务端已收下、缓存还没改的那一刻:卡片可能就此离开列表,列表要先记下焦点在不在它身上。 */
  onAssigned?: (findingId: number, assignee: FindingAssignment | null) => void;
};

/** 由谁、何时指派。整段放不下就折到下一行,分隔点跟着它走,不悬在行尾。 */
function AssignedBy({ assignee }: { assignee: FindingAssignment }) {
  return (
    <span className="break-all text-text-secondary">
      <span aria-hidden className="mr-1.5">·</span>
      由 {assignee.assignedBy} 指派
      <span aria-hidden className="mx-1.5">·</span>
      <span className="whitespace-nowrap tabular-nums">{localMinute(assignee.assignedAt)}</span>
    </span>
  );
}

/**
 * 「指派给」那一行(CONTEXT.md 指派)。它紧跟在行作者下面:行作者是 git 事实,一个字不改,
 * 这一行说的是现在归谁。值本身就是入口,点开选人即提交。
 */
export function AssigneeLine({
  finding,
  assign,
}: {
  finding: StageSummaryFinding;
  assign?: AssignControl;
}) {
  const { assignee } = finding;
  if (assign === undefined) {
    if (assignee === null) return null;
    return (
      <MetaRow label="指派给">
        {/* 没有弹层可看全名,长姓名在这里折行而不截断。 */}
        <span className="font-medium break-all">{assignee.name}</span>
        <AssignedBy assignee={assignee} />
      </MetaRow>
    );
  }
  const candidates = assigneeCandidates(assign.authors, finding);
  // 整个阶段只有一位作者时每张卡都没有人可选,不摆一颗点不出东西的按钮。
  if (candidates.length === 0 && assignee === null) return null;
  return <AssigneePicker finding={finding} candidates={candidates} assign={assign} />;
}

function AssigneePicker({
  finding,
  candidates,
  assign,
}: {
  finding: StageSummaryFinding;
  candidates: string[];
  assign: AssignControl;
}) {
  const { assignee, lineAuthor } = finding;
  const queryClient = useQueryClient();
  const coarse = useMediaQuery("(pointer: coarse)");
  const [open, setOpen] = useState(false);
  const change = useMutation({
    mutationFn: (name: string | null) =>
      send<{ finding: { id: number; assignee: FindingAssignment | null } }>(
        `/findings/${finding.id}/assignee`,
        "PUT",
        { assignee: name },
      ),
    onSuccess: ({ finding: saved }) => {
      assign.onAssigned?.(saved.id, saved.assignee);
      const summaries = { queryKey: ["stage-summary"] };
      queryClient.setQueriesData<StageSummary>(summaries, (summary) =>
        summary === undefined ? summary : withAssignee(summary, saved.id, saved.assignee),
      );
      // 平时不重取。正好有一次重取在路上时它读到的可能是指派之前的库,回来会把刚改的盖掉。
      if (queryClient.isFetching(summaries) > 0) void queryClient.invalidateQueries(summaries);
    },
    onError: (error: Error & { status?: number }) => {
      // 409 即这条已被更后一轮折叠或延续,手上这份汇总过时了。
      if (error.status === 409) void queryClient.invalidateQueries({ queryKey: ["stage-summary"] });
    },
  });

  const submit = (name: string | null): void => {
    setOpen(false);
    // 选当前这个人不改变任何事,只关弹层。
    if (name !== (assignee?.name ?? null)) change.mutate(name);
  };
  const place = `${finding.file}:${finding.line}`;
  const pendingText = !change.isPending
    ? null
    : change.variables === null
      ? "正在取消指派…"
      : `正在指派给${change.variables}…`;

  return (
    <>
      <MetaRow label="指派给">
        <Popover.Root
          // 侧滑本身是模态 Dialog,弹层要自己接管焦点与滚动。
          modal
          open={open}
          onOpenChange={(next) => {
            if (next && change.isPending) return;
            if (next) change.reset();
            setOpen(next);
          }}
        >
          <Popover.Trigger>
            <Button
              type="button"
              variant="ghost"
              color="gray"
              highContrast
              size="1"
              className="-mr-1 max-w-full min-w-0 shrink"
              aria-busy={change.isPending}
              // 不用 disabled:弹层关闭后焦点要回到这颗按钮,disabled 会让它掉到 body。
              aria-disabled={change.isPending}
              aria-label={
                pendingText ??
                (assignee === null
                  ? `指派 ${place} 的 Finding，当前未指派`
                  : `更改 ${place} 的 Finding 的指派，当前指派给${assignee.name}`)
              }
            >
              {pendingText !== null ? (
                <>
                  <Spinner size="1" />
                  <span className="min-w-0 truncate text-text-secondary">{pendingText}</span>
                </>
              ) : (
                <>
                  <span
                    className={`min-w-0 truncate ${
                      assignee === null ? "text-text-secondary" : "font-medium text-text"
                    }`}
                  >
                    {assignee?.name ?? "未指派"}
                  </span>
                  <ChevronDownIcon aria-hidden className="shrink-0 text-text-muted" />
                </>
              )}
            </Button>
          </Popover.Trigger>
          <Popover.Content
            {...{ [ASSIGNEE_POPOVER_ATTRIBUTE]: "" }}
            align="start"
            sideOffset={6}
            className="w-72 max-w-[calc(100vw-2rem)] p-0"
            onOpenAutoFocus={(event) => {
              // 触屏上不聚焦搜索框:一打开就顶出软键盘,候选列表只剩两三行。
              if (!coarse) return;
              event.preventDefault();
              (event.currentTarget as HTMLElement).focus();
            }}
            onKeyDown={(event) => {
              // 侧滑在 window 上听 J / K 换 Finding;焦点在页脚或弹层容器上时不该漏过去。
              if (event.key === "j" || event.key === "k") event.stopPropagation();
            }}
          >
            <Command {...(assignee === null ? {} : { defaultValue: assignee.name })}>
              <CommandInput placeholder="搜索提交者" aria-label="搜索提交者" />
              <CommandList>
                <CommandEmpty>没有匹配的提交者</CommandEmpty>
                {candidates.map((name) => (
                  <CommandItem key={name} value={name} onSelect={() => submit(name)}>
                    <CheckIcon
                      aria-hidden
                      className={name === assignee?.name ? "opacity-100" : "opacity-0"}
                    />
                    <span className="min-w-0 flex-1 break-all">{name}</span>
                    {name === assignee?.name ? <span className="sr-only">当前指派</span> : null}
                  </CommandItem>
                ))}
              </CommandList>
            </Command>
            {/* 取消放在 Command 之外:放进列表会被默认选中,或者被搜索滤掉。 */}
            {assignee === null ? null : (
              <div className="border-t border-line p-1">
                <Button
                  type="button"
                  variant="ghost"
                  color="gray"
                  highContrast
                  size="2"
                  className="m-0 w-full justify-start text-left"
                  onClick={() => submit(null)}
                >
                  <span className="min-w-0 break-all whitespace-normal">
                    {lineAuthor === null ? "取消指派" : `取消指派，归回 ${lineAuthor.name}`}
                  </span>
                </Button>
              </div>
            )}
          </Popover.Content>
        </Popover.Root>
        {assignee === null || change.isPending ? null : <AssignedBy assignee={assignee} />}
      </MetaRow>
      {change.isError ? (
        <p role="alert" className="text-sm break-words text-danger">
          {change.variables === null ? "取消指派失败" : "指派失败"}：{change.error.message}
        </p>
      ) : null}
    </>
  );
}
