/*
 * 自动评审分支(CONTEXT.md)在仓库配置弹窗里的文本与清单互换。表单里是一段文本、一行一条;
 * 空白不可能出现在分支名里,因此任何空白都当分隔。
 */

/** 文本读成清单:去空行、去重,保持先后。 */
export function parseAutoReviewBranches(text: string): string[] {
  return [...new Set(text.split(/\s+/).filter((branch) => branch !== ""))];
}

/** 两份表单值是不是同一份。null 是「所有分支」,只与 null 相等;换行多少不算改动。 */
export function sameAutoReviewBranches(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return a === b;
  return parseAutoReviewBranches(a).join("\n") === parseAutoReviewBranches(b).join("\n");
}

/** 清单里仓库此刻没有的那些分支。带通配的不算:它本来就可以指还没建的分支。 */
export function unknownBranches(branches: readonly string[], existing: readonly string[]): string[] {
  return branches.filter((branch) => !branch.includes("*") && !existing.includes(branch));
}
