import { Skeleton, Text } from "@radix-ui/themes";
import { lazy, Suspense, type ComponentProps } from "react";

import type { DateRangePicker } from "./date-range-picker.tsx";

/*
 * 日历连同 date-fns 有二十多 kB(gzip),提交选择器里只有选了「自定义日期」的人用得到,而选择器
 * 被首页、阶段、产品与会话几页静态引着。没取到时就地说一句:让它抛上去会把整张表单换成错误页。
 */
const Picker = lazy(() =>
  import("./date-range-picker.tsx").then(
    (module) => ({ default: module.DateRangePicker }),
    () => ({ default: PickerUnavailable }),
  ),
);

function PickerUnavailable() {
  return <Text as="p" role="alert" size="2" color="red">日期选择没有加载出来，请刷新页面后重试。</Text>;
}

export function LazyDateRangePicker(props: ComponentProps<typeof DateRangePicker>) {
  return (
    <Suspense fallback={<Skeleton aria-hidden className="h-10 w-60 max-w-full pointer-coarse:h-11" />}>
      <Picker {...props} />
    </Suspense>
  );
}
