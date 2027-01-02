/** commit hash 的统一表面:等宽 + 中性底,列表副标题与详情面板头共用。 */
export function CommitChip({ sha }: { sha: string }) {
  return (
    <code className="rounded-chip bg-fill px-[5px] py-px font-mono text-xs font-normal text-text-secondary">
      {sha.slice(0, 7)}
    </code>
  );
}
