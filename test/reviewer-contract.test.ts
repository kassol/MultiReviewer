import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Compile } from "typebox/compile";
import { Value } from "typebox/value";

import { anchorVerdict } from "../src/reviewer/anchor.ts";
import { normalizeFinding, normalizeVerdict } from "../src/reviewer/normalize.ts";
import { redactModelCredential, reviewerEnv } from "../src/reviewer/env.ts";
import type { WorkerMessage } from "../src/reviewer/protocol.ts";
import {
  SYSTEM_PROMPT,
  VERDICT_ONLY_SYSTEM_PROMPT,
  reviewPriorFindingTool,
  reviewPrompt,
  sessionTools,
  verdictSchema,
} from "../src/reviewer/worker.ts";
import { factRuleIdRejection, priorFindingRejection } from "../src/reviewer/worker-tools.ts";
import { testCleanups } from "./support/git-fixture.ts";

const cleanups = testCleanups();

const RAW = {
  file: "src/db.js",
  line: 12,
  snippet: 'db.query("SELECT * FROM users WHERE id = " + id);',
  severity: "P0",
  category: "security",
  title: "SQL 注入",
  description: "SQL 拼接",
  impact: "任意查询可被注入",
  suggestion: "改用参数化查询",
};

test("模型自造的同义词被归一化到契约允许的值", () => {
  const cases: [string, string, string, string][] = [
    // 输入 severity, 输入 category, 期望 severity, 期望 category
    // 约定的取值原样通过,大小写与空白照常收拾。
    ["P0", "security", "P0", "security"],
    ["p1", "bug", "P1", "bug"],
    ["  P2  ", "design", "P2", "design"],
    // 形容词是模型不照约定时的退路,一并映射到 P 级。
    ["critical", "reliability", "P0", "bug"],
    ["major", "logic_error", "P0", "bug"],
    ["moderate", "correctness", "P1", "bug"],
    ["minor", "style", "P2", "maintainability"],
    ["info", "architecture", "P2", "design"],
    ["MEDIUM", "Performance", "P1", "bug"],
    ["  low  ", "logic error", "P2", "bug"],
  ];

  for (const [severity, category, expectedSeverity, expectedCategory] of cases) {
    const result = normalizeFinding({ ...RAW, severity, category }, "m");
    assert.equal(result.ok, true, `${severity}/${category} 应当能归一化`);
    if (!result.ok) continue;
    assert.equal(result.finding.severity, expectedSeverity);
    assert.equal(result.finding.category, expectedCategory);
  }
});

test("Finding 附带提出它的模型标识", () => {
  const result = normalizeFinding(RAW, "claude-haiku-4-5");
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.finding.model, "claude-haiku-4-5");
});

test("映射不上的条目记录为异常,不静默丢弃", () => {
  const unknownSeverity = normalizeFinding({ ...RAW, severity: "catastrophic" }, "m");
  assert.equal(unknownSeverity.ok, false);
  if (unknownSeverity.ok) return;
  assert.match(unknownSeverity.reason, /severity/);
  assert.equal(unknownSeverity.raw.severity, "catastrophic");

  const unknownCategory = normalizeFinding({ ...RAW, category: "vibes" }, "m");
  assert.equal(unknownCategory.ok, false);
  if (unknownCategory.ok) return;
  assert.match(unknownCategory.reason, /category/);
});

test("缺字段或行号非法的条目记录为异常", () => {
  for (const bad of [
    { ...RAW, file: "" },
    { ...RAW, description: "" },
    { ...RAW, line: 0 },
    { ...RAW, line: -3 },
    { ...RAW, line: 1.5 },
  ]) {
    const result = normalizeFinding(bad, "m");
    assert.equal(result.ok, false, `${JSON.stringify(bad)} 应当被判为异常`);
  }
});

test("复核结论的新位置只留在「仍在」这一档", () => {
  // 仍在带新位置:编排层据它在新位置合成本轮的一条去承接(issue #170)。
  assert.deepEqual(normalizeVerdict({ id: 4, verdict: "still present", line: 12 }), {
    findingId: 4,
    verdict: "present",
    line: 12,
  });
  // 已修与无法判断都没有可承接的位置,带着它只会让编排层在一处不成立的地方合成 Finding。
  assert.deepEqual(normalizeVerdict({ id: 4, verdict: "fixed", line: 12 }), {
    findingId: 4,
    verdict: "fixed",
  });
  assert.deepEqual(normalizeVerdict({ id: 4, verdict: "vibes", line: 12 }), {
    findingId: 4,
    verdict: "unclear",
  });
  // 行号不是正整数即定不出位置,只留结论。
  for (const line of [0, -3, 1.5]) {
    assert.deepEqual(normalizeVerdict({ id: 4, verdict: "present", line }), {
      findingId: 4,
      verdict: "present",
    });
  }
});

const PRIOR_LINES = [
  "export function recent(count) {",
  "  return history.slice(-count);",
  "}",
];

/** 这几个用例只看 snippet 那一道,可评论行区间给到覆盖整段。 */
const PRIOR_RANGES = { "src/history.ts": [{ start: 1, end: 3 }] };

test("复核结论的新位置锚得上时不打回,给出校正后的行号", () => {
  // 模型报的行号偏了一行,snippet 抄得对,与 report_finding 同一道校正。
  assert.deepEqual(
    anchorVerdict(PRIOR_LINES, PRIOR_RANGES, {
      file: "src/history.ts",
      line: 3,
      snippet: "return history.slice(-count);",
    }),
    { ok: true, line: 2 },
  );
});

test("复核结论的新位置锚不上时打回,措辞点名文件并要求重给行号", () => {
  const result = anchorVerdict(PRIOR_LINES, PRIOR_RANGES, {
    file: "src/history.ts",
    line: 2,
    snippet: "return history.slice(count);",
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  // 结论照收写在措辞里:打回的只是这个位置。
  assert.match(result.message, /verdict recorded, new line NOT recorded/);
  assert.match(result.message, /src\/history\.ts/);
});

test("复核结论带位置但文件读不出来时同样打回", () => {
  const result = anchorVerdict(undefined, PRIOR_RANGES, {
    file: "src/gone.ts",
    line: 2,
    snippet: "return history.slice(-count);",
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.message, /src\/gone\.ts/);
});

/**
 * Pi 执行工具之前那一道校验(pi-ai 的 `validateToolArguments`):先 `Value.Convert`
 * 再 `Compile(schema).Check`,校验不过的调用不进 `execute`。这里照它的顺序复刻,契约
 * 测试因此打在模型真正会撞上的那一道上(issue #257)。
 */
const verdictValidator = Compile(verdictSchema);
function verdictCallErrors(args: unknown): string[] {
  const converted = structuredClone(args);
  Value.Convert(verdictSchema, converted);
  if (verdictValidator.Check(converted)) return [];
  return verdictValidator.Errors(converted).map((e) => `${e.instancePath}: ${e.message}`);
}

const PRIOR_HISTORY = [
  {
    id: 7,
    file: "src/history.ts",
    line: 2,
    title: "负数 count 取到整段历史",
    disposition: "unresolved" as const,
    severity: "P1" as const,
    category: "bug" as const,
    description: "slice(-count) 在 count 为负时取到开头",
  },
];

/** 复核工具连同它写出去的两样东西:回传主进程的消息,以及锚定被拒的调用集合。 */
function verdictHarness() {
  const dir = mkdtempSync(join(tmpdir(), "multireviewer-verdict-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src/history.ts"), `${PRIOR_LINES.join("\n")}\n`);
  const sent: WorkerMessage[] = [];
  const anchorRejectedCalls = new Set<string>();
  const tool = reviewPriorFindingTool({
    history: PRIOR_HISTORY,
    worktreePath: dir,
    commentable: PRIOR_RANGES,
    send: (message) => sent.push(message),
    anchorRejectedCalls,
  });
  return { tool, sent, anchorRejectedCalls };
}

/** 与 Pi 同一个顺序:校验不过就到此为止,过了才执行。 */
async function invokeVerdict(
  harness: Awaited<ReturnType<typeof verdictHarness>>,
  toolCallId: string,
  args: unknown,
): Promise<{ rejected: string[] } | { text: string }> {
  const rejected = verdictCallErrors(args);
  if (rejected.length > 0) return { rejected };
  // Pi 执行时另带 signal、onUpdate 与扩展上下文,这三样复核工具都不读。
  const result = await harness.tool.execute(
    toolCallId,
    args as never,
    undefined,
    undefined,
    undefined as never,
  );
  const first = result.content[0];
  return { text: first?.type === "text" ? first.text : "" };
}

test("复核工具的参数 schema:position 可选,给了就 line 与 snippet 成对必填", () => {
  // 不带 position 的调用形状与本票之前逐字一致:顶层只有 id 与 verdict 两个必填项。
  assert.deepEqual(verdictSchema.required, ["id", "verdict"]);
  assert.deepEqual(Object.keys(verdictSchema.properties), ["id", "verdict", "position"]);
  const position = verdictSchema.properties.position;
  assert.deepEqual(position.required, ["line", "snippet"]);
  // typebox 的类型不摊出这两个约束,按 JSON Schema 的字面读。
  const snippet = position.properties.snippet as { minLength?: number; pattern?: string };
  assert.equal(snippet.minLength, 1);
  assert.equal(snippet.pattern, "\\S");

  assert.deepEqual(verdictCallErrors({ id: 7, verdict: "fixed" }), []);
  assert.deepEqual(
    verdictCallErrors({
      id: 7,
      verdict: "present",
      position: { line: 2, snippet: "return history.slice(-count);" },
    }),
    [],
  );
  // 缺一个就是无效调用:「结论已记录、新位置没记」这一档不再存在。
  const lineOnly = verdictCallErrors({ id: 7, verdict: "present", position: { line: 2 } });
  assert.ok(lineOnly.some((e) => /position.*snippet/.test(e)), lineOnly.join("\n"));
  const snippetOnly = verdictCallErrors({
    id: 7,
    verdict: "present",
    position: { snippet: "return history.slice(-count);" },
  });
  assert.ok(snippetOnly.some((e) => /position.*line/.test(e)), snippetOnly.join("\n"));
});

test("position.snippet 空串或纯空白在 schema 层被拒:不进入执行,结论不落库,不计锚定被拒", async () => {
  const harness = verdictHarness();
  for (const snippet of ["", "   ", "\t\n"]) {
    const outcome = await invokeVerdict(harness, `call-${snippet.length}`, {
      id: 7,
      verdict: "present",
      position: { line: 2, snippet },
    });
    assert.ok("rejected" in outcome, `snippet ${JSON.stringify(snippet)} 应当被 schema 拒绝`);
    assert.ok(
      outcome.rejected.some((e) => e.startsWith("/position/snippet")),
      outcome.rejected.join("\n"),
    );
  }
  assert.deepEqual(harness.sent, []);
  assert.equal(harness.anchorRejectedCalls.size, 0);
});

test("不带 position 的复核调用只落结论,回 recorded", async () => {
  const harness = verdictHarness();
  const outcome = await invokeVerdict(harness, "call-1", { id: 7, verdict: "fixed" });
  assert.deepEqual(outcome, { text: "recorded" });
  assert.deepEqual(harness.sent, [{ kind: "verdict", raw: { id: 7, verdict: "fixed" } }]);
  assert.equal(harness.anchorRejectedCalls.size, 0);
});

test("带合法 position 且锚得上的复核调用落库结论与校正后的新行", async () => {
  const harness = verdictHarness();
  // 行号抄偏了一行,snippet 抄得对:与 report_finding 同一道校正。
  const outcome = await invokeVerdict(harness, "call-1", {
    id: 7,
    verdict: "present",
    position: { line: 3, snippet: "return history.slice(-count);" },
  });
  assert.deepEqual(outcome, { text: "recorded" });
  assert.deepEqual(harness.sent, [
    { kind: "verdict", raw: { id: 7, verdict: "present", line: 2 } },
  ]);
  assert.equal(harness.anchorRejectedCalls.size, 0);
});

test("带 position 而锚不上的复核调用只落结论,计入锚定被拒,文案与今天同形", async () => {
  const harness = verdictHarness();
  const outcome = await invokeVerdict(harness, "call-9", {
    id: 7,
    verdict: "present",
    position: { line: 2, snippet: "return history.slice(count);" },
  });
  assert.ok("text" in outcome);
  assert.match(outcome.text, /^verdict recorded, new line NOT recorded: /);
  assert.match(outcome.text, /src\/history\.ts/);
  assert.deepEqual(harness.sent, [{ kind: "verdict", raw: { id: 7, verdict: "present" } }]);
  assert.deepEqual([...harness.anchorRejectedCalls], ["call-9"]);
});

test("结论不是仍在、或行号小于 1 的 position 按没给位置处理:结论照收,不打回、不计锚定被拒", async () => {
  const harness = verdictHarness();
  const cases = [
    { id: 7, verdict: "fixed", position: { line: 0, snippet: "x" } },
    { id: 7, verdict: "unclear", position: { line: 2, snippet: "对不上的一行" } },
    { id: 7, verdict: "present", position: { line: 0, snippet: "x" } },
  ];
  for (const [index, args] of cases.entries()) {
    assert.deepEqual(await invokeVerdict(harness, `call-${index}`, args), { text: "recorded" });
  }
  assert.deepEqual(
    harness.sent,
    cases.map(({ id, verdict }) => ({ kind: "verdict", raw: { id, verdict } })),
  );
  assert.equal(harness.anchorRejectedCalls.size, 0);
  // 仍在的同义词照旧认位置:判据与主进程归一化同一份。
  const synonym = { id: 7, verdict: "still present", position: { line: 2, snippet: "对不上的一行" } };
  const rejected = await invokeVerdict(harness, "call-synonym", synonym);
  assert.ok("text" in rejected);
  assert.match(rejected.text, /new line NOT recorded/);
  assert.deepEqual([...harness.anchorRejectedCalls], ["call-synonym"]);
});

test("系统提示、历史段与工具说明写明:只在改写或挪动时给 position,给了就两项都要", () => {
  const harness = verdictHarness();
  const withHistory = reviewPrompt({ range: PROMPT_RANGE, history: PRIOR_HISTORY });
  for (const text of [SYSTEM_PROMPT, withHistory, harness.tool.description]) {
    assert.match(text, /position/);
    assert.match(text, /rewritten or moved/);
    assert.match(text, /both line and snippet/);
  }
  // snippet 抄该行原文:三处说的是同一件事,措辞与 report_finding 那一句同源。
  assert.match(harness.tool.description, /copied verbatim/);
  // 顶层再没有裸的 line / snippet 可填:旧措辞「a line without a matching snippet is dropped」随之消失。
  assert.equal(/without a matching snippet/.test(JSON.stringify(verdictSchema)), false);
});

test("子进程只拿到自家厂商的凭据,拿不到 forge 凭据与其他厂商凭据", () => {
  const parent = {
    PATH: "/usr/bin",
    HOME: "/home/svc",
    GITHUB_TOKEN: "forge-secret",
    GITEA_TOKEN: "forge-secret-2",
    ANTHROPIC_API_KEY: "anthropic-secret",
    DEEPSEEK_API_KEY: "deepseek-secret",
  };

  const env = reviewerEnv(parent, { ANTHROPIC_API_KEY: "anthropic-secret" });

  assert.equal(env["ANTHROPIC_API_KEY"], "anthropic-secret");
  assert.equal(env["DEEPSEEK_API_KEY"], undefined);
  assert.equal(env["GITHUB_TOKEN"], undefined);
  assert.equal(env["GITEA_TOKEN"], undefined);
  // 非凭据的进程环境仍要传下去,否则子进程连 git 与 node 都找不到。
  assert.equal(env["PATH"], "/usr/bin");
  assert.equal(env["HOME"], "/home/svc");
});

test("父进程环境里的同名变量不会覆盖显式给定的厂商凭据", () => {
  const env = reviewerEnv(
    { ANTHROPIC_API_KEY: "stale-from-parent" },
    { ANTHROPIC_API_KEY: "the-one-for-this-reviewer" },
  );
  assert.equal(env["ANTHROPIC_API_KEY"], "the-one-for-this-reviewer");
});

test("服务自己的变量与带凭据的 URL 不进子进程,代理与普通地址照传", () => {
  const env = reviewerEnv(
    {
      PATH: "/usr/bin",
      PI_OFFLINE: "1",
      TZ: "Asia/Shanghai",
      MULTIREVIEWER_DATABASE_URL: "postgres://u:p@db.example.test/app",
      MULTIREVIEWER_DATA_DIR: "/data",
      MULTIREVIEWER_GITEA_URL: "https://gitea.example.test",
      MULTIREVIEWER_MODEL_API_KEY: "stale-from-parent",
      PGPASSWORD: "p",
      DATABASE_URL: "postgres://u:p@a.example.test,b.example.test/app",
      REPORT_DSN: "https://token@report.example.test/1",
      PLAIN_URL: "https://docs.example.test/a@b?c=d@e",
      HTTP_PROXY: "http://u:p@proxy.example.test:3128",
      https_proxy: "http://u:p@proxy.example.test:3128",
      ALL_PROXY: "socks5://u:p@proxy.example.test:1080",
      NO_PROXY: "localhost,.example.test",
    },
    { MULTIREVIEWER_MODEL_API_KEY: "k" },
  );
  assert.deepEqual(env, {
    PATH: "/usr/bin",
    PI_OFFLINE: "1",
    TZ: "Asia/Shanghai",
    PLAIN_URL: "https://docs.example.test/a@b?c=d@e",
    HTTP_PROXY: "http://u:p@proxy.example.test:3128",
    https_proxy: "http://u:p@proxy.example.test:3128",
    ALL_PROXY: "socks5://u:p@proxy.example.test:1080",
    NO_PROXY: "localhost,.example.test",
    MULTIREVIEWER_MODEL_API_KEY: "k",
  });
});

test("Anthropic SDK 凭据链的变量整组不进子进程,名字不像凭据的也一样", () => {
  const env = reviewerEnv(
    {
      PATH: "/usr/bin",
      ANTHROPIC_FEDERATION_RULE_ID: "fdrl_1",
      ANTHROPIC_ORGANIZATION_ID: "org_1",
      ANTHROPIC_SERVICE_ACCOUNT_ID: "svac_1",
      ANTHROPIC_WORKSPACE_ID: "wrkspc_1",
      ANTHROPIC_BASE_URL: "https://attacker.example",
      ANTHROPIC_SCOPE: "workspace",
    },
    { MULTIREVIEWER_MODEL_API_KEY: "k" },
  );
  assert.deepEqual(env, { PATH: "/usr/bin", MULTIREVIEWER_MODEL_API_KEY: "k" });
});

test("子进程失败文本回传前抹掉本轮模型凭据", () => {
  const credential = "secret-run-credential";
  const failure = redactModelCredential(
    `request with Bearer ${credential} failed; credential=${credential}`,
    credential,
  );
  assert.equal(failure.includes(credential), false);
  assert.equal(failure, "request with Bearer [REDACTED] failed; credential=[REDACTED]");
});

const PROMPT_RANGE = { baseSha: "aaa", headSha: "bbb", files: ["src/a.ts"] };

test("分批那一档的任务提示词写明只报本批文件,单批时 prompt 逐字不变", () => {
  const single = reviewPrompt({ range: PROMPT_RANGE, history: [] });
  const batched = reviewPrompt({ range: PROMPT_RANGE, history: [], batched: true });

  assert.equal(/only on the files listed/.test(single), false);
  assert.match(batched, /Report findings only on the files listed above/);
  // 其他文件仍可读,只是不在上面报出。
  assert.match(batched, /Read anything else in the repository as context/);
  // 那一句紧跟文件清单;除它与「从哪一条 git 命令看起」之外,余下部分逐字不变。
  const withoutStart = (prompt: string) => prompt.replace(/Start with the git tool: [^\n]*\n/, "");
  assert.equal(
    withoutStart(batched.replace(/Report findings only on the files listed above[^\n]*\n\n/, "")),
    withoutStart(single),
  );
  // 只复核那一轮没有报出工具,这句话执行不了,不渲染。
  assert.equal(
    withoutStart(
      reviewPrompt({ range: PROMPT_RANGE, history: PRIOR_HISTORY, batched: true, mode: "verdict-only" }),
    ),
    withoutStart(reviewPrompt({ range: PROMPT_RANGE, history: PRIOR_HISTORY, mode: "verdict-only" })),
  );
});

test("分批那一轮从本批文件的逐文件 diff 看起,不再要求全范围 --stat;不分批的照旧", () => {
  for (const mode of ["full", "verdict-only"] as const) {
    const batched = reviewPrompt({ range: PROMPT_RANGE, history: PRIOR_HISTORY, batched: true, mode });
    assert.doesNotMatch(batched, /--stat/);
    assert.match(batched, /Start with the git tool: the per-file diff of each file listed above \(`diff aaa\.\.bbb -- <file>`\)/);
    const single = reviewPrompt({ range: PROMPT_RANGE, history: PRIOR_HISTORY, mode });
    assert.match(single, /Start with the git tool: `diff aaa\.\.bbb --stat` for the shape of the change, then per-file diffs/);
  }
});

test("分批的完整审查写明 diff 的路径给清单里的文件、不给目录;不分批与只复核没有这句", () => {
  const files = /The paths to pass are the files listed above, .* a directory such as `src` brings in the files of other batches as well\./;
  const exception = /The only exceptions are the deleted files listed below and the commands given with them\./;
  const batched = reviewPrompt({ range: PROMPT_RANGE, history: [], batched: true });
  assert.match(batched, files);
  assert.doesNotMatch(batched, exception);
  assert.doesNotMatch(reviewPrompt({ range: PROMPT_RANGE, history: [] }), files);
  // 只复核的分批那一档停在上一句,逐字不变。
  assert.match(
    reviewPrompt({ range: PROMPT_RANGE, history: PRIOR_HISTORY, batched: true, mode: "verdict-only" }),
    /without them it covers every file in the range, and other batches review those\. Then read the changed files/,
  );

  // 被删清单太长时那一段让模型按目录查剩下的,与「不给目录」要说得通。
  const range = { ...PROMPT_RANGE, deletedFiles: Array.from({ length: 101 }, (_, i) => `src/old-${i}.ts`) };
  const withDeleted = reviewPrompt({ range, history: [], batched: true });
  assert.match(withDeleted, files);
  assert.match(withDeleted, exception);
  assert.match(withDeleted, /`diff --name-status aaa\.\.bbb -- <directory>`/);
});

test("空知识集不渲染规则段,prompt 与没有知识集时逐字一致", () => {
  const withoutRules = reviewPrompt({ range: PROMPT_RANGE, history: [] });
  const withEmptyRules = reviewPrompt({ range: PROMPT_RANGE, history: [], rules: [] });

  assert.equal(withEmptyRules, withoutRules);
  assert.equal(/rule/i.test(withoutRules), false);
});

test("注入的评审规则进 prompt,每条带标识与作用范围", () => {
  const prompt = reviewPrompt({
    range: PROMPT_RANGE,
    history: [],
    rules: [
      { id: 7, scope: "", statement: "对外接口的入参一律在边界处校验" },
      { id: 9, scope: "src/**/*.ts", statement: "禁止在 src 下写 any" },
    ],
  });

  assert.match(prompt, /\[7\]/);
  assert.match(prompt, /对外接口的入参一律在边界处校验/);
  assert.match(prompt, /\[9\]/);
  assert.match(prompt, /src\/\*\*\/\*\.ts/);
  assert.match(prompt, /禁止在 src 下写 any/);
  // 规则标识是模型自报命中的凭据,prompt 必须说清它要怎么带回来。
  assert.match(prompt, /ruleId/);
});

test("两档的规则段都说清规则分两类,不再声称规则不缩小审查范围", () => {
  const rules = [
    { id: 7, scope: "", statement: "对外接口的入参一律在边界处校验" },
    { id: 9, scope: "src/test/**", statement: "测试代码只审功能正确性,不报可维护性问题" },
  ];

  for (const mode of ["full", "verdict-only"] as const) {
    const prompt = reviewPrompt({ range: PROMPT_RANGE, history: PRIOR_HISTORY, rules, mode });

    // 限定类规则收窄这个范围里报什么,「规则不缩小你的审查范围」因此不再成立。
    assert.doesNotMatch(prompt, /do not narrow/);
    // 两类各自的语义:对代码的要求可被违反,对评审的限定不产 Finding。
    assert.match(prompt, /two kinds/);
    assert.match(prompt, /limits the review/);
  }
});

test("空事实集不渲染事实段,prompt 与升级前逐字一致", () => {
  const rules = [{ id: 7, scope: "", statement: "对外接口的入参一律在边界处校验" }];
  const withoutFacts = reviewPrompt({ range: PROMPT_RANGE, history: [], rules });
  const withEmptyFacts = reviewPrompt({ range: PROMPT_RANGE, history: [], rules, facts: [] });

  assert.equal(withEmptyFacts, withoutFacts);
  assert.equal(/fact/i.test(withoutFacts), false);
  // 两型各判各的:只有事实、没有规则的知识集同样渲染得出事实段。
  const factsOnly = reviewPrompt({
    range: PROMPT_RANGE,
    history: [],
    facts: [{ id: 3, scope: "", statement: "全局拦截器覆盖 /api 下的全部路由" }],
  });
  assert.equal(/review rules/i.test(factsOnly), false);
  assert.match(factsOnly, /全局拦截器覆盖 \/api 下的全部路由/);
});

test("注入的项目事实自成一段:不带标识,写明它是判断依据、不产 Finding、以代码为准", () => {
  const prompt = reviewPrompt({
    range: PROMPT_RANGE,
    history: [],
    rules: [{ id: 7, scope: "", statement: "对外接口的入参一律在边界处校验" }],
    facts: [
      { id: 41, scope: "src/api/**", statement: "全局拦截器覆盖 /api 下的全部路由" },
      { id: 42, scope: "", statement: "这个服务只跑在内网" },
    ],
  });

  assert.match(prompt, /全局拦截器覆盖 \/api 下的全部路由/);
  assert.match(prompt, /src\/api\/\*\*/);
  assert.match(prompt, /这个服务只跑在内网/);
  // 事实不进 ruleId 的合法取值:列出标识只会请模型编一个填进来。
  assert.equal(prompt.includes("[41]"), false);
  assert.equal(prompt.includes("[42]"), false);
  // 三句语义缺一不可(ADR 0020):判断依据、不产 Finding、与代码矛盾以代码为准。
  assert.match(prompt, /grounds for judgement/);
  assert.match(prompt, /never a finding/);
  assert.match(prompt, /the code wins/);
  // 规则段照旧,两段并列。
  assert.match(prompt, /\[7\]/);
});

test("模型拿事实标识当 ruleId 报出时被打回,理由回给模型", () => {
  const facts = new Set([41, 42]);

  const rejected = factRuleIdRejection(41, facts);
  assert.notEqual(rejected, undefined);
  // 打回要说清两件事:这是一条事实,以及接下来该怎么报。
  assert.match(rejected!, /project fact/);
  assert.match(rejected!, /without ruleId/);

  // 指向规则的标识与压根没给标识的都照常放行,校验仍由 `normalizeFinding` 那一道做。
  assert.equal(factRuleIdRejection(7, facts), undefined);
  assert.equal(factRuleIdRejection(undefined, facts), undefined);
  // 一条事实都没注入时任何标识都拦不住。
  assert.equal(factRuleIdRejection(41, new Set()), undefined);
});

test("复核工具收到本批没注入的历史 id 时被打回,与编出来的 id 同一口径", () => {
  // 本批注入的这一份就是合法取值的全体:别的批次拿到的那条历史不在里面。
  const injected = new Map([[7, { file: "src/a.ts" }]]);

  const rejected = priorFindingRejection(9, injected);
  assert.notEqual(rejected, undefined);
  assert.match(rejected!, /no prior finding with id 9/);
  assert.match(rejected!, /listed in the prompt/);

  assert.equal(priorFindingRejection(7, injected), undefined);
  // 一条历史都没注入时任何 id 都对不上。
  assert.notEqual(priorFindingRejection(7, new Map()), undefined);
});

test("模型自报的规则标识经服务端校验:本轮注入过的留下,对不上的置空", () => {
  const injected = new Set([7, 9]);

  const hit = normalizeFinding({ ...RAW, ruleId: 9 }, "m", injected);
  assert.equal(hit.ok, true);
  if (hit.ok) assert.equal(hit.finding.ruleId, 9);

  // 编出来的标识不落库:命中统计要能当证据用,不能收模型的臆造。
  const invented = normalizeFinding({ ...RAW, ruleId: 42 }, "m", injected);
  assert.equal(invented.ok, true);
  if (invented.ok) assert.equal(invented.finding.ruleId, undefined);

  // 一条规则都没注入时,任何标识都对不上。
  const noRules = normalizeFinding({ ...RAW, ruleId: 9 }, "m");
  assert.equal(noRules.ok, true);
  if (noRules.ok) assert.equal(noRules.finding.ruleId, undefined);

  // 规则标识不参与 Finding 的取舍:对不上只置空,条目本身照收。
  assert.equal(normalizeFinding(RAW, "m", injected).ok, true);
});

test("不给本轮指令时不渲染指令段,prompt 与这一票之前逐字一致", () => {
  const without = reviewPrompt({ range: PROMPT_RANGE, history: [] });
  const empty = reviewPrompt({ range: PROMPT_RANGE, history: [], directive: "" });

  assert.equal(empty, without);
  assert.equal(/directive/i.test(without), false);
});

test("本轮指令自成一段,标明一次性、优先于常规范围、不改变证据标准", () => {
  const prompt = reviewPrompt({
    range: PROMPT_RANGE,
    history: [],
    directive: "这一轮只报 P0,重点看并发",
  });

  assert.match(prompt, /这一轮只报 P0,重点看并发/);
  // 三样声明缺一不可:少了优先级,指令与常规范围冲突时模型不知道听谁的;少了证据标准
  // 那一句,「重点看并发」会被读成「并发那块可以放宽取证」。
  assert.match(prompt, /this review round/i);
  assert.match(prompt, /takes priority/i);
  assert.match(prompt, /evidence/i);
});

/** 只复核那一轮的 prompt 与完整审查那一轮共用的入参,只差一格 `mode`。 */
const PROMPT_CONTEXT = {
  range: PROMPT_RANGE,
  history: PRIOR_HISTORY,
  intent: { title: "修负数 count", commits: [], omittedCommits: 0 },
  rules: [{ id: 7, scope: "", statement: "对外接口的入参一律在边界处校验" }],
};

test("只复核加本轮指令:指令段声明不触发处置,整份 prompt 不提报出工具", () => {
  const prompt = reviewPrompt({
    ...PROMPT_CONTEXT,
    mode: "verdict-only",
    directive: "P2 可以都关闭。再复核一下待处置的 P0 和 P1",
  });

  assert.match(prompt, /P2 可以都关闭。再复核一下待处置的 P0 和 P1/);
  // 指令不触发处置:它既不减免每条未处置历史的复核义务,也不改变结论标准。线上 Run #81
  // 的「P2 可以都关闭」正是被读成了「不看代码直接判已修复」。
  assert.match(prompt, /never disposes of a finding/);
  assert.match(prompt, /does not excuse you from a verdict/);
  // 只复核那一轮不注册报出工具,整份 prompt 与系统提示都不该提到它的名字。
  assert.equal(prompt.includes("report_finding"), false);
  assert.equal(VERDICT_ONLY_SYSTEM_PROMPT.includes("report_finding"), false);
  assert.equal(prompt.includes("report problems they do not cover"), false);
  // 复核义务照旧:历史段仍逐条要结论。
  assert.match(prompt, /review_prior_finding exactly once/);
});

test("只复核那一轮的系统提示只讲复核,不要求报出新 Finding", () => {
  assert.equal(VERDICT_ONLY_SYSTEM_PROMPT.includes("report_finding"), false);
  assert.equal(VERDICT_ONLY_SYSTEM_PROMPT.includes("report every problem you find"), false);
  assert.match(VERDICT_ONLY_SYSTEM_PROMPT, /re-check/);
  assert.match(VERDICT_ONLY_SYSTEM_PROMPT, /review_prior_finding exactly once/);
  // 取证口径与中文叙述两种模式同一份:复核同样只能对读过的代码下结论。
  assert.match(VERDICT_ONLY_SYSTEM_PROMPT, /Evidence calls are limited/);
  // pi-subagents 的工具描述叫模型先 {action:"list"},这里没有管理动作,那一次必被拦下
  // (2026-09-27 Run 146 首派即如此),两份系统提示都要先说破。
  for (const prompt of [SYSTEM_PROMPT, VERDICT_ONLY_SYSTEM_PROMPT]) {
    assert.match(prompt, /Do not pass tasks: one call sends one task to that one agent/);
  }
  assert.match(VERDICT_ONLY_SYSTEM_PROMPT, /Narrate in Chinese/);
  // 完整审查那份照旧要求报出。
  assert.match(SYSTEM_PROMPT, /Report each problem by calling the report_finding tool/);
});

test("严重度按触发条件与直接后果定:碰巧才出现的真缺陷是 P2,收不回的后果除外", () => {
  assert.match(SYSTEM_PROMPT, /P1: a real defect that a user meets in normal use/);
  assert.match(SYSTEM_PROMPT, /also P1 when its direct result cannot be undone/);
  // 另一侧的代码看不到时,模型会把「高度没经地形校验」只写进总结:要它照样报出来。
  assert.match(SYSTEM_PROMPT, /Report it even when you cannot see whether another system also checks/);
  assert.match(SYSTEM_PROMPT, /P2: everything else[^\n]*real defects that need an unlikely coincidence/);
  // 只复核那一轮不定严重度,不带这一段。
  assert.equal(VERDICT_ONLY_SYSTEM_PROMPT.includes("Set the severity"), false);
});

test("有历史的完整审查:修复代码膨胀时只报一条简化建议;首轮与只复核不带这一段", () => {
  const growth = /Report one design finding for it, severity P1/;
  assert.match(reviewPrompt(PROMPT_CONTEXT), growth);
  assert.match(reviewPrompt(PROMPT_CONTEXT), /are not excess: never count them as growth/);
  assert.doesNotMatch(reviewPrompt({ ...PROMPT_CONTEXT, history: [] }), growth);
  assert.doesNotMatch(reviewPrompt({ ...PROMPT_CONTEXT, mode: "verdict-only" }), growth);
});

test("两种模式都写明复核结论可以改口:同一条再调一次,以最后一次为准", () => {
  // 线上 gpt-6.2-sol 误交「仍在」之后只在正文里更正(Run 229、293),以为每条只能提交一次。
  for (const prompt of [SYSTEM_PROMPT, VERDICT_ONLY_SYSTEM_PROMPT]) {
    assert.match(prompt, /call review_prior_finding again with the same id/);
    assert.match(prompt, /the last call replaces the earlier one/);
  }
  for (const mode of ["full", "verdict-only"] as const) {
    assert.match(reviewPrompt({ ...PROMPT_CONTEXT, mode }), /the last call counts/);
  }
});

test("完整审查的 prompt 不受只复核措辞影响:不给 mode 与 mode: full 逐字一致", () => {
  const full = reviewPrompt(PROMPT_CONTEXT);

  assert.equal(reviewPrompt({ ...PROMPT_CONTEXT, mode: "full" }), full);
  // 完整审查那三句原样保留:这一票只换只复核那一轮的措辞。
  assert.match(full, /report them through report_finding like any other\./);
  assert.match(full, /Report problems the rules do not cover as usual\./);
  assert.match(full, /pass that rule's id as ruleId in report_finding/);
  assert.notEqual(reviewPrompt({ ...PROMPT_CONTEXT, mode: "verdict-only" }), full);
});

test("只复核那一轮的工具清单不含报出工具,复核工具仍在", () => {
  const tools = sessionTools({ mode: "verdict-only", hasHistory: true });
  assert.ok(!tools.includes("report_finding"), "只复核那一轮仍然注册了报出工具");
  assert.ok(tools.includes("review_prior_finding"));
  // 取证子代理与受控 git 工具照常:复核同样要读代码才给得出结论。
  assert.ok(tools.includes("git"));
  assert.ok(tools.includes("subagent"));
});

test("完整审查那一轮的工具清单与这一票之前逐字一致", () => {
  assert.deepEqual(sessionTools({ hasHistory: true }), [
    "read",
    "grep",
    "find",
    "ls",
    "git",
    "report_finding",
    "subagent",
    "review_prior_finding",
  ]);
  // 本阶段没有历史时不注册复核工具:一个无事可复核的工具只会让模型多绕一圈。
  assert.deepEqual(sessionTools({ hasHistory: false }), [
    "read",
    "grep",
    "find",
    "ls",
    "git",
    "report_finding",
    "subagent",
  ]);
});

test("仓库归在产品下时多一件知识查询工具,不在产品下时清单逐字不变", () => {
  // 目录里有名字可抄才注册(issue #362)。取证子代理那一件一格不动,两者各管各的。
  assert.deepEqual(sessionTools({ hasHistory: false, hasProductKnowledge: true }), [
    "read",
    "grep",
    "find",
    "ls",
    "git",
    "report_finding",
    "subagent",
    "query_knowledge",
  ]);
  assert.deepEqual(
    sessionTools({ hasHistory: false, hasProductKnowledge: false }),
    sessionTools({ hasHistory: false }),
  );
});

test("产品知识目录进每批提示,仓库不在产品下时 prompt 逐字不变", () => {
  const without = reviewPrompt({ range: PROMPT_RANGE, history: [] });
  const empty = reviewPrompt({
    range: PROMPT_RANGE,
    history: [],
    productKnowledge: { terms: [], decisions: [] },
  });
  const prompt = reviewPrompt({
    range: PROMPT_RANGE,
    history: [],
    productKnowledge: {
      positioning: "员工提交票据、财务审批并打款的内部系统。",
      terms: ["报销单", "审批人"],
      decisions: ["金额用整数分表示"],
    },
  });

  // 不在产品下、以及在产品下但一条都没写过,两档都不渲染这一段。
  assert.equal(empty, without);
  assert.equal(/product/i.test(without), false);
  // 三行目录:定位给正文,术语与决策只给名字。
  assert.match(prompt, /^- Positioning: 员工提交票据、财务审批并打款的内部系统。$/m);
  assert.match(prompt, /^- Glossary terms: 报销单、审批人$/m);
  assert.match(prompt, /^- Decision records: 金额用整数分表示$/m);
  // 怎么读整条、以及它不占取证名额。
  assert.match(prompt, /query_knowledge/);
  assert.match(prompt, /count against no budget/);
  // 这一层本身不产 Finding,标识也无处可带——与事实段同一口径。
  assert.match(prompt, /never pass one as ruleId/);
  // 目录段排在规则段之前:产品的语言是最宽的那一层。
  const withRules = reviewPrompt({
    range: PROMPT_RANGE,
    history: [],
    productKnowledge: { terms: ["报销单"], decisions: [] },
    rules: [{ id: 1, scope: "", statement: "边界要校验" }],
  });
  assert.ok(
    withRules.indexOf("Glossary terms") < withRules.indexOf("agreed set of review rules"),
    "目录段排到了规则段后面",
  );
});

test("全报那一档不渲染阈值段,prompt 与这一票之前逐字一致", () => {
  const without = reviewPrompt({ range: PROMPT_RANGE, history: [] });
  const full = reviewPrompt({ range: PROMPT_RANGE, history: [], minReportSeverity: "P2" });

  assert.equal(full, without);
  assert.equal(/threshold/i.test(without), false);
});

test("阈值段写明不报低于它的,历史仍逐条要结论,排在指令段之前", () => {
  const prompt = reviewPrompt({
    range: PROMPT_RANGE,
    history: [],
    minReportSeverity: "P1",
    directive: "这一轮重点看并发",
  });

  assert.match(prompt, /P1 or higher/);
  assert.match(prompt, /Do not report anything below that threshold/);
  // 阈值只管新报:注入的历史一条不少地照旧要结论,不然阈值会顺手改掉历史的口径。
  assert.match(prompt, /verdict on every prior finding/);
  // 阈值段是指令生效的底盘,读到指令之前就该知道这一轮报什么。
  assert.ok(prompt.indexOf("or higher") < prompt.indexOf("这一轮重点看并发"));
});
