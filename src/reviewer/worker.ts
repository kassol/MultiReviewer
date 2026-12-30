/**
 * Reviewer 子进程的入口。
 *
 * 每个 Reviewer 一个进程,进程的环境里只有它自己那一家厂商的凭据(见 `env.ts`)。
 * 这里跑一个 Pi 会话,把模型经 `report_finding` 报出的每条原始条目立即回传主进程。
 */
import {
  defineTool,
  type InlineExtension,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import type {
  HistoryFinding,
  ProductKnowledgeContents,
  ProjectFact,
  RawFinding,
  ReviewIntent,
  ReviewRule,
  ReviewRunMode,
  Severity,
} from "../review/finding.ts";
import { DEFAULT_MIN_REPORT_SEVERITY, knowledgeContentsEmpty } from "../review/finding.ts";
import type { DiffRanges } from "../review/position.ts";
import { anchorReport, anchorVerdict } from "./anchor.ts";
import { MODEL_API_KEY_ENV, redactModelCredential } from "./env.ts";
import {
  EVIDENCE_AGENT,
  SUBAGENT_TOOL,
  subagentContractExtension,
  evidenceTranscriptEvents,
  installEvidenceKit,
  vendoredSubagentsPath,
} from "./evidence.ts";
import { GIT_TOOL, gitTool } from "./git-tool.ts";
import { normalizeVerdict } from "./normalize.ts";
import type { ReviewerCommand, ReviewerRequest, WorkerMessage } from "./protocol.ts";
import {
  QUERY_KNOWLEDGE_TOOL,
  resolveKnowledgeQuery,
  sessionKnowledgeTool,
} from "./session-knowledge-tool.ts";
import { reviewerEventStream } from "./trace-events.ts";
import {
  READ_ONLY_TOOLS,
  factBullet,
  factRuleIdRejection,
  fileLines,
  knowledgeContentsLines,
  sessionReadOnlyTools,
  prepareAgentRuntime,
  priorFindingRejection,
  ruleBullet,
  runAgentWorker,
  sessionThinkingLevel,
} from "./worker-tools.ts";

const REPORT_FINDING_TOOL = "report_finding";

/** 复核工具,与 report_finding 并列(ADR 0016)。只在本阶段有历史时注册。 */
const REVIEW_PRIOR_FINDING_TOOL = "review_prior_finding";

/**
 * 这一次会话注册的工具清单(issue #242)。只复核那一轮不注册报出工具:模型只能给复核
 * 结论,新问题一条都报不出来——那正是「只清历史、不新增待处置」的实现。读工具、受控
 * git 工具与取证子代理两档都在:不读代码就给不出复核结论。
 */
export function sessionTools(options: {
  /** 不给即完整审查,清单与这一票之前逐字一致。 */
  mode?: ReviewRunMode;
  /** 本阶段有没有历史。没有时不注册复核工具:无事可复核的工具只会让模型多绕一圈。 */
  hasHistory: boolean;
  /**
   * 这个仓库所属产品写下过东西没有(issue #362)。写过才注册知识查询:目录里一个名字都
   * 没有时那件工具无事可做。它不占取证名额——名额是 pi-subagents 的会话上限,只管子代理。
   */
  hasProductKnowledge?: boolean;
}): string[] {
  return [
    ...READ_ONLY_TOOLS,
    GIT_TOOL,
    ...(options.mode === "verdict-only" ? [] : [REPORT_FINDING_TOOL]),
    SUBAGENT_TOOL,
    ...(options.hasProductKnowledge === true ? [QUERY_KNOWLEDGE_TOOL] : []),
    ...(options.hasHistory ? [REVIEW_PRIOR_FINDING_TOOL] : []),
  ];
}

/**
 * 取证的口径与机制(issue #226)。两种模式共用一份:只复核同样只能对读过的代码下
 * 结论,取证的调用方式与名额也是同一套。
 */
const EVIDENCE_PARAGRAPH = `Never assert anything about code you have not read. A finding that depends on how another file behaves — that a caller passes an unchecked value, that no middleware already handles this, that an annotation is missing, that this value never reaches the database — is only reportable once you have read the code it depends on. Before you report a claim like that, call the ${SUBAGENT_TOOL} tool with agent set to "${EVIDENCE_AGENT}" — that is the only agent available: state the single claim you want checked, and the call waits and returns file:line evidence directly. Do not pass tasks: one call sends one task to that one agent, and a call without agent and task is refused and wastes a turn. The other agents and subagent_* tools that the tool description mentions do not exist in this session. Never pass async and never poll for status — one call, one answer. Call the ${SUBAGENT_TOOL} tool at most once per turn: a second call in the same turn is refused while the first is still running. To check another claim, wait for the answer before you send the next call. Read the evidence and decide yourself whether the problem holds; the investigator does not decide, and it never reports findings. Investigate the claims that carry a finding, not every passing thought. Evidence calls are limited: spend them on your highest-severity claims, the ones that cannot stand without reading the other side's code.`;

/** 叙述用中文(issue #171)。两种模式共用:审查轨迹的读者是同一批人。 */
const NARRATION_PARAGRAPH = `Narrate in Chinese too: everything you say between tool calls goes into a review trace read by the same people, so write those sentences in Chinese — one short line on what you are about to check and why, before each group of tool calls.`;

/**
 * 严重度怎么定。只写「真实缺陷、影响面较小」时,碰巧才出现的竞态也都算 P1,最低报告等级设成
 * P1 就什么都滤不掉:线上 AI-UI PR #9 每推一次都报出上一轮修复代码里的新竞态,44 行的改动
 * 修成了 931 行。
 */
const SEVERITY_PARAGRAPH = `Set the severity from two things together: what it takes for the problem to happen, and what the code itself then does. Work out the exact trigger first and name it in the impact field.
- P0: normal use of the change gives a wrong or dangerous result, or opens a security hole. It must be fixed before merge.
- P1: a real defect that a user meets in normal use of the change, with ordinary steps at an ordinary pace. A problem that needs an unlikely coincidence is also P1 when its direct result cannot be undone: this code sends a wrong command to a physical device, exposes access or secrets, or destroys stored data that nobody can enter again. For such a result, a missing check in this change is itself the defect. Report it even when you cannot see whether another system also checks: say in the description what you could not confirm, and do not leave it for your closing summary.
- P2: everything else. This includes maintainability and style, and it includes real defects that need an unlikely coincidence: the user does one specific second action during the short time a request is in flight, a request fails and one specific step follows, or two people change the same record at the same moment. A saved setting that ends up with an old value is not destroyed data, because the user can see it and set it again. Harm that needs later steps by other people or other systems is not a direct result.
Do not raise a severity because the feature is important. Judge the problem, not the feature.`;

export const SYSTEM_PROMPT = `You are a code reviewer. Explore the repository with your read tools, then report every problem you find.

Cover correctness, security, maintainability and design. You may open any file in the repository, not only the changed ones — check callers, other branches of a changed function, and the conventions already established in the same module.

Report each problem by calling the report_finding tool exactly once per problem. Do not describe problems in prose — a problem that is not reported through the tool does not exist. When you have reported everything, stop.

The read tool prefixes every line with its line number, like \`12: code\`. These numbers are the only valid source for the line field of report_finding — copy the number, never count lines yourself. The prefix is not part of the file content. In the snippet field, copy the exact text of the line the problem starts on, without the line number prefix. Pick the most distinctive line of the problem, not a bare brace. A finding whose snippet does not match the file at the reported line is rejected back to you.

Every path you pass to read, grep, find and ls stays inside the repository — an absolute path outside it, or a path that climbs out with .., is refused.

${EVIDENCE_PARAGRAPH}

Every finding must be anchored on a line this change actually touches. Read as widely as you need — callers, other branches, unchanged files — but report the problem at the end of its causal chain on the changed side: the changed line that is wrong, or the changed line that depends on the unchanged code you object to. A finding anchored outside the diff is rejected back to you, and a finding you never re-anchor is lost.

${SEVERITY_PARAGRAPH}

Write the title, description, impact and suggestion fields in Chinese. The reviewers of this repository read Chinese. Keep identifiers, file paths, and code fragments in their original form — do not translate them. The severity and category fields stay in the exact English values listed for them.

${NARRATION_PARAGRAPH}

When the prompt lists findings reported earlier in this review stage, call review_prior_finding exactly once for every one of them that is still open, and never report one of them again through report_finding. A verdict exists only when it is given through review_prior_finding: a verdict written in prose does not exist. When a verdict you already gave turns out to be wrong, call review_prior_finding again with the same id and the right verdict: the last call replaces the earlier one, and a correction written in prose changes nothing. When one of them is still there but its code was rewritten or moved, give the verdict present together with position: the line it sits on now and the snippet of that line, copied verbatim from the read output. Give position only in that case, and when you give it, give both line and snippet — a position with either one missing or an empty snippet is an invalid call.`;

/**
 * 只复核那一轮的系统提示(issue #270)。与完整审查那份的差别只有一处语义:这一轮没有
 * 报出工具,提示里因此一句都不要求报出新问题。
 *
 * 上一票(issue #242)靠工具面单独收口,提示仍写着「report every problem you find」与
 * 「call the report_finding tool」;线上 Run #81 的模型收到的是一份自相矛盾的说明,附带
 * 的本轮指令因此被读成了放宽复核取证的许可。取证段与叙述段两种模式共用;复核结论的位置
 * 规则写在最后一段——锚不上只丢位置,结论照收。
 */
export const VERDICT_ONLY_SYSTEM_PROMPT = `You are a code reviewer. This round is a re-check: the findings reported earlier in this review stage are listed in the prompt, and your only job is to give a verdict on each one that is still open. Explore the repository with your read tools, then judge each of them against the code as it is now.

You may open any file in the repository, not only the changed ones — check callers, other branches of a changed function, and the conventions already established in the same module. Do not go looking for new problems: this round has no tool to report one, and a problem written in prose does not exist. When you have given a verdict on every listed finding, stop.

The read tool prefixes every line with its line number, like \`12: code\`. These numbers are the only valid source for the line field of a verdict position — copy the number, never count lines yourself. The prefix is not part of the file content. In the snippet field, copy the exact text of that line, without the line number prefix.

Every path you pass to read, grep, find and ls stays inside the repository — an absolute path outside it, or a path that climbs out with .., is refused.

${EVIDENCE_PARAGRAPH}

${NARRATION_PARAGRAPH}

Call review_prior_finding exactly once for every finding the prompt lists as still open — those verdicts are the whole output of this round. A verdict exists only when it is given through review_prior_finding: a verdict written in prose does not exist. When a verdict you already gave turns out to be wrong, call review_prior_finding again with the same id and the right verdict: the last call replaces the earlier one, and a correction written in prose changes nothing. Judge each one from the code you have read: present when the problem is still there, fixed when the change removed it, unclear when you cannot tell. When one of them is still there but its code was rewritten or moved, give the verdict present together with position: the line it sits on now and the snippet of that line, copied verbatim from the read output. Give position only in that case, and when you give it, give both line and snippet — a position with either one missing or an empty snippet is an invalid call. A position on a line this change does not touch is dropped and the finding stays on the line it has now; the verdict itself is kept.`;

/**
 * 枚举字段必须在自身的 `description` 里写明允许值。prototype 实测:仅用字面量联合
 * 罗列时模型会自造词汇,Pi 逐条拒绝,而模型连续收到校验错误也不改正,正确的
 * Finding 因此全部丢失。宽松字符串加服务端归一化是配套的另一半。
 */
const FINDING_FIELDS = {
  file: Type.String({ description: "Repository-relative path of the file" }),
  line: Type.Integer({
    description:
      "1-indexed line the problem starts on, copied from the read tool's line number prefix",
  }),
  snippet: Type.String({
    description:
      "The exact text of that line, copied from the file without the line number prefix",
  }),
  severity: Type.String({
    description:
      "One of exactly: P0, P1, P2. P0 is wrong or dangerous in normal use and must be fixed before merge. P1 is a real defect that a user meets in normal use, or a rare one whose direct result cannot be undone. P2 is everything else, including real defects that need an unlikely coincidence.",
  }),
  category: Type.String({
    description: "One of exactly: security, bug, maintainability, design",
  }),
  title: Type.String({
    description: "A short Chinese title naming the problem, about 20 characters",
  }),
  description: Type.String({
    description: "What is wrong and why, written in Chinese",
  }),
  impact: Type.String({
    description:
      "The blast radius, written in Chinese: in which situation it breaks and what the consequence is",
  }),
  suggestion: Type.String({
    description: "How to fix it, written in Chinese",
  }),
};

const findingSchema = Type.Object(FINDING_FIELDS);

/**
 * 注入过评审规则的那一批才多这一个字段(issue #204)。空知识集下工具的形状与这一票
 * 之前逐字一致:没有规则可命中时留着一个规则标识字段,只会请模型编一个填进来。
 */
const findingWithRuleSchema = Type.Object({
  ...FINDING_FIELDS,
  ruleId: Type.Optional(
    Type.Integer({
      description:
        "Only when this problem violates one of the review rules listed in the prompt: the id of that rule, copied from its [id] prefix. Leave it out otherwise — never invent an id.",
    }),
  ),
});

/**
 * 复核结论的枚举同样写在字段自己的 description 里,理由同 findingSchema。
 *
 * 新位置是一个整体(issue #257):给就必须同时给行号与非空 snippet,缺一个或 snippet
 * 空白的调用在 Pi 的 schema 校验那一道就被拒回,不进执行、不落库、不计锚定被拒。线上
 * Run #67 里 sol 的 332 次复核调用有 110 次带行号但 snippet 空白,打回文案说「结论已
 * 记录」之后几乎不重试;约束前移到契约上,模型在执行前拿到的是「调用无效」。
 * `minLength` 只挡空串,纯空白靠 `pattern: \S`——Pi 校验用的是 typebox 的 `Compile`,
 * 两条都认。
 */
export const verdictSchema = Type.Object({
  id: Type.Integer({
    description: "The id of the prior finding, copied from the list in the prompt",
  }),
  verdict: Type.String({
    description:
      "One of exactly: present, fixed, unclear. present means the problem is still in the code — and if its lines were rewritten or moved, also give position. fixed means the code has been changed and the problem is gone. unclear means you cannot tell.",
  }),
  position: Type.Optional(
    Type.Object(
      {
        line: Type.Integer({
          description:
            "The 1-indexed line the problem sits on now, copied from the read tool's line number prefix",
        }),
        snippet: Type.String({
          minLength: 1,
          pattern: "\\S",
          description:
            "The exact text of that line, copied verbatim from the file without the line number prefix. Must not be empty.",
        }),
      },
      {
        description:
          "Only with present, and only when the problem's code was rewritten or moved: where it sits now. Give both line and snippet, or leave position out.",
      },
    ),
  ),
});

function send(message: WorkerMessage): void {
  process.send?.(message);
}

/** 一条已处置的历史条目只占一行:阶段很长时这是唯一的体积控制(ADR 0016)。 */
function disposedLine(entry: HistoryFinding): string {
  const note = entry.note === undefined ? "" : ` 处置备注:${entry.note}`;
  return `- [${entry.id}] ${entry.file}:${entry.line} ${entry.title} (already disposed:${
    entry.disposition
  })${note}`;
}

/** 未处置的条目给全文:模型要据此判断这个问题还在不在。 */
function openBlock(entry: HistoryFinding): string {
  const lines = [
    `- [${entry.id}] ${entry.file}:${entry.line} [${entry.severity}/${entry.category}] ${entry.title}`,
    `  ${entry.description}`,
  ];
  if (entry.note !== undefined) lines.push(`  处置备注:${entry.note}`);
  return lines.join("\n");
}

/**
 * 本阶段的历史。未处置的逐条复核,已处置的只是背景——同类误报不必再犯,但不必回结论。
 *
 * 只复核那一轮换一句措辞(issue #270):那一轮不注册报出工具,提这个工具的名字等于给
 * 模型一件它手上没有的东西。意思不变——旧条目不要重报,位置写进复核结论就够了。
 */
function historySection(history: readonly HistoryFinding[], verdictOnly: boolean): string {
  const open = history.filter(
    (entry) => entry.disposition === "unresolved" || entry.disposition === "unknown",
  );
  const disposed = history.filter(
    (entry) => entry.disposition === "resolved" || entry.disposition === "fixed",
  );
  const sections = [
    "",
    verdictOnly
      ? "The following findings were already reported in this review stage. Do not report any of them again while the lines they point at are unchanged."
      : "The following findings were already reported in this review stage. Do not report any of them again through report_finding while the lines they point at are unchanged.",
    `One exception: when the code of a still-open finding was rewritten or moved so that its original lines no longer exist but the problem is still there, give the verdict present and add position: the line it sits on now together with the snippet of that line, copied verbatim from the read output. Give position only in that case — leave it out while the original lines are unchanged — and when you give it, give both line and snippet; a position with either one missing or an empty snippet is an invalid call. That is how a finding follows the code; without the new position it stays pinned to a line that is gone. The position in the verdict is enough${
      verdictOnly ? "." : " — you do not have to report it again through report_finding."
    }`,
  ];
  // 修复越修越大时改报一条简化建议:逐条报它的边角情况,下一轮只会再多一层代码。
  if (!verdictOnly) {
    sections.push(
      "",
      "Compare the size of the change with what it says it does. When it has grown far beyond that, and the growth is mostly code added to answer the findings below, do not list the edge cases of that added code one by one. Report one design finding for it, severity P1, on the line where the added mechanism starts: name the mechanism, say which small part of it the original problem needs, and suggest what to remove. If a finding below already says this, report nothing more about it. A problem in that code that is itself P0, or that a user meets in normal use, is still reported separately, so review that code as carefully as the rest. Checks that prevent a result nobody can undo, such as a wrong command to a physical device, are not excess: never count them as growth and never suggest removing them.",
    );
  }
  if (open.length > 0) {
    sections.push(
      "",
      `Still open — call ${REVIEW_PRIOR_FINDING_TOOL} exactly once for each of these ${open.length}, with its id and your verdict. To correct one, call it again with the same id; the last call counts:`,
      "",
      ...open.map(openBlock),
    );
  }
  if (disposed.length > 0) {
    sections.push(
      "",
      "Already disposed — no verdict needed. Take the notes as guidance on what this repository does not consider a problem:",
      "",
      ...disposed.map(disposedLine),
    );
  }
  return sections.join("\n");
}

/** 一条 commit message:首行做条目,其余行缩进跟在下面,多行信息因此不会散成几条。 */
function commitBullet(message: string): string {
  return `- ${message.split("\n").join("\n  ")}`;
}

/**
 * 这一轮声称要做的事(issue #201)。它是作者的主张,不是代码的事实——模型要拿它当
 * 判据去对照代码,而不是当成代码已经做到的描述。
 *
 * 只复核那一轮换一句措辞(issue #270):这一轮报不出新问题,「claimed but missing 也报
 * 出来」是一句执行不了的要求;意图在那一轮的用处是解释历史条目为什么被改动。
 */
function intentSection(intent: ReviewIntent, verdictOnly: boolean): string {
  const lines = [
    "",
    verdictOnly
      ? "The author claims this change does the following. This is intent, not a description of what the code actually does. Use it as context for your verdicts: it says what this change set out to do, which is often why a finding below was fixed or left alone. Judge each finding against the code itself, not against this claim."
      : "The author claims this change does the following. This is intent, not a description of what the code actually does. Judge the code against it: behaviour that is claimed but missing, and behaviour that is present but never claimed, are both problems — report them through report_finding like any other.",
  ];
  if (intent.title !== "") lines.push("", `Title: ${intent.title}`);
  if (intent.body !== undefined) lines.push("", "Description:", "", intent.body);
  if (intent.commits.length > 0) {
    lines.push("", "Commit messages in this range, newest first:", "");
    lines.push(...intent.commits.map(commitBullet));
    // 截断过就说清楚,否则模型会把这几条当成这个范围的全部改动。
    if (intent.omittedCommits > 0) {
      lines.push(`- (${intent.omittedCommits} older commit messages omitted)`);
    }
  }
  return lines.join("\n");
}

/**
 * 这个仓库所属产品的产品知识目录(CONTEXT.md 产品知识,issue #362)。
 *
 * 三行都只有名字:一句定位、术语名、生效决策标题。正文按名字走 `query_knowledge` 取整条
 * ——整份注入会让每一批都为用不上的条目付 token,而没有目录,模型连「这一批要不要花一次
 * 调用」都判不出来。
 *
 * 与规则段、事实段并列而不合并:那两段是这个仓库的标准与判据,这一段是产品的语言。术语
 * 与决策本身不产 Finding,那句话因此要写明——不写的话模型会把一条决策当成可违反的规则。
 */
function productKnowledgeSection(contents: ProductKnowledgeContents): string {
  return [
    "",
    "The repository under review belongs to a product, and that product has written down its own language: a glossary, the section on how its repositories work together, and its decision records. None of it is written out here — this is only the table of contents:",
    "",
    ...knowledgeContentsLines(contents),
    "",
    `Read any of them in full with the ${QUERY_KNOWLEDGE_TOOL} tool: pass names for the glossary terms and decision records you want, or relationships: true for the whole relationship section. Ask when a name above bears on the code in front of you — a term whose meaning decides whether this code is right, or a decision this change may be walking back. These reads are not evidence calls and count against no budget.`,
    "This layer is never a finding on its own. A glossary term and a decision record carry no ids: never pass one as ruleId. When the code contradicts what is written down, judge the code as you read it, and say the entry no longer holds only inside a finding whose problem is that contradiction.",
  ].join("\n");
}

/**
 * 这个仓库既定的评审规则(issue #204、#288)。它是团队定下的标准,不是模型的临场判断:
 * 违反规则的地方优先按规则判,规则没覆盖到的照常自行判断。
 *
 * 规则分两类(CONTEXT.md 评审规则,spec #286):对代码的要求,违反即 Finding、命中要带
 * `ruleId`;对评审的限定,在它的作用范围内不报它限定的那类问题,它本身不产 Finding,
 * 标识也无处可带。「这些规则不缩小你的审查范围」那句因此删掉——限定类正是要收窄那个
 * 范围里报什么;「规则没覆盖的照常报」保留,它管的是规则之外的地方。
 *
 * 两类不分段:注入的形状仍是一条一个 bullet,靠陈述本身的祈使句区分,分段等于要求人
 * 在写下一条时先给它归类。
 */
function rulesSection(rules: readonly ReviewRule[], verdictOnly: boolean): string {
  return [
    "",
    ...(verdictOnly
      ? [
          // 只复核那一轮的规则是复核的判据,不是报出的判据(issue #270):这一轮报不出新
          // 问题,规则标识也无处可带。
          "This repository has an agreed set of review rules. The findings you are re-checking were judged against them — read them as the standard those findings hold to, and use them when you decide whether a problem is really gone. They come in two kinds: a rule that states a requirement on the code, which code can violate; and a rule that limits the review, which rules out a kind of problem inside the paths it applies to and is never violated itself.",
          "Each rule is listed with its id in brackets and the paths it applies to in parentheses.",
        ]
      : [
          "This repository has an agreed set of review rules. They come in two kinds. A rule that states a requirement on the code: judge the code against it first — code that violates it is a finding, whatever you would have thought of it otherwise. A rule that limits the review: inside the paths it applies to, do not report the kind of problem it rules out — such a rule is never a finding itself, however the code looks. Report problems the rules do not cover as usual.",
          "Each rule is listed with its id in brackets and the paths it applies to in parentheses. When a finding violates a rule that states a requirement on the code, pass that rule's id as ruleId in report_finding. A rule that limits the review produces no finding, so never pass its id. Never invent an id, and leave the field out when no rule applies.",
        ]),
    "",
    ...rules.map(ruleBullet),
  ].join("\n");
}

/**
 * 这个仓库既定的项目事实(CONTEXT.md 项目事实,issue #221)。三句语义缺一不可:它是
 * 判断依据(省下你本来只能猜的那些)、它本身不产 Finding、它与代码矛盾时以代码为准。
 *
 * 与规则段并列而不合并:两者对模型的要求相反——规则是拿来判违反的,事实是拿来免于臆断
 * 的,写在同一段里模型会把事实也当成可违反的标准去报。
 */
function factsSection(facts: readonly ProjectFact[]): string {
  return [
    "",
    "This repository has also agreed on a set of project facts: statements about how this codebase, its architecture and its environment actually are. Use them as grounds for judgement — they tell you what you would otherwise have to assume or verify yourself.",
    "A fact is never a finding on its own. Do not report a fact as a problem, and do not report code merely for relying on one. Facts carry no ids: never pass one as ruleId.",
    "When the code contradicts a fact, the code wins — judge the code as you read it. Say that the fact no longer holds only inside a finding whose problem is that contradiction.",
    "Each fact is listed with the paths it describes in parentheses.",
    "",
    ...facts.map(factBullet),
  ].join("\n");
}

/**
 * 本轮指令(CONTEXT.md,issue #225):发起重审的人对这一轮附的一次性要求。
 *
 * 三样声明缺一不可。**只作用于这一轮**:模型不该把它当成这个仓库的长期标准,那种要求
 * 该沉淀成知识条目。**优先于常规范围**:「只报 P0」与「覆盖正确性、安全、可维护性、
 * 设计」是直接冲突的,不说清听谁的,模型会各自发挥。**不改变证据标准**:「重点看并发」
 * 很容易被读成「并发那块可以放宽取证」,而放宽取证正是误报的第一根因。
 *
 * 第四样是**不触发处置**(issue #270)。线上 Run #81 附的「P2 可以都关闭」被读成「不看
 * 代码直接判已修复」,91 条 P2 因此拿到单边的 fixed;指令能改的只有这一轮看什么、报
 * 什么,一条历史该给什么结论仍然只看代码。
 */
function directiveSection(directive: string): string {
  return [
    "",
    "The reviewer who started this review round asked for the following. It applies to this review round only — it is not a standing rule of this repository. Where it conflicts with the general scope above, it takes priority: follow it. It does not change the evidence standard — every finding still needs the same grounding in code you have actually read. It never disposes of a finding: it does not excuse you from a verdict on every open finding this prompt lists, and it does not change what those verdicts mean — a finding is fixed only when you have read the code and the problem is gone.",
    "",
    directive,
  ].join("\n");
}

/**
 * 本轮的最低报告等级(CONTEXT.md,issue #271)。写明两件事:低于它的不要报出;历史的
 * 复核义务不受它影响——阈值只管新报,注入的历史一条不少地照旧要结论。
 *
 * 阈值是 P2(全报)时不渲染:那一档不改变要报什么,多一段话只会让模型自行收窄。
 */
function minReportSeveritySection(minReportSeverity: Severity): string {
  return [
    "",
    `This review round only reports findings of severity ${minReportSeverity} or higher (P0 is the highest, then P1, then P2). Do not report anything below that threshold — leave it out entirely rather than raising its severity to fit. This threshold applies to new findings only: still give a verdict on every prior finding listed below, whatever its severity.`,
  ].join("\n");
}

/**
 * 提示里最多列几个被删文件。清单每批都给、此后每个回合都带着:一条路径约 60 到 80 字符,
 * 一百条不到 1 万字符,是单次 git 输出上限的十分之一;再多就走回全范围 `--stat` 撑满
 * 上下文的老路。
 */
const MAX_LISTED_DELETED_FILES = 100;

/**
 * 本轮被整个删除的文件。没有哪一批会审它们,也没有新侧的行可报:给出来只为让每一批判断
 * 自己的文件是否还在引用它们。改名的旧路径也在里面,写明是免得模型把挪走当成删掉。
 */
function deletedFilesSection(range: ReviewerRequest["range"], deleted: readonly string[]): string {
  const omitted = deleted.length - MAX_LISTED_DELETED_FILES;
  return [
    "",
    "The following files no longer exist at the head commit. They belong to no batch and have no lines left to report on. Use this list only to check whether the files you review still depend on them; when one does, report the problem on the changed line in your own files.",
    "",
    ...deleted.slice(0, MAX_LISTED_DELETED_FILES).map((file) => `- ${file}`),
    ...(omitted > 0
      ? [
          `- (${omitted} more deleted files not listed; \`diff --name-status ${range.baseSha}..${range.headSha} -- <directory>\` shows the ones in one directory)`,
        ]
      : []),
    "",
    `A renamed file is listed here under its old path. To see what one of them contained, run \`diff ${range.baseSha}..${range.headSha} -- <path>\`.`,
    "",
  ].join("\n");
}

export function reviewPrompt(
  request: Pick<
    ReviewerRequest,
    | "range"
    | "history"
    | "intent"
    | "rules"
    | "facts"
    | "directive"
    | "mode"
    | "minReportSeverity"
    | "batched"
    | "productKnowledge"
  >,
): string {
  // 只复核那一轮的历史段、意图段与规则段换措辞(issue #270):这一轮没有报出工具,三段
  // 里提到它的句子一句都执行不了。不给 mode 即完整审查,prompt 逐字不变。
  const verdictOnly = request.mode === "verdict-only";
  const files = request.range.files.map((f) => `- ${f}`).join("\n");
  const history =
    request.history.length === 0 ? "" : `\n${historySection(request.history, verdictOnly)}\n`;
  const intent =
    request.intent === undefined ? "" : `${intentSection(request.intent, verdictOnly)}\n`;
  // 仓库不属于任何产品、或那个产品一条都没写下时不渲染(issue #362):prompt 与这一票
  // 之前逐字一致。排在规则段之前——产品的语言是最宽的那一层,读到仓库标准之前就该知道。
  const product =
    request.productKnowledge === undefined ||
    knowledgeContentsEmpty(request.productKnowledge)
      ? ""
      : `${productKnowledgeSection(request.productKnowledge)}\n`;
  // 空知识集与没有知识集同一条路径:两者都不渲染规则段。事实段同律,两型各判各的——
  // 只有事实没有规则的知识集同样成立。
  const rules =
    request.rules === undefined || request.rules.length === 0
      ? ""
      : `${rulesSection(request.rules, verdictOnly)}\n`;
  const facts =
    request.facts === undefined || request.facts.length === 0
      ? ""
      : `${factsSection(request.facts)}\n`;
  // 阈值段紧跟知识两段、排在指令段之前(issue #271):它说的是这一轮报什么,是指令
  // 生效的底盘。全报那一档不渲染,prompt 与这一票之前逐字一致。
  const minReportSeverity =
    request.minReportSeverity === undefined ||
    request.minReportSeverity === DEFAULT_MIN_REPORT_SEVERITY
      ? ""
      : `${minReportSeveritySection(request.minReportSeverity)}\n`;
  // 指令段排在知识两段之后、文件清单之前:它是这一轮的要求,读到文件清单之前就该知道。
  const directive =
    request.directive === undefined || request.directive === ""
      ? ""
      : `${directiveSection(request.directive)}\n`;
  // 只有分批的完整审查列被删文件:不分批的那一档有全范围 `--stat`,只复核那一档报不出新问题。
  // 排在「看上面每个文件的 diff」之后:排在前面的话那句里的「上面」会把它们也算进去。
  const deleted =
    request.batched === true && !verdictOnly ? (request.range.deletedFiles ?? []) : [];
  const deletedFiles = deleted.length === 0 ? "" : deletedFilesSection(request.range, deleted);
  // 分批时紧跟文件清单的那一句(issue #306):批外文件是阅读上下文,报在它们上面的条目
  // 由编排层丢弃。只复核那一轮不渲染——那一轮没有报出工具,这句话一个字都执行不了。
  const onlyTheseFiles =
    request.batched === true && !verdictOnly
      ? `Report findings only on the files listed above. Read anything else in the repository as context, but a finding on a file outside this list is discarded — another batch reviews that file with its own diff${
          deleted.length === 0 ? "" : ", unless the change deleted it"
        }.\n\n`
      : "";
  // 分批那一轮不要求先跑全范围的 `--stat`:它列的是整个 Review Range 的文件,线上大范围里每批
  // 都顶到 10 万字符上限,此后每个回合都带着,占去约三成 token;本批的文件清单已经在上面了。
  // 完整审查另说清路径给文件:给目录同样把别的批次的文件带进来,线上有批次对整个 `src` 跑了
  // 汇总。被删清单那一段自带的几条命令不受这句限制,有它时写明。
  const pathsAreFiles = verdictOnly
    ? ""
    : ` The paths to pass are the files listed above, one or several at a time, whatever flags you use: a directory such as \`src\` brings in the files of other batches as well.${
        deleted.length === 0
          ? ""
          : " The only exceptions are the deleted files listed below and the commands given with them."
      }`;
  const start =
    request.batched === true
      ? `Start with the git tool: the per-file diff of each file listed above (\`diff ${request.range.baseSha}..${request.range.headSha} -- <file>\`) — that is the only way to see removed lines. Always pass paths to diff: without them it covers every file in the range, and other batches review those${
          deleted.length === 0 ? "" : " that still exist"
        }.${pathsAreFiles}`
      : `Start with the git tool: \`diff ${request.range.baseSha}..${request.range.headSha} --stat\` for the shape of the change, then per-file diffs — that is the only way to see removed lines and deleted files.`;
  return `Review the changes between commit ${request.range.baseSha} and commit ${request.range.headSha}.
${intent}${product}${rules}${facts}${minReportSeverity}${directive}
The following files changed. Review the changes in them, using the rest of the repository as context:

${files}

${onlyTheseFiles}${start} Then read the changed files and judge the current state of the code.
${deletedFiles}${history}`;
}

/**
 * 复核工具(ADR 0016)。契约形状 `{ id, verdict, position?: { line, snippet } }`,校验
 * 由 Pi 按 `verdictSchema` 做在执行之前;这里只剩两道判定——id 对不对得上本批注入的
 * 历史,以及 `position` 锚不锚得上。单独成函数是为了契约测试能不起 Pi 会话就打在
 * `execute` 上(issue #257)。
 */
export function reviewPriorFindingTool(options: {
  history: readonly HistoryFinding[];
  worktreePath: string;
  commentable: DiffRanges;
  send: (message: WorkerMessage) => void;
  /** 锚定打回的调用集合,与 `report_finding` 共用一份(issue #187)。 */
  anchorRejectedCalls: Set<string>;
}) {
  const { send, anchorRejectedCalls } = options;
  const historyById = new Map(options.history.map((entry) => [entry.id, entry]));
  return defineTool({
    name: REVIEW_PRIOR_FINDING_TOOL,
    label: "Review Prior Finding",
    description:
      "Give your verdict on one finding reported earlier in this review stage: is it still present, fixed, or can you not tell? Give position only when the finding is still present and its code was rewritten or moved: the line it sits on now and the snippet of that line, copied verbatim from the read output. When you give position, give both line and snippet — a position with either one missing or an empty snippet is an invalid call. Leave position out otherwise; never report the finding again instead. To correct a verdict you already gave, call this tool again with the same id: the last call replaces the earlier one.",
    parameters: verdictSchema,
    execute: async (id, params) => {
      const raw = params as {
        id: number;
        verdict: string;
        position?: { line: number; snippet: string };
      };
      // 编出来的 id、以及落在别的批次里的 id,都对不到这一次注入的历史条目,打回让模型
      // 改用列表里的那个(issue #235)。与锚定打回同一条口径记进被拒集合:不记的话,这次
      // 打回在轨迹上与一次正常调用长得一模一样。
      const rejection = priorFindingRejection(raw.id, historyById);
      if (rejection !== undefined) {
        anchorRejectedCalls.add(id);
        return { content: [{ type: "text", text: rejection }], details: {} };
      }
      const entry = historyById.get(raw.id)!;
      // 只有「仍在」带一个像样的行号才算给了位置,判据就是主进程归一化那一份。有的型号每次都填
      // position,判「已修」时编 `line: 0`:那是没有位置可给,不是抄错了行,打回只会白报一次错。
      if (
        raw.position === undefined ||
        normalizeVerdict({ ...raw, line: raw.position.line })?.line === undefined
      ) {
        send({ kind: "verdict", raw: { id: raw.id, verdict: raw.verdict } });
        return { content: [{ type: "text", text: "recorded" }], details: {} };
      }
      // 新位置与 report_finding 的行号同一道核对(issue #170):模型数行会数偏,抄下来的
      // 代码不会。锚不上只丢这个位置,结论本身照收——「这个问题还在」是模型给的证据,
      // 不该因为它把行号抄错而一起作废。
      const anchored = anchorVerdict(
        fileLines(options.worktreePath, entry.file),
        options.commentable,
        { file: entry.file, line: raw.position.line, snippet: raw.position.snippet },
      );
      if (!anchored.ok) {
        send({ kind: "verdict", raw: { id: raw.id, verdict: raw.verdict } });
        // 与 report_finding 的锚定失败同一口径(issue #187):记进「锚定被拒」,轨迹里
        // 留一条被拒记录。不记的话模型一直把新位置抄错时,延续一直触发不了,而线上
        // 看起来像模型根本没给过位置。
        anchorRejectedCalls.add(id);
        return { content: [{ type: "text", text: anchored.message }], details: {} };
      }
      send({ kind: "verdict", raw: { id: raw.id, verdict: raw.verdict, line: anchored.line } });
      return { content: [{ type: "text", text: "recorded" }], details: {} };
    },
  });
}

/** 续问那条消息在会话记录里的 customType(issue #431)。 */
const VERDICT_NUDGE_CUSTOM_TYPE = "multireviewer-verdict-nudge";

/** 续问过一次仍一条复核结论都没经工具给出时,这一批的失败原因(issue #431)。 */
export const NO_VERDICT_AFTER_NUDGE = "模型未经工具给出任何复核结论(续问一次后仍为 0 条)";

/**
 * 续问的正文(issue #431):列出还缺结论的那几条,标识就是 prompt 里给它们的 `[id]`。线上
 * 那几批模型把全部结论写成一段正文、一次复核工具都没调,这句话要让它知道正文不算数。
 */
export function verdictNudgeText(missing: readonly HistoryFinding[]): string {
  return [
    `These still-open findings from the list have no verdict yet. A verdict written in prose does not count — only a ${REVIEW_PRIOR_FINDING_TOOL} call records it:`,
    "",
    ...missing.map((entry) => `- [${entry.id}] ${entry.file}:${entry.line} ${entry.title}`),
    "",
    `Call ${REVIEW_PRIOR_FINDING_TOOL} once for each of them now, with its id and your verdict.`,
  ].join("\n");
}

/**
 * 会话要收工时,本批未处置的历史还有没拿到复核结论的,就在同一会话里续问一次(issue #431)。
 *
 * 用 Pi 的 `agent_before_settle`:它在会话真正收尾之前触发,返回的草稿条目连同
 * `continue: true` 让同一次 `prompt()` 再跑一轮,续问的回合因此照常进审查轨迹、用量照常
 * 并进这一批。`custom_message` 在发给模型时转成一条用户消息。只续一次;这一轮以出错或被
 * 中止收尾时不续——那一批本来就判失败,再发一次请求只是白花。
 */
function verdictNudgeExtension(options: {
  open: readonly HistoryFinding[];
  given: ReadonlySet<number>;
  onNudge: (missingBefore: number) => void;
}): InlineExtension {
  let nudged = false;
  return {
    name: "multireviewer:verdict-nudge",
    factory: (pi) => {
      pi.on("agent_before_settle", (event) => {
        if (nudged || event.outcome !== "completed") return undefined;
        const missing = options.open.filter((entry) => !options.given.has(entry.id));
        if (missing.length === 0) return undefined;
        nudged = true;
        options.onNudge(missing.length);
        return {
          // 别的扩展这一刻也可能交了草稿:它们的那几条要留着,不能被这一条顶掉。
          entries: [
            ...event.entries,
            {
              type: "custom_message",
              customType: VERDICT_NUDGE_CUSTOM_TYPE,
              content: verdictNudgeText(missing),
              display: true,
            },
          ],
          continue: true,
        };
      });
    },
  };
}

async function run(request: ReviewerRequest): Promise<void> {
  const hasRules = request.rules !== undefined && request.rules.length > 0;
  /**
   * 这个仓库所属产品写下过东西没有(issue #362)。目录段与知识查询工具同进同出:目录里
   * 一个名字都没有时,那件工具无事可做。
   */
  const hasProductKnowledge =
    request.productKnowledge !== undefined && !knowledgeContentsEmpty(request.productKnowledge);
  // 会话那一面的同一份定义。`repos` 空数组:这一侧只读产品层。
  const knowledgeTool = sessionKnowledgeTool({
    repos: [],
    send,
  }) as unknown as ToolDefinition;
  /** 本批注入的事实标识(issue #221)。模型拿它们当 `ruleId` 报出时这次调用被打回。 */
  const factIds = new Set((request.facts ?? []).map((fact) => fact.id));
  let rejectedToolCalls = 0;
  /**
   * 锚定打回的那几次调用,按 toolCallId 记(issue #187)。它同时是两样东西:收尾事件
   * 的「锚定被拒」就是它的大小,轨迹据它把这几次标成被拒。两条打回路径
   * (`report_finding` 与 `review_prior_finding`)记同一份,口径因此只有一个。
   */
  const anchorRejectedCalls = new Set<string>();
  /** 锚定通过、回传出去的 Finding 条数。续问后判不判失败要看它(issue #431)。 */
  let findingsReported = 0;

  const reportFinding = defineTool({
    name: REPORT_FINDING_TOOL,
    label: "Report Finding",
    description: "Report one problem found in the code under review.",
    parameters: hasRules ? findingWithRuleSchema : findingSchema,
    execute: async (id, params) => {
      const raw = params as RawFinding;
      // 事实型条目不是 ruleId 的合法取值(ADR 0020):拿事实当命中的规则报出来,这条
      // Finding 的依据本身就不成立,打回并说明理由,由模型改报或不报。
      const factRejection = factRuleIdRejection(raw.ruleId, factIds);
      if (factRejection !== undefined) {
        // 与锚定打回同一条口径记进被拒集合:不记的话,这次打回在轨迹上与一次正常
        // 调用长得一模一样,模型不重报时那条 Finding 就无声消失了。
        anchorRejectedCalls.add(id);
        return { content: [{ type: "text", text: factRejection }], details: {} };
      }
      const result = anchorReport(
        fileLines(request.worktreePath, raw.file),
        request.commentable,
        raw,
      );
      if (!result.ok) {
        // 打回走正常返回而非工具错误:rejectedToolCalls 只统计 Pi 的 schema 校验
        // 失败,即"契约失配"信号,锚定失败是另一回事,混进去信号就没了。因此另记
        // 一个数——模型不重报时这条 Finding 就静默消失了,没有它谁都不知道丢过。
        anchorRejectedCalls.add(id);
        return { content: [{ type: "text", text: result.message }], details: {} };
      }
      findingsReported += 1;
      send({ kind: "finding", raw: { ...raw, line: result.line } });
      return { content: [{ type: "text", text: "recorded" }], details: {} };
    },
  });

  /**
   * 本批要复核结论的那几条(未处置的历史,与编排层 `openHistory` 同一判据)与已经经工具
   * 给出结论的那几条(issue #431)。续问与「续过仍一条没给即失败」都按这两样判。
   */
  const openHistory = request.history.filter(
    (entry) => entry.disposition === "unresolved" || entry.disposition === "unknown",
  );
  const openIds = new Set(openHistory.map((entry) => entry.id));
  const verdictsGiven = new Set<number>();
  /** 续问前还缺几条;没续过即缺席。 */
  let nudgedMissing: number | undefined;

  const reviewPriorFinding = reviewPriorFindingTool({
    history: request.history,
    worktreePath: request.worktreePath,
    commentable: request.commentable,
    send: (message) => {
      if (message.kind === "verdict" && openIds.has(message.raw.id)) {
        verdictsGiven.add(message.raw.id);
      }
      send(message);
    },
    anchorRejectedCalls,
  });

  const thinkingLevel = sessionThinkingLevel(
    request.runtimeModel.reasoning,
    request.thinkingLevel,
  );

  const prepared = await prepareAgentRuntime({
    agentDirPrefix: "multireviewer-agent-",
    worktreePath: request.worktreePath,
    runtimeModel: request.runtimeModel,
    // 只复核那一轮换一份系统提示(issue #270):报出工具不注册,提示也不该要求报出。
    systemPrompt:
      request.mode === "verdict-only" ? VERDICT_ONLY_SYSTEM_PROMPT : SYSTEM_PROMPT,
    extensionPaths: [vendoredSubagentsPath()],
    // 取证契约在工具边界的那一道(issue #262):与 pi-subagents 同一批装进会话。
    extensionFactories: [
      subagentContractExtension(request.worktreePath, EVIDENCE_AGENT),
      // 没有要复核的历史时不装:无事可续,装上也只是每次收尾多问一句「缺不缺」。
      ...(openHistory.length === 0
        ? []
        : [
            verdictNudgeExtension({
              open: openHistory,
              given: verdictsGiven,
              onNudge: (missing) => {
                nudgedMissing = missing;
              },
            }),
          ]),
    ],
    // 取证子代理的铺装(issue #226)。知识注入与 Reviewer 拿到的是同一批条目;会话上限是
    // 本轮运行计划冻结的那一格(issue #258),不带即系统默认。铺在扩展首次加载之前:
    // pi-subagents 注册时读一次 config,写晚了 intercom 桥就照默认开着(issue #262)。
    installKit: (agentDir) =>
      installEvidenceKit({
        agentDir,
        worktreePath: request.worktreePath,
        runtimeModel: request.runtimeModel,
        thinkingLevel,
        rules: request.rules ?? [],
        facts: request.facts ?? [],
        ...(request.maxEvidenceCallsPerBatch === undefined
          ? {}
          : { sessionBudget: request.maxEvidenceCallsPerBatch }),
      }),
  });
  if ("failure" in prepared) {
    send({ kind: "done", rejectedToolCalls: 0, anchorRejections: 0, failure: prepared.failure });
    return;
  }

  // 审查轨迹只订阅并转发,不做判断(ADR 0017)。凭据在转换那一步就抹掉;锚不上是本进程
  // 自己的判定,按 toolCallId 交下去,由转换那一层标成被拒(issue #187)。
  const forwardEvent = reviewerEventStream(
    prepared.apiKey,
    (event) => send({ kind: "event", event }),
    Date.now,
    (toolCallId) => anchorRejectedCalls.has(toolCallId),
    // 取证子会话的过程嵌进这一次调用(issue #227):子代理是 pi-subagents 另建的会话,它说过
    // 的话与调过的工具只有从它的 transcript 读回来才进得了审查轨迹。
    (toolName, result) =>
      toolName === SUBAGENT_TOOL ? evidenceTranscriptEvents(result) : [],
  );

  await runAgentWorker({
    runtime: prepared,
    worktreePath: request.worktreePath,
    thinkingLevel,
    tools: sessionTools({
      ...(request.mode === undefined ? {} : { mode: request.mode }),
      hasHistory: request.history.length > 0,
      hasProductKnowledge,
    }),
    customTools: [
      // 与会话那一面同一份工具定义(issue #362)。`repos` 给空数组:这个仓库的评审规则与
      // 项目事实已经整段注入本批提示,这一侧只读产品层。
      ...(hasProductKnowledge ? [knowledgeTool] : []),
      // 只复核那一轮连实现都不铺:留着它,Pi 的 customTools 同名覆盖会把一个没在清单里
      // 的工具重新暴露出来(issue #242)。
      ...(request.mode === "verdict-only" ? [] : [reportFinding]),
      ...(sessionReadOnlyTools(request.worktreePath) as unknown as ToolDefinition[]),
      gitTool(request.worktreePath),
      ...(request.history.length === 0 ? [] : [reviewPriorFinding]),
    ],
    prompt: reviewPrompt(request),
    send,
    onEvent: (event) => {
      forwardEvent(event);
      // 只数 report_finding 的失败。read 或 grep 出错是模型在探索仓库时的正常摩擦,
      // 把它们算进来会让"契约失配"这个信号失去意义。
      if (
        event.type === "tool_execution_end" &&
        event.isError &&
        event.toolName === REPORT_FINDING_TOOL
      ) {
        rejectedToolCalls += 1;
      }
    },
    done: ({ usage, failure, stopReason, turns }) => {
      // 续问过一次仍一条结论都没经工具给出、也一条 Finding 都没报出(issue #431):这一批
      // 判失败,走编排层既有的批次失败路径。报出过 Finding 的不判失败——批次失败会连它们
      // 一起作废(issue #420),丢真问题比漏几条复核结论更糟;续后给出一部分的同样不判,
      // 缺的那几条照旧记漏复核。
      const outcomeFailure =
        failure ??
        (nudgedMissing !== undefined && verdictsGiven.size === 0 && findingsReported === 0
          ? NO_VERDICT_AFTER_NUDGE
          : undefined);
      send({
        kind: "done",
        rejectedToolCalls,
        anchorRejections: anchorRejectedCalls.size,
        usage,
        // 批次收尾事件靠这两格答出「这一批是怎么收工的」(issue #408)。
        turns,
        ...(stopReason === undefined ? {} : { stopReason }),
        ...(nudgedMissing === undefined ? {} : { verdictNudge: { missingBefore: nudgedMissing } }),
        ...(outcomeFailure === undefined ? {} : { failure: outcomeFailure }),
      });
    },
  });
}

process.on("message", (message: ReviewerRequest | ReviewerCommand) => {
  // 任务之后还会来消息的只有知识查询的回应(issue #362);任务本身没有 `kind` 这一格,
  // 两者因此分得开(`ReviewerCommand` 只有 `knowledge-query-result` 这一档)。回应兑现那
  // 一次等着的工具调用,不重新开跑。
  if ("kind" in message) {
    const { entries, failure } = message;
    resolveKnowledgeQuery(message.requestId, {
      ...entries,
      ...(failure === undefined ? {} : { failure }),
    });
    return;
  }
  const request = message;
  run(request).catch((error: unknown) => {
    send({
      kind: "done",
      rejectedToolCalls: 0,
      anchorRejections: 0,
      failure: redactModelCredential(
        String(error instanceof Error ? error.message : error),
        process.env[MODEL_API_KEY_ENV],
      ),
    });
  });
});
