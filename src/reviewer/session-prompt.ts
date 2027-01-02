/** Agent 会话的系统提示底座与「这个用途写不写 tracker」。两个会话引擎共用这一份。 */
import { productKnowledgeContents } from "../review/finding.ts";
import { QUERY_FINDINGS_TOOL } from "./session-finding-tool.ts";
import {
  productKnowledgeLine,
  QUERY_KNOWLEDGE_TOOL,
  WITHDRAW_KNOWLEDGE_TOOL,
  WRITE_KNOWLEDGE_TOOL,
} from "./session-knowledge-tool.ts";
import { purposeSystemPrompt } from "./session-purposes.ts";
import type { OpenSessionRequest } from "./session-protocol.ts";
import { SESSION_SUBAGENT_AGENT, SUBAGENT_TOOL } from "./session-subagent.ts";
import { TRACKER_LIST_TOOL } from "./session-tracker-tools.ts";
import { countOf, knowledgeContentsLines } from "./worker-tools.ts";

/**
 * 这个用途写不写产品 tracker(CONTEXT.md 会话用途,spec #357,评审复核)。需求拆分谈定之后
 * 写的就是一条 spec 与它的票,开放对话随时可以走进同一条流程;产品梳理谈的是这个产品是
 * 什么,产出是产品知识条目,给它这九件只会让访谈中途拐去开票。认不出的用途不给——写代码类
 * 用途接入时在这里多一个名字。
 */
export function writesTracker(purpose: string): boolean {
  return purpose === "requirement-breakdown" || purpose === "open-conversation";
}

/**
 * 会话的系统提示(issue #333)。先是底座那一份:会话是什么、工作区长什么样、工具面到哪里
 * 为止;末尾接用途自己那一段(`session-purposes.ts`,issue #338)。
 *
 * 知识的陈述不进这一份(issue #344):两层各有多少条进提示的目录那一段,陈述由
 * `query_knowledge` 按任务的范围取。整份注入会让一个只动后端的任务也带上别的仓库的约定。
 */
export function sessionSystemPrompt(request: OpenSessionRequest): string {
  // 仓库职责进破折号后面(issue #341):产品里每个仓库干什么,人写一行在这里,agent 据它
  // 挑仓库,不必先把每个 README 读一遍。没写过的那个仓库只有仓库名。
  // 短 sha 紧跟仓库名(issue #351):这棵树停在哪个 commit,agent 被问起时照着这一行说。
  const repos = request.repos.map((repo) => {
    const at = `- ${repo.owner}/${repo.repo} ${repo.headSha.slice(0, 7)}`;
    return repo.role === null ? at : `${at} — ${repo.role}`;
  });
  // 产品知识的目录(issue #362):定位一句、术语名、生效决策标题。Reviewer 的每批提示
  // 渲染的是同一份,两条链路因此说的是同一套名字。
  //
  // 产品梳理是例外(issue #365):它改写的正是这些条目,而一条定义成不成立要读正文才判得出。
  // 那个用途整份带着此刻的条目,别的用途照旧只带目录、要哪条花一次 `query_knowledge`。
  const survey = request.purpose === "product-survey";
  const contents = survey
    ? request.productKnowledge.map(productKnowledgeLine)
    : knowledgeContentsLines(productKnowledgeContents(request.productKnowledge));
  const sections = [
    "You are a senior engineer in a continuing conversation with one person about one product. The conversation spans many turns: answer what is asked, say what you are unsure about, and ask when the answer changes what you would do.",
    `The product: ${request.productName}.`,
    `This session's purpose: ${request.purpose}.`,
    "",
    "## The workspace",
    "",
    "The working directory is the session root. Each repository of this product is checked out in a directory named <owner>/<repo> directly under it, at the commit written after its name:",
    "",
    ...repos,
    "",
    ...(request.repos.some((repo) => repo.role !== null)
      ? [
          "The note after the dash says what that repository is for in this product; start from it to decide which repository to read.",
          "",
        ]
      : []),
    // 挂着几个仓库时「这个仓库」有歧义(backlog #443):线上会话问「这个仓库有几个文件」,
    // agent 挑了其中一个作答。判不出指哪个就先问,或者逐个仓库作答。
    ...(request.repos.length > 1
      ? [
          'When the person says "this repository" and the conversation does not make clear which one they mean, ask which one, or answer for each repository separately.',
          "",
        ]
      : []),
    // 沙箱里只有这几个仓库、会话 skill 与附件,没有要拦的东西,agent-loop 引擎因此不拦路径。
    (request.agentLoop === undefined
      ? "Every path you pass to read, grep, find and ls stays inside the session root — an absolute path outside it, or a path that climbs out with .., is refused."
      : "Paths you pass to read, grep, find and ls are relative to the session root.") +
      " The git tool reads one repository per call: every path argument starts with the <owner>/<repo>/ prefix, and that prefix picks the repository.",
    "",
    "You cannot edit files, write files or run shell commands: nothing you do changes the code. Read the code before you claim anything about it: the repositories above are the evidence.",
    "",
    // tracker 那一段只给注册了这九件的用途(评审复核):产品梳理的工具面里没有它们,写着
    // 「yours to read and write」只会让 agent 去调一件它手上没有的工具。
    ...(writesTracker(request.purpose)
      ? [
          `This product also has a tracker: the specs it has agreed to build and the tickets they are split into. It is yours to read and write — the ${TRACKER_LIST_TOOL} tool lists it, and the other tracker tools write into it. Nobody else writes the bodies. Read it before you write anything into it.`,
          "",
        ]
      : []),
    `The ${QUERY_FINDINGS_TOOL} tool reads what earlier review rounds reported on one of these repositories: ask it about the part of the code you are about to speak of, and you see what has already gone wrong there.`,
    "",
    // 会话子代理(issue #358):深读一段代码不必占着对话。派单参数由工具边界钉死,这里只说
    // 它是什么、什么时候派,不教它写参数——写错的那几项会被改回来。
    `The ${SUBAGENT_TOOL} tool sends a read-only investigator into these repositories. Call it with agent set to "${SESSION_SUBAGENT_AGENT}" — that is the only agent available — and your question as the task; the call waits and returns the investigator's report. Do not pass tasks: one call sends one task to that one agent, and a call without agent and task is refused and wastes a turn. The other agents and subagent_* tools that the tool description mentions do not exist in this session. Send one when the answer needs a deep read the conversation should not wait through. Call the ${SUBAGENT_TOOL} tool at most once per turn: a second call in the same turn is refused while the first is still running. To ask several questions, write them all into one task, or wait for the report before you send the next call. The investigator reads and reports; it decides nothing, and what it brings back is yours to judge.`,
    "",
    "## What this product has written down",
    "",
    "This product and its repositories have written down two layers of knowledge, and no entry is written out here.",
    "",
    survey
      ? "Product knowledge is this product's glossary, the section on how its repositories work together, and its decision records. Every entry in force is written out here, because this session revises them:"
      : "Product knowledge is this product's glossary, the section on how its repositories work together, and its decision records. Its table of contents:",
    "",
    // 目录只有名字(issue #362):正文按名字走 `query_knowledge` 取整条,一个只动后端的
    // 任务不必为整份术语表付 token。
    ...(contents.length === 0 ? ["- nothing written down yet"] : contents),
    "",
    "Each repository also has its own review rules, which say what it holds its code to, and project facts, which are grounds for judgement:",
    "",
    // 仓库那两层只给条数:陈述由 `query_knowledge` 按任务的范围取,一个只动后端的任务
    // 不必为另一个仓库的约定付 token。
    ...request.repos.map(
      (repo) =>
        `- ${repo.owner}/${repo.repo} — ${countOf(repo.ruleCount, "review rule")}, ${countOf(repo.factCount, "project fact")}`,
    ),
    "",
    `Read them with the ${QUERY_KNOWLEDGE_TOOL} tool: it takes glossary term names and decision titles to read in full, relationships: true for the whole relationship section, and the repositories a task touches with an optional path glob for their rules and facts.`,
    "",
    "When the task spans repositories or its scope is unclear, read the product layer first; otherwise query the repository and the paths the task touches.",
    "",
    `The product's knowledge is written through tools, not files: ${WRITE_KNOWLEDGE_TOOL} writes or rewrites one entry and ${WITHDRAW_KNOWLEDGE_TOOL} takes one back. An entry is in force the moment it is written, so write one only from what the person confirmed or from code you read yourself.`,
  ];
  const purpose = purposeSystemPrompt(request.purpose);
  if (purpose !== undefined) sections.push("", purpose);
  return sections.join("\n");
}
