import type { ReactNode } from "react";

/**
 * 左栏的一段:一行小标题(可带计数与一个动作)加下面的行。直接落在页面底色上,不套卡——
 * 左栏是导航,白卡留给主区的内容。评审记录、产品、会话与模型服务四页共用。
 */
export function RailSection({
  title,
  count,
  action,
  children,
}: {
  title: string;
  count?: number | undefined;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-1">
      <div className="flex min-h-8 items-center justify-between gap-2 pl-3">
        <h2 className="flex min-w-0 items-baseline gap-1.5 text-base font-medium text-text-muted">
          <span className="truncate">{title}</span>
          {count === undefined ? null : <span className="tabular-nums">{count}</span>}
        </h2>
        {action}
      </div>
      {children}
    </section>
  );
}
