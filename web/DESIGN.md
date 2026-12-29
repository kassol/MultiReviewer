---
name: MultiReviewer
description: "以 Radix Themes 落地毛玻璃控制台方向的 MultiReviewer 审查运维面板。"
colors:
  bg: "#f5f6f8"
  surface: "#ffffff"
  surface-sunken: "rgba(118, 118, 128, 0.05)"
  fill: "rgba(118, 118, 128, 0.12)"
  text: "#1d1d1f"
  text-secondary: "#66666b"
  text-muted: "#66666b"
  text-disabled: "#a1a1a6"
  text-faint: "#c7c7cc"
  border-card: "rgba(0, 0, 0, 0.055)"
  border-line: "rgba(0, 0, 0, 0.05)"
  border-chrome: "rgba(0, 0, 0, 0.07)"
  border-overlay: "rgba(0, 0, 0, 0.06)"
  border-input: "rgba(0, 0, 0, 0.1)"
  accent: "#0071e3"
  accent-hover: "#0077ed"
  accent-text: "#0062c4"
  accent-gradient-from: "#6e9bf0"
  accent-tint: "rgba(0, 113, 227, 0.07)"
  accent-tint-strong: "rgba(0, 113, 227, 0.09)"
  accent-track: "rgba(0, 113, 227, 0.14)"
  accent-focus: "rgba(0, 113, 227, 0.12)"
  accent-shadow: "rgba(0, 113, 227, 0.35)"
  success-icon: "#1a7f37"
  success: "#177031"
  success-tint: "rgba(26, 127, 55, 0.1)"
  warning-icon: "#bf8700"
  warning: "#8f6000"
  warning-tint: "rgba(191, 135, 0, 0.1)"
  danger: "#cf222e"
  danger-text: "#b91d28"
  danger-tint: "rgba(207, 34, 46, 0.09)"
  neutral-dot: "#d2d2d7"
  chrome-bg: "rgba(255, 255, 255, 0.72)"
  tabbar-bg: "rgba(255, 255, 255, 0.78)"
  drawer-bg: "rgba(255, 255, 255, 0.94)"
  palette-bg: "rgba(255, 255, 255, 0.9)"
  scrim: "rgba(0, 0, 0, 0.24)"
typography:
  xs:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"Segoe UI\", \"PingFang SC\", \"Microsoft YaHei\", system-ui, sans-serif"
    fontSize: "12px"
    lineHeight: 1.45
  sm:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"Segoe UI\", \"PingFang SC\", \"Microsoft YaHei\", system-ui, sans-serif"
    fontSize: "12.5px"
    lineHeight: 1.45
  base:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"Segoe UI\", \"PingFang SC\", \"Microsoft YaHei\", system-ui, sans-serif"
    fontSize: "13px"
    lineHeight: 1.5
  md:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"Segoe UI\", \"PingFang SC\", \"Microsoft YaHei\", system-ui, sans-serif"
    fontSize: "14px"
    lineHeight: 1.5
  lg:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"Segoe UI\", \"PingFang SC\", \"Microsoft YaHei\", system-ui, sans-serif"
    fontSize: "15px"
    lineHeight: 1.5
  xl:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"Segoe UI\", \"PingFang SC\", \"Microsoft YaHei\", system-ui, sans-serif"
    fontSize: "16px"
    lineHeight: 1.45
  2xl:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"Segoe UI\", \"PingFang SC\", \"Microsoft YaHei\", system-ui, sans-serif"
    fontSize: "17px"
    lineHeight: 1.4
    fontWeight: 650
    letterSpacing: "-0.015em"
  3xl:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"Segoe UI\", \"PingFang SC\", \"Microsoft YaHei\", system-ui, sans-serif"
    fontSize: "19px"
    lineHeight: 1.35
  4xl:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"Segoe UI\", \"PingFang SC\", \"Microsoft YaHei\", system-ui, sans-serif"
    fontSize: "22px"
    lineHeight: 1.25
    letterSpacing: "-0.02em"
  5xl:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"SF Pro Display\", \"Segoe UI\", \"PingFang SC\", \"Microsoft YaHei\", system-ui, sans-serif"
    fontSize: "26px"
    lineHeight: 1.2
    fontWeight: 700
    letterSpacing: "-0.022em"
  6xl:
    fontFamily: "ui-monospace, SFMono-Regular, \"SF Mono\", Menlo, Consolas, monospace"
    fontSize: "30px"
    lineHeight: 1.15
    fontWeight: 700
    letterSpacing: "-0.03em"
rounded:
  chip: "5px"
  mark: "8px"
  control: "9px"
  card: "12px"
  card-mobile: "14px"
  panel: "16px"
  overlay: "18px"
  full: "9999px"
spacing:
  "1": "4px"
  "1.5": "6px"
  "2": "8px"
  "2.5": "10px"
  "3": "12px"
  "3.5": "14px"
  "4": "16px"
  "5": "20px"
  "6": "24px"
  "7": "28px"
  page-x: "18px"
  page-top: "24px"
  page-bottom: "80px"
components:
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "#ffffff"
    typography: "{typography.md}"
    rounded: "{rounded.mark}"
    padding: "0 12px"
    height: "32px"
  button-primary-hover:
    backgroundColor: "{colors.accent-hover}"
  button-secondary:
    backgroundColor: "{colors.fill}"
    textColor: "{colors.text}"
    typography: "{typography.md}"
    rounded: "{rounded.mark}"
    padding: "0 12px"
    height: "32px"
  card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    rounded: "{rounded.card}"
  card-mobile:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.card-mobile}"
  card-header:
    typography: "{typography.2xl}"
    padding: "14px 16px 11px"
  input:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    typography: "{typography.md}"
    rounded: "{rounded.mark}"
    padding: "0 11px"
    height: "32px"
  master-list-item:
    backgroundColor: "transparent"
    textColor: "{colors.text}"
  master-list-item-hover:
    backgroundColor: "{colors.surface-sunken}"
  master-list-item-selected:
    backgroundColor: "{colors.accent-tint}"
    textColor: "{colors.text}"
  status-badge-neutral:
    backgroundColor: "{colors.fill}"
    textColor: "{colors.text-secondary}"
    typography: "{typography.sm}"
    rounded: "{rounded.full}"
    padding: "2px 6px"
  status-badge-running:
    backgroundColor: "{colors.accent-tint}"
    textColor: "{colors.accent}"
    typography: "{typography.sm}"
    rounded: "{rounded.full}"
    padding: "2px 6px"
  status-badge-success:
    backgroundColor: "{colors.success-tint}"
    textColor: "{colors.success}"
    typography: "{typography.sm}"
    rounded: "{rounded.full}"
    padding: "2px 6px"
  status-badge-warning:
    backgroundColor: "{colors.warning-tint}"
    textColor: "{colors.warning}"
    typography: "{typography.sm}"
    rounded: "{rounded.full}"
    padding: "2px 6px"
  status-badge-error:
    backgroundColor: "{colors.danger-tint}"
    textColor: "{colors.danger-text}"
    typography: "{typography.sm}"
    rounded: "{rounded.full}"
    padding: "2px 6px"
  nav-item:
    textColor: "{colors.text-secondary}"
    typography: "{typography.lg}"
    padding: "7px 12px 12px"
  nav-item-current:
    textColor: "{colors.text}"
    typography: "{typography.lg}"
    padding: "7px 12px 9px"
---

# MultiReviewer 管理面板设计系统

> “毛玻璃控制台”（v8）已经落地为当前实现基准。Theme 固定为亮色 blue、solid panel、medium radius 与 100% scaling；颜色、字号、圆角、阴影的唯一事实来源是 `src/styles.css` 里的 `--v8-*` 令牌。第 15 节用于部署交付验收。

## 方向契约

**THESIS** 面板是一台常驻的审查控制台：顶部一直告诉你身在哪一页、哪里有异常，下面一直是当前这件事的完整信息。信息架构与工程语义取 GitHub，材质与 finish 取 Apple。

**OWN-WORLD** 灰底浮白卡：页面底 `--v8-bg` #f5f6f8，卡面 `--v8-surface` 纯白，卡靠 1px 发丝边 `--v8-border-card` rgba(0,0,0,0.055) 加漫射阴影 `--v8-shadow-card` `0 1px 6px rgba(0,0,0,0.04)` 浮起来。顶栏、移动端 Tab 栏、命令面板与运行详情面板是半透明白 + `backdrop-filter` 毛玻璃，层级越高模糊半径越大、底色越不透明。Apple 蓝 `--v8-accent` #0071e3 是唯一主色，动作、选中、链接、图表共用它。绿 `--v8-success` #177031、琥珀 `--v8-warning-icon` #bf8700、红 `--v8-danger` #cf222e 只承载状态，一律以 soft tint 胶囊或 octicon 式图标出现，不用高饱和大色块。

**STORY** 打开面板先落在评审记录：左栏是这个账号可见的仓库，右栏是所选仓库的审查阶段列表。点一行进阶段页，读这个阶段还剩什么没处置，再下钻到某条 Finding 的 diff 或某一轮的审查轨迹。管一个仓库不离开这一页：注册在左栏顶部，配置与移除在每行的行操作里，发起范围审查与重跑 PR 在右栏头部。配置类工作（模型服务、审查策略、访问控制）在各自的页面上。⌘K 在任何页面任何焦点位置都能唤起，直接跳到目标页。

**FIRST VIEWPORT** 桌面端顶部是双层毛玻璃顶栏：上层品牌方块、面包屑、300px 宽 ⌘K 搜索入口与头像菜单；下层 underline 导航，当前项字重 650 加 3px 蓝色圆头指示条。顶栏之下整屏都是内容：首页是 264px 仓库侧栏加长列表卡，其余列表页是工具行加长列表卡，主从页是 264px 侧栏加详情。390px 下导航层收起，改成底部毛玻璃 Tab 栏；顶栏只留一行（品牌 + 搜索图标 + 头像），页面主体不变。

**FORM** 毛玻璃控制台，v8。设计稿是 12 块画板（桌面 1440×900 十一块、移动 390×844 一块），覆盖总览、运行与详情、⌘K、移动端总览、仓库、处置率、模型服务、添加模型服务向导、审查策略、访问控制、登录、修改密码。画板之间有 20 处自相矛盾，逐条定裁记在第 2.4 节。这里的“控制台”表示运行观察与配置管理；MultiReviewer 继续只发布 review 评论，不调用 check/status，也不阻断 PR 合并。

**FINISH** 未经评审、未写进文档的改动不算完成。本方向以三件事收尾：令牌落进 `src/styles.css`、本文件与 `web/AGENTS.md` 描述一致、在部署实例用 ego-browser 完成三个宽度的端到端验收。

## 1. 产品定位

MultiReviewer 管理面板服务两类用户：

- 运维人员：部署、配置模型服务、管理凭据、核对 Hook、处理故障。
- 研发负责人：查看 Review Run、Finding、处置率与审查策略。

界面应像可靠的内部控制台：信息密度高、结构稳定、状态清楚、操作可预期。视觉参考 GitHub 的信息架构与 Apple 的材质，避免营销页式装饰。

面板默认进入评审记录,它就是首页,登录即可进。首屏左栏是这个账号可见的仓库,右栏是所选仓库的审查阶段列表;看得到多少由仓库分配决定。

## 2. 技术分层

### 2.1 组件职责

- `@radix-ui/themes`：唯一通用视觉系统，负责全局 Theme、常规组件与默认交互状态。它的令牌在 `src/styles.css` 里被拉到 v8 的值上，所以组件不用逐个改样式就跟着走。
- Radix Primitives：只补齐 Themes 未覆盖的行为组件和无障碍语义。
- `@radix-ui/react-icons`：唯一业务图标库。
- 产品组件：表达 MultiReviewer 的领域结构与 v8 专有表面，例如 MasterListItem、StatusBadge、CommandPalette、PageHeader、PageBody、ModelComposer、SetupChecklist、DateRangePicker、EditableModelCombobox 与 EmptyState。
- Tailwind CSS：页面布局、容器约束、复杂响应式网格，以及 Themes 组件覆盖不到的产品专有表面（顶栏、移动端 Tab 栏、命令面板壳、运行详情面板壳、主从选中态）。这些表面只读 `@theme inline` 里映射过来的 v8 令牌，不写字面色值。

产品页面只组合组件。颜色、字号、间距、圆角、阴影与交互状态集中在令牌、Theme 和共享产品组件中定义。

### 2.2 Theme 根配置

```tsx
<Theme appearance="light" accentColor="blue" grayColor="gray"
  panelBackground="solid" radius="medium" scaling="100%">
  <App />
</Theme>
```

四个 prop 的取值由 `src/components/panel-theme.tsx` 固定，不开放给调用方：

| prop | 取值 | 为什么是这个值 |
| --- | --- | --- |
| `accentColor` | `blue` | 让 Radix 走 accent 那一族变量，具体色值再由 `styles.css` 覆写成 `--v8-accent` #0071e3。选 blue 是因为它的中性搭配灰最接近这套设计。 |
| `radius` | `medium` | 只为拿到 `--radius-thumb: 9999px`（开关与滑块是圆的）。六档圆角终值直接覆写，不靠 radius-factor 缩放——v8 的档位不是等比的（9 → 12 → 14 → 16 → 18）。 |
| `scaling` | `100%` | 避免二次缩放。字号已经按 15px 正文逐档定死，再乘一次会让所有档位落到非整数上。 |
| `panelBackground` | `solid` | 卡片是纯白实底。毛玻璃只属于顶栏、Tab 栏、抽屉与命令面板，那四处各自在组件里写材质。 |

当前只提供浅色模式（issue #46）。不加主题上下文、本地存储、防闪脚本或暗色变体；要加暗色那天，在 `styles.css` 里补一段媒体块重定义 `--v8-*` 即可，现在不预留任何东西。

### 2.3 毛玻璃控制台的结构规则

- 顶栏取代左侧栏。左侧栏在 1440px 下要吃掉 200px 宽，而这套设计的主从页自己就有 264px 侧栏，两层侧栏并排会把详情区压到不可用。顶栏只占高度，横向宽度全部留给内容。
- 顶栏分两层：上层是身份与全局动作（品牌、面包屑、⌘K、头像），下层是 underline 导航。分开是因为导航项随权限增减，把它和品牌挤在一行会让窄屏下的品牌位置跟着跳。
- 状态、主信息、证据和动作沿稳定列轨排列。长列表用连续行列，行首是 16px 状态图标，行尾是状态徽章与 chevron。
- 失败、需注意和正常使用同一行结构。状态色、文字和图标共同表达结果，布局不因状态变化而跳动。
- 主从列表当前项在模型服务、仓库和 `ModelComposer` 中复用同一个 MasterListItem，选中态是蓝 tint 底加 3px 蓝左条，文字不反白。
- 页头只保留当前任务、必要范围和一个主要动作，随内容滚动、不粘顶：顶栏已经常驻显示当前页名，再粘一条页头就是两层重复页名压掉垂直空间。长列表页把主动作再放一份在工具行里。
- 控制台语法服务于运行观察与配置管理，不引入工业警示条、拟物仪表或阻断合并的暗示。

### 2.4 设计稿定裁与工程化调整

设计稿的 12 块画板之间有 20 处自相矛盾，逐条定裁如下。这些是落地基准，改代码前先读这张表，不要回到画板去找“原始值”。

| 矛盾 | 定裁 | 理由 |
| --- | --- | --- |
| 搜索框图标 6 页缺 1 页有 | 一律带图标 | 无图标的搜索框在毛玻璃底上认不出是可点的 |
| 通知铃铛只有总览页有 | 不做 | 没有通知后端，做出来是死按钮 |
| 内容区 1240 / 1080 两派 | 都不用:`PageBody` 一条全宽流式内容轨(2026-09-20 改) | 两档上限在宽屏上两侧各空出约 400px;要读的长文自己限行宽 |
| 内容区上边距 26/24、区块 gap 18/16 | 统一 24 + 16 | 多数派 |
| 遮罩 0.20 / 0.24 | `--v8-scrim` rgba(0,0,0,0.24) | 同一语义 |
| 选中行 3px 左条的位移补偿只做了 3/4 页 | 左条改 `before` 伪元素，一律不占盒模型 | 补偿漏一处就错位；伪元素让调用方无从漏 |
| 分段控件两套尺寸 | 统一评审记录页那一版 | 同一控件不留两种规格 |
| 输入描边 0.10 / 0.12 | `--v8-border-input` rgba(0,0,0,0.1) | 登录页与业务页没有区分的理由 |
| 未选控件描边 #c7c7cc / #d2d2d7 | `--v8-text-faint` #c7c7cc | 同为“未选中控件描边” |
| 空值「—」三种灰 | `--v8-text-disabled` #a1a1a6 | 三处语义相同 |
| 次级面 0.03 / 0.04 / 0.05 | `--v8-surface-sunken` rgba(118,118,128,0.05) | 三档语义完全重叠 |
| 行分隔 0.04 / 0.05 | `--v8-border-line` rgba(0,0,0,0.05) | 同上 |
| 顶栏占位图 92px vs 实算 86px | 以真实组件为准 | 占位图是背景轮廓，不是规格 |
| 卡片圆角 12 / 14 / 16 | 保留三档：`--v8-radius-card` / `--v8-radius-card-mobile` / `--v8-radius-panel` | 桌面卡、移动卡、登录卡是三种容器尺寸 |
| Display 字体栈缺回退 | 补 `Microsoft YaHei` 与 `system-ui` | 否则 Windows 简体环境下标题掉到与正文不同的字体 |
| 运行行的模型 chip 组时有时无 | 按真实数据有无渲染 | 画板是静态样例 |
| 面包屑层级不一 | 按真实路由层级 | 同上 |
| `a:hover` 规则在画板里无处生效 | 实现里链接就是 `<a>`，规则生效 | 画板用 `span` 是画板的事 |
| 移动 5 项 vs 桌面 7 项无映射 | 前 4 个有权限项 + 「我的」收纳其余 | 导航项随权限增减，固定五项会让低权限用户看到空位、高权限用户丢入口 |
| 警告图标 #bf8700、文字 #8f6000 | 保留双色对 | 亮琥珀当文字在 tint 底上过不了 AA |

设计稿没画、但落地必须决定的：

- **移动端保留单行顶栏**（品牌 + 搜索 + 头像）。设计稿把这些放进每页的大标题行，那样每个页面都要重复实现一次头像与搜索。
- **页头不再 sticky**。理由见 2.3。
- **顶栏导航不用 Radix `TabNav`**。`TabNav` 的激活指示条是 2px 方头且铺满整个 trigger，这里要 3px 圆头、左右各内缩 12px；覆写它得深度改 Radix 内部 DOM，比自绘一个 `span` 代价大，也违反“不深度覆盖 Radix 内部 DOM”。模型服务详情页内部的分层导航仍然直接用 `TabNav`。
- **导航上没有计数徽章**。它此前只做仓库数，而仓库项随首页收口离开了导航；评审记录按 `offset` 翻页，没有总数端点，不拿第一页条数冒充总数。导航右侧只剩模型服务那一个告警点，取 `/setup-status` 的 `hasRunnableModelService`。
- **品牌图形保留现有 `Mark`**（三条错位短线，与 favicon 同图形），只套用设计稿的容器材质：26px 方块、`--v8-radius-mark` 8px、`--v8-mark-gradient` 深灰渐变、`--v8-shadow-mark`。设计稿画的勾是另一个图形，改它会让 favicon 对不上。
- **`ui/command.tsx` 与 `ui/calendar.tsx` 不改**：它们已经全部走 Radix 变量，令牌层一换就跟着走。

## 3. 设计原则

1. 健康状态优先：异常、阻塞与下一步操作应在同一视区内被识别。
2. 一种语义一种样式：当前页面、当前 Tab、主从当前项、编辑中的选择各用固定表达，见第 8 节。
3. 主色一支笔：动作、选中、链接、图表统一 `--v8-accent`；红、绿、琥珀只承载错误、成功、警告。
4. 层级来自材质与排版：卡片靠发丝边加漫射阴影浮起，浮层靠模糊半径分深度，不靠加深阴影或堆叠边框。
5. 默认状态完整：每个交互组件同时定义 hover、focus、active、selected、disabled、loading 与 invalid。
6. 内容决定宽度：长标识可截断并查看全文，页面不得产生水平滚动。
7. 操作就近：主要动作靠近作用对象，破坏性动作需要二次确认。
8. 响应式保留任务：窄屏调整布局，不删除关键状态或操作。

## 4. 颜色系统

所有色值只在 `src/styles.css` 的 `--v8-*` 原始令牌里出现一次。`.radix-themes` 块把 Radix 真正被组件消费的档位拉到这些值上，`@theme inline` 再把同一批令牌接进 Tailwind。产品代码引用令牌名或 Tailwind 类，不写字面色值，也不引用 Radix 色阶编号。

### 4.1 表面、文字与边框

| 令牌 | 值 | Tailwind | 用途 |
| --- | --- | --- | --- |
| `--v8-bg` | #f5f6f8 | `bg-background` | 页面底。比卡面暗一档，是“卡片浮在灰底上”的基础 |
| `--v8-surface` | #ffffff | `bg-surface` | 卡片、模态、输入框底 |
| `--v8-surface-sunken` | rgba(118,118,128,0.05) | `bg-sunken` | 表头、合计行、分区底、行 hover |
| `--v8-fill` | rgba(118,118,128,0.12) | `bg-fill` | iOS systemFill：次要按钮、计数徽章、进度条轨道、键帽、搜索入口底 |
| `--v8-text` | #1d1d1f | `text-text` | 标题、正文、激活导航项 |
| `--v8-text-secondary` | #66666b | `text-text-secondary` | 读得到的说明：未激活导航项、表单 label、面板正文 |
| `--v8-text-muted` | 同 `--v8-text-secondary` | `text-text-muted` | 扫得到的元信息：时间、计数、表头、卡片副标题。弱文字压到各种底上都过 4.5:1 之后与次级文字分不出深浅，两档同值，名字只说用处；层级由字号与字重拉开 |
| `--v8-text-disabled` | #a1a1a6 | `text-text-disabled` | 已停用条目、划线的已处置项、占位符、⌘K 提示、KPI 分母 |
| `--v8-text-faint` | #c7c7cc | `text-text-faint` | chevron、未选控件描边、面包屑分隔符 |
| `--v8-border-card` | rgba(0,0,0,0.055) | `border-card-line` | 卡片描边。比行分隔重一点点，让卡边界在同色系里仍站得住 |
| `--v8-border-line` | rgba(0,0,0,0.05) | `border-line` | 列表行分隔、表格行线、卡内区块线 |
| `--v8-border-chrome` | rgba(0,0,0,0.07) | `border-chrome-line` | 顶栏底边、Tab 栏顶边、命令面板内部横线 |
| `--v8-border-overlay` | rgba(0,0,0,0.06) | `border-overlay-line` | 抽屉与模态的头尾线、详情内嵌卡描边 |
| `--v8-border-input` | rgba(0,0,0,0.1) | `border-input` | 输入框与描边型控件。比分隔线重一档，让人看出这里能点进去打字 |
| `--v8-neutral-dot` | #d2d2d7 | `bg-neutral-dot` | 已停用状态点、未处置项的空心圆描边 |

Tailwind preflight 把边框色置成 `currentColor`，`styles.css` 的 base 层统一回落到 `--v8-border-line`。浏览器自画的几处也接管：选区底是 accent 18% 的 `color-mix`（只染底不改字色，改字色会让选中的红字警告读不出来），滚动条是 `--v8-text` 18% 的细轨，输入光标是 `--v8-accent`。

### 4.2 Accent

| 令牌 | 值 | 用途 |
| --- | --- | --- |
| `--v8-accent` | #0071e3 | 主按钮底、导航指示条、进度条填充、Checkbox 选中、KPI 环、选中行左条、焦点环 |
| `--v8-accent-hover` | #0077ed | 链接与主按钮 hover（Radix `--accent-10`） |
| `--v8-accent-text` | #0062c4 | 蓝色的字与图标：链接、`text-primary`、commit hash chip、蓝色徽章。原色压在 tint 与灰底上不到 4.5:1 |
| `--v8-accent-tint` | rgba(0,113,227,0.07) | 主从列表选中面、激活导航项的计数徽章 |
| `--v8-accent-tint-strong` | rgba(0,113,227,0.09) | commit hash chip、进行中状态底 |
| `--v8-accent-track` | rgba(0,113,227,0.14) | KPI 环形轨道 |
| `--v8-accent-focus` | rgba(0,113,227,0.12) | 焦点环外圈的填充色 |
| `--v8-accent-shadow` | rgba(0,113,227,0.35) | 主按钮投影的色 |
| `--v8-accent-gradient-from` | #6e9bf0 | 头像渐变起点，与 `--v8-accent` 组成 `--v8-avatar-gradient` |

主色从上一版的近黑换成蓝：近黑主色和深色实底选中态在同一屏里争同一种“最重”的表达，用户分不出哪个是“可点的动作”、哪个是“我当前在这里”。蓝把动作与位置收成一支笔，近黑退回纯文字色。

设计稿里有四档 accent tint（0.05 / 0.07 / 0.09 / 0.10），语义高度重叠，收敛成两档：选中面 0.07、chip 与徽章面 0.09。

### 4.3 状态色

| 状态 | 图标 / 实底 | 文字 | tint 底 | 使用位置 |
| --- | --- | --- | --- | --- |
| 成功 | `--v8-success-icon` #1a7f37 | `--v8-success` #177031 | `--v8-success-tint` rgba(26,127,55,0.1) | 已验证、已完成、正常、可运行 |
| 警告 | `--v8-warning-icon` #bf8700 | `--v8-warning` #8f6000 | `--v8-warning-tint` rgba(191,135,0,0.1) | 信息缺失、需要关注、降级运行 |
| 错误 | 实底 `--v8-danger` #cf222e，图标同文字 | `--v8-danger-text` #b91d28 | `--v8-danger-tint` rgba(207,34,46,0.09) | 失败、不可运行、删除、无效输入 |
| 信息 | `--v8-text-muted` #66666b | 同左 | `--v8-fill` | 中性提示、未知、尚未开始 |

状态图标沿用较亮原色保持辨识度，成功与警告文字分别压到 #177031 与 #8f6000，确保在各自 tint 底上通过 AA；危险的图标与文字同用 `--v8-danger-text`，实底用 `--v8-danger`：原色压在 tint 叠灰底、选中底上不到 4.5:1。

Radix 自带的绿 / 琥珀 / 红比这套设计艳一档，所以 `.radix-themes` 直接覆写组件真正读的那几档（3 / 9 / 10 / 11 与对应 alpha 档），StatusBadge、Callout、`color="red"` 的按钮就都跟着走，不用逐个组件改样式。

StatusBadge 是运行状态的唯一产品级出口，暴露 `neutral`、`running`、`success`、`warning`、`error` 五种语义，固定 `variant="soft"` 与 `radius="full"`。`running` 走主色蓝而不占用三档语义色——「还没有结论」既不是好也不是坏；一轮审查在结束前必须落在这一档，否则它会掉进「已处置数 / 总数」的判断，因为此时一条可处置项都还没有而显示成「无可处置项」，看上去像跑完了，并且**不开 `highContrast`**——三族语义色的目标值就落在各自的 11 档上，highContrast 会把文字推到 12 档，那是 Radix 的默认深色，不是这套设计定的色。选中行现在是浅色 tint，也不再需要 solid 变体去压深色底。来源、身份和类别等中性标签直接使用 Themes Badge，不进 StatusBadge。

状态同时使用文字或图标表达，颜色不单独承担含义。正文与背景的对比度至少达到 WCAG AA 4.5:1。

### 4.4 材质、阴影与渐变

| 令牌 | 值 | 用途 |
| --- | --- | --- |
| `--v8-chrome-bg` / `--v8-chrome-blur` | rgba(255,255,255,0.72) / blur(30px) | 双层顶栏 |
| `--v8-tabbar-bg` | rgba(255,255,255,0.78) | 移动端底部 Tab 栏（同样 blur(30px)） |
| `--v8-drawer-bg` / `--v8-drawer-blur` | rgba(255,255,255,0.94) / blur(40px) | 运行详情面板 |
| `--v8-palette-bg` / `--v8-palette-blur` | rgba(255,255,255,0.9) / blur(50px) | 命令面板 |
| `--v8-scrim` | rgba(0,0,0,0.24) | 全部浮层遮罩 |
| `--v8-shadow-card` | `0 1px 6px rgba(0,0,0,0.04)` | 卡片 |
| `--v8-shadow-control` | `0 1px 4px rgba(0,0,0,0.05)` | 描边型控件、详情内嵌卡 |
| `--v8-shadow-accent` | `0 1px 4px var(--v8-accent-shadow)` | 主按钮。同色系蓝阴影，不用中性灰 |
| `--v8-shadow-accent-strong` | `0 1px 4px rgba(0,113,227,0.4)` | 蓝色实底选中项（命令面板结果项） |
| `--v8-shadow-mark` | `0 1px 3px rgba(0,0,0,0.22)` | 品牌方块 |
| `--v8-shadow-overlay` | `0 24px 80px rgba(0,0,0,0.3)` | 运行详情面板 |
| `--v8-shadow-modal` | `0 30px 90px rgba(0,0,0,0.32)` | 模态 |
| `--v8-shadow-palette` | `0 30px 90px rgba(0,0,0,0.35), inset 0 0 0 0.5px rgba(255,255,255,0.6)` | 命令面板。唯一带 inset 高光边的浮层：它悬在最上层，一道内高光才把它和背后的毛玻璃分开 |
| `--v8-shadow-focus` | `0 0 0 3px var(--v8-accent-focus)` | 输入框焦点外圈 |
| `--v8-mark-gradient` | `linear-gradient(180deg, #3c3c41 0%, #1d1d1f 100%)` | 品牌方块 |
| `--v8-avatar-gradient` | `linear-gradient(180deg, #6e9bf0 0%, #0071e3 100%)` | 用户头像 |

深度只由模糊半径与底色不透明度表达：层级越高，模糊越大、底色越不透明。不靠加深阴影堆层级。

## 5. 排版

### 5.1 字体

三套字体栈，全部在 `styles.css` 里定义一次：

- `--v8-font-text`（Tailwind `font-sans`）：`-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif`。根容器与绝大多数文字用它。
- `--v8-font-display`（`font-display`）：同上但把 `SF Pro Text` 换成 `SF Pro Display`。只用在可见页标题上（`PageHeader` 的 `visibleTitle`，另经 Radix `--heading-font-family` 供 Heading 组件）——SF Pro Display 的字腔在 26px 以上才比 Text 好看，这是唯一区分两套栈的尺寸线。KPI 主数字走 `font-mono`。设计稿的 Display 栈漏了 `Microsoft YaHei` 与 `system-ui`，这里补齐。
- `--v8-font-mono`（`font-mono`）：`ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace`。model id、commit SHA、Key 尾号、快捷键、endpoint 用它。

**等宽字体只包数字，不包中文。** `font-mono` 会把汉字撑成等宽格，「3 轮」因此读成断开的两块；写法是 `<span className="font-mono tabular-nums">{n}</span> 轮`。

数字一律等宽：`.tabular-nums`、`th`、`td` 在 base 层统一开 `font-variant-numeric: tabular-nums`。分数、百分比与计数会随刷新变化，不等宽的话每次跳一下。时间戳与 commit hash 不在此列——前者用比例字更好读，后者本来就走等宽字体。

全局开 `-webkit-font-smoothing: antialiased`：这套设计的字重靠 590 / 650 这类可变刻度分层，不开抗锯齿的话它们在非 Retina 屏上会糊成同一档。

### 5.2 字号

字号十一档。控制台密度靠小字撑，整套压在 12–30px，元信息、徽章、表头、正文、按钮各要一档才不互相顶。

这套阶梯比 2026-08-24 的设计稿整体高一档（issue #371）：设计稿的 13.5px 正文在手机和桌面上都读着吃力。抬的是整条阶梯，各档之间的比例原样保留——逐页加大字号会让每个页面各写各的。

| Tailwind | 值 | line-height | 唯一职责 |
| --- | --- | --- | --- |
| `text-xs` | 12px | 1.45 | commit hash chip、快捷键、模型 chip、优先级徽章 |
| `text-sm` | 12.5px | 1.45 | 计数徽章、表头、日期分组标题、卡片副标题 |
| `text-base` | 13px | 1.5 | 元数据行、状态徽章、KPI 标签、表格单元格 |
| `text-md` | 14px | 1.5 | 按钮、搜索入口、链接、Select |
| `text-lg` | 15px | 1.5 | **正文基准**：根容器与列表行主标题 |
| `text-xl` | 16px | 1.45 | 面包屑当前页、命令面板结果项、登录表单、模态标题（Themes `Dialog.Title size="4"`） |
| `text-2xl` | 17px | 1.4 | 卡片区块标题、会话页的会话标题 |
| `text-3xl` | 19px | 1.35 | 抽屉标题（Finding 侧滑、审查轨迹、图的全屏预览） |
| `text-4xl` | 22px | 1.25 | 登录页品牌标题、命令面板输入行 |
| `text-5xl` | 26px | 1.2 | 桌面页标题，一页一个 |
| `text-6xl` | 30px | 1.15 | KPI 主数字 |

`body` 的基准是 15px / 1.5。Radix 侧对应覆写 `--font-size-1` 到 `--font-size-9`（12.5 / 14 / 15 / 16 / 17 / 19 / 22 / 26 / 30），正文落在 `--font-size-3`、控件落 2、徽章落 1。

**不写 `text-[13px]` 这类一次性值。** 两处例外：移动端底部 Tab 栏的 11px 标签低于阶梯下界（Tab 栏一行要放五格，标签跟着阶梯走会把两字以上的页名挤断行）；行内 `code` 用相对值 `text-[0.9em]`（`Markdown` 与 `Statement` 两处同值），它嵌在别人的行里——正文、标题与元信息行的字号各不相同，钉死一档会让它在标题里显得过小、在小字里显得过大。

### 5.3 字重

SF 的可变刻度里 590 与 650 是这套设计的两个主力，标准的 500 / 700 都偏了：500 压不住一行，700 在 14px 上糊成一团。

| Tailwind | 值 | 用途 |
| --- | --- | --- |
| `font-normal` | 400 | 正文 |
| `font-medium` | 500 | 链接、次级强调、Tab 栏标签 |
| `font-semibold` | 590 | 按钮文字、面包屑当前页、计数徽章、次级标题 |
| `font-bold` | 650 | 区块标题、激活导航项、表头、主从列表选中项 |
| `font-extrabold` | 700 | 页标题、KPI 主数字 |

Radix 侧把 `--font-weight-medium` 覆写成 590、`--font-weight-bold` 覆写成 650，`Text weight="medium"` 与 `weight="bold"` 因此自动落在同一刻度上。

字距只在大字号上收：`--letter-spacing-7/8/9` 为 -0.02em / -0.022em / -0.03em，对应 22 / 26 / 30px。

## 6. 密度、间距与圆角

### 6.1 密度

- Theme 固定 `scaling="100%"`，密度由字号阶梯本身承担。
- 常规输入和按钮使用 `size="2"`；窄屏用响应式 size（`{ initial: "3", sm: "2" }`）。
- 触屏设备（`pointer: coarse`）上 `input` 与 `textarea` 的字号至少 16px。低于 16px 时 iOS Safari 一聚焦就把整页放大，而且不会自己缩回去。这条写在 `styles.css` 的 coarse 块里，一次盖住全部输入框——逐个组件写，漏一个就是一次页面缩放。
- 核心提交动作在窄屏用 `size="4"`。
- 表格和长列表优先紧凑行高，重要状态保持完整文字。

#### 触控

组件的响应式 size 负责视觉密度，输入方式负责命中面积。两件事分开：size 看屏宽，命中面积看 `@media (pointer: coarse)`——触屏笔记本和横屏平板宽于 640px，也照样要 44px。

规则只写在 `styles.css` 的 coarse 块里一处，页面不再新写 `max-sm:min-h-11`：按屏宽补高是旧写法，鼠标桌面把窗口拖窄也会变 44px。存量的按屏宽补高已在 issue #387 与本轮补清完：`max-sm:min-h-11`、`max-sm:[&_button]:min-h-11` 与 `min-h-11 … sm:min-h-0` 三种写法在 `sm` 断点上都不再有；`md:` / `lg:` 断点上的同形写法(`min-h-11 … md:min-h-0`、`min-h-11 … lg:min-h-0`、`min-h-11 … sm:min-h-9`)已在 issue #393 一并清完。覆盖范围：

| 控件 | 类名 | 做法 |
| --- | --- | --- |
| Button、IconButton | `.rt-Button`、`.rt-IconButton` | 两轴都到 44px；两个字的按钮原本只有 39px 宽。ghost 图标键的内边距另算，实际 52–60px，弹窗右上角的关闭键加 `pointer-coarse:box-border` 收回 44px，不然会压住页签与输入框 |
| 输入 | `.rt-TextFieldRoot` | `min-height: 46px`：外框带上下各 1px 边，里面的输入才够 44px |
| Select 触发器、分段控件 | `.rt-SelectTrigger`、`.rt-SegmentedControlItem` | `min-height: 44px`；分段控件的外框 `.rt-SegmentedControlRoot` 高度随选项撑开 |
| 菜单项 | `.rt-BaseMenuItem` | 同上。基类同时挂在 DropdownMenu 与 ContextMenu 的普通项、勾选项和子菜单入口上 |
| Select 选项 | `.rt-SelectItem` | 同上 |
| Tab | `.rt-BaseTabListTrigger` | 同上。激活指示条绝对定位在底边，不随高度移动 |
| cmdk 搜索框 | `[data-slot="command-input-wrapper"]`、`[data-slot="command-input"]` | `min-height: 44px`。给地板不给终值：同一行里放着 22px 的输入与 44px 的关闭键，写死高度会把这一行锁死 |
| Checkbox、Switch | `.rt-BaseCheckboxRoot`、`.rt-SwitchRoot` | 视觉尺寸不动（16px 方框、35px 拨杆），透明 `::after` 把命中区补到 44×44。`::before` 是视觉本身，所以用 `::after` |
| CheckboxGroup、RadioGroup 选项 | `.rt-CheckboxGroupItem`、`.rt-RadioGroupItem` | Radix 自带的一层 `<label>` 撑到 44px，整行连文字一起是命中区 |
| 正文流里的文本链接 | `.touch-link` | 不是 Radix 控件，上面几条盖不到；撑高整行会把下面的内容推下去。同 Checkbox 的做法：透明 `::after` 把命中区补到 44px 高，链接的行高与位置都不变。给阶段详情页头的返回链接、Finding 卡的「延续自上一处评论」与时间线的「已修复 N」用 |

按元素类型选做法，同一需求只有一种写法：

- Radix 控件（Themes 的 Button、IconButton、TextField、Select、菜单项、Tab）什么都不写，上表的 coarse 地板已经盖到。正文里想点的文字要凑命中区时，换成 `variant="ghost"` 的 Button 就落进这一档。
- 正文流里的裸 `<a>` 与 Router `Link` 用 `.touch-link`：撑高整行会把下面的内容推下去，透明 `::after` 不占布局流。渲染成带边框底色的盒子的 `Link`（统计页的处置率药丸、桌面导航项）不在正文流里，盒子本身就是命中区，同原生 `<button>` 写 `pointer-coarse:min-h-11`；给它套 `.touch-link` 会让触屏上的盒子缩回原高。
- 原生 `<button>`（不经 Themes 渲染的那几个）与 cmdk 选项自己写 `pointer-coarse:min-h-11`：没有 Radix 类名，coarse 地板认不出它。cmdk 选项写在 `CommandItem` 的基础类名里一处，全部调用点跟着走。
- 不用 `max-sm:min-h-11`，也不用 `min-h-11 … sm:min-h-0`、`max-sm:[&_button]:min-h-11` 这类换了写法的同一意图：它们都看屏宽，鼠标桌面拖窄窗口也会跟着变高。

开关放在行尾时，整行包一层 `<label>`（权限行就是这样）：浏览器把 label 的点击转投给它标注的控件，Switch 渲染成 `<button>`，属于可标注元素，开关自身的键盘与焦点行为不变。

贴着屏幕边缘开的菜单要留出余量：底部 Tab 栏的「我的」菜单用 `sideOffset={8}`，末项的 44px 命中区才不会压到 Tab 栏上。

### 6.2 间距

这套设计没有严格 4px 栅格——设计稿的 gap 里奇数值（5 / 7 / 9 / 11 / 13）接近半数，是逐像素目视调优的结果。落地规则：

- 优先用 Tailwind 的标准 spacing（`gap-2`、`gap-3`、`gap-4`、`px-4`、`px-5`），它们覆盖多数场景。
- 设计稿明确给出、且标准档位差得出可见效果的位置，才用方括号值（例如导航项内的 `gap-[7px]`、KPI 卡的 `px-[19px] py-[17px]`、内容区区块的 `sm:gap-[18px]`）。
- 页面级容器的内边距只由 `PageBody` 提供，不在页面里各写各的。

`PageBody` 固定 `px-[18px] pt-6 pb-20 sm:px-7`：底部留白比顶部厚，滚到底时最后一张卡不该贴着窗沿。

### 6.3 圆角

圆角随容器尺寸递增，这是这套设计唯一的圆角规则。

| 令牌 | 值 | Tailwind | 用在什么 |
| --- | --- | --- | --- |
| `--v8-radius-chip` | 5px | `rounded-chip` | commit hash chip、键帽 |
| `--v8-radius-mark` | 8px | `rounded-sm` | 品牌方块；Themes `size="2"` 的控件（桌面端的标准按钮、输入框与 Select，经 `--radius-2`） |
| `--v8-radius-control` | 9px | `rounded-md` | 搜索入口、分段控件外壳这类手写 `rounded-md` 的表面；Themes `size="3"` 的控件（经 `--radius-3`） |
| `--v8-radius-card` | 12px | `rounded-lg` | 桌面卡片、通知条、详情内嵌卡 |
| `--v8-radius-card-mobile` | 14px | `rounded-xl` | 移动端卡片（写法是 `rounded-xl sm:rounded-lg`） |
| `--v8-radius-panel` | 16px | `rounded-2xl` | 登录卡、命令面板 |
| `--v8-radius-overlay` | 18px | `rounded-3xl` | 模态、运行详情面板 |

胶囊形状（状态徽章、计数徽章、模型 chip、头像、状态点）用 `rounded-full`。Radix 的 `--radius-1` 到 `--radius-6` 被直接覆写到上述终值，所以 Themes 组件跟着走，不需要为每个页面单独设置圆角。

## 7. 页面结构

### 7.1 应用外壳

外壳是一列 flex：`#panel-main-scroll`（`flex-1 overflow-auto`）加它外面的命令面板。顶栏（`sticky top-0 z-30`）、`main`、移动端 Tab 栏（`sticky bottom-0 z-30`）三者并列在这一个滚动容器**里面**：两条毛玻璃要有东西可模糊，内容必须从它们底下滚过去；挂到滚动容器外面当它的兄弟节点时，那层 blur 背后只剩页面底色。代价是两条 chrome 都压在内容上，底边的让位因此要显式给（见下）。

`sm=640px` 是外壳切换点：以上显示顶栏第二层的 underline 导航，以下隐藏它并显示底部 Tab 栏。

**底边让位**：`index.html` 的 viewport 必须带 `viewport-fit=cover`，否则 iOS 上 `env(safe-area-inset-*)` 恒为 0，所有安全区留白等于没写。窄屏底边被占掉的那一条 = Tab 栏 51.5px（21px 图标 + 3px 间距 + 16.5px 标签行 + 上下各 5px + 1px 顶边）+ Home 指示条，`--v8-bottom-chrome` 是它的唯一事实来源（`sm` 以上归零），钉在底边的面一律引用它，不各写各的：

- 页面流里 `sticky` 的动作条把 `bottom` 设成它（审查策略保存条 `settings.tsx`），停在 Tab 栏之上，不跟 z 轴较劲。
- 模态浮层由 `.rt-BaseDialogOverlay` 收下缘、`.rt-BaseDialogContent` 收 `max-height` 统一让开，浮层末尾那条动作条（仓库配置的保存 / 取消）因此落在 Tab 栏之上，页面不再各自处理；`maxHeight` 写 `calc(100dvh - …)` 的页面也不用逐个改。
- 整条铺满底边的抽屉（Finding 侧滑）自己盖住 Tab 栏，只给内部滚动区补 `pb-[calc(…+env(safe-area-inset-bottom))]`。
- 横屏刘海那一侧由 `#root` 的 `padding-left/right: env(safe-area-inset-left/right)` 让位，竖屏与桌面上这两个值是 0。

**顶边让位**:顶边被占掉的那一条就是顶栏自己的高度,`--v8-top-chrome` 是它的唯一事实来源,钉在顶栏之下的面一律引用它(阶段详情那条计数加 tab 栏的吸顶工具条)。这个值由 `TopBar` 用 ResizeObserver 量实高写回 `:root`,styles.css 里那个 88px 只是首帧的默认——顶栏高度随断点(`sm` 以下不画第二层导航)、指针类型(`pointer-coarse` 的 44px 命中区)与字体加载而变,写死哪一档都有另一档是错的:大了在窄屏上留一条穿帮的缝,小了让吸顶条钻进顶栏底下。JS 要这条线时不读这一格,直接量 `#panel-top-bar` 的下沿(它是滚动容器的头一个子节点又 `sticky top-0`,滚没滚都在同一处),两边量的是同一个元素。

**顶栏第一行**：品牌方块 26px（`--v8-radius-mark`、`--v8-mark-gradient`、`--v8-shadow-mark`，内嵌 `Mark` 的白色线条）+ 品牌名 `text-xl` `font-bold` + 面包屑分隔符 `/`（`text-text-faint`，窄屏隐藏）+ 当前页名 `text-xl` `font-semibold`（窄屏隐藏）；右侧是搜索入口与头像菜单。

**搜索入口**：`bg-fill`、`rounded-md`、`text-md`、`text-text-muted`，桌面 300px 宽并在右端显示 `⌘K` 键帽（`font-mono text-xs text-text-disabled`），窄屏收成只剩放大镜图标。`aria-keyshortcuts="Meta+K Control+K"`。

**头像菜单**：27px 圆形，`--v8-avatar-gradient` 加用户名首字母。桌面端的「修改密码」与「退出登录」都收在这里，不占 underline 导航的位置。

**移动端 Tab 栏**：`--v8-tabbar-bg` + blur(30px) + `border-chrome-line` 顶边 + `pb-[env(safe-area-inset-bottom)]`。取前 4 个有权限的页面加一个「我的」；「我的」用 DropdownMenu 收纳装不下的页面与账户动作。每项 21px 图标 + 11px 标签，激活 `text-primary` 并输出 `aria-current="page"`，未激活 `text-text-muted`。

### 7.2 页面层级

页面固定采用 `App Shell > TopBar/MobileTabBar + Page > PageHeader + PageBody > SetupChecklist + Task regions`。

页名只由顶栏面包屑显示:`PageHeader` 的标题默认是视觉隐藏的 h1,屏幕上只画说明(左)与这一页当下需要的那一个动作(右),两样都没有时整行不画;产品页与会话页同律,没有大标题。只有标题本身是内容的页面传 `visibleTitle`(阶段详情的阶段名不在面包屑里)。可见标题走 Display 栈 `text-5xl` `font-extrabold` `tracking-[-0.022em]`；说明文字 `text-base` `text-text-muted` 并压在 `max-w-[68ch]` 以内，再宽读者的眼睛要横跨整屏才回到行首。

`PageBody` 是全部页面共用的一条内容轨:不设宽度上限,只留左右边距(`px-[18px]`,`sm` 起 28px),任何屏宽都铺满;首次配置检查条与页面加载骨架占同一条轨。要读的长文自己限行宽(页头说明 68ch、文章 120ch、会话对话列 920px),轨道不替它们收。

卡片外壳统一：`rounded-xl sm:rounded-lg border border-card-line bg-surface shadow-card`。卡片头 `px-4 pt-3.5 pb-[11px] sm:px-5`，区块标题 `text-2xl font-bold tracking-[-0.015em]`。

### 7.3 长列表与主从布局

- `lg=1024px` 是首页与模型服务主从双栏的切换点，网格是 `264px minmax(0,1fr)`；产品页与会话页共用同一个 264px 左栏(见 7.5)。外壳仍在 `sm=640px` 切换；640–1023px 内容区继续使用列表／详情单层布局。
- 首页双栏下左右各自局部滚动；模型服务页整页跟着外壳的 `panel-main-scroll` 一起滚，列表与详情不各开滚动区。
- 单层布局先显示列表，进入详情后提供明确返回入口。首页把左栏折叠成顶部的仓库选择器，选中的仓库写在地址上；模型服务以稳定 provider 路由区分，浏览器前进、后退和刷新保持可恢复。
- 表头可粘性定位；横向滚动限制在表格自身容器内，页面不得产生水平滚动。
- 长名称和模型标识单行截断，hover/focus 时通过 Tooltip 查看全文。
- 模型标识整段显示时（模型服务页的模型列表、模型组合框候选）用 `wrap-anywhere`（`overflow-wrap: anywhere`），断在 `-` `/` `:` `.` 上；不用 `break-all`，它在任意字符间断行，`claude-opus-latest` 会被切成 `claude-opus-lat` / `est`，读的人认不出这是哪个模型。
- 地址、模型标识等可复制内容提供 Copy 按钮。
- 阶段详情的三个计数与 tab 栏吸在顶栏之下(`sticky top-[var(--v8-top-chrome)] z-20`,见 7.1 的顶边让位),页头其余部分(阶段名、来源与状态、动作)照常滚走。几百条的阶段里往下看了一段之后,切到时间线、改处置状态筛选都得先滚回页顶才够得着,而三个计数正是处置状态筛选的唯一入口。这一条实底(`bg-background`,内容从它底下滚过去,半透明会让卡片的字透出来)、`-mx-1 px-1` 比内容轨宽出 8px 让卡影一并盖住,下边线就是 `Tabs.List` 自带的那道 inset 阴影、不另画一条。层级压在顶栏(z-30)与侧滑(z-40 / z-50)之下。吸顶态不换一套更紧凑的排版:检测「吸没吸着」要另搭一个哨兵。`sm` 以下这一条压矮(issue #444):上留白 `pt-1`、两行间距 `gap-2`、计数键 `py-1`、计数数字 `text-xl`,内容一样不少,目标不超过 120px;计数键收完仍高于 44px,tab 的 44px 由 coarse 块给。`sm` 起一格不变。
- `sm` 以下 Finding 卡收短:一行等级、类别与「文件名:行号」(不带目录,放不下只截文件名),标题最多 3 行、问题最多 4 行,一行常在的蓝字入口「全文、影响与建议 ›」(按实际有的内容拼,`lib/finding-entry.ts`),下面是「复制给 AI」与「无需处理」。影响、建议、各模型原文与元信息只在侧滑里读,侧滑在这一档把锚定行滚到上部。`sm` 起照旧是完整的卡。
- 阶段详情的 Finding 列表按滚动逐段渲染:首段 50 项,接近底部时追加一段,一张同根因组卡算一项(组内成员随组卡一起画)。尾部一行「已显示 N / M 条，向下滚动加载其余；页内查找只搜得到已显示的条目」,全部画完这一行就不出现。筛选与顶部三个计数仍对全量算;换筛选条件回到首段;列表第一张卡已经滚过吸顶工具条下沿时,只把它滚回贴着那条线,还没滚过就不动(issue #444)——滚回页顶那一下工具条先脱开再落回,整页跳一截。几百条的阶段一次画全要两秒、留下两万多个 DOM 节点,而人一屏看得到的只有头几条。
- 阶段详情的时间线是一条竖向时间轴。左侧一根 1px `border-chrome-line` 竖线,每次代码推进(pull request 的 head commit、范围审查的比较项)是轴上一个 16px 圆点节点:最新那组实心 `--v8-accent`,其余 `--v8-neutral-dot` 2px 描边空心;节点右侧一行 `text-base` 元信息(commit chip、推进的人、发起 / 增量评审、时刻),节点下一张详情内嵌卡(`border-overlay-line` + `shadow-control`),组内每一轮是卡里的连续行。行是 `relative` 的 `div`,轨迹链接只包标题、靠 `::after` 铺满整行,沿四条列轨排:16px 状态图标(运行中 `StopwatchIcon` 主色、失败 `CrossCircledIcon` 红、结束 `CheckCircledIcon` 中性灰)、「第 N 轮」(`text-lg font-semibold`)旁挂一枚小号等宽的 `Run #<id>`(`text-sm font-normal tabular-nums text-text-secondary`,全局 id,排障口径与日志、API 一致)叠开跑时刻与耗时(`text-base text-text-muted`)、这一轮的五个数、行尾 `ReaderIcon` 加「审查轨迹」。`sm` 以下五个数落到第二行,行尾只留图标。竖线画在每组自己身上、最早那组不画,时间轴在最早的节点收住。相邻两组以上每一轮都没有变化时折成一行「N 轮无变化」(`lib/stage-rounds.ts` 的 `timelineSegments`),最新一轮、发起那组与出过岔子的不折。「已修复 N」是一条链接,点开是 Finding 页上那一轮修好的那几条。点开一行的轨迹侧滑头部同样带这枚 `Run #<id>`,挂在结论徽章之前。

### 7.4 路由

外壳下挂六页：`/` 评审记录、`/products` 产品、`/stats` 处置率、`/credentials` 模型服务、`/settings` 审查策略、`/access` 访问控制，另有 `/password` 与外壳外的 `/login`。仓库注册表没有自己的页面，它是首页左栏；导航顺序即 `NAV` 数组顺序，评审记录打头、账户项收尾。

**当前对象写在地址上,不写进组件 state**:产品页是 `/products/$productId`,会话页是 `/products/$productId/sessions/$sessionId`。`/products` 不带产品,当前项落在列表第一个上;带的产品这个账号看不到时同样落到第一个。从会话页回产品页因此选的还是同一个产品——选中态放进组件 state 的那一版,一跳就丢。

顶栏面包屑按真实路由层级取:导航项的页名之后,产品页多一段产品名,会话页再多一段会话用途。两段读的是产品详情与会话那两份缓存键,不另开端点;还没读到的那一段先不画。`lg` 以下这两段收起,只留品牌与页名。

页面组件使用 `lazyRouteComponent` 按路由分块，代码与 loader 并行预载，占位由路由的 `pendingComponent` 画；模型服务的七个路由入口共用同一个 `credentials.tsx` 动态模块。导航按权限过滤而不是摆禁用项，零权限时导航全藏、内容区用 `EmptyState` 说明并列出系统管理员。

### 7.5 产品页与会话工作台

**产品页与会话页共用同一个左栏,只换主区。**同一个组件、同一个 264px 宽、同一套卡片(产品列表、当前产品的仓库、会话)、同一套选中态:会话页里当前产品在产品列表高亮、当前会话在「会话」高亮。两页的写动作也是同一份(「建产品」「建会话」,各按自己的权限格显隐),成功回执落在各页顶部那条 Callout 里,失败写在弹窗内。**仓库卡只读**(仓库名加职责):归入、改职责与移出改的是整个产品,收在产品页概览那一行「…」菜单下的「管理仓库」弹窗里,会话页上不出现;那个弹窗做完一件不关,回执落在弹窗里——页顶那条被弹窗挡着。**「会话」卡默认只列前 5 条**(按最近活动),当前所在的那一场不在前 5 条里也列出来、留在原位,卡底一颗 ghost「全部 N 条 / 收起」就地展开。左栏一字不差,跳过去就只是主区从「概览 + 产品知识 + 产品 tracker」换成「聊天工作台(+ 右栏那一场写下的 spec 与票)」,不像换了个应用——与评审记录页「左栏仓库、右栏阶段」的主从结构同律。

左栏在两页的滚动锚点不同、视觉位置相同:会话页整屏不滚,左栏 `lg:h-full` 自己滚;产品页整页在 `#panel-main-scroll` 里滚,左栏 `lg:sticky lg:top-[var(--v8-top-chrome)]`(顶栏实高,见 7.1 的顶边让位)加 `lg:max-h-[calc(100vh_-_var(--v8-top-chrome)_-_40px)]`(视口减顶栏再减 `PageBody` 的顶部留白 `pt-6` 24px 与这一页 `lg` 起的底部留白 `pb-4` 16px:sticky 出不了父容器,少减这一截左栏就被顶进顶栏底下;底边因此与会话页左栏的底边落在同一处,issue #444)自己滚,并 `lg:self-start` 让它不被 flex 拉满——否则 sticky 不生效。`lg` 以下两页都竖排:产品页依次是产品列表、会话、仓库、概览 + 产品知识 + 产品 tracker——先选产品,再进会话;会话是人在手机上要打开的那一样,概览与产品知识是读物,排到最后;左栏那个 `aside` 在这一档 `max-lg:contents` 让出自己的盒子,三张卡与主列因此同为一个 flex 容器的直接子项,靠 `max-lg:order-*` 排,`lg` 起 `aside` 恢复成一列(landmark 语义在桌面保留)。会话页左栏整块不显示,头部那行产品名链接是回产品的入口。**当前产品名在 `lg` 以下由页顶一行(`lg:hidden`)说**:那一档顶栏面包屑收起、主区又排在左栏三张卡之后,不补这一行的话人在 390px 上看不出自己正在哪个产品里;概览卡里的那一份同档让位(`max-lg:hidden`),同一个名字只画一遍。

产品页主区的两个区块:

- 折叠区(Radix Collapsible)的开合统一走 `styles.css` 的 `.collapsible-motion`:高度 160ms 出、120ms 收,`prefers-reduced-motion` 时不播;这是这两页唯一的布局动效,tab 切换不加。带滚动的弹窗内层滚动格要 `relative`,里面不放没有定位祖先的 `sr-only`——它会按外层定位把外层撑出第二条滚动条。
- 产品页主区分「产品知识」与「产品 tracker」两个 tab(与阶段详情同一套 tab 语法),概览那一行留在 tab 之外——产品名与「…」菜单在哪一页都要够得着;当前 tab 记在 `?tab=` 上,缺省的产品知识不写进地址,`?spec=` 在即落 tracker。产品知识的标题行之下是一行工具:筛选框(`sm` 起封在 20rem、靠左,窄屏独占一行)与靠右的段内锚点,锚点跳到各段标题(`scroll-mt-[var(--v8-top-chrome)]` 让开顶栏实高,`sm` 以下顶栏只剩一行,落点跟着贴上来)、不改地址;计数随筛选显示命中数,空段与单段不画锚点,五条以内的知识不画筛选框。
- **产品知识**分三段(术语表、仓库关系、产品决策)。陈述段落与 Markdown 正文同一档字号(`text-lg`)、行宽封在 `max-w-[46em]`——它们常常是整段话,铺满不设上限的内容轨之后眼睛要横跨整屏才回到行首;徽章行与出处行不限宽,它们是扫的,不是读的。术语表按主题分组,每组一个默认展开的 Collapsible 段头(组名 + 条数,没分组的那几条挂在「其余」下),组与组之间比组内两条之间松一档。条目按定义列表排:`lg` 起名字一列(13rem)、正文一列,三段的正文落在同一条左缘上,仓库关系没有名字、正文仍在第二列;产品决策的状态徽章在名字之下,被取代的那一条正文退到 `text-text-secondary`——不用彩色左边条(list item 上的色条是装饰,状态由徽章说)。
- **产品 tracker** 的计数带单位:列表视图是「N 开着」「K 可开工」「M 已关」三颗带数的键(三选一,跟着筛选走,当前那一颗字重压实;可开工是开着的子集),看板视图是「N 张票」,不写成裸的「N / M」——后者读着像进度。列表里一条 spec 一组,组头(`bg-sunken` 底)标题在左、关了几张与「导出」在右端——**导出只有组头这一处**,spec 弹窗里不再放第二个。票行右端是那几个动作(认领 / 改标签 / 关掉,与弹窗里的票行同一个组件):细指针的 `md` 起指到那一行、焦点进来或菜单开着才现(一列几十行每行三颗键是噪音),触屏常显;`sm` 以下收成一颗「…」菜单,改标签是子菜单。**打开的是哪一条 spec 记在地址的 `?spec=` 上**,与阶段详情的 `?finding=` 同一写法(`useRouterState` 读,开关都走 `replace`):会话页右栏「本会话写的 spec 与票」那几行链过来时带的就是它,产品页落地即展开那条的全文弹窗,刷新与分享链接打开的是同一条。票那几行带的是它所属的 spec。
- spec 全文弹窗**单列,不带侧栏**:标题行右端是关闭键,下面一行是状态胶囊、「N 张票 · 已关 M · 建于 …」与右端的「关掉 / 重新打开这条 spec」;侧栏原先装的进度、票的状态、依赖与导出在票行图标、「等 #n」与列表组头上都读得到,删掉之后只剩这一颗键,并进这一行。**一张票一行**:标题那一行装齐编号、标签、状态、认领人、可开工标记与那几个动作(与列表票行同一个组件),正文与评论进 Collapsible、点开才展开——一条 spec 常带十来张票,全摊开要滚半天才找得到要动的那一张;动作贴着标题那一行,收起时也要认领得了、改得了标签。行首那颗展开键是原生 `button`,触控高度自己给(`pointer-coarse:min-h-11`)。`sm` 以下动作收成一颗「…」,与标题留在同一行,不产生横向滚动。

Agent 会话页的中栏是一块占满视口的聊天工作台,整页不滚:`PageBody` 加 `h-full`,壳只在这条路由上给 `main` 加 `min-h-0`(其余页面 main 随内容长高、整体在 `#panel-main-scroll` 里滚,加了会让 sticky 的移动端 Tab 栏跟着滚走),高度沿 flex 链给下来,不写视口常量。头部一行细标题(起始一颗回产品的箭头键、会话标题 `text-2xl`(服务端从首条用户消息派生并截到 80 字,截断时面板补一个省略号;没有标题的会话显示用途名。左栏「会话」与这里共用 `sessionTitle`,顶栏面包屑只写用途)、在跑徽章、一行会话 id / 时刻 / 建立人 / 用量、每仓库一行的基点),元信息行开头是 `会话 #<id>`(只有 `#<id>` 走 `font-mono tabular-nums`,「会话」二字随正文字体——等宽字体里的汉字与空格会把间距撑开;全局 id,排障口径与日志、API 一致)。这一行是一段素文字,不做 flex:flex 的 gap 叠上字面空格会让「·」两侧间距不均;用量总数 `tabular-nums` 不换等宽字体,点线下划线用 `--v8-text-faint` 提示悬停有分项,对话流自己滚,输入框钉在底部。产品名不在左栏里再重复一张小卡:左栏的产品列表已经把当前产品高亮出来了。**`sm` 以下头部收成一行**:箭头键只剩图标(`sm` 起键上带产品名),标题单行截断(全文在 `title=`),标题行不许折行,时刻 / 建立人 / 用量与基点收进标题右侧那颗 disclosure,摊开才看——这三行元信息在 390px 上把对话流压到 57% 的屏。折叠态整块 53px:一行 ghost 键的 44px 加 `pb-2` 与分隔线。写下过 spec 与票的会话在这一档多一行:「对话 / spec 与票」分段控件让开标题行,整行铺在标题下面(`max-sm:order-last max-sm:w-full`,包着它与「更多操作」的那层壳同档换成 `contents`,两颗控件因此升成头部那层 flex 的直接子项),折叠态因此 105px——返回键、标题、162px 的分段控件与「更多操作」挤一行时标题只剩 27px(issue #388)。这一档页头留白也收到 16px、缺损横幅与头部之间收到 8px,省下的高度全给对话流;`sm` 起两处照常 24 / 12px。新条目来时人在底部(距底 ≤ 80px)就跟着滚,翻上去看旧消息时不打扰,右下角浮一颗 44px 高的「最新」胶囊送回底部;胶囊现身时对话流末尾多留一段,它因此不压最后一条消息。

**头部只占一行。**`lg` 起标题(单行截断,全文在 `title=`)、元信息行与基点摘要排在同一行,高约 37px;标题至少留这一行的 45%,有右栏时元信息行放不下就截断(会话号在最前,截不掉)。`lg` 以下沿用下面那颗 disclosure。

**轮次导航(仿 Codex)**:对话流左侧空白里一列刻度,一轮(一条用户消息到下一条之前)一根 2px 横线。正在读的那一轮(起头那条消息已经滚过视口上三分之一的最后一轮,到底即最后一轮)最长、`--v8-text` 实色;其余 `--v8-text-faint`;长度按离焦点(悬停或键盘聚焦的那一根,没有就是当前轮)的距离收短(28 / 20 / 15 / 12,再远 10px),像放大镜一样鼓起来,150ms ease-out,减少动态效果时不动画。指到或聚焦一根刻度,右侧浮出一张卡(`rounded-2xl` + `border-card-line` + `bg-surface` + `shadow-overlay`,320px 宽,不接指针):粗体一行是这一轮的问题(答卷写「回答提问轮次」,只有图片写「发了图片」),下面三行是这一轮最后一条回复的开头(去掉 Markdown 记号);点刻度平滑滚到那一轮。刻度是带「第 N 轮:问题」读屏名的按钮,当前轮 `aria-current="location"`。至少两轮才出现;只在中栏宽 ≥ 1048px(920px 对话列加两侧各 64px,容器查询)时出现——窄了它会压在正文上,因此窄屏与带右栏时都没有它。书签不做。

- 对话流与输入区套在一个居中、最宽 920px 的列里(`CHAT_TRACK`);限宽加在滚动容器里面的内容上,滚动容器本身与中栏卡片同宽,滚动条因此落在卡片边上、不贴着消息卡片:有右栏时中栏本来不到这个宽度,没有右栏时正文不靠左摊满整张卡。没有输入框的会话在底部留一行说明(谁能续写、它写下的产品知识去哪读)。
- **一轮对话是对话流的分段单位**:一轮从一条用户消息起,到下一条用户消息之前止。轮内各条之间是 `gap-3`,用户消息自己再多一档上边距(`mt-3`,首条不加)——一屏二三十条消息连着排时,看不出一次提问带出的那几条回复到哪里为止。只按条目类型加类名,不改记录的数据形状。
- 消息两种形态:人的消息是右对齐的 `bg-accent-tint` 气泡(`rounded-2xl rounded-br-md`,`max-w-[80%]`),长消息与 agent 长回复同一道阈值收到 320px(`mask-image` 渐隐,气泡下「展开 / 收起」),agent 的一条完整回复**不套卡**,正文直接落在对话列(页面底)上——一场会话几十条回复,每条一张白卡就是一面卡片墙,需要容器的是人的气泡、工具行、子代理卡与提问卡;流式那一版同样没有卡,落库后不跳。时刻与「展开 / 收起」「阅读」「复制 Markdown」放在一行 footer 里:`md` 以下与折叠态在卡底(折叠态的「展开」常显、贴正文左缘,时刻与其余动作靠右),细指针 `md` 起非折叠态这一行浮在这条回复的右上沿(发丝边小条、`shadow-control`,指到卡片才显,不占回复自己的高度;`sm` 以下这几颗只剩图标、文字留给读屏——带文字要 234px,卡里只有 226px,末一颗会被切掉;折叠态底部的渐隐收到页面底 `from-background`);超过 800 字或 12 个换行的长回复默认收到 320px 高、底部渐隐,「阅读」开 1200px 宽的阅读视图(尽量用宽度,正文铺满不另限宽;`Markdown` 的 `article` 档:正文 16px / 1.7。头部一行与「标题 + 时刻」整块垂直居中,头部不收缩、只有正文那一格滚,滚动条不贯穿头部)。时刻在 footer 左侧,`md` 以下与触屏常显、细指针 `md` 起指到才显(改 opacity,布局不动)。
- 连续的工具调用折成一组(Collapsible):组头一行是按动词的计数(「读取 5 个文件、git 3 次」),有失败的挂红色「N 次失败」;展开是左侧一道 `--v8-border-line` 竖线下的逐步明细——类别图标(读取 FileText、搜索 MagnifyingGlass、列目录 ListBullet、git Commit、历史 Finding CounterClockwiseClock、产品知识 Reader、派子代理 Person、产品 tracker 与提交产出 PaperPlane、提问轮次 QuestionMarkCircled)+ 动词(`text-text-secondary`)+ 等宽对象(`text-sm`,截断给 `title`),失败的那一步下面一行 `text-danger` 原因。在跑的最后一组默认摊开,正在跑的那一个带 Spinner 挂在末尾。组头那一行在粗指针上撑到 44px——它是原生 `button`,`styles.css` 的 coarse 块只发给 Radix 类名,够不着它。系统消息居中一行小字。
- 会话子代理是对话流里的嵌套卡片,一趟一张:卡壳与图卡同一套令牌(`rounded-lg` + `border-card-line` + `bg-surface`,不带阴影——它嵌在对话里,不是浮层)。内边距与 agent 回复卡对齐(`px-4`)。卡头一行是展开箭头(在跑时换成 Spinner)、Person 图标、任务与右端的「在跑 · N 步」/「失败 · N 步」/「N 步」;**任务只显示人要读的那半句**——派单提示常常先交代一遍工作目录怎么铺的,「任务:」之后的才是要做的事,`lib/agent-session-records.ts` 的 `subagentTaskLabel` 裁掉前面那一段(没有这个标记时去掉开头那句「在…下,」),全文留在 `title` 上,裁不出东西时原样显示;展开是同一道 `--v8-border-line` 竖线下的工具调用行,与父会话共用 `ToolRow`,失败的那一步下面一行 `text-danger` 原因。结论在卡底,与卡头之间一道 `border-card-line` 分隔,`Markdown` 渲染;失败那一趟的结论整段 `text-danger`。**长结论与 agent 回复卡同一道阈值、同一种收法**(超过 800 字或 12 个换行即收到 320px 高、底部渐隐,卡底一颗「展开 / 收起」),不另立一套规则——子代理交回来的也会是一篇文档。跑完的卡片默认收着,看得见的就是结论一句——过程要看才展开。一次派单只派一个 agent(backlog #466);记录里有不止一趟时并排:`sm` 起两列网格,`sm` 以下竖排。派单那一次工具调用仍在它上面的工具组里(动词「派子代理」+ 派出去的那几句任务),回合结束后那一组收成一行,卡片是留下来的那一样。
- **提问轮次是对话流里的一张选择卡片**(CONTEXT.md 提问轮次):材质与 agent 的回复卡逐字相同(`rounded-lg border border-overlay-line bg-surface px-4 py-3`,不带阴影)——它是 agent 说的一段话,只是这一段要人回答,不另起一种容器。卡头一行 `text-sm text-text-muted`:QuestionMarkCircled 图标 + 「提问轮次 · N 题」,已答与过期各挂一颗灰 Badge。题按 `<ol>` 排,每题「编号. 标题」是 `text-md font-medium`,多选在标题后缀一枚 `text-sm` 的「多选」,题干 `text-md text-text-secondary`——**标题不得小于它要回答的那句话**,轻重由字重分。选项单选走 Themes `RadioGroup`、多选走 `CheckboxGroup`(第 8.3 节的选择语义),推荐项挂一枚蓝 Badge「推荐」,**不替人先选上**——这一轮是人的裁决,预选会让整轮点一下「提交」就过去,哪几格是他答的分不清;每题末尾固定多一项「其他」,选中即在它下面现一格 `TextField`(`ml-6` 与选项文字对齐)。卡底一行左说明右一颗实心「提交这一轮」,整轮答完才可按。已答的卡片把控件换成所选答案逐行列出(CheckCircled + `text-primary`),过期的卡片只读地列出选项并在卡底写一句「这一轮被后来的消息顶掉了」。看得到会话但发不出消息的人看到的是过期那一档的只读形态。
- 输入区的草稿按会话 id 存 `sessionStorage`,只存文字;登出与 401 时全部清掉。输入区是一个框:随内容长高的原生 `<textarea>` 在上,下沿一排图标键(图片、在跑时的排队 / 插话切换、停止、发送)。带图时附件排在框顶、textarea 之上:56px 圆角缩略图(`border-card-line`),移除键是嵌在图内右上角的 20px 深色圆键,细指针下悬停才现、粗指针常显。选图或粘贴的那一刻就用本地预览占位,压淡加 Spinner 表示在传,传完才出现移除键;有图在传时发送键禁用。原生 textarea 而不是 Themes TextArea,因为它要嵌在框里与下沿那一排共用一道边(与 `ui/command` 的输入同理);框的边 `border-input`、底 `bg-surface`、阴影 `shadow-control`、焦点环 `--v8-shadow-focus` 都走令牌。回车发送、Shift+回车换行,输入法选词不发。**发送键的禁用态是全站唯一一处覆写 Themes 组件状态的地方**(`disabled:bg-accent-tint disabled:text-text-muted`,第 14 节那条禁令的例外):Themes 给实心键的禁用态是 12% 灰底加 `--v8-text-faint` 的图标,压在白底的输入框里几乎看不出还有这么一颗键,草稿空着的会话于是像没有发送入口。输入区自己就是这一页的底,页面底部留白收到 16px,不留 `PageBody` 默认那段给最后一张卡的空。
- `lg` 以下左栏不显示(切会话走头部起始那颗回产品的箭头键);`xl` 以下右栏不显示,头部「对话 / spec 与票」切换把右栏那一份换进中栏(`sm` 以下这颗切换单占标题下面一行,尺寸随评审记录页那一版取 `{ initial: "3", sm: "1" }`);这一场一条 spec 与票都没写下时右栏与这颗切换都不出现。
- agent 正文里的 ```mermaid 围栏渲染成图卡,不摊成代码块:圆角卡(`border-card-line` + `bg-surface`),SVG 自适应卡宽,右上角一颗放大预览图标键指到那张图才现(键盘焦点也现,同产品页那行「退役」的做法),卡底一条「源码」折叠回原代码块。图画不出来时退回原代码块,并在其上方一行 `text-danger` 写报错第一行——读不到图时原文比一句「失败」有用。图的颜色不另起一套:mermaid 走 `base` 主题,面、线与文字从 `--v8-*` 令牌填进去,边标签底色与卡同为 surface;look 取 classic,节点是平面的,不带投影与渐变描边;节点标签中文只在空格处折行,不逐字断。
- 全屏预览是浮层,内容区 `calc(100vw-2rem)` × `calc(100dvh-2rem)`,材质与圆角照第 2.3 节的浮层令牌。顶部是图的标题(没有就「图表预览」)、`+` / `−` / 适应 / 1:1 四个键、当前缩放百分比与关闭;这一行可折行,`sm` 以下标题独占第一行、按键整排落到第二行——与按键挤在一行时标题只剩两个字宽。画布滚轮以光标为锚缩放(0.25×–8×,页面不跟着滚)、一指按住拖动平移(拖动时 `cursor-grabbing`)、**两指捏合以两指中点为锚缩放**,Esc 关闭。缩放只用 CSS `transform`,不引缩放库。「适应」分两档:宽屏两轴一起装进画布并居中;**窄屏(画布窄于 640px)只按宽度装**,高出来的部分留给纵向拖动——390px 上一张横着长的时序图两轴都装会落到 25%,节点里的字认不出来。

## 8. 选择与导航语义

选中态按操作语义分三类，颜色各不相同，不得混用。

### 8.1 当前位置：3px 蓝色圆头指示条 + 字重 650

**顶栏 underline 导航**。激活项 `font-bold`（650）+ `text-text`，下方一条 `h-[3px] rounded-t-[3px] bg-primary mx-3` 的指示条（左右各内缩 12px）。未激活 `text-text-secondary`，hover 转 `text-text`。激活项底部 padding 相应减去指示条高度（`pb-[9px]` + 3px 对齐未激活的 `pb-3`），所以切换页面时文字基线不上下跳。

导航项右侧可挂两种标记：计数徽章（`rounded-full text-sm font-semibold tabular-nums`，激活时 `bg-accent-tint text-primary`，未激活 `bg-fill text-text-secondary`）与告警点（`size-[7px] rounded-full bg-warning-icon`，带 `role="img"` 与可访问名称）。两者只读已有查询，不为徽章新增端点。

**详情内分区导航**（模型服务的概览／维护／模型）直接使用 Themes `TabNav` 与 Router Link，它自带的指示条形态在详情层级里够用。同一页面内切换面板使用 Themes `Tabs`。弹窗打开和关闭不得改变底层 Tab 状态。

**移动端 Tab 栏**的当前项用 `text-primary` 加 `aria-current="page"`，不画指示条。

### 8.2 主从当前项：蓝 tint 底 + 3px 蓝左条 + 字重 650

`MasterListItem` 是唯一实现，模型服务、仓库与 `ModelComposer` 共用：

| 状态 | 表现 |
| --- | --- |
| 默认 | 透明底，`text-text` 主文字，`MasterListItemText` 的 muted 辅助文字 |
| hover | `bg-sunken`，所有文字保持可读 |
| focus-visible | `ring-2 ring-inset`，色为 `--v8-accent`，并提到 `z-10` 防止被相邻行裁切 |
| selected | `bg-accent-tint` + `font-bold` + `before` 伪元素画的 3px `bg-primary` 左条 |
| selected + hover | 保持同一背景，不换色 |
| disabled | `opacity-60` + `cursor-not-allowed` |

三条硬约束：

1. **左条走 `before` 伪元素，不用 `border-left`。** 后者会把行内容推右 3px，而这个补偿只要漏一处就错位——设计稿里正是漏了一页。伪元素不进盒模型，调用方无从漏。
2. **选中优先于 hover。** 鼠标扫过一列时只有当前项保持蓝底；指到哪一项就变哪一项的话，“我选中的是哪个”这个信息在扫读过程中就丢了。
3. **文字不反白。** 上一版的深色实底选中态需要为主文字、辅助文字、异常文字各配一套反白色；蓝 tint 底让三者都沿用默认色，只有一处对比度要检查。

语义属性按行为区分：路由型列表链接通过 `asChild` 组合 Link 并输出 `aria-current="true"`，页内选择按钮输出 `aria-pressed`。

### 8.3 编辑中的选择：浅底、描边或 Checkbox

- 模型启用与批量选择使用 Checkbox，父级全选使用 indeterminate 状态；角色权限这类开了即时生效的单体开关使用 Switch。
- 已选行使用浅色强调，Checkbox 是主要选中标记。
- 固定选项单选使用 RadioGroup；紧凑模式切换使用 SegmentedControl 或单选 ToggleGroup，必选的 ToggleGroup 拦截空值。
- Switch 仅用于点击后立即生效的开关。
- 不重复展示「已选择」「可用」等与控件状态相同的文字。批量动作必须显示选中数量，并在执行后给出成功或失败反馈。
- **两栏选择器的固定高度只在 `sm` 及以上成立。**`ModelComposer` 在 `sm` 起是 `240px minmax(0,1fr)` 两栏、整体 380px 高，两列各自局部滚动。`sm` 以下这套高度作废：服务列与模型列按自身内容堆叠、不设高度、不开内部滚动，页面自己滚。390px 宽下 380px 的容器要塞两段列表，服务列只剩 93px 可视，列底那条「配置或修复服务」会压住半行服务——高度守住了，内容却看不全。列底那条辅助链接因此排在最后一项之后，同时保持 44px 命中高度。

**唯一的蓝色实底选中态在命令面板**：结果项选中时整行 `bg-primary` + 白字 + `font-semibold` + `--v8-shadow-accent-strong`，图标底转 `bg-white/20`。命令面板是键盘驱动的瞬时列表，一次只有一项、选完就关，不存在与其他选中语义共屏的机会。

## 9. 交互组件状态

所有共享组件必须覆盖以下状态：

| 状态 | 规则 |
| --- | --- |
| default | 内容、边界和动作清晰 |
| hover | 强化可点击性，不改变语义色，不降低文字对比度 |
| focus-visible | 键盘焦点环清楚且不被裁切。产品表面统一 `focus-visible:ring-2 focus-visible:ring-ring/40`（`--ring` 即 `--v8-accent`）；输入类控件（TextField / TextArea / Select）统一 `outline: 3px solid var(--v8-accent-focus)` 且 offset 为 0，环落在控件**外侧**——Radix 默认的 `2px solid` 加 `-1px` offset 会把实色线压在控件内侧、紧贴输入的文字，读起来像报错高亮 |
| active | 提供按压反馈，布局不位移 |
| selected/current | 按第 8 节的三类语义表达 |
| disabled | 降低对比度，禁用交互和 hover |
| loading | 保留原尺寸，显示 Spinner，阻止重复提交 |
| invalid | 字段边界、错误文字和 `aria-describedby` 同时生效 |

设计稿是静态 mockup，没画 hover、active、disabled、loading 与错误态。这些状态一律沿用 Radix Themes 的默认行为，它们读的是已经被拉到 v8 值上的令牌，所以视觉自动一致；不为它们另写一套 utility 外观。

### 9.1 Button

- 主要动作固定为 accent 的 `solid`，每个任务区最多一个，**不开 `highContrast`**——highContrast 会把颜色推到 12 档，主按钮会从蓝变回近黑。
- 次要动作使用 `soft` / `outline` / `ghost` 配 `color="gray"`，灰色按钮**保留** `highContrast`，文字才是 `--v8-text` 而不是 `--v8-text-secondary`。
- 删除和丢弃使用 `color="red"`，并通过 AlertDialog 确认。
- 纯图标动作使用 `IconButton` 并提供 `aria-label` 与 Tooltip。
- 业务 Button 从 `components/theme-button.ts` 导入：`@radix-ui/themes` 3.3.0 在 `exactOptionalPropertyTypes` 下把 `highContrast` 推成 `never`，那里仅修正类型声明，导出的仍是原始 Button。
- 描边型控件（日期范围按钮）是 v8 专有形态：白底 + `border-input` + `shadow-control`，不是 Radix `outline` 默认的灰底块。

### 9.2 表单

- Label 始终可见，使用 `Text as="label"` 并保持 `htmlFor`/`id` 关联；placeholder 只提供输入示例，颜色取 `--v8-text-secondary`（对比度过 4.5:1）。
- 文本输入使用 `TextField.Root`，搜索图标等附件进入 `TextField.Slot`。
- 帮助信息使用相邻 `HelpTooltip`，不用小标题承载说明。
- 字段错误紧邻字段显示；提交级错误使用 Callout。唯一的例外是审查策略页：结果写在常驻动作条那一行，页面有两屏高，Callout 放在哪一端都可能在视口外。弹窗里的提交错误同样是 Callout，放在弹窗内、紧挨底部动作，不写到被遮罩挡住的页面上。
- 搜索输入提供清除按钮，并保留输入焦点。
- Select 用于有限枚举。可搜索并允许手输模型标识的场景使用 `EditableModelCombobox`。

### 9.3 数据展示

- StatusBadge 只表达运行状态；Themes Badge 表达来源、身份或类别；DataList 表达少量键值详情；Table 表达可比较的多行数据。
- commit SHA 用 `font-mono text-xs` 加 `bg-accent-tint-strong text-primary` 的 chip；模型标识 chip 用 `bg-fill` 灰底，失败模型改 `bg-danger-tint text-danger`。
- 事实值和来源在同一行显示，避免为「发现事实」「实际运行」创建重复列。
- 单元格内容超过可用宽度时截断；完整内容可通过 Tooltip 或详情区读取。
- 时间一律「年-月-日 时:分」本地时区，不用 `toLocaleString()`。

## 10. 浮层

四类浮层的材质由层级决定，见 4.4。全部使用 `--v8-scrim` 遮罩。

### 10.1 Dialog

- 普通编辑和多步配置使用 Dialog。模型凭据三步配置在一个 Dialog 内完成，步骤状态属于 Dialog。
- 取消关闭时丢弃弹窗草稿，保留底层 provider、列表项、Tab、筛选和滚动位置。
- 提交成功后更新底层数据；是否切换当前项由操作结果明确决定。
- 长内容只滚动 Dialog 内容区，标题和操作区保持可见。
- 多步配置 Dialog 在 `sm` 以下顶靠视口上沿，不居中：Themes 默认把浮层摆在可滚动容器的中间，只有三四个字段的一步整块吊在屏幕中段，底部动作区正好落进软键盘升起后被盖住的那一段。顶靠后动作区紧跟正文，停在键盘上沿之上；宽屏没有软键盘，仍然居中。命令面板按同一个道理顶靠。这就是 Themes 的 `align="start"`，但那个 prop 不是响应式的，断点那一半写在 `styles.css` 里（与 `.rt-BaseDialogOverlay` 收下缘同一处，页面不自己覆盖浮层内部 DOM），靠浮层根节点的 `data-dock-top` 属性认出是哪一个——要顶靠的浮层挂上这个属性即可，`styles.css` 不为某个组件的 DOM id 各写一条。
- 打开后聚焦首个有效操作，关闭后焦点返回触发按钮。阶段页两种侧滑例外：打开后聚焦正文滚动区，翻页键直接滚得动；它有键盘焦点时只亮头部下沿 2px 的 `--ring` 线，整圈焦点环会把一整屏代码框起来。受控浮层通过 `useDialogReturnFocus` 在触发事件发生时记录真实元素；触发元素被卸载时返回调用方提供的稳定入口。后备入口用 `visibleNavCurrentItem()`：桌面导航与移动 Tab 栏同时在 DOM 里、只靠断点显隐，`[aria-current='page']` 会命中两个，而 `focus()` 对 `display: none` 的那个静默无效。

### 10.2 运行详情面板

评审记录的运行详情是浮动面板，不是行内展开：桌面端 `md=768px` 起四边留 14px 悬浮在右侧，宽 920px（上限 `calc(100vw-28px)`），`--v8-radius-overlay` 圆角、`--v8-drawer-bg` + blur(40px) 材质、`--v8-shadow-overlay` 投影；窄屏改成 86dvh 的底部抽屉，列表上半屏保持可见，关闭与「重新运行」都落在拇指够得到的位置。面板装的是代码差异与审查证据，桌面宽度为代码保留足够上下文，窄屏则由代码列 soft wrap 适配可用宽度。

面板内是文件列表加逐文件 diff：每个文件一张卡，卡头写路径、新增/修改/删除、`+N −M`（增走 `--v8-success`、删走 `--v8-danger-text`）与这个文件的发现数，点卡头展开或收起。diff 用 `font-mono text-xs` 的三列表格——旧行号、新行号、正文，新增行的行号槽 `--v8-success-tint`、代码格同色减半，删除行同理走 `--v8-danger-tint`；整个文件全是新增行时代码格不铺底色，只留行号槽；`sm` 以下收掉旧行号列，hunk 头走 `--v8-surface-sunken`(`@@ … @@` 范围次级色、其后的所在函数或类主文字色,上下各一道 `border-overlay-line`)。Finding 卡片插在它所指的那一行下面（侧滑点进来的那一条整张摊开，它锚定的那一行新行号格走 `bg-accent-track` 加主色半粗数字；同文件的其它 Finding 收成「徽章 + 单行标题」的一行，点开才是整张卡）：那一格铺 `--v8-surface-sunken`、换回 `font-sans text-base`，卡片是内嵌其上的一张圆角卡（`border-overlay-line` + `shadow-control`，侧滑点进来的那一条描 `border-primary` 加 `bg-accent-tint`）——表格的等宽字体不传进卡片。卡里依次是徽章与标题、正文（主文字色，「影响」「建议」标签次级色，行宽封 56rem，反引号段按行内代码）、一列标签对齐的元信息（编号、报出模型 chip、行作者、指派给、延续、处置、备注；56px 定宽标签次级色、值主文字色）、处置行（行尾是 Forge 外链）；容器宽到 64rem 时元信息与处置行挪到右栏。文件位置一律走 `FilePath`：目录次级色、文件名主文字色半粗。已处置项标题划线加绿勾、正文退成次级色（不整段划线），未处置项带优先级徽章；模型失败原因整段摊在最上面的红色 Callout 里，不折叠。

阶段详情使用同一浮层规格承载单条 Finding 的代码差异与单轮审查轨迹。Finding 侧滑头部右侧是「n / N」计数与上一条 / 下一条两颗 soft 灰 `IconButton`(`J` / `K` 同效),顺序跟列表当前筛选走。diff 代码按文件扩展名做语法高亮,用 GitHub 亮色主题(Primer)的七色,收成 `--v8-code-*` 令牌——关键字 #cf222e、函数与类名 #6639ba、常量与数字 #0550ae、字符串 #0a3069、内建 #953800、标签名 #116329、注释 #59636e,每一种在白底与增删行 tint 上都过 4.5:1;认不出语言的文件显示纯文本。`sm` 起 Finding 列表入口使用 `FileTextIcon` 图标加「代码差异」字样与动态可访问名称;`sm` 以下整个上半块是入口,链接只包标题,Review Run 入口使用 `ReaderIcon` 加「审查轨迹」;界面不使用「看这处」「看这一轮」等依赖视觉上下文的动作名称。diff 的旧 / 新行号列固定,代码列按可用宽度 soft wrap，续段悬挂缩进、与代码列对齐；续行仍属于同一个逻辑行,不重复行号,缩进与空格保留,侧滑自身不产生横向滚动。移动端关闭、Forge 外链、处置和 Reviewer 展开动作的触控区域至少 44px。该 Primitive Dialog 的 Portal 固定挂到 `PanelTheme` 内的 `#panel-portal`,确保 Themes 组件继承同一套颜色、字号和圆角变量。

### 10.3 AlertDialog

删除用户、角色、仓库、模型服务和其他不可逆动作使用 AlertDialog。文案明确对象、影响和恢复方式。不使用阻塞渲染线程的 `window.confirm`。

### 10.4 命令面板

⌘K / Ctrl+K 是一级入口，顶栏常驻。快捷键监听挂在 window 上，任意页面任意焦点都能唤起。面板是 584px 宽、`--v8-radius-panel` 圆角、`--v8-palette-bg` + blur(50px)、`--v8-shadow-palette` 的 Spotlight 材质。当前只收导航跳转——这是面板里唯一一类「知道目标名字就想直接过去」的动作；触发评审、注册仓库这类动作都要先选对象，进来也只是又一次跳转。底部显示 ↑↓ / ↵ / esc 三条键位提示，触屏（`pointer: coarse`）上隐藏——那里没有方向键也没有 esc。

`sm` 以下面板顶靠视口：整宽、顶边不倒角、顶部留 `env(safe-area-inset-top)`，列表高度上限收到 `100dvh` 减去搜索行，滚动发生在列表内。关闭键（44px）在搜索行右端，窄屏或触屏出现，鼠标宽屏上让位给 esc 提示；关闭后焦点回到顶栏的 ⌘K 入口。`sm` 起顶边距视口 `min(158px, 16dvh)`，高度不超出视口，装不下时列表自己滚。

### 10.5 Popover 与 Tooltip

- Popover 承载锚定的交互内容，例如筛选器和日期选择。
- 装着表单的 Popover 在页脚给一颗「取消」（`Popover.Close`），挨着提交键。触屏上点浮层外收起是唯一出口，而那个出口人看不见。
- Tooltip 只承载简短帮助、缩略内容全文和图标名称。
- 帮助提示按输入方式换浮层：粗指针（`(pointer: coarse)`）用点按打开的 Popover，细指针用 Tooltip。触屏上 Tooltip 只响应 hover 与键盘焦点，点按打不开，帮助文字读不到。
- 错误、后续步骤和关键状态直接显示在页面或 Dialog 内。
- 浮层内容通过 Portal 渲染，并继承 Theme。

## 11. 反馈与状态页面

| 场景 | 组件 | 内容要求 |
| --- | --- | --- |
| 页面加载 | Skeleton | 轮廓匹配真实内容，尺寸等于它替代的那块，数据到了不跳版 |
| 局部提交 | Spinner / Button loading | 保留按钮宽度，阻止重复提交 |
| 成功 | Callout 或局部状态 | 说明完成的对象和结果 |
| 警告 | Amber Callout | 说明影响和可执行下一步 |
| 错误 | Red Callout | 说明失败对象、原因和重试入口 |
| 空数据 | EmptyState | 说明当前为空和首个可执行动作 |
| 无搜索结果 | EmptyState | 显示筛选条件和清除入口 |
| 首次配置未完成 | SetupChecklist | 三步完成状态常显，只把当前未完成步骤做成入口 |

读取中给骨架块，不给「读取中…」那行字。空态不使用装饰性大图标，保留调用点原有的 `h1`/`h2`/`h3` 标题层级。错误标题和正文避免重复。动态反馈使用合适的 live region。

设计稿里没有空状态与分页组件，最接近空态的是单元格「—」，统一用 `text-text-disabled`。

## 12. 图标规则

- 通用图标统一来自 `@radix-ui/react-icons`。
- 常规尺寸沿用 Radix 的 15×15；顶栏搜索图标 14px，移动端 Tab 图标 21px，列表行状态图标 16px。
- 产品标记保留自绘 SVG：`Mark` 是三条错位短线，三个模型各看同一段改动，与 `index.html` 里内联成 data URI 的 favicon 是同一份图形。它只有无框一种形态：只出线条、线条用 `currentColor`，供顶栏与登录页放进自己的渐变方块里；再带一层外框就是方块套方块，外框和线条同色时整枚标记会消失。
- 装饰图标设置 `aria-hidden="true"`。
- 纯图标按钮提供 `aria-label` 与 Tooltip。
- 状态图标必须与状态文字共同出现。StatusBadge 固定五个图标：`InfoCircledIcon` / `StopwatchIcon` / `CheckCircledIcon` / `ExclamationTriangleIcon` / `CrossCircledIcon`。
- 已有文字能完整说明动作时，删除重复图标。
- 禁止使用 Emoji 和 Unicode 图形充当操作图标。
- 文本分隔符可保留普通字符；日期范围使用「至」。

建议统一语义映射：搜索、帮助、关闭、删除、编辑、复制、刷新、返回、展开、外链各固定一个图标，页面不得自行替换同义图标。

## 13. Themes 外产品组件

按以下顺序处理 Themes 未覆盖的需求：

1. 用现有 Theme 组件组合完成。
2. 用 v8 令牌实现共享产品组件。
3. 使用 Radix Primitive 补齐行为和无障碍能力。
4. 保留必要的第三方行为库，并包装为单一产品组件。
5. 调整功能形态，控制维护成本。

当前已经实现的 Themes 外产品组件：

- `PanelTheme`：全站唯一的 Theme 实例，四个 prop 不开放给调用方。
- `MasterListItem` 与 `MasterListItemText`：用 Slot 统一路由链接和页内按钮的主从当前项，集中处理蓝 tint 选中、伪元素左条、焦点与辅助文字对比度。
- `StatusBadge`：运行状态的唯一视觉出口，五种语义映射到 Radix Gray / Blue / Green / Amber / Red（`running` 占蓝那一档）。
- `CommandPalette` 与 `useCommandPalette`：全局 ⌘K 入口与 Spotlight 材质浮层，内部复用 `ui/command`。
- `PageHeader` / `PageBody`：页头与正文容器的唯一实现，统一标题层级、正文宽度与页尾留白。
- `Mark`：产品标记，与 favicon 同图形。
- `DateRangePicker`：包装 react-day-picker、Themes Popover 与 Calendar 行为适配，外部只处理起止日期。
- `EditableModelCombobox`：包装 cmdk、Themes TextField 与 Popover，外部只处理值、候选与选择结果。
- `EmptyState`：统一资源为空、筛选无结果和零权限状态，并保留调用点原有标题层级。
- `useDialogReturnFocus` 与 `visibleNavCurrentItem`：受控浮层的焦点返回。
- `theme-button.ts`：Radix Button 的类型适配出口，不增加组件、行为或 DOM。
- `Markdown`：agent 回复的 GFM 渲染(react-markdown + remark-gfm,`skipHtml`),元素映射到产品排版令牌,表格套横向滚动、链接新标签打开。GFM 的任务清单换成静态图标:已勾 `CheckCircledIcon` 走 `text-success-icon`、未勾 `CircleIcon` 走 `text-text-faint`,状态给读屏留一句「已完成」/「未完成」,那一项去掉圆点——浏览器画的灰方框既不是这套设计的材质,又长得像一个点不动的控件。代码块带一颗复制键(行内代码不带):指针设备浮在右上角、指到或聚焦才显,实底、边与阴影在键外那层容器上,键是 `ghost`、带 Tooltip;触屏与代码左右并排、独占右侧 44px、常显,不叠在代码上。
- `HelpTooltip`、`ModelComposer`、`SetupChecklist`：集中产品语义与跨页行为。
- `CardShell`：卡片外壳。Themes 的 Card 把圆角画在伪元素上，而卡片圆角随视口在 14 / 12 之间换档，所以壳走 utility + 令牌，壳里的通用件仍是 Themes 组件。
- `ConfirmDialog`：受控 AlertDialog 确认块的唯一实现，每个视觉细节都是显式 prop。
- `RailCard` 与 `ProductRail`（`src/product-rail.tsx`）：产品页与会话页共用的左栏及其三段式卡片。
- `ThinkingLevelPicker`：一处模型引用的思考档位控件，模型组合编辑器与辅助模型控件共用，只列这个模型支持的档位。
- `MermaidDiagram`：Markdown 里 mermaid 围栏的图卡与全屏缩放预览，mermaid 只由它动态加载（7.5）。

Calendar 与 Command 留在 `components/ui` 作为第三方行为适配层，只由对应产品组件或明确的搜索场景调用。简单展开继续直接组合 Collapsible Primitive。普通局部滚动使用原生 overflow；当前没有 Toast 与 ScrollArea 产品组件，关键结果留在页面内。

禁止页面深度覆盖 Radix 内部 DOM。共享组件只暴露产品需要的少量 variant 和 size。同一语义组件只有一个实现，禁止复制。

## 14. Tailwind 使用边界

- Tailwind 负责三类东西：外壳与页面布局（分栏、网格、局部滚动边界、断点显隐）、Themes 响应式 props 表达不了的布局切换、以及 v8 专有表面的材质（顶栏、移动端 Tab 栏、命令面板壳、运行详情面板壳、主从选中态、卡片外壳）。
- 这些表面只读 `@theme inline` 映射进来的 v8 令牌（`bg-surface`、`text-text-muted`、`border-line`、`shadow-card`、`rounded-lg`…），不写字面色值。需要毛玻璃底色这类没有 Tailwind 类的令牌时，写 `bg-[color:var(--v8-tabbar-bg)]` 而不是复制 rgba。
- Theme props 与 Radix 令牌负责常规组件的颜色、字号、间距、圆角、阴影和交互状态。Primitives 负责键盘、焦点、受控状态和 ARIA 行为。
- 页面不得用 Tailwind 覆盖 Themes 组件内部的 hover、focus、selected、disabled、loading 或 invalid 状态，也不得为同一语义另写一套 utility 外观。全站唯一的例外是会话输入区的发送键禁用态（7.5）：Themes 给实心键的禁用态在白底输入框里看不出还有这么一颗键。再要破例先改这一条，不在页面里自己开口子。
- 例外只有一处：命令面板与运行详情面板需要替换 Radix `Dialog.Content` 自带的定位、圆角与背景，那里用带 `!` 的 utility 覆盖 `Dialog.Content` 自身的类。这是覆盖组件根节点的公开 className，不是覆盖内部 DOM。
- 同一布局只能由 Themes 响应式 props 或 Tailwind 断点中的一套规则控制。
- **cascade layer 顺序固定为 `theme < base < radix < components < utilities`。** Radix Themes 样式必须从 `styles.css` 导入 `radix` layer，不得在 TSX 入口单独导入未分层样式，否则 `hidden` 与断点 display utility 盖不住 Card、Button、Table 的默认 display。令牌覆写本身不进任何 layer——未分层样式的优先级高于所有分层样式，天然盖过 `layer(radix)`，不需要 `!important`。新增样式入口或调整 layer 顺序时必须检查生产 CSS。

## 15. 部署交付验收清单

交付前在评审记录与模型服务两个代表页面验证（仓库注册表没有自己的页面，它的注册、配置与移除都在评审记录左栏上）：

1. 顶栏毛玻璃：滚动内容穿过顶栏时背景确实虚化，`--v8-chrome-bg` 下的文字与图标对比度仍达标；顶栏底边可见但不抢眼。
2. 导航指示条：激活项 3px 圆头蓝条左右各内缩 12px；激活与未激活切换时文字基线不上下跳；导航项上没有计数徽章；模型服务异常时琥珀点出现并有可访问名称。
3. 选中态与 hover 的组合：主从列表选中项是蓝 tint 底 + 左条 + 字重 650，鼠标扫过整列时选中项不换色，未选项 hover 是 `bg-sunken`；选中行的行内容与未选行左对齐（伪元素左条不占位）；焦点环不被相邻行裁切。
4. 移动端 Tab 栏：390px 下顶栏第二层收起、底部 Tab 栏出现；取前 4 个有权限的页面 + 「我的」；当前项蓝色并带 `aria-current`；安全区留白生效，Tab 栏不被 home indicator 压住。
5. 主按钮颜色：`accentColor="blue"` 下主按钮是 `--v8-accent` 蓝而不是近黑（确认没有误开 `highContrast`）；灰色次要按钮保留 `highContrast`，文字是 `--v8-text`；红色删除按钮实底走 `--v8-danger`，无底色的文字走 `--v8-danger-text`。
6. 命令面板：任意页面、输入框内外按 ⌘K / Ctrl+K 都能唤起；毛玻璃与内高光边可见；键盘上下选择时选中项是蓝色实底反白；Esc 关闭后焦点回到触发入口。390px 下面板顶靠视口、整宽、搜索行在最上，列表在自己内部滚动，搜索行右端的关闭键点一下就关；触屏上键位提示页脚不出现。
7. 三个断点：外壳在 `sm=640px` 切换（顶栏导航 ↔ 底部 Tab 栏）；运行详情面板在 `md=768px` 切换（底部抽屉 ↔ 右侧浮动面板）；主从双栏在 `lg=1024px` 切换。确认 640–1023px 仍为单层列表／详情且无拥挤，三个宽度均无页面横向溢出。
8. 状态语义色：成功、警告、错误徽章都是 soft tint 加图标加文字；警告图标是 `--v8-warning-icon`、文字是 `--v8-warning`，两者不混。
9. 字号阶梯：页标题 26px 一页一个、KPI 数字 30px、卡片区块标题 17px、正文 15px；页面里没有阶梯外的一次性字号（移动端 Tab 栏 11px 除外）。触屏上 `input` 与 `textarea` 至少 16px，聚焦时 iOS Safari 不改页面缩放。
10. 长列表的可视高度、局部滚动、粘性表头和批量操作栏；多步凭据 Dialog 的宽度、内容滚动和窄屏布局。
11. DateRangePicker、EditableModelCombobox 与 Theme 组件的视觉一致性和键盘操作。
12. TabNav 与 Router Link 的当前态、前进后退和刷新恢复；受控 Dialog / AlertDialog 关闭后的焦点返回，以及触发元素卸载后的稳定后备入口。

验收同时覆盖鼠标、键盘、窄屏、长中文名称、长模型标识、加载、错误、禁用与空数据。

**验收固定在部署实例使用 ego-browser，不在本机 dev 双进程上做。** 本机没有真 Gitea、没有已注册的仓库、没有模型凭据，面板上大半的屏在那里是空的；dev 双进程只用于实现时的即时反馈，不作为验收依据。实现期在 1440px 与 390px 抓的截图同理，不构成验收结论。

2026-08-24 在部署实例完成的那次验收针对上一方向（发布门禁看板：gray accent、深色实底选中态、左侧栏），不覆盖本方向。毛玻璃控制台的端到端验收按上述 12 条重做。

## 16. 实施约束

- 页面使用 Theme props、v8 令牌和共享产品组件；避免页面级视觉变体。
- 颜色只有一份事实来源：`src/styles.css` 的 `--v8-*`。新增颜色先加令牌，再在组件里引用；页面里不出现字面色值。
- 字号只用十一档令牌，不写 `text-[13px]` 这类一次性值。
- 同一语义组件只有一个实现，MasterListItem、StatusBadge、CommandPalette、PageHeader、PageBody、DateRangePicker、EditableModelCombobox、EmptyState 禁止复制。通用错误直接使用 Themes Callout，不再包装第二套视觉组件。
- 模型组合编辑器只有一份且只负责选择；配置模型服务、凭据、发现、刷新与补录一律回模型服务页。
- 弹窗草稿与底层页面状态分开存储。关闭弹窗不得重置底层选择。
- URL 可表达的页面状态写入路由；临时编辑状态留在组件内。
- 页面组件使用 `lazyRouteComponent` 按路由分块，代码与 loader 并行预载，占位由路由的 `pendingComponent` 画；同一页面模块的子路由共用一个动态模块入口。
- 新组件必须提供可访问名称、键盘行为、完整状态和响应式验证。
- `src/lib/` 的纯函数带单测（`pnpm --filter @multireviewer/web test`）；组件与视觉靠手测，由部署实例的端到端验收覆盖。
- 视觉改动在部署实例使用 ego-browser 完成端到端验收。
