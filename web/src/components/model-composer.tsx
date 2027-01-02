/**
 * 全局模型组合与仓库模型覆盖共用的编辑器。它只消费 `GET /model-services` 的统一候选
 * 投影；模型服务、凭据、自动目录与模型补录都回模型服务页处理，这里不发任何服务写请求。
 */
import { Link } from "@tanstack/react-router";
import { Cross2Icon, MagnifyingGlassIcon } from "@radix-ui/react-icons";
import { Checkbox, IconButton, Select, Skeleton, TextField } from "@radix-ui/themes";
import { useEffect, useMemo, useState } from "react";

import { HelpTooltip } from "@/components/help-tooltip";
import { EmptyState } from "@/components/empty-state";
import { Button } from "@/components/theme-button";
import { ThinkingLevelPicker } from "@/components/thinking-level-picker";
import { modelRefWithLevel } from "@/lib/model-ref";
import { cn } from "@/lib/utils";

import {
  matchesModel,
  modelTraits,
  useModelServices,
  type ModelRef,
  type ModelServiceModel,
  type ThinkingLevel,
} from "../model-services.ts";

/** 服务筛选里「全部」那一项。provider 标识不含空格,撞不上。 */
const ALL_SERVICES = "all services";

type UnavailableSelection = {
  identity: string;
  reason: string;
  action: "/credentials";
};

export type ModelComposerValidity = {
  ready: boolean;
  unavailable: readonly UnavailableSelection[];
};

export type ModelComposerProps = {
  /** 当前模型组合，一项是一处模型引用:完整模型标识加它自己的思考档位。 */
  value: ModelRef[];
  onChange: (next: ModelRef[]) => void;
  /** 外部希望先看哪个 provider；省略即全部服务。 */
  provider?: string | undefined;
  /** 调用页只用它门禁本层保存；批次上限等无关写入不得被连坐。 */
  onValidityChange?: (validity: ModelComposerValidity) => void;
};

export function ModelComposer({ value, onChange, provider, onValidityChange }: ModelComposerProps) {
  const query = useModelServices();
  const [search, setSearch] = useState("");
  const [service, setService] = useState(provider ?? ALL_SERVICES);
  const services = query.data?.services ?? [];
  const candidates = query.data?.candidates ?? [];
  const picked = useMemo(() => new Set(value.map((ref) => ref.identity)), [value]);
  const candidateByIdentity = useMemo(
    () => new Map(candidates.map((candidate) => [candidate.identity, candidate])),
    [candidates],
  );
  /*
   * 一份跨服务的清单,按服务分段:人记得的是模型名,不该先猜它挂在哪个服务下。已选但此刻
   * 不可用的照样列出来,要看得见它才移得掉。
   */
  const matched = useMemo(
    () =>
      candidates
        .filter(
          (model) =>
            (model.available || picked.has(model.identity)) &&
            (service === ALL_SERVICES || model.provider === service) &&
            matchesModel(model, search.trim()),
        )
        .sort((left, right) => left.identity.localeCompare(right.identity)),
    [candidates, picked, service, search],
  );
  const providers = [...new Set(matched.map((model) => model.provider))];

  const validity = useMemo<ModelComposerValidity>(() => {
    const ready = query.isSuccess && query.data.candidates !== undefined;
    if (!ready) return { ready: false, unavailable: [] };
    const unavailable: UnavailableSelection[] = [];
    for (const { identity } of value) {
      const candidate = candidateByIdentity.get(identity);
      if (candidate?.available === true) continue;
      unavailable.push({
        identity,
        reason: candidate?.unavailableReasonText ?? "模型不可用",
        action: candidate?.unavailableAction ?? "/credentials",
      });
    }
    return { ready: true, unavailable };
  }, [candidateByIdentity, query.data?.candidates, query.isSuccess, value]);
  useEffect(() => onValidityChange?.(validity), [onValidityChange, validity]);

  const toggle = (identity: string): void => {
    if (picked.has(identity)) {
      onChange(value.filter((item) => item.identity !== identity));
      return;
    }
    // 新选进来的模型带它自己的第一档,与辅助模型控件同一处规则。
    const first = candidateByIdentity.get(identity)?.runtime.thinkingLevels[0] ?? "off";
    onChange([...value, modelRefWithLevel(identity, first)]);
  };

  // 档位挂在这一处引用上,不是模型的属性:同一个模型在全局与某个仓库覆盖里可以各选各的。
  // 选回「关闭」即把字段去掉,与从没设过等价,组合里因此不留一堆等同默认的值。
  const setLevel = (identity: string, level: ThinkingLevel): void => {
    onChange(
      value.map((item) => (item.identity === identity ? modelRefWithLevel(identity, level) : item)),
    );
  };

  return (
    <div className="flex flex-col gap-4" aria-busy={query.isPending}>
      {query.isPending ? (
        <span className="sr-only" role="status" aria-live="polite">正在读取可选模型</span>
      ) : null}
      <section className="overflow-hidden rounded-lg border border-card-line bg-surface">
        <div className="flex min-h-12 items-center justify-between gap-2 px-4 sm:px-5">
          <div className="flex items-center gap-1.5">
            <h2 className="text-xl font-semibold">模型组合</h2>
            <HelpTooltip label="模型组合说明" content="每轮审查会分别调用组合中的模型。模型服务、凭据和模型目录请在模型服务页管理。" />
          </div>
          <Button asChild variant="ghost" color="gray" size={{ initial: "3", sm: "1" }} className="shrink-0">
            <Link to="/credentials">管理模型服务</Link>
          </Button>
        </div>
        {value.length === 0 ? (
          <EmptyState
            title="尚未选择模型"
            description="从下面的清单里勾选，至少一个。"
            className="border-t border-line px-4 sm:px-5"
          />
        ) : (
          <ul aria-label="已选模型">
            {value.map(({ identity, thinkingLevel }) => {
              const candidate = candidateByIdentity.get(identity);
              const reason =
                candidate?.available === false
                  ? candidate.unavailableReasonText ?? "模型不可用"
                  : candidate === undefined && validity.ready
                    ? "模型不可用"
                    : null;
              const separator = identity.indexOf(":");
              return (
                <li
                  key={identity}
                  className="flex min-h-12 min-w-0 items-center gap-3 border-t border-line px-4 py-2 sm:px-5"
                >
                  <div className="min-w-0 flex-1" title={identity}>
                    <p className="wrap-anywhere text-md font-medium">{identity.slice(separator + 1)}</p>
                    <p className="text-sm wrap-anywhere text-text-muted">
                      {identity.slice(0, separator)}
                      {reason === null ? null : <span className="text-danger"> · {reason}</span>}
                    </p>
                  </div>
                  {candidate === undefined ? null : (
                    <ThinkingLevelPicker
                      levels={candidate.runtime.thinkingLevels}
                      value={thinkingLevel ?? "off"}
                      onChange={(next) => setLevel(identity, next)}
                      identity={identity}
                      size={{ initial: "3", sm: "1" }}
                      ariaLabel={`${identity} 的思考档位`}
                      placeholder="选一档"
                    />
                  )}
                  <IconButton
                    type="button"
                    aria-label={`移除 ${identity}`}
                    title="移除"
                    variant="ghost"
                    color="gray"
                    size="1"
                    className="m-0 shrink-0 touch-manipulation"
                    onClick={() => toggle(identity)}
                  >
                    <Cross2Icon aria-hidden />
                  </IconButton>
                </li>
              );
            })}
          </ul>
        )}
        {validity.unavailable.length === 0 ? null : (
          <div className="border-t border-line bg-danger-tint px-4 py-2.5 text-base text-danger sm:px-5">
            不可用模型可以移除，但不能随组合再次保存。服务恢复后会按原标识自动变为可用。{" "}
            <Link to="/credentials" className="font-medium underline underline-offset-4">
              去模型服务处理
            </Link>
          </div>
        )}
      </section>

      <section aria-label="可选模型" className="overflow-hidden rounded-lg border border-card-line bg-surface">
        <div className="flex flex-wrap items-center gap-2 px-4 py-2.5 sm:px-5">
          <TextField.Root
            size={{ initial: "3", sm: "2" }}
            className="min-w-0 max-sm:basis-full sm:w-72"
            aria-label="搜索可选模型"
            placeholder="搜索模型或服务"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          >
            <TextField.Slot side="left"><MagnifyingGlassIcon aria-hidden /></TextField.Slot>
          </TextField.Root>
          <Select.Root size={{ initial: "3", sm: "2" }} value={service} onValueChange={setService}>
            <Select.Trigger aria-label="按模型服务筛选" className="max-sm:flex-1" />
            <Select.Content position="popper">
              <Select.Item value={ALL_SERVICES}>全部服务</Select.Item>
              {services.map((entry) => (
                <Select.Item key={entry.provider} value={entry.provider}>{entry.provider}</Select.Item>
              ))}
            </Select.Content>
          </Select.Root>
          <span className="ml-auto text-base tabular-nums text-text-muted" aria-live="polite">
            {query.isSuccess ? `${matched.length} 个可选` : ""}
          </span>
        </div>
        {/* `sm` 起定高、自己滚;以下按内容堆叠,由页面滚(issue #381)。 */}
        <div className="border-t border-line sm:h-[380px] sm:overflow-y-auto">
          {query.isPending ? (
            <div className="flex flex-col gap-4 px-5 py-4">
              {[0, 1, 2, 3].map((slot) => <Skeleton key={slot} className="h-5" />)}
            </div>
          ) : query.isError ? (
            <EmptyState title="可选模型暂不可用" description="重试后才能继续选择或保存。" className="px-4 sm:px-5" />
          ) : matched.length === 0 ? (
            <EmptyState
              title={candidates.length === 0 ? "暂无可选模型" : "没有匹配的模型"}
              description={
                candidates.length === 0
                  ? "请先配置模型服务和凭据，并完成模型发现，再返回本页选择模型。"
                  : "换个词，或改看全部服务。"
              }
              action={
                <Link to="/credentials" className="text-primary underline underline-offset-4">
                  {candidates.length === 0 ? "配置模型服务" : "发现或手动添加模型"}
                </Link>
              }
              className="px-4 sm:px-5"
            />
          ) : (
            providers.map((name) => (
              <section key={name} aria-label={name}>
                <h3 className="sticky top-0 z-10 border-b border-line bg-sunken px-4 py-1.5 text-sm font-medium text-text-secondary max-sm:static sm:px-5">
                  {name}
                </h3>
                {matched
                  .filter((model) => model.provider === name)
                  .map((model) => (
                    <ModelOption
                      key={model.identity}
                      model={model}
                      chosen={picked.has(model.identity)}
                      onToggle={toggle}
                    />
                  ))}
              </section>
            ))
          )}
        </div>
      </section>

      {query.isError ? (
        <div className="flex flex-wrap items-center gap-3 rounded-sm bg-danger-tint px-3 py-2 text-danger">
          <p role="alert">模型列表读取失败：{(query.error as Error).message}</p>
          <Button
            type="button"
            variant="outline"
            color="gray"
            size={{ initial: "3", sm: "1" }}
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          >
            {query.isFetching ? "正在重试…" : "重试"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** 清单里的一行:勾选、model id、能力。整行都是这个勾选框的标签。 */
function ModelOption({
  model,
  chosen,
  onToggle,
}: {
  model: ModelServiceModel;
  chosen: boolean;
  onToggle: (identity: string) => void;
}) {
  const name = model.discovery.name;
  return (
    <label
      className={cn(
        "flex min-h-10 min-w-0 items-center gap-3 border-b border-line px-4 py-1.5 last:border-b-0 pointer-coarse:min-h-12 sm:px-5",
        model.available ? "cursor-pointer hover:bg-sunken" : "cursor-not-allowed text-text-secondary",
      )}
    >
      <Checkbox
        checked={chosen}
        disabled={!model.available}
        aria-label={`选择 ${model.identity}`}
        className="shrink-0"
        onCheckedChange={(checked) => {
          if (typeof checked === "boolean" && checked !== chosen) onToggle(model.identity);
        }}
      />
      <span className="flex min-w-0 flex-1 flex-col gap-x-3 sm:flex-row sm:items-baseline">
        <span className="min-w-0 wrap-anywhere text-md">{model.id}</span>
        {name === null || name === model.id ? null : (
          <span className="min-w-0 text-sm wrap-anywhere text-text-muted">{name}</span>
        )}
        <span
          className={cn("shrink-0 text-sm tabular-nums sm:ml-auto", model.available ? "text-text-muted" : "text-danger")}
          title={`上下文 ${model.runtime.contextWindow.toLocaleString("zh-CN")}`}
        >
          {model.available ? modelTraits(model.runtime) : (model.unavailableReasonText ?? "模型不可用")}
        </span>
      </span>
    </label>
  );
}
