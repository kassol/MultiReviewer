/**
 * 元信息的一行:左边一格定宽的标签,右边是值。几行标签对齐成一列,读的人先扫标签
 * 再读值,不用逐行找冒号。
 */
export function MetaRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline gap-2 text-sm text-text-secondary">
      <span className="w-14 shrink-0">{label}</span>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-1 text-text">{children}</div>
    </div>
  );
}
