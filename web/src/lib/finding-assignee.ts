/**
 * 指派与作者筛选的规则(CONTEXT.md 指派、行作者)。列表与代码差异侧滑共用同一张 Finding
 * 卡,候选人、筛选键与就地改缓存三件事各写一份就会对不上:筛「李四」看不到刚指派给他的
 * 那条,而页面不会报错。
 */
import type { FindingAssignment } from "../../../src/contracts/finding.ts";
import type { StageSummaryFinding } from "../../../src/contracts/stage-summary.ts";

type Attributed = {
  lineAuthor: { name: string } | null;
  assignee: { name: string } | null;
};

/** 行作者判不出来、也没有指派的那一档:与卡片上的「无法追溯」同一件事。 */
export const UNKNOWN_AUTHOR = "未知";

/** 这条 Finding 此刻归谁跟进:有指派归被指派的人,没有归行作者。 */
export function authorFilterKey(finding: Attributed): string {
  return finding.assignee?.name ?? finding.lineAuthor?.name ?? UNKNOWN_AUTHOR;
}

/**
 * 作者筛选的选项。并上当前选中的那个:他名下最后一条被指派走之后,少了这一项下拉会显示
 * 成空白,人看不出自己还停在哪个筛选上。`selected` 为 null 即没有按作者筛选。
 */
export function authorFilterOptions(
  findings: readonly Attributed[],
  selected: string | null,
): string[] {
  return [
    ...new Set([...findings.map(authorFilterKey), ...(selected === null ? [] : [selected])]),
  ].sort();
}

/** 这个阶段出现过的全部行作者,即指派候选的全集;同名不同邮箱合成一项,接口按姓名指派。 */
export function lineAuthorNames(findings: readonly Pick<Attributed, "lineAuthor">[]): string[] {
  return [
    ...new Set(findings.flatMap(({ lineAuthor }) => (lineAuthor === null ? [] : [lineAuthor.name]))),
  ].sort();
}

/**
 * 一条 Finding 的候选人:全集去掉它自己的行作者——选他等于取消指派,那件事只由页脚那一颗
 * 表达。当前被指派的人一定在:后续轮次重算行作者之后他可能已经不在全集里,也可能正好
 * 成了这条的行作者,两档都要让人看得到现在勾着谁。
 */
export function assigneeCandidates(authors: readonly string[], finding: Attributed): string[] {
  const others = authors.filter((name) => name !== finding.lineAuthor?.name);
  return finding.assignee === null
    ? others
    : [...new Set([...others, finding.assignee.name])].sort();
}

/** 指派成功后就地改阶段汇总里的那一条:整份汇总一兆多,不为改一格重取。 */
export function withAssignee<T extends { findings: StageSummaryFinding[] }>(
  summary: T,
  findingId: number,
  assignee: FindingAssignment | null,
): T {
  return {
    ...summary,
    findings: summary.findings.map((finding) =>
      finding.id === findingId ? { ...finding, assignee } : finding,
    ),
  };
}
