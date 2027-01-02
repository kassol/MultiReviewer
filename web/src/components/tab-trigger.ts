/**
 * Tabs 激活指示条:2px 圆头、左右各缩进到文字边上(颜色在 styles.css)。限定在
 * data-[state=active] 是必须的——不限定的话 Tailwind 会给未激活项也生成一个空的
 * ::before 盒子,把 tab 的高度顶开。
 */
export const TAB_TRIGGER =
  "data-[state=active]:before:inset-x-2 data-[state=active]:before:h-0.5 data-[state=active]:before:rounded-t-full";
