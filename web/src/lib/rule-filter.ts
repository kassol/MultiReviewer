/**
 * 知识集弹窗里按一句话筛条目、提案与草案的判据,与产品知识的 `filterKnowledge`
 * (`lib/products.ts`)同一口径:不分大小写,去掉首尾空白后为空即不筛。
 */

/** 一条可筛的东西露给筛选的那几格。`sources` 是出处的几段文字,由调用方翻成面板上的说法。 */
export type RuleFilterFields = {
  statement: string;
  /** 作用范围的 glob,空串即全仓库。 */
  scope: string;
  sources: readonly string[];
};

/** 反引号画成行内代码之后人就看不见它了:照屏幕上的字打出来的词也要匹配得上。 */
function normalize(text: string): string {
  return text.replaceAll("`", "").trim().toLowerCase();
}

/** 此刻有没有在筛。只打了空格不算。 */
export function isFiltering(query: string): boolean {
  return normalize(query) !== "";
}

/** 按陈述、作用范围与出处筛,次序不变。空范围按它在卡片上的说法「全仓库」匹配。 */
export function filterRules<T>(
  rows: readonly T[],
  query: string,
  fields: (row: T) => RuleFilterFields,
): T[] {
  const needle = normalize(query);
  if (needle === "") return [...rows];
  return rows.filter((row) => {
    const { statement, scope, sources } = fields(row);
    return [statement, scope === "" ? "全仓库" : scope, ...sources].some((text) =>
      normalize(text).includes(needle),
    );
  });
}

/** 全选那一颗:只动看得见的那些,被筛掉的勾选原样留着。 */
export function toggleVisible(
  picked: ReadonlySet<number>,
  visible: readonly number[],
  on: boolean,
): Set<number> {
  const next = new Set(picked);
  for (const id of visible) {
    if (on) next.add(id);
    else next.delete(id);
  }
  return next;
}
