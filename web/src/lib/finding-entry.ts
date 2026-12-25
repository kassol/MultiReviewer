/**
 * 窄屏 Finding 卡上那行入口的文案:点进侧滑还读得到什么。列表里的问题只露四行,影响、建议与
 * 各模型原文都不在卡上,这一行因此按这条 Finding 实际有的内容拼,不写没有的那几段。
 */
import type { StageSummaryFinding } from "../../../src/contracts/stage-summary.ts";

/** 影响或建议有内容:null(升级前没存)与空串(模型没给)都是没有这一段。 */
export function hasText(value: string | null): boolean {
  return value !== null && value !== "";
}

/** 「各模型原文」里有几段。只有一条归属又没有沿用的说法时没有这一区:它与正文逐字相同。 */
export function originalSaidCount(
  finding: Pick<StageSummaryFinding, "attributions" | "carried">,
): number {
  return finding.attributions.length <= 1 && finding.carried.length === 0
    ? 0
    : finding.attributions.length + finding.carried.length;
}

export function findingEntryLabel(
  finding: Pick<StageSummaryFinding, "impact" | "suggestion" | "attributions" | "carried">,
): string {
  const said = originalSaidCount(finding);
  const parts = [
    "全文",
    ...(hasText(finding.impact) ? ["影响"] : []),
    ...(hasText(finding.suggestion) ? ["建议"] : []),
    ...(said === 0 ? [] : [` ${said} 个模型原文`]),
  ];
  // 除了全文什么都没有:侧滑里多出来的只剩代码。
  if (parts.length === 1) parts.push("代码差异");
  return `${parts.slice(0, -1).join("、")}与${parts.at(-1)}`;
}
