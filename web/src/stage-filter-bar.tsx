/**
 * 评审记录列表的筛选条。`sm` 起全部平铺;手机上只露搜索、「筛选」键与状态,其余收进弹层——
 * 五项全铺开会把列表第一行推出半屏。两种排法按视口只渲染一套:两套都渲染再用 CSS 藏的话,
 * 页面上会有两个搜索框各记各的草稿。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Cross2Icon, MagnifyingGlassIcon, MixerHorizontalIcon } from "@radix-ui/react-icons";
import {
  Badge,
  IconButton,
  Popover,
  SegmentedControl,
  Select,
  Spinner,
  Switch,
  TextField,
} from "@radix-ui/themes";

import { Button } from "@/components/theme-button";
import {
  DEFAULT_STAGE_LIST_FILTERS,
  isDefaultStageList,
  type StageListFilters,
} from "@/lib/stage-list-filters";
import { useMediaQuery } from "@/lib/use-media-query";

import { SummaryRate } from "./summary-rate.tsx";

const CONTROL_SIZE = { initial: "3", sm: "1" } as const;

const STATUS_OPTIONS = [
  ["active", "进行中"],
  ["closed", "已结束"],
  ["all", "全部"],
] as const;

const SOURCE_OPTIONS = [
  ["all", "全部来源"],
  ["pull-request", "pull request"],
  ["range-review", "范围审查"],
] as const;

/** 停下多久才搜。 */
const SEARCH_DELAY_MS = 250;
/** 与服务端的上限同一个数。 */
const SEARCH_CHARS = 100;

type Change = (next: Partial<StageListFilters>) => void;

function StatusControl({ value, onChange }: { value: StageListFilters["status"]; onChange: Change }) {
  return (
    <SegmentedControl.Root
      value={value}
      onValueChange={(next) => {
        const hit = STATUS_OPTIONS.find(([id]) => id === next);
        if (hit !== undefined) onChange({ status: hit[0] });
      }}
      size={CONTROL_SIZE}
      aria-label="按状态筛选"
      className="w-fit max-sm:w-full"
    >
      {STATUS_OPTIONS.map(([id, text]) => (
        <SegmentedControl.Item key={id} value={id}>{text}</SegmentedControl.Item>
      ))}
    </SegmentedControl.Root>
  );
}

function SourceSelect({ value, onChange }: { value: StageListFilters["source"]; onChange: Change }) {
  return (
    <Select.Root
      value={value}
      size={CONTROL_SIZE}
      onValueChange={(next) => {
        // Radix 在受控值换档时会多回调一次空串,认不出的一律不动。
        const hit = SOURCE_OPTIONS.find(([id]) => id === next);
        if (hit !== undefined) onChange({ source: hit[0] });
      }}
    >
      <Select.Trigger aria-label="按来源筛选" className="max-sm:w-full sm:w-[7.5rem]" />
      <Select.Content>
        {SOURCE_OPTIONS.map(([id, text]) => (
          <Select.Item key={id} value={id}>{text}</Select.Item>
        ))}
      </Select.Content>
    </Select.Root>
  );
}

/** 取值带前缀:登录名可以就叫 `all`。 */
const CREATOR_PREFIX = "name:";

function CreatorSelect({
  value,
  creators,
  onChange,
}: {
  value: string | null;
  creators: readonly string[];
  onChange: Change;
}) {
  // 只有一个人时没得筛;地址上已经带着创建人时仍要显示,不然清不掉。
  if (creators.length <= 1 && value === null) return null;
  const options = value === null || creators.includes(value) ? creators : [value, ...creators];
  return (
    <Select.Root
      value={value === null ? "all" : CREATOR_PREFIX + value}
      size={CONTROL_SIZE}
      onValueChange={(next) => {
        if (next === "all") onChange({ creator: null });
        else if (next.startsWith(CREATOR_PREFIX)) onChange({ creator: next.slice(CREATOR_PREFIX.length) });
      }}
    >
      <Select.Trigger
        aria-label="按创建人筛选"
        title={value ?? undefined}
        className="max-sm:w-full sm:w-[8.5rem]"
      />
      <Select.Content>
        <Select.Item value="all">全部创建人</Select.Item>
        {options.map((name) => (
          <Select.Item key={name} value={CREATOR_PREFIX + name}>{name}</Select.Item>
        ))}
      </Select.Content>
    </Select.Root>
  );
}

function PendingSwitch({ value, onChange }: { value: boolean; onChange: Change }) {
  return (
    <label className="flex items-center gap-1.5 text-base whitespace-nowrap pointer-coarse:min-h-11">
      <Switch size="1" checked={value} onCheckedChange={(pending) => onChange({ pending })} />
      只看待处置
    </label>
  );
}

/**
 * 搜索框。草稿记在这里,停下来或离开输入框才写进地址;输入法选词期间不写。离开就写是为了
 * 紧接着的那一次点击:等定时器的话,人点开一行之后它才跳,会把人从阶段页拉回列表。
 */
function StageSearch({
  value,
  searching,
  onChange,
}: {
  value: string;
  searching: boolean;
  onChange: Change;
}) {
  const [draft, setDraft] = useState(value);
  const [composing, setComposing] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  // 上一次写进地址的词。地址变成别的词就是从外面改的(恢复默认),草稿跟着换;是自己写的
  // 那一个则不动草稿——人可能已经接着往下打了。
  const sent = useRef(value);
  const change = useRef(onChange);
  change.current = onChange;

  useEffect(() => {
    if (value === sent.current) return;
    sent.current = value;
    setDraft(value);
  }, [value]);

  const commit = useCallback((text: string) => {
    const query = text.trim();
    if (query === sent.current) return;
    sent.current = query;
    change.current({ query });
  }, []);
  useEffect(() => {
    if (composing) return;
    const timer = window.setTimeout(() => commit(draft), SEARCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [draft, composing, commit]);

  return (
    <TextField.Root
      ref={input}
      size={CONTROL_SIZE}
      value={draft}
      maxLength={SEARCH_CHARS}
      placeholder="搜索标题或编号"
      aria-label="按标题或编号搜索审查阶段"
      className="min-w-0 max-sm:flex-1 sm:max-w-64 sm:min-w-44 sm:flex-[1_1_11rem]"
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => commit(draft)}
      onCompositionStart={() => setComposing(true)}
      onCompositionEnd={() => setComposing(false)}
    >
      <TextField.Slot side="left">
        {searching ? <Spinner size="1" /> : <MagnifyingGlassIcon aria-hidden />}
      </TextField.Slot>
      {draft === "" ? null : (
        <TextField.Slot side="right">
          <IconButton
            type="button"
            size="1"
            variant="ghost"
            color="gray"
            // ghost 默认按内容算尺寸,触屏的 44px 之外还会再加内边距,比输入框还高。
            className="box-border"
            aria-label="清空搜索"
            onClick={() => {
              setDraft("");
              commit("");
              input.current?.focus();
            }}
          >
            <Cross2Icon aria-hidden />
          </IconButton>
        </TextField.Slot>
      )}
    </TextField.Root>
  );
}

export function StageFilterBar({
  filters,
  creators,
  searching,
  onChange,
  onReset,
}: {
  filters: StageListFilters;
  /** 这个仓库里出现过的创建人,不随筛选变;列表还没读到或读取失败时没有。 */
  creators: readonly string[] | undefined;
  /** 带着搜索词的新结果还没到。 */
  searching: boolean;
  onChange: Change;
  /** 恢复默认并把焦点交给列表。 */
  onReset: () => void;
}) {
  const wide = useMediaQuery("(width >= 40rem)");
  // 一次读取失败不该让创建人那一格消失,沿用上一次读到的。换仓库时整条重新挂载,不会串。
  const lastCreators = useRef<readonly string[]>([]);
  if (creators !== undefined) lastCreators.current = creators;
  const knownCreators = lastCreators.current;
  // 恢复默认时搜索框整个换掉:还没写进地址的草稿也要一起丢,不然它随后又搜一次。
  const [resets, setResets] = useState(0);
  const dropSearchDraft = (): void => setResets((count) => count + 1);
  const search = (
    <StageSearch key={resets} value={filters.query} searching={searching} onChange={onChange} />
  );
  const status = <StatusControl value={filters.status} onChange={onChange} />;

  if (wide) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        {status}
        <SourceSelect value={filters.source} onChange={onChange} />
        <CreatorSelect value={filters.creator} creators={knownCreators} onChange={onChange} />
        <PendingSwitch value={filters.pending} onChange={onChange} />
        {search}
        {/* 默认条件下只藏不撤:它一出现就多折一行的话,列表会跟着跳。 */}
        <Button
          type="button"
          variant="ghost"
          color="gray"
          size="1"
          className={`m-0 shrink-0 ${isDefaultStageList(filters) ? "invisible" : ""}`}
          onClick={() => {
            dropSearchDraft();
            onReset();
          }}
        >
          恢复默认
        </Button>
        <div className="ml-auto shrink-0"><SummaryRate /></div>
      </div>
    );
  }

  const inside =
    Number(filters.source !== "all") + Number(filters.creator !== null) + Number(filters.pending);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        {search}
        <Popover.Root>
          <Popover.Trigger>
            <Button
              type="button"
              variant="outline"
              color="gray"
              size="3"
              className="shrink-0"
              aria-label={inside === 0 ? "筛选" : `筛选，已启用 ${inside} 项`}
            >
              <MixerHorizontalIcon aria-hidden />
              筛选
              {inside === 0 ? null : <Badge radius="full" variant="solid">{inside}</Badge>}
            </Button>
          </Popover.Trigger>
          {/* 底部让开 Tab 栏。 */}
          <Popover.Content
            align="end"
            width="min(20rem, calc(100vw - 2rem))"
            collisionPadding={{ top: 10, right: 16, bottom: 80, left: 16 }}
            aria-label="筛选评审记录"
          >
            <div className="flex flex-col gap-3">
              <SourceSelect value={filters.source} onChange={onChange} />
              <CreatorSelect value={filters.creator} creators={knownCreators} onChange={onChange} />
              <PendingSwitch value={filters.pending} onChange={onChange} />
              <div className="flex justify-end gap-3 border-t border-line pt-3">
                <Popover.Close>
                  <Button
                    type="button"
                    variant="soft"
                    color="gray"
                    size="3"
                    disabled={isDefaultStageList(filters)}
                    // 不走 `onReset`:它把焦点交给列表,而弹层关上时焦点该回到「筛选」键。
                    onClick={() => {
                      dropSearchDraft();
                      onChange(DEFAULT_STAGE_LIST_FILTERS);
                    }}
                  >
                    恢复默认
                  </Button>
                </Popover.Close>
                <Popover.Close>
                  <Button type="button" size="3">完成</Button>
                </Popover.Close>
              </div>
            </div>
          </Popover.Content>
        </Popover.Root>
      </div>
      {status}
    </div>
  );
}
