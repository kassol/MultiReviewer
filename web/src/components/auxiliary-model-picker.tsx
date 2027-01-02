/**
 * 辅助模型那一处引用的编辑控件(CONTEXT.md 辅助模型,issue #303)。审查策略页与仓库配置
 * 弹窗共用这一份:两处读的是 `GET /model-services` 同一份候选投影、同一套档位规则,各写
 * 一份就会在其中一处漏掉「只列这个模型支持的档位」。
 *
 * **它只负责选择**,与模型组合编辑器同律:模型服务、凭据与模型目录一律回模型服务页,
 * 这里不发任何写请求。
 */
import { CheckIcon, ChevronDownIcon } from "@radix-ui/react-icons";
import { Popover, Text } from "@radix-ui/themes";
import { useState } from "react";

import { HelpTooltip } from "@/components/help-tooltip";
import { Button } from "@/components/theme-button";
import { ThinkingLevelPicker } from "@/components/thinking-level-picker";
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { modelRefWithLevel } from "@/lib/model-ref";

import { useModelServices, type ModelRef } from "../model-services.ts";

/** 「不设」那一项的值。 */
const UNSET = "__unset";

export type AuxiliaryModelPickerProps = {
  /** 这份表单的前缀,同一页开两处时标签各指各的。 */
  id: string;
  value: ModelRef | null;
  onChange: (next: ModelRef | null) => void;
  /**
   * 给了就多一项「不设」,文案是它——审查策略页用它说清空着意味着什么。仓库配置弹窗不给:
   * 那一侧的「跟随全局」由段控件表达,自定义态必须选出一处。
   */
  emptyLabel?: string | undefined;
  disabled?: boolean | undefined;
};

export function AuxiliaryModelPicker({
  id,
  value,
  onChange,
  emptyLabel,
  disabled,
}: AuxiliaryModelPickerProps) {
  const [open, setOpen] = useState(false);
  const query = useModelServices();
  const candidates = query.data?.candidates ?? [];
  // 已经存下、此刻却不可用的那一处照样列出来:人要看得见它才换得掉。候选还没到时也先把
  // 它列上。
  const visible = candidates.filter(
    (candidate) => candidate.available || candidate.identity === value?.identity,
  );
  const options =
    value === null || visible.some((candidate) => candidate.identity === value.identity)
      ? visible.map((candidate) => candidate.identity)
      : [value.identity, ...visible.map((candidate) => candidate.identity)];
  const picked = candidates.find((candidate) => candidate.identity === value?.identity);
  const levels = picked?.runtime.thinkingLevels ?? [];
  const reason =
    value === null || picked?.available !== false
      ? null
      : picked.unavailableReasonText ?? "模型不可用";

  const pick = (next: string): void => {
    setOpen(false);
    if (next === UNSET) return onChange(null);
    // 新选进来的模型带它自己的第一档,与模型组合编辑器同一处规则。
    const first =
      candidates.find((candidate) => candidate.identity === next)?.runtime.thinkingLevels[0] ?? "off";
    return onChange(modelRefWithLevel(next, first));
  };

  return (
    <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-3">
      <Text as="label" htmlFor={`${id}-model`} size="2" weight="medium">模型</Text>
      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger>
          <Button
            id={`${id}-model`}
            type="button"
            variant="outline"
            color="gray"
            size={{ initial: "3", sm: "2" }}
            disabled={disabled === true}
            role="combobox"
            aria-expanded={open}
            className="w-full min-w-0 justify-between font-normal"
          >
            <span className={`min-w-0 truncate ${value === null && emptyLabel === undefined ? "text-text-muted" : ""}`}>
              {value?.identity ?? emptyLabel ?? "选择一个可用模型"}
            </span>
            <ChevronDownIcon aria-hidden className="shrink-0 text-text-muted" />
          </Button>
        </Popover.Trigger>
        <Popover.Content
          align="start"
          sideOffset={4}
          width="min(30rem, calc(100vw - 32px))"
          className="overflow-hidden p-0"
        >
          <Command
            defaultValue={value?.identity ?? UNSET}
            // 与模型组合那份清单同一条规则:每一段都要命中,不做模糊匹配。
            filter={(identity, search, keywords) => {
              const haystack = [identity, ...(keywords ?? [])].join(" ").toLowerCase();
              return search.toLowerCase().split(/\s+/).every((term) => haystack.includes(term)) ? 1 : 0;
            }}
          >
            <CommandInput placeholder="搜索模型或服务" aria-label="搜索模型" />
            <CommandList className="max-h-[320px] p-1">
              <CommandEmpty>没有匹配的模型</CommandEmpty>
              {emptyLabel === undefined ? null : (
                <CommandItem value={UNSET} keywords={[emptyLabel]} onSelect={() => pick(UNSET)}>
                  <CheckIcon aria-hidden className={value === null ? "opacity-100" : "opacity-0"} />
                  <span className="min-w-0 flex-1 wrap-anywhere">{emptyLabel}</span>
                </CommandItem>
              )}
              {options.map((identity) => {
                const model = candidates.find((candidate) => candidate.identity === identity);
                return (
                  <CommandItem
                    key={identity}
                    value={identity}
                    keywords={[model?.discovery.name ?? ""]}
                    onSelect={() => pick(identity)}
                  >
                    <CheckIcon aria-hidden className={identity === value?.identity ? "opacity-100" : "opacity-0"} />
                    <span className="min-w-0 flex-1 wrap-anywhere">{identity.slice(identity.indexOf(":") + 1)}</span>
                    <span className="max-w-[45%] shrink-0 truncate text-sm text-text-muted">
                      {identity.slice(0, identity.indexOf(":"))}
                    </span>
                  </CommandItem>
                );
              })}
            </CommandList>
          </Command>
        </Popover.Content>
      </Popover.Root>

      <div className="flex items-center gap-1">
        <Text
          as="label"
          {...(levels.length > 1 ? { htmlFor: `${id}-thinking` } : {})}
          size="2"
          weight="medium"
        >
          思考档位
        </Text>
        <HelpTooltip content="档位越高,这些 agent 想得越久,合并与知识任务也越慢越贵。" />
      </div>
      {value === null ? (
        <Text size="2" color="gray">先选模型</Text>
      ) : (
        <ThinkingLevelPicker
          levels={levels}
          value={value.thinkingLevel ?? "off"}
          onChange={(next) => onChange(modelRefWithLevel(value.identity, next))}
          identity={value.identity}
          size={{ initial: "3", sm: "2" }}
          triggerId={`${id}-thinking`}
          disabled={disabled}
        />
      )}

      {reason === null ? null : (
        <p className="col-span-2 text-xs text-danger">
          {value?.identity}：{reason}。到模型服务页恢复它,或在这里换一处。
        </p>
      )}
    </div>
  );
}
