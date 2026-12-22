/** Pi 内置、远程与厂商目录只在模型服务显式发现时读取并合成。 */
import { mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

import {
  isolatedModelRuntime,
  modelCatalogStorePath,
  type RuntimeApi,
  type RuntimeModelCompat,
  type RuntimeThinkingLevelMap,
} from "./model-runtime.ts";
import {
  fetchOpenRouterModels,
  OPENROUTER_PROVIDER,
  type VendorModel,
} from "./vendor-catalog.ts";

/**
 * 远程刷新的时间上限。Pi 对 39 家 provider 各发一次请求,单次失败还会立即重试两轮,
 * 且不带自己的超时——网络黑洞时会一直挂到 TCP 超时,面板第一次开选择器就跟着挂住。
 *
 * 实测冷启动一轮 1-2 秒,首次连接(DNS 与 TLS 都是冷的)偶尔超过 5 秒。这段等待一个
 * 进程只付一次(目录进程内缓存),因此给到 10 秒:宁可多等,也不要因为抖动就少掉 72
 * 个模型。真的拉不到也只是降级到内置目录。
 */
const MODEL_REFRESH_TIMEOUT_MS = 10_000;

/** 模型服务发现的可注入项。 */
export type LoadOptions = {
  allowNetwork?: boolean;
  timeoutMs?: number;
  /** Pi 远程目录缓存；不传就按 `MULTIREVIEWER_CACHE_DIR` 推导。 */
  catalogStorePath?: string;
};

/** 完整的可信 Pi 模型字段，供模型服务发现使用。 */
export type PiCatalogModel = {
  id: string;
  name: string;
  api: string;
  baseUrl: string;
  input: readonly ("text" | "image")[];
  reasoning: boolean;
  contextWindow: number;
  maxTokens: number;
  thinkingLevelMap?: RuntimeThinkingLevelMap;
  compat?: RuntimeModelCompat;
};

export type PiProviderCatalog = {
  id: string;
  name: string;
  models: PiCatalogModel[];
};

/** 显式目录发现串行，避免两次刷新并发覆盖同一份 Pi store。 */
let catalogLoads: Promise<void> = Promise.resolve();

/** 两次显式发现不得并发改写同一个 Pi store；失败不污染后续队列。 */
function queueCatalogLoad<T>(load: () => Promise<T>): Promise<T> {
  const queued = catalogLoads.then(load);
  // 链上留的那一份不带失败:一次加载失败不该把排在它后面的一起拖红。
  catalogLoads = queued.then(
    () => undefined,
    () => undefined,
  );
  return queued;
}


/** 模型服务的内置发现输入；私有 `models.json` 保证模型补录不会伪装成自动来源。 */
export async function loadPiProviderCatalog(
  providerId: string,
  options: LoadOptions = {},
): Promise<PiProviderCatalog | undefined> {
  return (await loadPiCatalog(options)).find((catalog) => catalog.id === providerId);
}

type PiRuntimeProvider = ReturnType<ModelRuntime["getProviders"]>[number];

function piProviderCatalog(provider: PiRuntimeProvider): PiProviderCatalog {
  return {
    id: provider.id,
    name: provider.name,
    models: provider.getModels().map((model) => ({
      id: model.id,
      name: model.name,
      api: model.api,
      baseUrl: model.baseUrl,
      input: model.input,
      reasoning: model.reasoning,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      // 内置表里这两项可能是 null(如 opus-4-5 的 thinkingLevelMap),null 即没有。
      ...(model.thinkingLevelMap == null ? {} : { thinkingLevelMap: model.thinkingLevelMap as RuntimeThinkingLevelMap }),
      ...(model.compat == null ? {} : { compat: model.compat }),
    })),
  };
}

/**
 * 一份 Pi 的完整目录:全部 provider 与它们当前那一份模型表。自定义模型服务的发现要按
 * model id 在整个目录里找同一个模型(同一行常常同时出现在官方家与若干转售家下),只读
 * 一家会漏掉那些没被厂商前缀规则覆盖的型号。
 *
 * 与单家那一份共用同一条加载队列与同一份运行时:一次发现只付一次目录加载。
 */
export function loadPiCatalog(options: LoadOptions = {}): Promise<PiProviderCatalog[]> {
  return queueCatalogLoad(async () => (await loadPiRuntime(options)).getProviders().map(piProviderCatalog));
}

async function loadPiRuntime(options: LoadOptions): Promise<ModelRuntime> {
  const dir = mkdtempSync(join(tmpdir(), "multireviewer-catalog-"));
  const catalogStore = options.catalogStorePath ?? modelCatalogStorePath();
  const runtime = await isolatedModelRuntime(dir, catalogStore);

  const allowNetwork = options.allowNetwork ?? remoteEnabled();
  const timeoutMs = options.timeoutMs ?? MODEL_REFRESH_TIMEOUT_MS;
  if (allowNetwork) {
    await refreshRemote(runtime, timeoutMs);
    await mergeVendorCatalog(runtime, catalogStore, timeoutMs);
  }
  return runtime;
}


/**
 * 问一家厂商要它的现货清单,把内置表与远程目录都还没有的那些补进目录。
 *
 * 对齐按裸 model id(模型标识 `provider:model` 的后半段)。已有那一行整行保留——它可能是
 * Pi 内置的、也可能是远程目录换掉的,厂商目录只补缺,Pi 独有的 `auto` 因此留得下来。
 *
 * 上一轮我们自己补进落盘的那些行不算「已有」:它们出现在运行时的目录里只是因为上一轮写了
 * 落盘,拿它们当已有的话这一层就再也摘不掉任何东西——厂商下线一个模型时那一行留在落盘与
 * 选择器里,直到 pi.dev 那一家下一次刷新成功才被顺带冲掉(判据与实测见 ADR 0009)。因此
 * 每一轮都拿当下这份清单重算,由 `writeVendorModels` 整批换掉上一轮那批。
 *
 * 补进来的行写进远程目录那一份落盘再让 Pi 不联网重读,发现结果因此就是 Pi 运行时给出的那份
 * 目录。共用落盘拿不到时(缓存目录建不出来)干脆不补。
 */
async function mergeVendorCatalog(
  runtime: ModelRuntime,
  storePath: string | undefined,
  timeoutMs: number,
): Promise<void> {
  const provider = runtime.getProviders().find((entry) => entry.id === OPENROUTER_PROVIDER);
  if (storePath === undefined || provider === undefined) return;

  const models = await fetchOpenRouterModels(timeoutMs);
  if (models === undefined) return;

  let store: Store = {};
  try {
    store = JSON.parse(readFileSync(storePath, "utf8")) as Store;
  } catch {
    // 落盘还不在或者读坏了:当空的重建,反正它是可以从 pi.dev 与厂商目录重建的派生物。
  }
  const previous = new Set(store[OPENROUTER_PROVIDER]?.[VENDOR_MODEL_IDS] ?? []);
  // Pi 1.2 起 OpenRouter 的落盘那一条整份替换目录(`withPersonalizedCatalog`),所以底子必须是
  // 当前运行时里这一家的全量,只写补的行会把目录冲成只剩这几十行。
  const base = (provider.getAllModels?.() ?? provider.getModels()).filter((model) => !previous.has(model.id));
  const known = new Set(base.map((model) => model.id));
  const additions = models.filter((model) => !known.has(model.id));
  if (additions.length > 0 || previous.size > 0) {
    writeVendorModels(storePath, store, OPENROUTER_PROVIDER, base, additions);
    // 不联网的这一次刷新只做一件事:把落盘里的条目恢复进内存。
    await runtime.refresh({ allowNetwork: false });
  }
}

/**
 * 厂商目录那一层补进落盘的那些 model id。Pi 只认 `models` / `checkedAt` 等自己的几项,多出来
 * 的键它在不联网恢复时不碰。联网刷新成功的那一次 Pi 把整条换成「内置表 + pi.dev」的新对象
 * (`dist/core/remote-catalog-provider.js` 的 `withPersonalizedCatalog`),这一位跟着消失,而那正是
 * 它该消失的时刻:那一刻厂商目录这一层被冲掉了,紧接着按当下的厂商清单从零补一遍。
 */
const VENDOR_MODEL_IDS = "multireviewerVendorModels";

/**
 * `models-store.json` 里一家 provider 的那一条。除了 `models` 与上面那一位,其余都是 Pi
 * 自己的记账。`models` 的每一行带 `provider`:Pi 恢复时按它过滤。
 */
type StoreEntry = {
  models?: readonly { readonly id: string; readonly provider?: string }[];
  [VENDOR_MODEL_IDS]?: readonly string[];
};

type Store = Record<string, StoreEntry | undefined>;

/**
 * 把厂商目录那一层写进远程目录共用的那份落盘:`models` 是底子加这一轮补的行,上一轮补的那批
 * 已经由调用方从底子里剔掉。
 *
 * 整份重写而不是在旧条目上追加,守住两件事。一、**厂商下线的模型跟着消失**:上一轮那批按
 * `VENDOR_MODEL_IDS` 认出来先丢掉,这一轮清单里没有它就不再写回去。二、**目录不缩水**:Pi 拿
 * 这份 `models` 整个替换 OpenRouter 的目录,不再与内置表合并,也不看 `lastModified`。
 *
 * 代价是内置表的行被冻进这份可丢弃缓存:Pi 升级改了内置行时,要等下一次 pi.dev 联网刷新成功
 * (Pi 那时按新内置表重写整条)才跟上。
 *
 * 清单没变时也照写:这些行的上下文窗口以厂商那份清单为准,跳过写入等于把第一次拉到的
 * 那一份冻在落盘里。一次目录加载只付一次,而目录在进程里是缓存住的。
 *
 * 先写临时文件再原子改名:显式预览或刷新可能同时读取这份可丢弃缓存,不能让 Pi 看到只写了
 * 一半的 JSON。
 */
function writeVendorModels(
  storePath: string,
  store: Store,
  providerId: string,
  base: readonly { readonly id: string }[],
  models: readonly VendorModel[],
): void {
  store[providerId] = {
    ...store[providerId],
    models: [...base, ...models],
    [VENDOR_MODEL_IDS]: models.map((model) => model.id),
  };
  const pending = `${storePath}.pending`;
  writeFileSync(pending, `${JSON.stringify(store, null, 2)}\n`);
  renameSync(pending, storePath);
}

/**
 * 拉远程目录。超时与单家失败都只降级到内置目录:选择器空白比少几十个模型严重得多。
 */
async function refreshRemote(runtime: ModelRuntime, timeoutMs: number): Promise<void> {
  try {
    await runtime.refresh({ allowNetwork: true, signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    // 拉不到就是少几十个模型,内置那一份照常给出。
  }
}

/**
 * 与 Pi 自己一致的开关:`PI_OFFLINE` 一旦出现(任何值)就不联网。离线部署与内网无
 * 出口的场景复用它,不再加项目自己的变量。
 */
function remoteEnabled(): boolean {
  return process.env["PI_OFFLINE"] === undefined;
}

/**
 * 探问内置目录用的私有目录。一个进程建一次:每次读目录都新建一个,长跑服务里会堆一地临时
 * 目录。里面始终是空的——Pi 只读 `models.json` 与 `auth.json`,这两份都不在。
 */
let builtinProbeDir: string | undefined;

export type PiBuiltinProvider = { id: string; name: string };
export type PiBuiltinProviderTarget = Readonly<{ api: RuntimeApi; baseUrl: string }>;

async function piBuiltinRuntime() {
  builtinProbeDir ??= mkdtempSync(join(tmpdir(), "multireviewer-builtin-"));
  return isolatedModelRuntime(builtinProbeDir, undefined);
}

/**
 * Pi 内置 provider 的只读索引。不给共用目录与用户配置，因此只含这一版 Pi 自带的
 * provider；模型服务搜索用它，不能从混入自定义服务的旧目录端点反推。
 */
export async function listPiBuiltinProviders(): Promise<PiBuiltinProvider[]> {
  const runtime = await piBuiltinRuntime();
  return runtime.getProviders().map((provider) => ({ id: provider.id, name: provider.name }));
}

/**
 * Pi 当前内置 provider 逐模型的调用目标(ADR 0027):model id → 该行自己的 api/baseUrl。
 * 同一家下的模型可以走不同协议与地址(OpenRouter 既有 Chat Completions 也有 Anthropic
 * Messages),所以不再取第一行当整家的目标。只返回合成模型所需的两项,不把当前 Pi 的
 * name、能力或上下文混进数据库已提交的自动目录事实;两项缺一的行不进结果。provider
 * 不存在回 undefined。
 */
export async function piBuiltinProviderTargets(
  providerId: string,
): Promise<ReadonlyMap<string, PiBuiltinProviderTarget> | undefined> {
  const provider = (await piBuiltinRuntime()).getProvider(providerId);
  if (provider === undefined) return undefined;
  const targets = new Map<string, PiBuiltinProviderTarget>();
  for (const model of provider.getModels()) {
    if (
      typeof model.api !== "string" ||
      model.api.trim() === "" ||
      typeof model.baseUrl !== "string" ||
      model.baseUrl.trim() === ""
    ) continue;
    targets.set(model.id, { api: model.api, baseUrl: model.baseUrl });
  }
  return targets;
}

/** 自定义模型服务与当前 Pi 内置 provider 的动态名字冲突。 */
export async function conflictingBuiltinProviderNames(
  providers: readonly string[],
): Promise<ReadonlySet<string>> {
  if (providers.length === 0) return new Set();
  const builtin = new Set((await listPiBuiltinProviders()).map((provider) => provider.id));
  return new Set(providers.filter((provider) => builtin.has(provider)));
}

