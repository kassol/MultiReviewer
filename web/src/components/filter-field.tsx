import { Cross2Icon, MagnifyingGlassIcon } from "@radix-ui/react-icons";
import { IconButton, TextField } from "@radix-ui/themes";
import { useRef } from "react";

/**
 * 长列表顶上的筛选框:左边放大镜,有字时右边一颗清空,后面跟「命中 / 总数」。样子与产品
 * 知识那一格相同(DESIGN.md 7.5),知识集弹窗的三个 tab 共用。
 */
export function FilterField({
  label,
  placeholder,
  value,
  onChange,
  matched,
  total,
}: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  /** 命中几条。没在筛时传 null,计数不画。 */
  matched: number | null;
  total: number;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
      <TextField.Root
        ref={input}
        size={{ initial: "3", sm: "2" }}
        className="min-w-[12rem] grow basis-full sm:max-w-[20rem] sm:basis-0"
        aria-label={label}
        placeholder={placeholder}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        <TextField.Slot side="left">
          <MagnifyingGlassIcon aria-hidden />
        </TextField.Slot>
        {value === "" ? null : (
          <TextField.Slot side="right">
            <IconButton
              type="button"
              size="1"
              variant="ghost"
              color="gray"
              aria-label="清空筛选"
              // 清完焦点回输入框:人是要重打一个词,不是要离开这一格。
              onClick={() => {
                onChange("");
                input.current?.focus();
              }}
            >
              <Cross2Icon aria-hidden />
            </IconButton>
          </TextField.Slot>
        )}
      </TextField.Root>
      <span role="status" className="font-mono text-sm tabular-nums text-text-muted">
        {matched === null ? null : `${matched} / ${total}`}
      </span>
    </div>
  );
}
