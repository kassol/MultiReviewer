import { CrossCircledIcon, ExclamationTriangleIcon } from "@radix-ui/react-icons";
import { Callout, Spinner } from "@radix-ui/themes";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/theme-button";
import {
  republishEntry,
  republishOutcome,
  seenRepublish,
  withRepublishing,
  type SeenRepublish,
} from "@/lib/republish";
import { stageDetailQuery, type StageScope } from "@/lib/stage-queries";
import { roundNumbers } from "@/lib/stage-rounds";

import type { StageRunGroup } from "../../src/contracts/stages.ts";
import { send } from "./api.ts";
import { useStageSummary } from "./stage-summary.tsx";

/** 页头那条反馈;`takeFocus` 即这条出现时把焦点接过去。 */
export type StageFeedback = { text: string; isError: boolean; takeFocus?: boolean } | null;

const NO_COST = "不会重跑模型，也不产生模型费用。";

/**
 * 最新一轮的评论没发完时的补发(ADR 0037):原因、后果与动作摆在一处,两个 tab 都看得到,
 * 发完自己消失。首次发布与补发在这里是同一档「正在发布」:大批评论要发一分多钟,轮次此时
 * 已经结束,不说的话人会以为那些还不能处置的 Finding 就是最终结果。补发不弹确认:它可以重复
 * 执行、不花模型费用,后果已经写在按钮上方。
 *
 * 没有可说的时候什么都不画,但组件一直挂着:「又失败了」与「发完了」都要靠它记得上一次
 * 看到的状态。
 */
export function RepublishNotice({
  stageId,
  scope,
  groups,
  canRerun,
  onFeedback,
}: {
  stageId: string;
  scope: StageScope;
  groups: StageRunGroup[];
  /** 有 `review:rerun` 才补发得了;没有的人只看得到正在发布。 */
  canRerun: boolean;
  onFeedback: (feedback: StageFeedback) => void;
}) {
  const queryClient = useQueryClient();
  const entry = republishEntry(groups);
  const timeline = useStageSummary(scope).data?.timeline ?? [];
  const rounds = roundNumbers(timeline);
  const roundLabel = (runId: number): string => {
    const round = rounds.get(runId);
    return round === undefined ? "最新一轮" : `第 ${round} 轮`;
  };

  const root = useRef<HTMLDivElement>(null);
  const focusWithin = useRef(false);
  const seen = useRef<SeenRepublish | null>(null);
  const [failedAgain, setFailedAgain] = useState<{ stageId: string; runId: number } | null>(null);

  useEffect(() => {
    const before = seen.current;
    const outcome = republishOutcome(before, stageId, entry);
    seen.current = seenRepublish(stageId, entry);
    if (before === null || outcome === null) return;
    // 成败都重取:没发完的那次也可能已经回填了一部分评论,对应的 Finding 从此能处置。
    for (const key of [["stage-summary"], ["stages"], ["run"]]) {
      void queryClient.invalidateQueries({ queryKey: key });
    }
    if (outcome === "failed") {
      setFailedAgain({ stageId, runId: before.runId });
      return;
    }
    onFeedback({
      text: `${roundLabel(before.runId)}的评论已全部发到 Forge。`,
      isError: false,
      // 这一条刚从页面上消失,焦点原在它里面的话此刻已经掉到 body 上了。
      takeFocus: focusWithin.current && document.activeElement === document.body,
    });
    focusWithin.current = false;
    // 只认这一格的变化;轮次序号与回调换了都不是一次新的结果。
  }, [stageId, entry?.runId, entry?.republish]);

  const republish = useMutation({
    mutationFn: (runId: number) => send<{ republish: "running" }>(`/runs/${runId}/republish`, "POST"),
    onSuccess: async (_, runId) => {
      const { queryKey } = stageDetailQuery(stageId);
      // 点击之前就在路上的那次详情说的还是「可以补发」,晚到会被认成一次再次失败。
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData<{ groups: StageRunGroup[] }>(queryKey, (detail) =>
        detail === undefined ? detail : withRepublishing(detail, runId),
      );
      // 按钮随后消失,焦点交给这一条本身;人已经去了别处就不拽回来。
      const active = document.activeElement;
      if (active === document.body || root.current?.contains(active) === true) {
        root.current?.focus({ preventScroll: true });
      }
    },
    onError: (error: Error & { status?: number }) => {
      onFeedback({ text: error.message, isError: true });
      if (error.status === 409) void queryClient.invalidateQueries({ queryKey: ["stage-detail"] });
    },
  });

  if (entry === null || (entry.republish === "available" && !canRerun)) return null;
  const running = entry.republish === "running";
  const again = !running && failedAgain?.stageId === stageId && failedAgain.runId === entry.runId;

  return (
    <Callout.Root
      ref={root}
      tabIndex={-1}
      role={again ? "alert" : "status"}
      color={running ? "blue" : again ? "red" : "amber"}
      size="1"
      className="outline-none"
      onFocus={() => {
        focusWithin.current = true;
      }}
      onBlur={() => {
        // 切走浏览器窗口也会触发失焦,而焦点回来时仍在这里。
        if (document.hasFocus()) focusWithin.current = false;
      }}
    >
      <Callout.Icon>
        {running ? (
          <Spinner size="1" />
        ) : again ? (
          <CrossCircledIcon aria-hidden />
        ) : (
          <ExclamationTriangleIcon aria-hidden />
        )}
      </Callout.Icon>
      <Callout.Text className="font-semibold">
        {running
          ? `正在发布${roundLabel(entry.runId)}的评论`
          : again
            ? "发布没有完成，还有评论没发到 Forge"
            : `${roundLabel(entry.runId)}的评论没有全部发到 Forge`}
      </Callout.Text>
      {running || entry.failure === null ? null : (
        // 原因里可能是一整段地址:Callout 的列宽按内容取,只有 anywhere 能把它压回屏宽。
        <Callout.Text className="wrap-anywhere">{entry.failure}</Callout.Text>
      )}
      <Callout.Text>
        {running
          ? "可以离开这一页，发布会在后台继续。发完之前，还没发出的 Finding 暂时不能处置。"
          : again
            ? "可以补发，只发还缺的评论。"
            : "补发只发还缺的评论，已发出的不会重复。"}
        {running ? null : NO_COST}
      </Callout.Text>
      {running ? null : (
        <div>
          <Button
            type="button"
            variant="solid"
            // 不写 color 会跟着 Callout 变成琥珀或红;写了 blue,Radix 又在这一层换回它自带的蓝,
            // 盖掉根上覆写的主色,所以实底与 hover 两档在这里指回令牌。
            color="blue"
            size={{ initial: "3", sm: "2" }}
            className="[--accent-10:var(--v8-accent-hover)] [--accent-9:var(--v8-accent)] max-sm:w-full"
            disabled={republish.isPending}
            onClick={() => {
              onFeedback(null);
              republish.mutate(entry.runId);
            }}
          >
            {republish.isPending ? "提交中…" : "补发评论"}
          </Button>
        </div>
      )}
    </Callout.Root>
  );
}
