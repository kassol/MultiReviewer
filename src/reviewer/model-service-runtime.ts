import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelIdentity, THINKING_LEVELS, type ThinkingLevel } from "../config.ts";
import type { ModelSpecCandidate } from "../contracts/model-specs.ts";
import {
  loadPiCatalog,
  loadPiProviderCatalog,
  piBuiltinProviderTargets,
  type LoadOptions,
  type PiBuiltinProviderTarget,
  type PiCatalogModel,
  type PiProviderCatalog,
} from "./catalog.ts";
import {
  CUSTOM_PROVIDER_APIS,
  isolatedPinnedModelRuntime,
  ZERO_MODEL_COST,
  type RuntimeApi,
  type RuntimeModelCompat,
  type RuntimeThinkingLevelMap,
} from "./model-runtime.ts";

export type CustomModelServiceCandidate = {
  kind: "custom";
  provider: string;
  baseUrl: string;
  api: (typeof CUSTOM_PROVIDER_APIS)[number];
  credential: string;
};

export type BuiltinModelServiceCandidate = {
  kind: "builtin";
  provider: string;
  credential: string;
};

export type ModelServiceCandidate =
  | BuiltinModelServiceCandidate
  | CustomModelServiceCandidate;

export type TrustedModelFields = {
  name?: string;
  api?: string;
  baseUrl?: string;
  input?: readonly ("text" | "image")[];
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  thinkingLevelMap?: RuntimeThinkingLevelMap;
  compat?: RuntimeModelCompat;
};

export type TrustedModelFieldSource = "service-interface" | "pi-catalog" | "models-dev" | "service-target" | "manual-override";
export type TrustedModelFieldSources = Partial<
  Record<keyof TrustedModelFields, TrustedModelFieldSource>
>;

export type DiscoveredModel = {
  identity: string;
  provider: string;
  id: string;
  fields: TrustedModelFields;
  fieldSources?: TrustedModelFieldSources;
  /** 目录里同一个型号的多组候选(2026-10-27);只有自定义服务的发现会填。 */
  candidates?: readonly ModelSpecCandidate[];
};

export type ModelOperationFailure = {
  code:
    | "invalid-base-url"
    | "http-error"
    | "invalid-response"
    | "empty-catalog"
    | "timeout"
    | "request-error"
    | "provider-not-found"
    | "model-unconstructable"
    | "target-ambiguous"
    | "inference-failed";
  message: string;
  status?: number;
};

export type ModelDiscoveryResult =
  | { ok: true; models: DiscoveredModel[]; ignoredCount: number }
  | { ok: false; failure: ModelOperationFailure };

export type DiscoverModelsOptions = LoadOptions & {
  signal?: AbortSignal;
  /** models.dev 补缺自己的时限,从补缺开始时计;不传即 `MODELS_DEV_TIMEOUT_MS`。 */
  supplementTimeoutMs?: number;
};

export const MODEL_RUNTIME_BASELINE = {
  input: ["text"] as const,
  reasoning: false,
  contextWindow: 128_000,
  maxTokens: 16_000,
} as const;

export type RuntimeModel = {
  provider: string;
  id: string;
  name: string;
  api: RuntimeApi;
  baseUrl: string;
  input: readonly ("text" | "image")[];
  reasoning: boolean;
  contextWindow: number;
  maxTokens: number;
  thinkingLevelMap?: RuntimeThinkingLevelMap;
  compat?: RuntimeModelCompat;
  sources: {
    name: "trusted" | "model-id";
    api: "service-target";
    baseUrl: "service-target";
    input: "trusted" | "runtime-baseline" | "manual-override";
    reasoning: "trusted" | "runtime-baseline" | "manual-override";
    contextWindow: "trusted" | "runtime-baseline" | "manual-override";
    maxTokens: "trusted" | "runtime-baseline" | "manual-override";
    thinkingLevelMap?: "trusted" | "manual-override";
    compat?: "trusted" | "manual-override";
  };
};

export type SynthesizedRuntimeModel = {
  discovery: DiscoveredModel;
  runtime: RuntimeModel;
};

export type RuntimeSynthesisResult =
  | { ok: true; value: SynthesizedRuntimeModel }
  | { ok: false; failure: ModelOperationFailure };

export type InferenceValidationResult =
  | { ok: true }
  | { ok: false; failure: ModelOperationFailure };

export type InferenceValidationOptions = {
  timeoutMs?: number;
  signal?: AbortSignal;
  /**
   * 内置候选这次验证用的调用目标(ADR 0027)。编排层按模型服务版本的目标绑定解好再传;
   * 不传时按 Pi 当前内置表用 `resolveBuiltinModelTarget` 解:该模型自己那一行的目标,
   * 否则整家只有一个目标时沿用它,否则拒绝。自定义候选忽略这一项。
   */
  builtinTarget?: PiBuiltinProviderTarget;
};

/** 一家内置 provider 的调用目标去重(按协议与规范化地址)并稳定排序。 */
export function distinctBuiltinTargets(
  targets: Iterable<PiBuiltinProviderTarget>,
): PiBuiltinProviderTarget[] {
  const byKey = new Map<string, PiBuiltinProviderTarget>();
  for (const target of targets) {
    const baseUrl = normalizeModelServiceBaseUrl(target.baseUrl);
    if (baseUrl === undefined || target.api.trim() === "") continue;
    const key = `${target.api}\0${baseUrl}`;
    if (!byKey.has(key)) byKey.set(key, { api: target.api, baseUrl });
  }
  return [...byKey.values()].sort((left, right) =>
    left.api < right.api ? -1 : left.api > right.api ? 1 : left.baseUrl < right.baseUrl ? -1 : left.baseUrl > right.baseUrl ? 1 : 0,
  );
}

export type BuiltinTargetResolution =
  | { ok: true; target: PiBuiltinProviderTarget; source: "pi-catalog" | "service-target" }
  | { ok: false; failure: ModelOperationFailure };

/**
 * 一个内置模型该用哪个调用目标(ADR 0027)。优先该模型自己可确认的可信目标(自动目录或
 * Pi 内置表里它那一行的 api/baseUrl);没有时,已确认的目标只有一个就沿用;混合协议下
 * 唯一确定不了就明确拒绝——不猜第一项,也不开任意地址的口子,这种模型走自定义模型服务。
 */
export function resolveBuiltinModelTarget(
  provider: string,
  modelId: string,
  own: PiBuiltinProviderTarget | undefined,
  confirmed: readonly PiBuiltinProviderTarget[],
): BuiltinTargetResolution {
  if (own !== undefined) {
    const baseUrl = normalizeModelServiceBaseUrl(own.baseUrl);
    if (baseUrl !== undefined && own.api.trim() !== "") {
      return { ok: true, target: { api: own.api, baseUrl }, source: "pi-catalog" };
    }
  }
  const targets = distinctBuiltinTargets(confirmed);
  if (targets.length === 1) return { ok: true, target: targets[0]!, source: "service-target" };
  const identity = modelIdentity({ provider, model: modelId });
  return {
    ok: false,
    failure: {
      code: "target-ambiguous",
      message:
        targets.length === 0
          ? `${identity} 没有可确认的调用目标：${provider} 当前没有已确认的地址与接口协议。请改用自定义模型服务，明确指定地址与接口协议。`
          : `${identity} 的调用目标无法唯一确定：${provider} 当前绑定 ${targets.length} 个调用目标（${targets.map((target) => `${target.api} ${target.baseUrl}`).join("；")}），而目录里没有它自己的目标。请改用自定义模型服务，明确指定地址与接口协议。`,
    },
  };
}

const DEFAULT_DISCOVERY_TIMEOUT_MS = 10_000;
/**
 * models.dev 的目录有 7 MB 多,又排在上游发现与 Pi 目录加载之后:与上游共用时限的话,
 * 冷启动时轮到它已所剩无几,新型号的基础字段会整片空着。
 */
const MODELS_DEV_TIMEOUT_MS = 20_000;

export function normalizeModelServiceBaseUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
      return undefined;
    }
    url.search = "";
    url.hash = "";
    url.pathname = url.pathname.replace(/\/+$/u, "");
    return url.toString().replace(/\/$/u, "");
  } catch {
    return undefined;
  }
}

const FAILURE_EXCERPT_LENGTH = 512;

function redactFailureText(value: unknown, secrets: readonly string[]): string {
  let text = String(value instanceof Error ? value.message : value);
  for (const secret of secrets) {
    if (secret !== "") text = text.replaceAll(secret, "[REDACTED]");
  }
  text = text
    .replace(/\bBearer\s+[^\s"',;}]+/giu, "Bearer [REDACTED]")
    .replace(
      /\b(authorization|api[-_ ]?key|credential|ciphertext|master[-_ ]?key)\b\s*[:=]\s*[^,;}\n]+/giu,
      "$1: [REDACTED]",
    );
  return text.slice(0, FAILURE_EXCERPT_LENGTH);
}

function failure(code: ModelOperationFailure["code"], message: string): ModelDiscoveryResult {
  return { ok: false, failure: { code, message } };
}

function discoveredModel(candidate: ModelServiceCandidate, value: DiscoveredModel | string): DiscoveredModel {
  if (typeof value !== "string") return value;
  return {
    identity: modelIdentity({ provider: candidate.provider, model: value }),
    provider: candidate.provider,
    id: value,
    fields: {},
  };
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function trustedInput(value: unknown): value is readonly ("text" | "image")[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((entry) => entry === "text" || entry === "image")
  );
}

function bareModelId(modelId: string): string {
  return modelId.slice(modelId.lastIndexOf("/") + 1);
}

/**
 * 自定义服务的模型 id 命中这几个家族时,Pi 里那家官方厂商目录就是它的权威一行。
 *
 * 同一型号在 Pi 目录里常常同时出现在官方家与若干转售家下,转售家报的是自己那一站的容量
 * (`deepseek-v4.1-flash` 在 radius 是 32k 输出、在 opencode 是 384k,maxTokens 两值相差
 * 一个数量级)。官方那一行说的是模型自己的规格,有它就用它;没有才退到下面那层按多数取值。
 */
function officialCatalogProvider(modelId: string, providers: Iterable<string>): string | undefined {
  const bareId = bareModelId(modelId).toLowerCase();
  if (/^(?:gpt(?:[-.]|$)|o\d+(?:[-.]|$))/u.test(bareId)) return "openai";
  if (/^claude(?:[-.]|$)/u.test(bareId)) return "anthropic";
  if (/^gemini(?:[-.]|$)/u.test(bareId)) return "google";
  return [...providers].filter((id) => bareId.startsWith(`${id.toLowerCase()}-`) || bareId === id.toLowerCase())
    .sort((left, right) => right.length - left.length)[0];
}

/** 全目录先定同一型号的集合,后续优先级与补缺都只能在这个集合内进行。 */
function matchingModelRows<T extends { id: string }>(rows: readonly T[], modelId: string): T[] {
  const exact = rows.filter((model) => model.id === modelId);
  if (exact.length > 0) return exact;
  const bareId = bareModelId(modelId);
  return rows.filter((model) => bareModelId(model.id) === bareId);
}

type PiCatalogEntry = { provider: string; id: string; model: PiCatalogModel };

function providerRows(candidates: readonly PiCatalogEntry[], provider: string | undefined): PiCatalogModel[] {
  return candidates.filter((row) => row.provider === provider).map((row) => row.model);
}

/** 一份目录的查找索引:按 provider 取一家,或按 model id 扫全量。一次发现建一次。 */
type PiCatalogIndex = {
  byProvider: Map<string, PiProviderCatalog>;
  rows: PiCatalogEntry[];
};

function catalogIndex(catalogs: readonly PiProviderCatalog[]): PiCatalogIndex {
  return {
    byProvider: new Map(catalogs.map((catalog) => [catalog.id, catalog])),
    rows: catalogs.flatMap((catalog) => catalog.models.map((model) => ({ provider: catalog.id, id: model.id, model }))),
  };
}

/**
 * 全目录完整 id 相等的集合为空时才允许双方裸 id 匹配。官方与路径 provider 的优先级
 * 由 catalogFields 在这个统一集合内应用,防止官方裸 id 越过另一家的完整 id。
 */
function piCatalogCandidates(index: PiCatalogIndex, modelId: string): PiCatalogEntry[] {
  return matchingModelRows(index.rows, modelId);
}

/** 排序后的键,让 `{a,b}` 与 `{b,a}` 算同一个值(目录里同一条配置的键序不保证一致)。 */
function fieldKey(value: unknown): string {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    return JSON.stringify(Object.keys(record).sort().map((key) => [key, record[key]]));
  }
  return JSON.stringify(value) ?? "undefined";
}

/** 出现次数最多的那个值;并列即为未知——两条同样常见的说法,谁也证明不了自己是模型规格。 */
function mostCommon<T>(values: readonly T[]): T | undefined {
  const tally = new Map<string, { value: T; count: number }>();
  for (const value of values) {
    const key = fieldKey(value);
    const entry = tally.get(key);
    if (entry === undefined) tally.set(key, { value, count: 1 });
    else entry.count += 1;
  }
  const ranked = [...tally.values()].sort((left, right) => right.count - left.count);
  return ranked[0] === undefined || ranked[1]?.count === ranked[0].count ? undefined : ranked[0].value;
}

/** 全部候选都给出同一个值才算数;**缺这一项与给出别的值一样算不一致**。 */
function unanimous<T>(values: readonly T[]): T | undefined {
  const first = values[0];
  if (first === undefined) return undefined;
  const key = fieldKey(first);
  return values.every((value) => fieldKey(value) === key) ? first : undefined;
}

/**
 * 候选行合成一份可信字段。两类字段的判据不同:
 *
 * - **模型自身的能力与容量**(名字、reasoning、contextWindow、maxTokens、思考映射)取多数:
 *   同一行在多数站点上重复出现的那个值说的是模型自己的规格,单个站点的另说多半是它自己的
 *   服务上限(上面 radius 的 32k)。并列即未知。
 * - **端点的行为**(compat)要全体一致:它描述的是这一家怎么发请求(`thinkingFormat` 一家
 *   `deepseek` 一家 `qwen`),转售家之间本来就会不同,抄错一家会让另一家的请求发成它不认的
 *   形状。缺这一项同样算不一致,因此只有真的一致才采纳。
 *
 * input 也按全体一致取:它比容量更容易一句话说错——把只收文本的模型标成收图,传一张图就是
 * 一次失败的请求;标少了人只是传不上去。
 */
export function customCatalogFields(
  catalogs: readonly PiProviderCatalog[],
  modelId: string,
): TrustedModelFields {
  return catalogFields(catalogIndex(catalogs), modelId);
}

function catalogFields(index: PiCatalogIndex, modelId: string): TrustedModelFields {
  const candidates = piCatalogCandidates(index, modelId);
  const official = officialCatalogProvider(modelId, index.byProvider.keys());
  const officialRows = providerRows(candidates, official);
  const remaining = candidates.filter((row) => row.provider !== official);
  const path = modelId.includes("/") ? modelId.slice(0, modelId.lastIndexOf("/")) : undefined;
  const pathRows = providerRows(remaining, path);
  return {
    ...fieldsFromCandidates(remaining.filter((row) => row.provider !== path).map((row) => row.model)),
    ...fieldsFromCandidates(pathRows),
    ...fieldsFromCandidates(officialRows),
  };
}

/**
 * 同一个型号在目录里匹配到的每一组候选(2026-10-27)。与 `catalogFields` 用同一个候选集合,
 * 差别只在不去重:面板按字段给人挑用哪一组,挑中的值落成普通覆盖,之后仍按那一份跑。
 */
export function customCatalogCandidates(
  catalogs: readonly PiProviderCatalog[],
  modelId: string,
): ModelSpecCandidate[] {
  return catalogCandidates(catalogIndex(catalogs), modelId);
}

function catalogCandidates(index: PiCatalogIndex, modelId: string): ModelSpecCandidate[] {
  const candidates = piCatalogCandidates(index, modelId);
  const official = officialCatalogProvider(modelId, index.byProvider.keys());
  const groups: ModelSpecCandidate[] = [];
  for (const { provider, model } of candidates) {
    const compat = gatewayCompat(model.compat);
    const values: ModelSpecCandidate["values"] = {
      ...(model.input === undefined ? {} : { input: model.input }),
      ...(model.reasoning === undefined ? {} : { reasoning: model.reasoning }),
      ...(positiveInteger(model.contextWindow) ? { contextWindow: model.contextWindow } : {}),
      ...(positiveInteger(model.maxTokens) ? { maxTokens: model.maxTokens } : {}),
      ...(model.thinkingLevelMap === undefined ? {} : { thinkingLevelMap: model.thinkingLevelMap }),
      ...(compat === undefined ? {} : { compat: compat as Record<string, unknown> }),
    };
    if (Object.keys(values).length === 0) continue;
    groups.push({
      id: `pi:${provider}`,
      label: provider === official ? `${provider}（官方）` : provider,
      official: provider === official,
      values,
    });
  }
  return groups;
}

function fieldsFromCandidates(candidates: readonly PiCatalogModel[]): TrustedModelFields {
  if (candidates.length === 0) return {};
  const fields: TrustedModelFields = {};
  const name = mostCommon(candidates.map((model) => model.name.trim()).filter((value) => value !== ""));
  if (name !== undefined) fields.name = name;
  const input = unanimous(candidates.map((model) => model.input));
  if (trustedInput(input)) fields.input = input;
  const reasoning = mostCommon(candidates.map((model) => model.reasoning));
  if (reasoning !== undefined) fields.reasoning = reasoning;
  const contextWindow = mostCommon(candidates.map((model) => model.contextWindow).filter(positiveInteger));
  if (contextWindow !== undefined) fields.contextWindow = contextWindow;
  const maxTokens = mostCommon(candidates.map((model) => model.maxTokens).filter(positiveInteger));
  if (maxTokens !== undefined) fields.maxTokens = maxTokens;
  const thinkingLevelMap = mostCommon(
    candidates.map((model) => model.thinkingLevelMap).filter((value) => value !== undefined),
  );
  if (thinkingLevelMap !== undefined) fields.thinkingLevelMap = thinkingLevelMap;
  const compat = unanimous(candidates.map((model) => model.compat));
  if (compat !== undefined) fields.compat = compat;
  return fields;
}

/**
 * 这次发现涉及的每个模型 id 各自从 Pi 全目录取哪些字段。目录读不到时回空表:Pi 只是补齐
 * 信息的来源,读不到就按服务接口给出的那几项走,后面还有 models.dev 兜底。
 */
async function piCatalogFieldsForModels(
  modelIds: readonly string[],
  options: DiscoverModelsOptions,
): Promise<Map<string, { fields: TrustedModelFields; candidates: ModelSpecCandidate[] }>> {
  const matches = new Map<string, { fields: TrustedModelFields; candidates: ModelSpecCandidate[] }>();
  if (modelIds.length === 0) return matches;
  let catalogs: PiProviderCatalog[];
  try {
    catalogs = await loadPiCatalog({ ...options, allowNetwork: false });
  } catch {
    return matches;
  }
  const index = catalogIndex(catalogs);
  for (const modelId of modelIds) {
    const fields = catalogFields(index, modelId);
    const candidates = catalogCandidates(index, modelId);
    if (Object.keys(fields).length > 0 || candidates.length > 0) matches.set(modelId, { fields, candidates });
  }
  return matches;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized === "" ? undefined : normalized;
}

const BASIC_MODEL_FIELDS = ["input", "reasoning", "contextWindow", "maxTokens"] as const;
type BasicModelFields = Pick<TrustedModelFields, (typeof BASIC_MODEL_FIELDS)[number]>;

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** 只写固定的原因分类:错误原文可能带出地址或响应片段。 */
function logSupplementFailure(reason: string): void {
  console.error(`[model-service] models.dev 补缺失败,缺的字段保持未知:${reason}`);
}

async function supplementModelsDev(
  models: DiscoveredModel[],
  options: DiscoverModelsOptions,
): Promise<void> {
  if (options.allowNetwork === false || process.env["PI_OFFLINE"] !== undefined ||
    !models.some(({ fields }) => BASIC_MODEL_FIELDS.some((field) => fields[field] === undefined))) return;
  const timeout = AbortSignal.timeout(options.supplementTimeoutMs ?? MODELS_DEV_TIMEOUT_MS);
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
  try {
    const response = await fetch("https://models.dev/api.json", {
      headers: { accept: "application/json" }, signal, redirect: "error",
    });
    if (!response.ok) {
      logSupplementFailure(`HTTP ${response.status}`);
      return;
    }
    const catalog = recordValue(await response.json());
    if (catalog === undefined) {
      logSupplementFailure("响应解析失败");
      return;
    }
    const entries: { provider: string; id: string; fields: BasicModelFields }[] = [];
    for (const [providerId, provider] of Object.entries(catalog)) {
      const rows = recordValue(recordValue(provider)?.models);
      for (const value of Object.values(rows ?? {})) {
        const row = recordValue(value);
        if (row === undefined || typeof row.id !== "string" || row.id.trim() === "") continue;
        const modalities = recordValue(row.modalities)?.input;
        const limit = recordValue(row.limit);
        const input = Array.isArray(modalities) && modalities.every((item) => typeof item === "string")
          ? (["text", "image"] as const).filter((item) => modalities.includes(item)) : [];
        entries.push({ provider: providerId, id: row.id, fields: {
          ...(input.length === 0 ? {} : { input }),
          ...(typeof row.reasoning === "boolean" ? { reasoning: row.reasoning } : {}),
          ...(positiveInteger(limit?.context) ? { contextWindow: limit.context } : {}),
          ...(positiveInteger(limit?.output) ? { maxTokens: limit.output } : {}),
        } });
      }
    }
    for (const model of models) {
      const matches = matchingModelRows(entries, model.id);
      const official = officialCatalogProvider(model.id, Object.keys(catalog));
      const officialMatches = matches.filter((row) => row.provider === official);
      for (const field of BASIC_MODEL_FIELDS) {
        if (model.fields[field] !== undefined) continue;
        const officialValues = officialMatches.map(({ fields }) => fields[field]).filter((value) => value !== undefined);
        const values = officialValues.length > 0 ? officialValues : matches.map(({ fields }) => fields[field]).filter((value) => value !== undefined);
        const value = values[0];
        if (value === undefined || !values.every((other) => JSON.stringify(other) === JSON.stringify(value))) continue;
        Object.assign(model.fields, { [field]: value });
        (model.fieldSources ??= {})[field] = "models-dev";
      }
    }
  } catch (error) {
    // 补缺失败不影响服务接口发现；未知字段继续使用运行基线。
    // 调用方自己取消的不算补缺失败,不留日志。
    if (options.signal?.aborted) return;
    logSupplementFailure(
      timeout.aborted ? "超时" : error instanceof SyntaxError ? "响应解析失败" : "请求失败",
    );
  }
}

/**
 * 自定义服务能用的那部分 compat(issue #262 验收)。Pi 0.85.0 的目录给 Claude 新型号打上
 * `supportsMidConvoEffort`,`anthropic-messages` 据此往 messages 里插 `output_config` 并加
 * beta 头——这一位只对官方 Anthropic 地址成立,自定义地址后面的兼容网关不认它,整轮请求
 * 400。Pi 0.86.0 的 `supportsMidConvoSystemMessages` 同律(issue #403):提示在会话途中变了
 * (Agent 会话重建)时 Pi 据它发原生的会话途中 system 消息,剥掉即退回整段替换开头那份提示,
 * 哪家网关都认。`allowedFallbackModels`(1.11.0 的 `claude-fable-5-2` 带着)让请求多一项
 * `fallbacks` 与服务端回退的 beta 头,同样只有官方地址认。目录里其余 compat(adaptive thinking 等)照抄;剥完一项不剩就当没有。
 */
function gatewayCompat(compat: RuntimeModelCompat | undefined): RuntimeModelCompat | undefined {
  if (compat === undefined) return undefined;
  const {
    supportsMidConvoEffort: _effort,
    supportsMidConvoSystemMessages: _system,
    allowedFallbackModels: _fallbacks,
    ...rest
  } = compat as RuntimeModelCompat & {
    supportsMidConvoEffort?: boolean;
    supportsMidConvoSystemMessages?: boolean;
    allowedFallbackModels?: unknown;
  };
  return Object.keys(rest).length === 0 ? undefined : (rest as RuntimeModelCompat);
}

export function synthesizeRuntimeModel(
  candidate: ModelServiceCandidate,
  modelOrId: DiscoveredModel | string,
  builtinTarget?: PiBuiltinProviderTarget,
): RuntimeSynthesisResult {
  const discovery = discoveredModel(candidate, modelOrId);
  if (discovery.provider !== candidate.provider || discovery.id.trim() === "") {
    return {
      ok: false,
      failure: {
        code: "model-unconstructable",
        message: `模型服务 ${candidate.provider} 无法构造 ${discovery.id || "<empty>"}`,
      },
    };
  }

  const fields = discovery.fields;
  const target = candidate.kind === "builtin" ? builtinTarget : candidate;
  const targetApi = target?.api;
  const targetBaseUrl = target?.baseUrl;
  const baseUrl = typeof targetBaseUrl === "string" ? normalizeModelServiceBaseUrl(targetBaseUrl) : undefined;
  const usableApi =
    typeof targetApi === "string" &&
    targetApi !== "" &&
    (candidate.kind === "builtin" || CUSTOM_PROVIDER_APIS.includes(candidate.api));
  if (baseUrl === undefined || !usableApi) {
    return {
      ok: false,
      failure: {
        code: "model-unconstructable",
        message: `模型服务 ${candidate.provider} 缺少可用的地址或接口协议`,
      },
    };
  }

  // @anthropic-ai/sdk 把 /v1/messages 整段拼在 baseURL 后面:存库与发现都用带 /v1 的
  // 地址(与 OpenAI 系同一种填法),注册运行时前剥掉尾部 /v1,否则拼成 /v1/v1/messages。
  const runtimeBaseUrl = targetApi === "anthropic-messages" ? baseUrl.replace(/\/v1$/u, "") : baseUrl;
  const name = typeof fields.name === "string" && fields.name.trim() !== "" ? fields.name : discovery.id;
  const input = trustedInput(fields.input) ? fields.input : MODEL_RUNTIME_BASELINE.input;
  const reasoning = typeof fields.reasoning === "boolean" ? fields.reasoning : MODEL_RUNTIME_BASELINE.reasoning;
  const contextWindow = positiveInteger(fields.contextWindow)
    ? fields.contextWindow
    : MODEL_RUNTIME_BASELINE.contextWindow;
  const maxTokens = positiveInteger(fields.maxTokens) ? fields.maxTokens : MODEL_RUNTIME_BASELINE.maxTokens;
  const thinkingLevelMap = fields.thinkingLevelMap;
  // 已存快照里可能带着目录抄来的 supportsMidConvoEffort(0.85.0 升级前后各一版),注册
  // 运行时对自定义服务再剥一次,老快照不必重新验证。
  const compat = candidate.kind === "custom" && discovery.fieldSources?.compat !== "manual-override" ? gatewayCompat(fields.compat) : fields.compat;

  return {
    ok: true,
    value: {
      discovery,
      runtime: {
        provider: candidate.provider,
        id: discovery.id,
        name,
        api: targetApi,
        baseUrl: runtimeBaseUrl,
        input,
        reasoning,
        contextWindow,
        maxTokens,
        ...(thinkingLevelMap === undefined ? {} : { thinkingLevelMap }),
        ...(compat === undefined ? {} : { compat }),
        sources: {
          name: name === fields.name ? "trusted" : "model-id",
          api: "service-target",
          baseUrl: "service-target",
          input: discovery.fieldSources?.input === "manual-override" ? "manual-override" : input === fields.input ? "trusted" : "runtime-baseline",
          reasoning: discovery.fieldSources?.reasoning === "manual-override" ? "manual-override" : typeof fields.reasoning === "boolean" ? "trusted" : "runtime-baseline",
          contextWindow: discovery.fieldSources?.contextWindow === "manual-override" ? "manual-override" : contextWindow === fields.contextWindow ? "trusted" : "runtime-baseline",
          maxTokens: discovery.fieldSources?.maxTokens === "manual-override" ? "manual-override" : maxTokens === fields.maxTokens ? "trusted" : "runtime-baseline",
          ...(thinkingLevelMap === undefined ? {} : { thinkingLevelMap: discovery.fieldSources?.thinkingLevelMap === "manual-override" ? "manual-override" as const : "trusted" as const }),
          ...(compat === undefined ? {} : { compat: discovery.fieldSources?.compat === "manual-override" ? "manual-override" as const : "trusted" as const }),
        },
      },
    },
  };
}

/**
 * 两条发现路径共用的 id 收集:裸 id 去空白,空的算被忽略,同一个模型标识只留第一条。
 * 剩下的字段两条路各取各的,因此把原行一起带出来。
 */
function collectIds<T>(
  rows: readonly T[],
  provider: string,
  idOf: (row: T) => string,
): { collected: { row: T; id: string; identity: string }[]; ignoredCount: number } {
  const collected: { row: T; id: string; identity: string }[] = [];
  const seen = new Set<string>();
  let ignoredCount = 0;
  for (const row of rows) {
    const id = idOf(row).trim();
    if (id === "") {
      ignoredCount += 1;
      continue;
    }
    const identity = modelIdentity({ provider, model: id });
    if (seen.has(identity)) continue;
    seen.add(identity);
    collected.push({ row, id, identity });
  }
  return { collected, ignoredCount };
}

async function discoverBuiltinModels(
  candidate: BuiltinModelServiceCandidate,
  options: DiscoverModelsOptions,
): Promise<ModelDiscoveryResult> {
  try {
    const catalog = await loadPiProviderCatalog(candidate.provider, options);
    if (catalog === undefined) {
      return failure("provider-not-found", `Pi 模型目录里没有 ${candidate.provider} 这一家`);
    }

    const { collected, ignoredCount } = collectIds(
      catalog.models,
      candidate.provider,
      (model) => model.id,
    );
    const models: DiscoveredModel[] = collected.map(({ row: model, id, identity }) => {
      const fields: TrustedModelFields = {
        ...(model.name.trim() === "" ? {} : { name: model.name }),
        ...(model.api === "" ? {} : { api: model.api }),
        ...(normalizeModelServiceBaseUrl(model.baseUrl) === undefined ? {} : { baseUrl: model.baseUrl }),
        ...(trustedInput(model.input) ? { input: model.input } : {}),
        reasoning: model.reasoning,
        ...(positiveInteger(model.contextWindow) ? { contextWindow: model.contextWindow } : {}),
        ...(positiveInteger(model.maxTokens) ? { maxTokens: model.maxTokens } : {}),
        ...(model.thinkingLevelMap === undefined ? {} : { thinkingLevelMap: model.thinkingLevelMap }),
        ...(model.compat === undefined ? {} : { compat: model.compat }),
      };
      return { identity, provider: candidate.provider, id, fields };
    });
    if (models.length === 0) {
      return failure("empty-catalog", `Pi 模型目录里的 ${candidate.provider} 没有可用 model id`);
    }
    return { ok: true, models, ignoredCount };
  } catch (error) {
    const detail = redactFailureText(error, [candidate.credential]);
    return failure(
      "request-error",
      `Pi 模型目录读取 ${candidate.provider} 失败` + (detail === "" ? "" : ` — ${detail}`),
    );
  }
}

/** Anthropic 端点的日期版本头,值取自官方文档当前版本。 */
const ANTHROPIC_API_VERSION = "2023-06-01";

/**
 * 发现请求按接口协议分派。anthropic-messages 的端点不认 Bearer 形式的 api key,
 * 鉴权走 `x-api-key` 加 `anthropic-version`;再带 `limit=1000`——官方 `/v1/models`
 * 默认一页只回 20 条。两种协议的响应同为 `{data:[{id,…}]}`,解析共用一套。
 */
function discoveryRequest(
  baseUrl: string,
  api: (typeof CUSTOM_PROVIDER_APIS)[number],
  credential: string,
): { url: string; headers: Record<string, string> } {
  if (api === "anthropic-messages") {
    return {
      url: `${baseUrl}/models?limit=1000`,
      headers: {
        accept: "application/json",
        "x-api-key": credential,
        "anthropic-version": ANTHROPIC_API_VERSION,
      },
    };
  }
  return {
    url: `${baseUrl}/models`,
    headers: { accept: "application/json", authorization: `Bearer ${credential}` },
  };
}

/**
 * 服务接口的一行里这个模型自己的规格。字段名取 OpenRouter 与 Magpie 共用的那几个,不认识它们的
 * 服务一项都取不到。不合理的值按未知处理,由 Pi 目录与 models.dev 补:
 *
 * - 数字要是正整数;输出上限不小于上下文窗口的不算,那是网关把不知道的上限压到了窗口大小。
 * - `reasoning` 只认 `true`:Magpie 对不知道的模型也写 `false`。
 * - 输入类型只留 text 与 image,没有 text 就不算。
 * - 档位只留认识的名字。只有 Chat Completions 读它们:别的协议怎么发思考要看 Pi 的 compat。
 */
function serviceFields(
  row: Record<string, unknown>,
  api: (typeof CUSTOM_PROVIDER_APIS)[number],
): { fields: TrustedModelFields; ownLevels: boolean } {
  const name = nonEmptyString(row.display_name) ?? nonEmptyString(row.name);
  const contextWindow = [row.context_length, row.context_window].find(positiveInteger);
  const maxTokens = row.max_output_tokens;
  const modalities = recordValue(row.modalities)?.input;
  const input = Array.isArray(modalities) && modalities.includes("text")
    ? (["text", "image"] as const).filter((kind) => modalities.includes(kind)) : undefined;
  const listed = api === "openai-completions"
    ? [row.reasoning_levels, row.supported_reasoning_levels].find(Array.isArray) : undefined;
  const efforts = new Set((listed ?? []).map((level: unknown) => recordValue(level)?.effort ?? level));
  const effortOf = (level: ThinkingLevel): string => (level === "off" ? "none" : level);
  const known = THINKING_LEVELS.some((level) => efforts.has(effortOf(level)));
  return {
    fields: {
      ...(name === undefined ? {} : { name }),
      ...(input === undefined ? {} : { input }),
      ...(row.reasoning === true || known ? { reasoning: true } : {}),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(positiveInteger(maxTokens) && !(contextWindow !== undefined && maxTokens >= contextWindow)
        ? { maxTokens } : {}),
      // 没列出的档位写 null:缺席的话 Pi 会照样提供 minimal 到 high。
      ...(known
        ? {
            thinkingLevelMap: Object.fromEntries(
              THINKING_LEVELS.map((level) => [level, efforts.has(effortOf(level)) ? effortOf(level) : null]),
            ) as RuntimeThinkingLevelMap,
          }
        : {}),
    },
    // 自己列档位的服务收标准的 `reasoning_effort`。目录里的 compat 是别家接口的写法(DeepSeek 的
    // `thinking` 开关、只收 `max_tokens`),因此不抄。
    ownLevels: listed !== undefined,
  };
}

/** 窗口与输出上限来自两处时可能对不上:输出不小于窗口的去掉。两个都不是服务接口给的不管。 */
function dropImpossibleOutput({ fields, fieldSources }: DiscoveredModel): void {
  const { contextWindow, maxTokens } = fields;
  if (contextWindow === undefined || maxTokens === undefined || maxTokens < contextWindow) return;
  if (fieldSources?.contextWindow !== "service-interface" && fieldSources?.maxTokens !== "service-interface") return;
  delete fields.maxTokens;
  delete fieldSources.maxTokens;
}

export async function discoverModels(
  candidate: ModelServiceCandidate,
  options: DiscoverModelsOptions = {},
): Promise<ModelDiscoveryResult> {
  if (candidate.kind === "builtin") return discoverBuiltinModels(candidate, options);
  const baseUrl = normalizeModelServiceBaseUrl(candidate.baseUrl);
  if (baseUrl === undefined) {
    return failure("invalid-base-url", `模型服务 ${candidate.provider} 的 base URL 无效`);
  }

  const timeout = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS);
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
  try {
    const request = discoveryRequest(baseUrl, candidate.api, candidate.credential);
    const response = await fetch(request.url, { headers: request.headers, signal });
    const responseText = await response.text();
    if (!response.ok) {
      const excerpt = redactFailureText(responseText, [candidate.credential]);
      return {
        ok: false,
        failure: {
          code: "http-error",
          status: response.status,
          message:
            `模型服务 ${candidate.provider} 发现失败: HTTP ${response.status}` +
            (excerpt === "" ? "" : ` — ${excerpt}`),
        },
      };
    }

    let body: { data?: unknown } | null;
    try {
      body = JSON.parse(responseText) as { data?: unknown } | null;
    } catch {
      return failure("invalid-response", `模型服务 ${candidate.provider} 的 /models 响应不是 JSON`);
    }
    if (!Array.isArray(body?.data)) {
      return failure("invalid-response", `模型服务 ${candidate.provider} 的 /models 响应不兼容`);
    }

    const { collected, ignoredCount } = collectIds(body.data, candidate.provider, (row) =>
      typeof row === "object" && row !== null && typeof (row as { id?: unknown }).id === "string"
        ? (row as { id: string }).id
        : "",
    );
    if (collected.length === 0) {
      return failure("empty-catalog", `模型服务 ${candidate.provider} 没有返回可用的 model id`);
    }
    const piMatches = await piCatalogFieldsForModels(collected.map(({ id }) => id), options);
    const models = collected.map(({ row, id, identity }): DiscoveredModel => {
      const match = piMatches.get(id);
      const served = serviceFields(row as Record<string, unknown>, candidate.api);
      const fields: TrustedModelFields = { ...match?.fields };
      // 自定义地址后面是兼容网关:目录的 compat 剥掉只对官方地址成立的那一位(issue #262)。
      const compat = served.ownLevels ? undefined : gatewayCompat(fields.compat);
      if (compat === undefined) delete fields.compat;
      else fields.compat = compat;
      const fieldSources: TrustedModelFieldSources = {};
      const fill = (from: TrustedModelFields, source: TrustedModelFieldSource): void => {
        Object.assign(fields, from);
        for (const field of Object.keys(from)) fieldSources[field as keyof TrustedModelFields] = source;
      };
      fill({ ...fields }, "pi-catalog");
      fill(served.fields, "service-interface");
      fill({ api: candidate.api, baseUrl }, "service-target");
      return {
        identity,
        provider: candidate.provider,
        id,
        fields,
        fieldSources,
        ...(match === undefined || match.candidates.length === 0 ? {} : { candidates: match.candidates }),
      };
    });
    await supplementModelsDev(models, options);
    for (const model of models) dropImpossibleOutput(model);
    return { ok: true, models, ignoredCount };
  } catch (error) {
    const timedOut = timeout.aborted;
    const detail = timedOut ? "" : redactFailureText(error, [candidate.credential]);
    return failure(
      timedOut ? "timeout" : "request-error",
      `模型服务 ${candidate.provider} 发现${timedOut ? "超时" : "请求失败"}` +
        (detail === "" ? "" : ` — ${detail}`),
    );
  }
}

export async function validateMinimalInference(
  candidate: ModelServiceCandidate,
  modelOrId: DiscoveredModel | string,
  options: InferenceValidationOptions = {},
): Promise<InferenceValidationResult> {
  const dir = mkdtempSync(join(tmpdir(), "multireviewer-inference-"));
  try {
    let builtinTarget = options.builtinTarget;
    if (candidate.kind === "builtin" && builtinTarget === undefined) {
      // 没给目标时按 Pi 当前内置表解:该模型自己那一行,或整家唯一的目标(ADR 0027)。
      const piTargets = await piBuiltinProviderTargets(candidate.provider);
      const discovery = discoveredModel(candidate, modelOrId);
      const own =
        typeof discovery.fields.api === "string" && typeof discovery.fields.baseUrl === "string"
          ? { api: discovery.fields.api, baseUrl: discovery.fields.baseUrl }
          : piTargets?.get(discovery.id);
      const resolved = resolveBuiltinModelTarget(
        candidate.provider,
        discovery.id,
        own,
        [...(piTargets?.values() ?? [])],
      );
      if (!resolved.ok && piTargets !== undefined) return resolved;
      if (resolved.ok) builtinTarget = resolved.target;
    }
    const synthesized = synthesizeRuntimeModel(candidate, modelOrId, builtinTarget);
    if (!synthesized.ok) return synthesized;
    // 与 Review Run 同一种注册(`isolatedPinnedModelRuntime`):只注册这一个模型,协议按它
    // 自己的 api 走。Pi 内置的 provider 对象是单协议派发(0.84.4 的 OpenRouter 只认 Chat
    // Completions),直接拿它验证会把 Anthropic Messages 的模型也发成 Chat Completions,
    // 验证通过的东西与真实运行就不是同一条路(ADR 0027)。
    const modelRuntime = await isolatedPinnedModelRuntime(dir, synthesized.value.runtime);
    if (candidate.credential === "") {
      return {
        ok: false,
        failure: { code: "inference-failed", message: `模型服务 ${candidate.provider} 没有模型凭据` },
      };
    }

    const target = synthesized.value.runtime;
    const model = {
      provider: target.provider,
      id: target.id,
      name: target.name,
      api: target.api,
      baseUrl: target.baseUrl,
      reasoning: target.reasoning,
      input: [...target.input],
      // Pi 的模型必须带这一项,它拿它折算自己的会话统计。产品不读那个数字,给零费率
      // 即可;缺这一项 pi-ai 会在算成本时当场抛。
      cost: ZERO_MODEL_COST,
      contextWindow: target.contextWindow,
      maxTokens: target.maxTokens,
      ...(target.thinkingLevelMap === undefined ? {} : { thinkingLevelMap: target.thinkingLevelMap }),
      ...(target.compat === undefined ? {} : { compat: target.compat }),
    };

    const timeoutMs = options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
    await modelRuntime.setRuntimeApiKey(candidate.provider, candidate.credential, { signal });
    const response = await modelRuntime.completeSimple(
      model,
      {
        messages: [{ role: "user", content: "Reply exactly OK", timestamp: Date.now() }],
      },
      {
        apiKey: candidate.credential,
        cacheRetention: "none",
        fetch: globalThis.fetch,
        maxRetries: 0,
        maxTokens: Math.min(16, target.maxTokens),
        // Pi 将 Responses 的输出下限抬到 16;验证仍须遵守模型规格中的更小上限。
        ...(target.api === "openai-responses" && target.maxTokens < 16 ? {
          onPayload: (payload: unknown) => {
            const params = payload as Record<string, unknown>;
            return typeof params["max_output_tokens"] === "number"
              ? { ...params, max_output_tokens: target.maxTokens }
              : undefined;
          },
        } : {}),
        signal,
        // 不带 temperature:验证只看这一笔请求能不能通,而 adaptive thinking 模型
        // (fable / opus-5)对显式 temperature 直接 400 deprecated。
        timeoutMs,
      },
    );
    if (response.stopReason !== "stop" && response.stopReason !== "length") {
      const detail = redactFailureText(response.errorMessage ?? response.stopReason, [candidate.credential]);
      return {
        ok: false,
        failure: {
          code: timeout.aborted ? "timeout" : "inference-failed",
          message:
            `模型服务 ${candidate.provider} 真实推理${timeout.aborted ? "超时" : "失败"}` +
            (detail === "" ? "" : ` — ${detail}`),
        },
      };
    }
    return { ok: true };
  } catch (error) {
    const detail = redactFailureText(error, [candidate.credential]);
    return {
      ok: false,
      failure: {
        code: "inference-failed",
        message:
          `模型服务 ${candidate.provider} 真实推理失败` + (detail === "" ? "" : ` — ${detail}`),
      },
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
