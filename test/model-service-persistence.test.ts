import assert from "node:assert/strict";
import { test } from "node:test";

import { reviewerPin, type ReviewerRuntimePlan } from "../src/config.ts";
import {
  modelServiceTargetFingerprint,
  openStore,
  type ModelServiceVersionCommit,
} from "../src/review/store/index.ts";
import { modelServiceTargetSetFingerprint } from "../src/review/store/shared.ts";
import { makeTestDatabase, testCleanups, withTestDb } from "./support/git-fixture.ts";
import { putGlobalSettings } from "./support/store-seed.ts";

const cleanups = testCleanups();

function availableService(
  provider: string,
  models: readonly string[],
  ciphertext = `ciphertext-${provider}`,
  baseUrl = `https://${provider}.example.test/v1`,
): ModelServiceVersionCommit {
  const committedAt = "2026-08-20T10:00:00.000Z";
  return {
    provider,
    type: "custom",
    baseUrl,
    api: "openai-completions",
    targetFingerprint: modelServiceTargetFingerprint(baseUrl, "openai-completions"),
    disabledReason: null,
    createdAt: committedAt,
    updatedAt: committedAt,
    credential: {
      state: "verified",
      apiKeyEncrypted: ciphertext,
      updatedAt: committedAt,
      verifiedAt: committedAt,
      validationModel: `${provider}:${models[0] ?? "validation"}`,
      verificationSource: "inference",
    },
    directory: {
      state: "available",
      lastAttemptAt: committedAt,
      lastSuccessAt: committedAt,
      failure: null,
      ignoredModelCount: 0,
    },
    automaticModels: models.map((model) => ({
      identity: `${provider}:${model}`,
      provider,
      id: model,
      fields: {},
    })),
    supplements: [],
  };
}


test("自动目录快照往返稀疏可信字段", async () => {
  const db = await makeTestDatabase();
  cleanups.push(db.cleanup);
  const store = openStore(db.url);

  assert.equal(
    await store.commitModelServiceVersion(null, {
      provider: "corp-gateway",
      type: "custom",
      baseUrl: "https://ai.corp.example/v1",
      api: "openai-completions",
      targetFingerprint: "target-fingerprint-v1",
      disabledReason: null,
      createdAt: "2026-08-20T00:00:00.000Z",
      updatedAt: "2026-08-20T00:01:00.000Z",
      credential: {
        state: "verified",
        apiKeyEncrypted: "cipher-v1",
        updatedAt: "2026-08-20T00:01:00.000Z",
        verifiedAt: "2026-08-20T00:01:30.000Z",
        validationModel: "corp-gateway:free-model",
        verificationSource: "inference",
      },
      directory: {
        state: "available",
        lastAttemptAt: "2026-08-20T00:01:10.000Z",
        lastSuccessAt: "2026-08-20T00:01:10.000Z",
        failure: null,
        ignoredModelCount: 0,
      },
      automaticModels: [
        {
          identity: "corp-gateway:id-only-model",
          provider: "corp-gateway",
          id: "id-only-model",
          fields: {},
        },
        {
          identity: "corp-gateway:sparse-model",
          provider: "corp-gateway",
          id: "sparse-model",
          fields: {
            name: "Sparse Model",
            api: "openai-responses",
            baseUrl: "https://catalog.example/v1",
            input: ["text", "image"],
            reasoning: true,
            contextWindow: 32_000,
            maxTokens: 4096,
          },
          fieldSources: {
            name: "service-interface",
            api: "service-target",
            baseUrl: "service-target",
            input: "models-dev",
            reasoning: "pi-catalog",
            contextWindow: "models-dev",
            maxTokens: "models-dev",
          },
          candidates: [
            { id: "pi:corp", label: "corp（官方）", official: true, values: { input: ["text", "image"], contextWindow: 32_000 } },
            { id: "pi:reseller", label: "reseller", official: false, values: { contextWindow: 16_000 } },
          ],
        },
        {
          identity: "corp-gateway:free-model",
          provider: "corp-gateway",
          id: "free-model",
          fields: { reasoning: false },
        },
      ],
      supplements: [],
    }),
    1,
  );

  const reopened = openStore(db.url);
  assert.deepEqual((await reopened.getModelService("corp-gateway"))!.automaticModels, [
    {
      identity: "corp-gateway:free-model",
      provider: "corp-gateway",
      id: "free-model",
      fields: { reasoning: false },
    },
    {
      identity: "corp-gateway:id-only-model",
      provider: "corp-gateway",
      id: "id-only-model",
      fields: {},
    },
    {
      identity: "corp-gateway:sparse-model",
      provider: "corp-gateway",
      id: "sparse-model",
      fields: {
        name: "Sparse Model",
        api: "openai-responses",
        baseUrl: "https://catalog.example/v1",
        input: ["text", "image"],
        reasoning: true,
        contextWindow: 32_000,
        maxTokens: 4096,
      },
      fieldSources: {
        name: "service-interface",
        api: "service-target",
        baseUrl: "service-target",
        input: "models-dev",
        reasoning: "pi-catalog",
        contextWindow: "models-dev",
        maxTokens: "models-dev",
      },
      candidates: [
        { id: "pi:corp", label: "corp（官方）", official: true, values: { input: ["text", "image"], contextWindow: 32_000 } },
        { id: "pi:reseller", label: "reseller", official: false, values: { contextWindow: 16_000 } },
      ],
    },
  ]);
  await withTestDb(db.url, async (sql) => {
    const [idOnly] = await sql(
      `SELECT name, api, base_url, input_json, reasoning, context_window, max_tokens
         FROM model_directory_model WHERE provider = $1 AND model = $2`,
      "corp-gateway",
      "id-only-model",
    );
    assert.deepEqual(
      [
        idOnly!["name"],
        idOnly!["api"],
        idOnly!["base_url"],
        idOnly!["input_json"],
        idOnly!["reasoning"],
        idOnly!["context_window"],
        idOnly!["max_tokens"],
      ],
      [null, null, null, null, null, null, null],
      "运行基线被写成了自动发现事实",
    );
  });
});

test("模型服务当前版本把目标、凭据证据、目录与补录作为一个原子快照保存", async () => {
  const db = await makeTestDatabase();
  cleanups.push(db.cleanup);
  const store = openStore(db.url);

  const committed = await store.commitModelServiceVersion(null, {
    provider: "corp-gateway",
    type: "custom",
    baseUrl: "https://ai.corp.example/v1",
    api: "openai-completions",
    targetFingerprint: "target-fingerprint-v1",
    disabledReason: null,
    createdAt: "2026-08-20T00:00:00.000Z",
    updatedAt: "2026-08-20T00:01:00.000Z",
    credential: {
      state: "verified",
      apiKeyEncrypted: "cipher-v1",
      updatedAt: "2026-08-20T00:01:00.000Z",
      verifiedAt: "2026-08-20T00:01:30.000Z",
      validationModel: "corp-gateway:qwen3-max",
      verificationSource: "inference",
    },
    directory: {
      state: "available",
      lastAttemptAt: "2026-08-20T00:01:10.000Z",
      lastSuccessAt: "2026-08-20T00:01:10.000Z",
      failure: null,
      ignoredModelCount: 2,
    },
    automaticModels: [
      {
        identity: "corp-gateway:qwen3-max",
        provider: "corp-gateway",
        id: "qwen3-max",
        fields: {},
      },
      {
        identity: "corp-gateway:glm-5",
        provider: "corp-gateway",
        id: "glm-5",
        fields: {},
      },
    ],
    supplements: [
      {
        model: "qwen3-max",
        source: "manual",
        targetFingerprint: "target-fingerprint-v1",
        createdAt: "2026-08-20T00:01:30.000Z",
      },
    ],
  });

  assert.equal(committed, 1);
  assert.deepEqual(await store.getModelService("corp-gateway"), {
    provider: "corp-gateway",
    type: "custom",
    version: 1,
    baseUrl: "https://ai.corp.example/v1",
    api: "openai-completions",
    targetFingerprint: "target-fingerprint-v1",
    targets: null,
    disabledReason: null,
    createdAt: "2026-08-20T00:00:00.000Z",
    updatedAt: "2026-08-20T00:01:00.000Z",
    credential: {
      state: "verified",
      apiKeyEncrypted: "cipher-v1",
      updatedAt: "2026-08-20T00:01:00.000Z",
      verifiedAt: "2026-08-20T00:01:30.000Z",
      validationModel: "corp-gateway:qwen3-max",
      verificationSource: "inference",
    },
    directory: {
      state: "available",
      lastAttemptAt: "2026-08-20T00:01:10.000Z",
      lastSuccessAt: "2026-08-20T00:01:10.000Z",
      failure: null,
      ignoredModelCount: 2,
    },
    automaticModels: [
      {
        identity: "corp-gateway:glm-5",
        provider: "corp-gateway",
        id: "glm-5",
        fields: {},
      },
      {
        identity: "corp-gateway:qwen3-max",
        provider: "corp-gateway",
        id: "qwen3-max",
        fields: {},
      },
    ],
    supplements: [
      {
        provider: "corp-gateway",
        model: "qwen3-max",
        source: "manual",
        targetFingerprint: "target-fingerprint-v1",
        createdAt: "2026-08-20T00:01:30.000Z",
      },
    ],
    modelSpecOverrides: [],
  });
});

test("模型规格覆盖独立存储并保留停用状态,同目标切版保留,换目标清除且切回不复活", async () => {
  const db = await makeTestDatabase();
  cleanups.push(db.cleanup);
  const store = openStore(db.url);
  const record = availableService("override-lifecycle", ["vendor/model"]);
  const provider = record.provider;
  const model = "vendor/model";
  const at = record.updatedAt;
  const overrides = { contextWindow: 1_000_000, maxTokens: 384_000, compat: {}, thinkingLevelMap: { off: null } };
  assert.equal(await store.commitModelServiceVersion(null, record), 1);
  assert.equal((await store.updateModelServiceModelStates(provider, 1, [model], false, at)).status, "updated");
  assert.deepEqual(await store.replaceModelSpecOverrides(provider, model, 1, "wrong-target", overrides, at), { status: "target-unresolved" });
  assert.deepEqual(await store.replaceModelSpecOverrides(provider, "missing", 1, record.targetFingerprint!, overrides, at), { status: "unknown-model" });
  assert.deepEqual(await store.replaceModelSpecOverrides(provider, model, 1, record.targetFingerprint!, overrides, at), { status: "updated", version: 2 });
  assert.deepEqual(await store.replaceModelSpecOverrides(provider, model, 1, record.targetFingerprint!, {}, at), { status: "version-conflict" });
  const reopened = openStore(db.url);
  const saved = (await reopened.getModelService(provider))!;
  assert.deepEqual(saved.modelSpecOverrides, [{ model, targetFingerprint: record.targetFingerprint, overrides }]);
  assert.deepEqual(saved.automaticModels, record.automaticModels, "覆盖不能写成自动事实");
  assert.equal((await reopened.listModelServiceModelStates(provider))[0]!.enabled, false);
  await withTestDb(db.url, async (sql) => {
    const [directory] = await sql("SELECT service_version FROM model_directory WHERE provider = $1", provider);
    assert.equal(directory!["service_version"], 2);
  });
  assert.equal(await store.commitModelServiceVersion(2, { ...record, credential: { ...record.credential, apiKeyEncrypted: "rotated-ciphertext" } }), 3);
  assert.deepEqual((await store.getModelService(provider))!.modelSpecOverrides, saved.modelSpecOverrides);
  assert.deepEqual(await store.replaceModelSpecOverrides(provider, model, 3, record.targetFingerprint!, {}, at), { status: "updated", version: 4 });
  assert.deepEqual((await store.getModelService(provider))!.modelSpecOverrides, []);
  assert.equal((await store.replaceModelSpecOverrides(provider, model, 4, record.targetFingerprint!, overrides, at)).status, "updated");
  const changed = availableService(provider, [model], "new-ciphertext", "https://other-target.test/v1");
  assert.equal(await store.commitModelServiceVersion(5, changed), 6);
  assert.deepEqual((await store.getModelService(provider))!.modelSpecOverrides, []);
  assert.equal(await store.commitModelServiceVersion(6, record), 7);
  assert.deepEqual((await store.getModelService(provider))!.modelSpecOverrides, []);
});

test("内置多目标目录暂时缺席时保留覆盖,来源恢复后仍能读回", async () => {
  const db = await makeTestDatabase();
  cleanups.push(db.cleanup);
  const store = openStore(db.url);
  const provider = "builtin-override-missing";
  const model = "vendor/model";
  const firstTarget = { api: "openai-completions", baseUrl: "https://first.example.test/v1" };
  const secondTarget = { api: "anthropic-messages", baseUrl: "https://second.example.test" };
  const targets = [firstTarget, secondTarget];
  const record: ModelServiceVersionCommit = {
    ...availableService(provider, [model]),
    type: "builtin",
    baseUrl: null,
    api: null,
    targets,
    targetFingerprint: modelServiceTargetSetFingerprint(targets),
    automaticModels: [{ identity: `${provider}:${model}`, provider, id: model, fields: firstTarget }],
  };
  const fingerprint = modelServiceTargetFingerprint(firstTarget.baseUrl, firstTarget.api);
  const overrides = { contextWindow: 1_000_000, maxTokens: 384_000 };
  const saved = [{ model, targetFingerprint: fingerprint, overrides }];
  assert.equal(await store.commitModelServiceVersion(null, record), 1);
  assert.deepEqual(await store.replaceModelSpecOverrides(provider, model, 1, fingerprint, overrides, record.updatedAt), { status: "updated", version: 2 });
  const absent = { ...record, automaticModels: [], credential: { ...record.credential, apiKeyEncrypted: "rotated-ciphertext" } };
  assert.equal(await putGlobalSettings(store, { auxiliaryModelJson: JSON.stringify({ provider, model }) }), true);
  assert.equal(await store.commitModelServiceVersion(2, absent), undefined, "已有引用仍阻止来源消失");
  assert.equal((await store.getModelService(provider))!.version, 2);
  assert.equal(await putGlobalSettings(store, { auxiliaryModelJson: null }), true);
  assert.equal(await store.commitModelServiceVersion(2, absent), 3);
  const reopened = openStore(db.url);
  const missing = (await reopened.getModelService(provider))!;
  assert.deepEqual(missing.automaticModels, []);
  assert.deepEqual(missing.supplements, []);
  assert.deepEqual(missing.modelSpecOverrides, saved);
  assert.deepEqual(await reopened.replaceModelSpecOverrides(provider, model, 3, fingerprint, overrides, record.updatedAt), { status: "unknown-model" });
  assert.equal(await putGlobalSettings(reopened, { auxiliaryModelJson: JSON.stringify({ provider, model }) }), false, "留存覆盖不能充当模型来源");
  assert.equal(await reopened.commitModelServiceVersion(3, record), 4);
  assert.deepEqual((await reopened.getModelService(provider))!.modelSpecOverrides, saved);
  assert.equal(await putGlobalSettings(reopened, { auxiliaryModelJson: JSON.stringify({ provider, model }) }), true);
});

for (const change of ["bound-target", "unbound-target", "removed-binding"] as const) {
  test(`内置模型规格覆盖在 ${change} 时清除,切回不复活`, async () => {
    const db = await makeTestDatabase();
    cleanups.push(db.cleanup);
    const store = openStore(db.url);
    const provider = `builtin-override-${change}`;
    const model = "vendor/model";
    const firstTarget = { api: "openai-completions", baseUrl: "https://first.example.test/v1" };
    const secondTarget = { api: "anthropic-messages", baseUrl: "https://second.example.test" };
    const targets = [firstTarget, secondTarget];
    const record: ModelServiceVersionCommit = {
      ...availableService(provider, [model]),
      type: "builtin",
      baseUrl: null,
      api: null,
      targets,
      targetFingerprint: modelServiceTargetSetFingerprint(targets),
      automaticModels: [{ identity: `${provider}:${model}`, provider, id: model, fields: firstTarget }],
    };
    const fingerprint = modelServiceTargetFingerprint(firstTarget.baseUrl, firstTarget.api);
    assert.equal(await store.commitModelServiceVersion(null, record), 1);
    assert.deepEqual(await store.replaceModelSpecOverrides(provider, model, 1, fingerprint, { contextWindow: 1_000_000 }, record.updatedAt), { status: "updated", version: 2 });
    const nextTargets = change === "removed-binding" ? [secondTarget] : targets;
    const changed: ModelServiceVersionCommit = {
      ...record,
      targets: nextTargets,
      targetFingerprint: modelServiceTargetSetFingerprint(nextTargets),
      automaticModels: change === "removed-binding" ? [] : [{
        identity: `${provider}:${model}`, provider, id: model,
        fields: change === "bound-target" ? secondTarget : { ...firstTarget, baseUrl: "https://unbound.example.test/v1" },
      }],
    };
    assert.equal(await store.commitModelServiceVersion(2, changed), 3);
    const reopened = openStore(db.url);
    assert.deepEqual((await reopened.getModelService(provider))!.modelSpecOverrides, []);
    assert.equal(await reopened.commitModelServiceVersion(3, record), 4);
    assert.deepEqual((await reopened.getModelService(provider))!.modelSpecOverrides, []);
  });
}

test("旧版本候选不写入，匹配版本时整份快照推进并替换目录来源", async () => {
  const db = await makeTestDatabase();
  cleanups.push(db.cleanup);
  const store = openStore(db.url);
  const first = {
    provider: "openrouter",
    type: "builtin" as const,
    baseUrl: null,
    api: null,
    targetFingerprint: "pi-target-v1",
    disabledReason: null,
    createdAt: "2026-08-20T01:00:00.000Z",
    updatedAt: "2026-08-20T01:00:00.000Z",
    credential: {
      state: "pending-reverification" as const,
      apiKeyEncrypted: "cipher-old",
      updatedAt: "2026-08-20T01:00:00.000Z",
      verifiedAt: null,
      validationModel: null,
      verificationSource: null,
    },
    directory: {
      state: "discovery-failed" as const,
      lastAttemptAt: "2026-08-20T01:00:10.000Z",
      lastSuccessAt: null,
      failure: "503 unavailable",
      ignoredModelCount: 0,
    },
    automaticModels: [] as const,
    supplements: [
      {
        model: "old-model",
        source: "migration-retention" as const,
        targetFingerprint: null,
        createdAt: "2026-08-20T01:00:00.000Z",
      },
    ],
  };
  await assert.rejects(
    () =>
      store.commitModelServiceVersion(null, {
        ...first,
        automaticModels: [
          { identity: "openrouter:duplicate", provider: "openrouter", id: "duplicate", fields: {} },
          { identity: "openrouter:duplicate", provider: "openrouter", id: "duplicate", fields: {} },
        ],
      }),
    /空、重复或身份不一致/,
  );
  assert.equal(await store.getModelService("openrouter"), undefined);
  assert.equal(await store.commitModelServiceVersion(null, first), 1);

  const second = {
    ...first,
    createdAt: "should-not-replace-original-creation-time",
    updatedAt: "2026-08-20T02:00:00.000Z",
    credential: {
      state: "verified" as const,
      apiKeyEncrypted: "cipher-new",
      updatedAt: "2026-08-20T02:00:00.000Z",
      verifiedAt: "2026-08-20T02:00:30.000Z",
      validationModel: "openrouter:new-model",
      verificationSource: "inference" as const,
    },
    directory: {
      state: "available" as const,
      lastAttemptAt: "2026-08-20T02:00:10.000Z",
      lastSuccessAt: "2026-08-20T02:00:10.000Z",
      failure: null,
      ignoredModelCount: 0,
    },
    automaticModels: [
      {
        identity: "openrouter:new-model",
        provider: "openrouter",
        id: "new-model",
        fields: {},
      },
    ] as const,
    supplements: [
      {
        model: "new-model",
        source: "manual" as const,
        targetFingerprint: "pi-target-v1",
        createdAt: "2026-08-20T02:00:30.000Z",
      },
    ],
  };
  assert.equal(await store.commitModelServiceVersion(0, second), undefined);
  assert.equal((await store.getModelService("openrouter"))!.version, 1);
  assert.deepEqual((await store.getModelService("openrouter"))!.automaticModels, []);

  assert.equal(await store.commitModelServiceVersion(1, second), 2);
  const current = (await store.getModelService("openrouter"))!;
  assert.equal(current.version, 2);
  assert.equal(current.createdAt, first.createdAt);
  assert.equal(current.credential.apiKeyEncrypted, "cipher-new");
  assert.deepEqual(current.automaticModels, [
    {
      identity: "openrouter:new-model",
      provider: "openrouter",
      id: "new-model",
      fields: {},
    },
  ]);
  assert.deepEqual(current.supplements.map((entry) => entry.model), ["new-model"]);
});

test("模型引用按完整身份列出全局、显式覆盖与跟随全局位置", async () => {
  const db = await makeTestDatabase();
  cleanups.push(db.cleanup);
  const store = openStore(db.url);
  assert.equal(await store.commitModelServiceVersion(null, availableService("alpha", ["global", "shared"])), 1);
  assert.equal(await store.commitModelServiceVersion(null, availableService("beta", ["override"])), 1);
  await putGlobalSettings(store, {
    reviewersJson: JSON.stringify([
      { provider: "alpha", model: "global" },
      { provider: "alpha", model: "shared" },
    ]),
    maxChangedLinesPerBatch: null,
  });
  await store.registerRepo({
    repoId: 1,
    owner: "acme",
    repo: "follows-global",
    generation: 1,
    key: "follow-key",
  });
  await store.registerRepo({
    repoId: 2,
    owner: "acme",
    repo: "explicit",
    generation: 1,
    key: "explicit-key",
    reviewersJson: JSON.stringify([
      { provider: "alpha", model: "shared" },
      { provider: "beta", model: "override" },
    ]),
  });
  await store.registerRepo({
    repoId: 3,
    owner: "acme",
    repo: "removed",
    generation: 1,
    key: "removed-key",
  });
  await store.removeRepo(3);

  assert.deepEqual(await store.listModelReferences(), [
    {
      identity: "alpha:global",
      provider: "alpha",
      model: "global",
      locations: [
        { kind: "global" },
        { kind: "following-global", repositoryCount: 1 },
      ],
    },
    {
      identity: "alpha:shared",
      provider: "alpha",
      model: "shared",
      locations: [
        { kind: "global" },
        { kind: "following-global", repositoryCount: 1 },
        {
          kind: "repository-override",
          repoId: 2,
          owner: "acme",
          repo: "explicit",
        },
      ],
    },
    {
      identity: "beta:override",
      provider: "beta",
      model: "override",
      locations: [
        {
          kind: "repository-override",
          repoId: 2,
          owner: "acme",
          repo: "explicit",
        },
      ],
    },
  ]);
});

test("只被辅助模型引用的模型照样拦下删服务与摘唯一来源补录", async () => {
  const db = await makeTestDatabase();
  cleanups.push(db.cleanup);
  const store = openStore(db.url);
  const provider = "aux-only";
  const baseUrl = `https://${provider}.example.test/v1`;
  // `solo` 只有补录这一个来源:摘掉它,这个模型就没了来源。
  const withSupplement: ModelServiceVersionCommit = {
    ...availableService(provider, ["kept"], `ciphertext-${provider}`, baseUrl),
    supplements: [{
      model: "solo",
      source: "manual",
      targetFingerprint: modelServiceTargetFingerprint(baseUrl, "openai-completions"),
      createdAt: "2026-08-20T10:00:00.000Z",
    }],
  };
  assert.equal(await store.commitModelServiceVersion(null, withSupplement), 1);
  const dropSupplement: ModelServiceVersionCommit = { ...withSupplement, supplements: [] };
  const auxiliary = JSON.stringify({ provider, model: "solo" });

  // 全局那一处辅助模型引用它:事务内的兜底与 `listModelReferences` 同一份判据(issue #303)。
  assert.equal(await putGlobalSettings(store, { auxiliaryModelJson: auxiliary }), true);
  assert.equal(await store.removeCustomModelService(provider, 1), false, "被全局辅助模型引用即删不动");
  assert.equal(await store.commitModelServiceVersion(1, dropSupplement), undefined, "唯一来源摘不掉");

  // 换成仓库那一处引用它,全局清空:两种辅助模型位置同等受保护。
  assert.equal(await putGlobalSettings(store, { auxiliaryModelJson: null }), true);
  assert.equal(await store.registerRepo({
    repoId: 71,
    owner: "acme",
    repo: "aux-override",
    generation: 1,
    key: "aux-override-key",
  }), true);
  assert.equal(
    (await store.putRepoSettings(71, 0, {
      reviewersJson: null,
      auxiliaryModelJson: auxiliary,
      minReportSeverity: null,
      defaultBranch: null,
      autoReviewBranches: null,
    })).ok,
    true,
  );
  assert.equal(await store.removeCustomModelService(provider, 1), false, "被仓库辅助模型引用即删不动");
  assert.equal(await store.commitModelServiceVersion(1, dropSupplement), undefined, "唯一来源摘不掉");

  // 两处都清掉之后才动得了。
  assert.equal(
    (await store.putRepoSettings(71, 1, {
      reviewersJson: null,
      auxiliaryModelJson: null,
      minReportSeverity: null,
      defaultBranch: null,
      autoReviewBranches: null,
    })).ok,
    true,
  );
  assert.equal(await store.commitModelServiceVersion(1, dropSupplement), 2);
  assert.equal(await store.removeCustomModelService(provider, 2), true);
});

test("冲突自定义 provider 改名原子迁移服务、全局组合与全部仓库覆盖，历史记录不动", async () => {
  const db = await makeTestDatabase();
  cleanups.push(db.cleanup);
  const store = openStore(db.url);
  const conflicted = {
    ...availableService("openai", ["global-model", "repo-model"]),
    disabledReason: "name-conflict" as const,
  };
  assert.equal(await store.commitModelServiceVersion(null, conflicted), 1);
  assert.equal(await putGlobalSettings(store, {
    reviewersJson: JSON.stringify([{ provider: "openai", model: "global-model" }]),
    maxChangedLinesPerBatch: 17,
  }), true);
  assert.equal(await store.registerRepo({
    repoId: 41,
    owner: "acme",
    repo: "first",
    generation: 1,
    key: "first-key",
    reviewersJson: JSON.stringify([{ provider: "openai", model: "repo-model" }]),
  }), true);
  assert.equal(await store.registerRepo({
    repoId: 42,
    owner: "acme",
    repo: "second",
    generation: 1,
    key: "second-key",
    reviewersJson: JSON.stringify([{ provider: "openai", model: "global-model" }]),
  }), true);

  const historyBefore = await withTestDb(db.url, async (sql) => {
    const [run] = await sql(
      `INSERT INTO review_run
         (owner, repo, pull_number, head_sha, started_at, changed_files, changed_lines, batch_count, failed)
       VALUES ($1, $2, $3, $4, $5, 1, 2, 1, false) RETURNING id`,
      "acme",
      "first",
      7,
      "head",
      "2026-08-20T11:00:00.000Z",
    );
    const runId = run!["id"];
    await sql(
      `INSERT INTO reviewer_outcome
         (run_id, model, failure, finding_count, anomaly_count, rejected_tool_calls, duration_ms)
       VALUES ($1, $2, NULL, 1, 0, 0, 23)`,
      runId,
      "openai:global-model",
    );
    const [finding] = await sql(
      `INSERT INTO finding
         (run_id, file, line, severity, category, description, fingerprint, group_index)
       VALUES ($1, 'src/a.ts', 3, 'P1', 'correctness', 'history', 'stable-fingerprint', 0)
       RETURNING id`,
      runId,
    );
    await sql(
      `INSERT INTO finding_attribution
         (finding_id, position, model, severity, category, description)
       VALUES ($1, 0, $2, 'P1', 'correctness', 'history')`,
      finding!["id"],
      "openai:global-model",
    );
    return {
      runs: await sql("SELECT * FROM review_run"),
      outcomes: await sql("SELECT * FROM reviewer_outcome"),
      findings: await sql("SELECT * FROM finding"),
      attributions: await sql("SELECT * FROM finding_attribution"),
    };
  });

  const reopened = openStore(db.url);
  const result = await reopened.renameConflictingCustomModelService(
    "openai",
    "corp-openai",
    1,
    "2026-08-20T12:00:00.000Z",
  );
  assert.deepEqual(result, { status: "renamed", version: 2 });
  assert.equal(await reopened.getModelService("openai"), undefined);
  const renamed = (await reopened.getModelService("corp-openai"))!;
  assert.equal(renamed.version, 2);
  assert.equal(renamed.disabledReason, null);
  assert.equal(renamed.credential.validationModel, "corp-openai:global-model");
  assert.deepEqual(renamed.automaticModels.map(({ identity }) => identity), [
    "corp-openai:global-model",
    "corp-openai:repo-model",
  ]);
  assert.deepEqual(JSON.parse((await reopened.getGlobalSettings()).reviewersJson!), [
    { provider: "corp-openai", model: "global-model" },
  ]);
  assert.equal((await reopened.getGlobalSettings()).version, 3);
  assert.deepEqual(JSON.parse((await reopened.getRepo(41))!.reviewersJson!), [
    { provider: "corp-openai", model: "repo-model" },
  ]);
  assert.deepEqual(JSON.parse((await reopened.getRepo(42))!.reviewersJson!), [
    { provider: "corp-openai", model: "global-model" },
  ]);

  await withTestDb(db.url, async (sql) => {
    assert.deepEqual({
      runs: await sql("SELECT * FROM review_run"),
      outcomes: await sql("SELECT * FROM reviewer_outcome"),
      findings: await sql("SELECT * FROM finding"),
      attributions: await sql("SELECT * FROM finding_attribution"),
    }, historyBefore);
  });
});

test("冲突 provider 改名遇到缺失引用或旧版本时完整回滚", async () => {
  const db = await makeTestDatabase();
  cleanups.push(db.cleanup);
  const store = openStore(db.url);
  assert.equal(await store.commitModelServiceVersion(null, {
    ...availableService("openai", ["kept"]),
    disabledReason: "name-conflict",
  }), 1);
  await withTestDb(db.url, async (sql) => {
    await sql(
      "INSERT INTO global_setting (key, value) VALUES ('reviewers', $1) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      JSON.stringify([{ provider: "openai", model: "missing" }]),
    );
  });

  const before = JSON.stringify({
    service: await store.getModelService("openai"),
    settings: await store.getGlobalSettings(),
  });
  assert.deepEqual(
    await store.renameConflictingCustomModelService("openai", "corp-openai", 1, "2026-08-20T12:00:00.000Z"),
    {
      status: "missing-models",
      references: [{
        identity: "openai:missing",
        provider: "openai",
        model: "missing",
        locations: [{ kind: "global" }],
      }],
    },
  );
  assert.equal(JSON.stringify({
    service: await store.getModelService("openai"),
    settings: await store.getGlobalSettings(),
  }), before);
  assert.equal(await store.getModelService("corp-openai"), undefined);
  assert.deepEqual(
    await store.renameConflictingCustomModelService("openai", "corp-openai", 2, "2026-08-20T12:00:00.000Z"),
    { status: "version-conflict" },
  );
  assert.deepEqual(
    await store.renameConflictingCustomModelService("openai", "INVALID", 1, "2026-08-20T12:00:00.000Z"),
    { status: "invalid-provider" },
  );
  assert.equal(await store.getModelService("corp-openai"), undefined);
});

test("Review Run 启动快照只读生效组合引用的服务密文,后续读取才看见新版本", async () => {
  const db = await makeTestDatabase();
  cleanups.push(db.cleanup);
  const store = openStore(db.url);

  await store.registerRepo({
    repoId: 7,
    owner: "acme",
    repo: "widgets",
    generation: 1,
    key: "hook-key",
  });
  assert.equal(
    await store.commitModelServiceVersion(
      null,
      availableService(
        "used",
        ["m1"],
        "ciphertext-used-v1",
        "https://used-v1.example.test/v1",
      ),
    ),
    1,
  );
  assert.equal(
    await store.commitModelServiceVersion(
      null,
      availableService(
        "unused",
        ["other"],
        "ciphertext-must-not-cross-boundary",
        "https://unused.example.test/v1",
      ),
    ),
    1,
  );
  assert.equal(await putGlobalSettings(store, {
    reviewersJson: JSON.stringify([{ provider: "used", model: "m1" }]),
    maxChangedLinesPerBatch: 17,
  }), true);

  const first = await store.getReviewRunSnapshot(7);
  assert.deepEqual(first.reviewers, [{ provider: "used", model: "m1" }]);
  assert.equal(first.maxChangedLinesPerBatch, 17);
  assert.equal(first.modelServices.length, 1);
  assert.equal(first.modelServices[0]!.version, 1);
  assert.equal(first.modelServices[0]!.credential.apiKeyEncrypted, "ciphertext-used-v1");
  assert.equal(JSON.stringify(first).includes("ciphertext-must-not-cross-boundary"), false);

  assert.equal(
    await store.commitModelServiceVersion(
      1,
      availableService(
        "used",
        ["m1"],
        "ciphertext-used-v2",
        "https://used-v2.example.test/v1",
      ),
    ),
    2,
  );
  await putGlobalSettings(store, {
    reviewersJson: JSON.stringify([{ provider: "used", model: "m1" }]),
    maxChangedLinesPerBatch: 999,
  });

  assert.equal(first.modelServices[0]!.version, 1, "已返回的快照被当前服务切版改写了");
  assert.equal(first.maxChangedLinesPerBatch, 17);
  const second = await store.getReviewRunSnapshot(7);
  assert.equal(second.modelServices[0]!.version, 2);
  assert.equal(second.modelServices[0]!.credential.apiKeyEncrypted, "ciphertext-used-v2");

  assert.equal(second.maxChangedLinesPerBatch, 999);
});

test("两个 Store handle 交错时组合写与服务来源删除互相原子阻断", async () => {
  const db = await makeTestDatabase();
  cleanups.push(db.cleanup);
  const first = openStore(db.url);
  const second = openStore(db.url);
  try {
    assert.equal(
      await first.commitModelServiceVersion(null, availableService("race", ["kept", "removed"])),
      1,
    );
    const staleVersion = (await first.getModelService("race"))!.version;
    assert.equal(
      await second.commitModelServiceVersion(
        staleVersion,
        availableService("race", ["kept"], "ciphertext-race-v2"),
      ),
      2,
    );

    const removedCombination = JSON.stringify([{ provider: "race", model: "removed" }]);
    assert.equal(await putGlobalSettings(first, {
      reviewersJson: removedCombination,
      maxChangedLinesPerBatch: 17,
    }), false, "服务先切版后，旧候选不能写进全局组合");
    assert.equal((await first.getGlobalSettings()).reviewersJson, null);
    assert.equal(await first.registerRepo({
      repoId: 91,
      owner: "acme",
      repo: "rejected-registration",
      generation: 1,
      key: "rejected-key",
      reviewersJson: removedCombination,
    }), false, "注册覆盖与首把 Key 都不能留下");
    assert.equal(await first.getRepo(91), undefined);

    assert.equal(await first.registerRepo({
      repoId: 92,
      owner: "acme",
      repo: "override-race",
      generation: 1,
      key: "accepted-key",
    }), true);
    assert.deepEqual(
      await first.putRepoSettings(92, 0, {
        reviewersJson: removedCombination,
        auxiliaryModelJson: null,
        minReportSeverity: null,
        defaultBranch: null,
        autoReviewBranches: null,
      }),
      { ok: false, reason: "unavailable" },
    );
    assert.equal((await first.getRepo(92))!.reviewersJson, null);

    const keptCombination = JSON.stringify([{ provider: "race", model: "kept" }]);
    assert.equal(await putGlobalSettings(first, {
      reviewersJson: keptCombination,
      maxChangedLinesPerBatch: 17,
    }), true);
    const current = (await second.getModelService("race"))!;
    assert.equal(
      await second.commitModelServiceVersion(
        current.version,
        availableService("race", [], "ciphertext-race-v3"),
      ),
      undefined,
      "组合先落库后，来源删除即使版本仍匹配也必须整笔回滚",
    );
    assert.equal((await second.getModelService("race"))!.version, 2);
    assert.equal(await second.removeCustomModelService("race", 2), false);
    assert.equal((await second.getModelService("race"))!.version, 2);
  } finally {
  }
});

test("Review Run 审计只持久化服务版本与运行模型,不落凭据、密文或主密钥", async () => {
  const db = await makeTestDatabase();
  cleanups.push(db.cleanup);
  const store = openStore(db.url);
  const plan: ReviewerRuntimePlan = {
    spec: { provider: "corp", model: "pinned-model", thinkingLevel: "high" },
    modelServiceVersion: 9,
    target: { api: "openai-completions", baseUrl: "https://pinned.example.test/v1" },
    runtimeModel: {
      provider: "corp",
      id: "pinned-model",
      name: "Pinned Model",
      api: "openai-completions",
      baseUrl: "https://pinned.example.test/v1",
      input: ["text"],
      reasoning: false,
      contextWindow: 128_000,
      maxTokens: 16_000,
      sources: {
        name: "trusted",
        api: "service-target",
        baseUrl: "service-target",
        input: "runtime-baseline",
        reasoning: "runtime-baseline",
        contextWindow: "runtime-baseline",
        maxTokens: "runtime-baseline",
      },
    },
    credential: "plaintext-reviewer-secret",
    failure: null,
  };
  await store.startRun({
    owner: "acme",
    repo: "widgets",
    pullNumber: 7,
    headSha: "abc123",
    startedAt: "2026-08-20T11:00:00.000Z",
    changedFiles: 1,
    changedLines: 2,
    batchCount: 1,
    reviewerPins: [reviewerPin(plan)],
  });

  const persisted = (await withTestDb(db.url, async (sql) =>
    await sql("SELECT * FROM review_run_reviewer_pin")))[0]!;
  const serialized = JSON.stringify(persisted);
  assert.equal(serialized.includes("plaintext-reviewer-secret"), false);
  assert.equal(serialized.includes("ciphertext"), false);
  assert.equal(serialized.includes("master-key"), false);
  assert.equal(persisted["model_service_version"], 9);
  assert.equal(persisted["base_url"], "https://pinned.example.test/v1");
  // 冻结快照记下这一轮用的档位:事后回看那一轮时说得出它是按哪一档跑的。
  assert.equal(persisted["thinking_level"], "high");

  const projected = (await store.listRuns({ limit: 1 }))[0]!.reviewerPins[0]!;
  assert.equal(projected.identity, "corp:pinned-model");
  assert.equal(projected.modelServiceVersion, 9);
  assert.equal(projected.thinkingLevel, "high");
  assert.equal(projected.runtimeModel?.sources.contextWindow, "runtime-baseline");
  assert.equal(JSON.stringify(projected).includes("plaintext-reviewer-secret"), false);
});
