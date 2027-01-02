import { CrossCircledIcon, ExclamationTriangleIcon } from "@radix-ui/react-icons";
import type { ComponentProps, ReactNode } from "react";

export type StatusTone = "neutral" | "running" | "success" | "warning" | "error";

const DOT = {
  neutral: "bg-neutral-dot",
  // 进行中走主色:它不是好也不是坏,是「还没有结论」,与三档语义色分开。
  running: "bg-primary motion-safe:animate-pulse",
  success: "bg-success-icon",
} as const;

/**
 * 跨页面状态的唯一视觉出口。领域组件继续决定状态含义,这里只统一颜色、图标和形状。
 *
 * 平常的状态是一颗圆点加灰字,要人处理的两档(警告、失败)才换成图标加彩字。不套底色:一屏
 * 几十行各挂一枚彩色胶囊时,真正要看的那一枚反而找不到。
 */
export function StatusBadge({
  tone,
  children,
  ...props
}: Omit<ComponentProps<"span">, "className"> & { tone: StatusTone; children: ReactNode }) {
  const urgent = tone === "warning" || tone === "error";
  const Icon = tone === "error" ? CrossCircledIcon : ExclamationTriangleIcon;
  return (
    <span
      {...props}
      className={`inline-flex items-center gap-1.5 text-sm font-medium whitespace-nowrap ${
        tone === "warning" ? "text-warning" : tone === "error" ? "text-danger" : "text-text-secondary"
      }`}
    >
      {urgent ? (
        <Icon aria-hidden className="size-3.5 shrink-0" />
      ) : (
        <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${DOT[tone]}`} />
      )}
      {children}
    </span>
  );
}
