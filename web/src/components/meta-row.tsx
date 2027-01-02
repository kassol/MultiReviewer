/** 元信息的一项:灰标签加值。几项排成一行、放不下再折,一条 Finding 的归属因此只占一两行高。 */
export function MetaRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 items-baseline gap-1.5 text-sm text-text-muted">
      <span className="shrink-0">{label}</span>
      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-text-secondary">{children}</div>
    </div>
  );
}
