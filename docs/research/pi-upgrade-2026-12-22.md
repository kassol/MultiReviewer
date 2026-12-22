# Pi 1.11.0 与 pi-subagents 0.91.0 升级核查

日期:2026-12-22。范围:npm 发布包、CHANGELOG、临时升级后的类型检查与测试、本机假模型服务探针。第 1–7 节是实施前的核查,第 8 节是实施结果。没有调用真实模型,没有碰部署实例。

路径缩写:`ca/` = pi-coding-agent 1.11.0 的 `dist/`,`ai/` = pi-ai 1.11.0 的 `dist/`,`sub/` = pi-subagents 0.91.0 的 `src/`(运行时加载的是同内容的 `bundle/`)。

## 结论

可以升,既有契约在 0.91 下都做得到,不需要连带升级别的依赖。直接装上新版会让取证整条失效:每次派单都以 `subagent: unknown field(s) 'intercomBridge'` 被拒。必须先改 `evidence.ts` 的参数钉法与全文替换,以及 `gatewayCompat`、三处类型。

## 1. 版本、依赖与发布年龄

| 包 | 旧 | 新 | 发布时刻(UTC) |
|---|---|---|---|
| pi-coding-agent 与子包 | 1.4.0 | 1.11.0 | 2026-12-21 22:17–22:22 |
| pi-subagents | 0.82.1 | 0.91.0 | 2026-12-20 22:30 |

- 新增子包 `pi-schema`(工具参数校验)。
- **豁免**:pi-subagents 0.91.0 已过 24 小时,不需要;旧的 `pi-subagents@0.82.1` 一行可删。Pi 的 8 个包在 2026-12-22T22:22Z 之前需要精确豁免:`pi-agent-core`、`pi-ai`、`pi-codemode`、`pi-coding-agent`、`pi-mcp`、`pi-schema`、`pi-telemetry`、`pi-tui`(均为 `@earendil-works/…@1.11.0`)。
- 用镜像的 pnpm 11.21.0 跑 `install --frozen-lockfile --lockfile-only`:带 8 条豁免、去掉 0.82.1 那条时通过;一条豁免都不带时报 `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`,列出的正是这 8 个。本机 pnpm 12 安装时会自动把 8 条写进 `pnpm-workspace.yaml`。
- 单份情况:`pi-ai` 一份;`undici` 从 8.10.2 与 8.12.3 两份收成 8.12.4 一份;`typebox` 仍两份(项目根 1.3.11、Pi 自带 1.3.27),`pnpm why --prod` 可见。
- Node:Pi 要求 `>=22.19.0`,项目 24 满足。
- 生产依赖(linux/x64 glibc,`--prod --ignore-scripts`):219,880 KB → 209,408 KB,约少 10 MB;`.pnpm` 目录项 228 → 145;`.node` 文件都是 6 个。减少的主要是 `@modelcontextprotocol/sdk`、express、hono、zod 一族。没有构建镜像。

## 2. Pi 1.5–1.11 的 Breaking 与 Removed

| 版本 | 条目 | 影响 |
|---|---|---|
| 1.5.0 | 工具参数校验换成 pi-schema,不再支持 `Type.Refine` 等 | 不影响功能:`reviewer-contract` 38 条全过。模型看到的校验报错措辞变了(`unknown field`、`missing`) |
| 1.5.0 Removed | sandbox 示例 | 不影响,未引用 |
| 1.5.1 | `GrepOperations.readFile` 不再用于上下文行 | 不影响,没有自定义 operations |
| 1.5.1 | 工具全部禁用时不再发 `"tools": []` | 不影响,四条链路始终有工具 |
| 1.6.0 | 扩展组件 `render()` 返回只读数组 | 不影响,没有 TUI 组件 |
| 1.6.0 Removed | Qwen Token Plan Team 两个型号 | 只影响用那一家服务的部署,未查库 |
| 1.6.1 | `showCacheMissNotices` 拆成 `notices.*` | 不影响,没有设置它 |
| 1.7.0 | 删除 telemetry 与 `PI_TELEMETRY` | 不影响,全仓库无引用 |
| 1.8.0 | `getShellConfig()` 的 Windows 传参 | 不影响 |
| 1.8.0 | `SessionManager.open` 的默认目录 | 不影响,只用 `inMemory` |
| 1.8.0 | `openrouter-images` 改名 | 不影响,只注册 chat |
| 1.10.0 | codemode `reachesTools` 返回空 | 不影响,codemode 未启用 |

不在 Breaking 里、但对本项目可见的变化:

- **系统提示多一段 `<model>`**(1.9.1,`ca/core/system-prompt.js` 的 `renderModel`):`You are powered by the model <名字> (id: …, provider: <服务名>).` 自定义系统提示也会带上,服务名因此进提示。
- **find 的路径模式改为相对搜索目录**(1.6.0):`src/*.ts` 不再匹配 `pkg/src/a.ts`,工具说明同步写明。
- **图片缩放先取更小的编码**(1.5.0):PNG 缩放后可能得到 JPEG。`session-images.ts` 取结果的 `mimeType`,产品代码不用改,见第 6 节的测试。
- **消息线程**(1.5.1、1.6.0):地址含 `api.anthropic.com` 时默认开(`ai/api/anthropic-messages.js:163`),只发增量消息、由服务端续接。自定义网关地址不触发。未对官方接口实测。
- **缓存保温默认从 `streaming` 改成 `idle`**(1.5.1):本项目不会触发。TTL 取自 `model.promptCache`(`ai/cache-warming.js:26-36`),注册运行模型时不带这一格;费率为零时也判为不划算(`:52-74`)。
- 可重试的报错种类继续增加,十次重试的设置不变。

## 3. 会话条目、compat 与请求正文

**会话条目**:`CURRENT_SESSION_VERSION` 仍是 3。`usage` 这种条目 1.4.0 已有(缓存保温用),新版 pi-subagents 用它记子会话用量。探针实跑:

- 1.4.0 产出 → 1.11.0 重建并续谈:历史完整,只多一条 system 消息(提示多了 `<model>` 段)。
- 1.11.0 产出(含 `usage` 条目)→ 1.11.0 重建:正常。
- 1.11.0 产出 → 1.4.0 重建:正常,统计数一致。回滚因此不受阻。

**思考档位取值**不变:off / minimal / low / medium / high / xhigh / max。类型上各键变成 `string | null | undefined`,引出第 6 节的三处类型错误。

**compat**:目录里新增 `supportsReasoningReplay`、`thinkingTokenBudgetField`、`requiresNonNullAssistantContent`、`thinkingConfig`、`requiresToolCallId`,消失 `supportsDeveloperRole`(schema 里仍接受)。面板手动覆盖用的 schema 只增不减,已存覆盖仍合法。

**`gatewayCompat` 要多剥 `allowedFallbackModels`**。实测自定义服务上的 `claude-fable-5-2`,请求正文多出 `fallbacks: [{"model":"claude-opus-5"}]`,头多出 `anthropic-beta: server-side-fallback-2026-07-01`。临时剥掉这一键后两者都消失。

其余键:

- `supportsMidConvoToolChanges` 不用剥:它要与 `supportsMidConvoSystemMessages` 同时成立才生效(`buildParams` 的 `nativeToolChanges`),后者已剥。实测未发 `inline-tools` 头。
- `promptCache`、`inputLimits` 是模型行字段,不在 compat 里;快照与注册都是逐项取字段,不会带进来。

**请求正文对比**。走项目自己的 `synthesizeRuntimeModel` → `prepareAgentRuntime` → `openAgentSession`,自定义服务,high 档,三次请求(含一次工具调用):

| 场景 | 差异 |
|---|---|
| 三种协议共有 | 系统提示多 `<model>` 段;grep / find 的参数说明变了;User-Agent 版本 |
| anthropic-messages,`claude-opus-5-5` | 没有别的差异,没有 beta 头 |
| anthropic-messages,`claude-opus-5-6`、`claude-sonnet-5-6` | 目录开始认得:adaptive 思考、128k 输出。旧版按运行基线跑 |
| anthropic-messages,`claude-fable-5-2` | 同上,另有上面的 fallback 问题 |
| openai-responses,`gpt-6-sol` | 头 `session_id` 改名 `session-id`;重放的 `function_call` 多 `"status":"completed"` |
| openai-responses,`gpt-6.2-sol` | 同上,另外目录开始认得:272k / 128k、reasoning |
| openai-completions | 系统提示的角色从 `developer` 改成 `system` |

网关是否按 `session_id` 头做粘性路由没有验证;正文里的 `prompt_cache_key` 仍在。

## 4. 模型目录

chat / image / classifier 合计 1713 → 1964 行,删 377,增 628。

| 型号 | 1.4.0 | 1.11.0 |
|---|---|---|
| `anthropic:claude-opus-5-5`、`claude-sonnet-5-5` | 有 | 逐字段相同(单价除外,未比) |
| `anthropic:claude-opus-5-6`、`claude-sonnet-5-6`、`claude-fable-5-2` | 无 | 1M / 128k,`off` 不可用 |
| `openai:gpt-6-sol`、`gpt-6.1-sol` | 有 | 相同,272k / 128k |
| `openai:gpt-6.2-sol` | 无 | 272k / 128k,`off` 与 `minimal` 不可用 |
| `deepseek-v4.1-flash`(opencode) | 1M / 384k | 相同,调用地址变 |

- **`deepseek-v4.1-flash` 的合成档位会多出 `off`**。Qwen Token Plan 四行不再把 `off` 标成 `null`,多数票翻转;opencode 两行仍标 `null`。自定义服务在下一次显式刷新目录后可选「关闭思考」。没有验证关闭时网关的反应。
- **调用目标变了 139 行**:`opencode`、`opencode-go`、Qwen Token Plan 三家换地址,OpenRouter 4 行换成 Anthropic 协议,另 10 行是图片 API 改名。按 ADR 0027,已存服务不改绑,刷新后标「调用目标未经验证」。
- **被删的官方型号**:OpenAI 17 个(`gpt-5`、`gpt-5-mini`、`gpt-5-nano`、`gpt-5-pro`、`o1`、`o3`、`o4-mini` 等),Anthropic 的 `claude-sonnet-4-5` 与带日期那一个。上面在用与可能用的型号都没被删。没有查部署实例的库。

## 5. pi-subagents 0.83–0.91

### 5.1 工具面

0.91 把一个大工具拆开(`sub/extension/core-tools.js`):

| 工具 | 作用 |
|---|---|
| `subagent` | 起子代理:单个 `agent`+`task`,或并行 `tasks` |
| `subagent_agents` | 列出或描述 agent |
| `subagent_status` | 看运行与子代理的提问 |
| `subagent_steer` | 给在跑的加指示 |
| `subagent_resume` | 续跑结束或暂停的 |
| `subagent_stop` | 停止或暂停 |
| `subagent_wait` | 等后台运行结束 |
| `subagent_reply` | 回答子代理的提问 |
| `subagent_workflow` | 跑 JS 工作流 |
| `contact_supervisor` | 子代理找父会话;在顶层会话里调用必报错 |

另有 12 个少用工具(定时、mission、worktree、改 agent 定义等)标为 deferred,靠 `tool_search` 加载;还有内部用的 `subagent_launch`。

**只放行 `subagent`**。挡住其余的是会话的 `tools` 允许清单(`ca/core/agent-session.js` 的 `_isAllowedTool`,注册、激活与待加载三处都过它),现有代码已经如此。实测 Reviewer 的工具面是 `read grep find ls git report_finding subagent`;模型硬调 `subagent_status`、`tool_search`、`subagent_schedule`、`contact_supervisor`、`subagent_launch`,五个都回 `Tool … not found`。子会话工具面恰是 `read grep find ls`,没有 `subagent_wait`。

### 5.2 参数形状

- 顶层只收 `agent task tasks cwd model context worktree output label timeoutMs async options`,且 `additionalProperties: false`。
- `agentScope`、`toolTimeoutMs` 移进 `options`;`maxRuntimeMs` 删除;**`intercomBridge` 不再是调用参数**,只剩 `config.json` 一处。
- Pi 在 `tool_call` 钩子**之前**按 schema 校验。schema 外的顶层键(`intercomBridge`、顶层 `agentScope`)因此先被 Pi 拒绝,到不了我们的剥键逻辑,模型要重试一次。安全性不降;`action`、`workflow` 由上游自己拒绝并给出改法。
- schema 内而清单外的键仍由我们剥掉。实测模型同时带 `context: "fork"`、`model`、`worktree`、`output`、`label`、`options: { agentScope: "project", share: true, machine: "local" }`,派出去的仍是默认模型、全新上下文、前台、四件套。
- 钉法改成 `{ agent, task, timeoutMs, async: false, cwd: <根>, options: { agentScope: "user" } }`,`options` 整个由我们写,不合并模型给的。

### 5.3 逐条契约

| 契约 | 0.91 的情况 |
|---|---|
| 前台 | 工具默认后台。`config.json` 的 `asyncByDefault: false` 仍有效(`sub/extension/config.js:309`),`async: false` 仍是顶层参数。保留两道 |
| 父子通话 | `config.json` 的 `intercomBridge.mode: "off"` 仍有效 |
| 能力天花板 | 接口与导出不变。0.83.1 起只按 `getSessionId()` 查,按会话文件路径登记的不再生效。内存会话没有文件路径,现在的写法碰巧仍对,应改成只用 id |
| agent 定义 | 现用的 frontmatter 全部仍认;只删了 `advertise`,本项目没用 |
| 会话派出上限 | `PI_SUBAGENT_MAX_SPAWNS_PER_SESSION` 仍优先于配置 `maxSubagentSpawnsPerSession`(`sub/shared/types.js:213`),拒绝文案不变 |
| 同一回合并发 | 第二次仍被拒:`Issue exactly ONE subagent call per turn` |
| 报告全文 | 仍在 2000 字处截断(`sub/runs/shared/single-output.js:190`),`details.results[0].finalOutput` 仍是全文 |
| transcript | `details.results[].transcriptPath` 与记录形状不变,`reviewer-trace-events` 20 条全过 |
| 临时目录 | `PI_SUBAGENTS_TEMP_ROOT` 仍有效,历史仍落私有 agentDir 并随之删除 |
| 仓库内容不生效 | `agentScope: "user"` 放进 `options` 后,仓库自带 agent 仍以 unknown agent 被拒 |

**全文替换必须改**。单派成功后,结果多出第二个文本块:`Run <id> is done. To continue it: subagent_resume({…})`。`fullSubagentOutput` 只认恰好一个文本块,于是不再替换,模型拿到截断正文。探针改成「有一份 `finalOutput` 就整体换成它」后,全文回来,那句指向不存在工具的提示也一起去掉。

**用量不重复计**。0.91 用 Pi 的 `appendUsage` 按子会话记 `usage` 条目,工具返回上只留说不出模型的余数(`sub/shared/utils.js` 的 `attributeChildUsage`)。Reviewer 用量用例实测仍是 84 与明细一致。Agent 会话的 `agentSessionEntryUsage` 读条目顶层 `usage`,新条目自然计入;面板对话流跳过它不认识的条目类型。

### 5.4 token

| 项(JSON 字符数) | 旧 | 新 |
|---|---|---|
| `subagent` 工具声明 | 3,400 | 1,630 |
| 系统提示 | 5,555 | 5,199 |
| 首个请求正文合计 | 14,322 | 12,315 |

每个请求约少 2,000 字符。上游 CHANGELOG 说的 2,300 token 指九个工具全声明,与本项目无关。

上游声明里提到 scout、worker、reviewer 与 `subagent_agents`,这些在本项目都不存在。系统提示里「不要用 `action: "list"`」那句已对不上新形状,应改成:只有 `evidence` / `explore` 一个 agent,不要传 `tasks`。

### 5.5 可选加固

`config.json` 可加 `scheduledRuns.enabled: false`、`enableSlashCommands: false` 与 `disabledFeatures` 全部 16 项,让多数少用工具根本不注册。探针带上它们跑通一次取证,工具面不变。非法的功能名会让配置加载失败,下次升级会当场暴露。

## 6. 类型检查与测试

直接装上新版,`pnpm typecheck` 报 3 处,同一原因:Pi 的思考映射类型允许显式 `undefined`,与 `exactOptionalPropertyTypes` 冲突。位置:`src/reviewer/model-service-runtime.ts:396`、`src/webhook/server.ts:4329`、`test/model-service-review-run.test.ts:405`。

指定的六个文件:

| 文件 | 直接装上 |
|---|---|
| `reviewer-evidence` | 18 / 18 |
| `reviewer-evidence-session` | 4 / 16 |
| `agent-session-subprocess` | 13 / 13 |
| `model-service-runtime` | 27 / 28 |
| `model-service-catalog` | 2 / 2 |
| `reviewer-verdict-nudge` | 6 / 6 |

取证那 12 条都是 `intercomBridge` 被拒。临时改掉钉法与全文替换后跑全量后端测试:1,338 条,1,320 过、10 跳过、8 失败,约 289 秒:

| 失败 | 归类 |
|---|---|
| `reviewer-evidence` 2 条 | 断言写着旧的钉法形状,随实现改 |
| `reviewer-evidence-session` 2 条(显式开桥;project 范围换 cwd) | 用例传了 schema 外的键,被 Pi 先拒。改成断言被拒,另补一条放在 `options` 里的 |
| `agent-session-purposes` 1 条 | 上游删掉了自带的 `pi-subagents` skill,清单少一项 |
| `model-service-runtime` 1 条 | `deepseek-v4.1-flash` 多出 `off`,见第 4 节 |
| `panel-agent-session-images` 1 条 | 缩放结果成了 JPEG,用例按 PNG 头解析尺寸 |
| `panel-stats` 1 条 | 库体量两次读数不同;单跑三次全过,判断为并发下的抖动,与升级无关 |

## 7. 没有验证

- 真实模型、真实网关、官方 Anthropic 的消息线程、`session-id` 改名对网关的影响。
- Agent 会话里真派一次 `explore` 子代理:没有现成测试覆盖,只验了与它共用的取证链路和 `usage` 条目的重建。
- 部署实例上有没有用到被删型号或换了地址的内置服务。
- 正式镜像构建。前端测试没有跑。

## 8. 实施结果

第 5、6 节列的改动全部做了,一回合仍只派一个子代理,`tasks` 不放行。与前文不同或前文没有的几处:

- **类型错误**只在 `model-runtime.ts` 收口:`RuntimeThinkingLevelMap` 去掉键上的显式 `undefined`,`catalog.ts` 读目录处转一次类型,`webhook/server.ts` 不用改。
- **扩展路径给入口文件**,不给包根目录。给目录时 Pi 连包里自带的 `council-mode` skill 与提示模板一起收进会话,而那份 skill 的正文在 `read` 放行范围之外。
- **`cacheWarming: "off"`** 写在两处:父会话的内存设置,与子会话读的 `settings.json`。
- **图片**:落盘扩展名、库里的 mimeType、取图的 content type 与发给模型的 media type 都取缩放结果,与真实字节一致,产品代码没改。
- **`<model>` 段**只有模型名、型号 id 与服务名,没有地址与凭据。
- **安全更新**:锁文件里把 `protobufjs` 升到 7.6.6、`ws` 升到 8.23 以上。`semver` 停在 7.8.5(中危,`<7.8.6`):Pi 1.11.0 把它钉成精确版本,只能用 override 或等上游。
- **请求正文**:三种协议重抓一遍,差异只剩第 3 节列的那些;`claude-fable-5-2` 不再发 `fallbacks` 与对应的 beta 头。
- **回归**:取证与会话子代理都有真 SDK 用例。把 `agentScope`、`async`、全文替换、fallback 剥离、会话允许清单逐个改坏,对应用例都会失败。会话那条对 `agentScope` 不敏感:`cwd` 钉在会话根,仓库的 `.pi` 本来就不在发现范围里,这一格由取证用例守。
