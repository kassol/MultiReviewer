import {
  CheckCircledIcon,
  CheckIcon,
  CircleIcon,
  CopyIcon,
  Cross2Icon,
} from "@radix-ui/react-icons";
import { IconButton, Tooltip } from "@radix-ui/themes";
import { memo, type ComponentProps } from "react";
import ReactMarkdown, { type Components, type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";

import { MermaidDiagram } from "@/components/mermaid-diagram";
import { useCopyFeedback } from "@/lib/use-copy-feedback";
import { cn } from "@/lib/utils";

/** 一个围栏的源码原文与它是不是 ```mermaid。空围栏没有文字子节点,`text` 即空串。 */
function fenceSource(node: ExtraProps["node"]): { text: string; mermaid: boolean } {
  const fence = node?.children[0];
  if (fence === undefined || fence.type !== "element" || fence.tagName !== "code") {
    return { text: "", mermaid: false };
  }
  const names = fence.properties["className"];
  const text = fence.children[0];
  return {
    text: text?.type === "text" ? text.value : "",
    mermaid: Array.isArray(names) && names.includes("language-mermaid"),
  };
}

/**
 * 代码块与它的复制键。指针设备上键浮在右上角、指到才显,实底——代码会从它下面横向滚过;触屏
 * 与代码左右并排、常显:单行代码块只有约 41px 高,44px 的键叠上去会盖住整行。定位、实底与显隐
 * 都由键外面那层容器承担,键的状态外观归 Themes。
 */
function CodeBlock({
  source,
  article,
  className,
  ...props
}: ComponentProps<"pre"> & { source: string; article: boolean }) {
  const { copied, failed, copy } = useCopyFeedback({ resetFailed: true });
  // 语法树里的源码总带着末尾那个换行,它是围栏的一部分,不是代码的。
  const code = source.replace(/\n$/, "");
  const Icon = copied ? CheckIcon : failed ? Cross2Icon : CopyIcon;
  return (
    <div className="group/code relative my-2 rounded-lg border border-line bg-sunken first:mt-0 last:mb-0 pointer-coarse:flex pointer-coarse:items-start">
      <pre
        {...props}
        className={cn(
          "min-w-0 flex-1 overflow-x-auto font-mono text-xs",
          // 围栏里的 code 由外层画底:行内 code 那套灰底、内边距与缩小的字号在这里清掉。不按
          // `language-` 前缀认围栏——没写语言的围栏没有它,每一行会各套一块灰底。
          "[&>code]:rounded-none [&>code]:bg-transparent [&>code]:p-0 [&>code]:text-[length:inherit]",
          article ? "p-4" : "p-3",
          className,
        )}
      />
      {code === "" ? null : (
        <>
          <div
            className={cn(
              "flex shrink-0 items-center justify-center pointer-coarse:size-11",
              "pointer-fine:absolute pointer-fine:top-1.5 pointer-fine:right-1.5 pointer-fine:size-6 pointer-fine:rounded-md pointer-fine:border pointer-fine:border-card-line pointer-fine:bg-surface pointer-fine:shadow-control pointer-fine:transition-opacity",
              copied || failed
                ? null
                : "pointer-fine:opacity-0 pointer-fine:group-focus-within/code:opacity-100 pointer-fine:group-hover/code:opacity-100",
            )}
          >
            <Tooltip content="复制代码">
              <IconButton
                type="button"
                size="1"
                variant="ghost"
                color={copied ? "green" : failed ? "red" : "gray"}
                aria-label={copied ? "已复制" : failed ? "复制失败" : "复制代码"}
                // ghost 的内边距算在 44px 地板之外,不收进来触屏上会到 52px、压住代码与外框。
                className="box-border"
                onClick={() => void copy(code)}
              >
                <Icon aria-hidden />
              </IconButton>
            </Tooltip>
          </div>
          <span role="status" className="sr-only">
            {copied ? "已复制" : failed ? "复制失败" : ""}
          </span>
        </>
      )}
    </div>
  );
}

/**
 * 两档排版:`chat` 是对话流里的密度,`article` 是阅读视图(`ReplyReader`)里的密度——字号上提
 * 一档、行距放宽,长文一次性读下去不费眼。两档各自的 `Components` 表在下面按需要构建,
 * 只有类名不同,mermaid 与行内 code 的处理两档共用。
 */
function markdownComponents(size: "chat" | "article"): Components {
  const article = size === "article";
  return {
    p: ({ node: _node, className, ...props }) => (
      <p
        {...props}
        className={cn(
          "break-words first:mt-0 last:mb-0",
          article ? "my-3 text-xl leading-[1.7]" : "my-2 text-lg",
          className,
        )}
      />
    ),
    h1: ({ node: _node, className, ...props }) => (
      <h1
        {...props}
        className={cn(
          "font-bold first:mt-0",
          article ? "mt-6 mb-2 text-4xl" : "mt-3 mb-1.5 text-2xl",
          className,
        )}
      />
    ),
    h2: ({ node: _node, className, ...props }) => (
      <h2
        {...props}
        className={cn(
          "font-bold first:mt-0",
          article ? "mt-6 mb-2 text-3xl" : "mt-3 mb-1.5 text-xl",
          className,
        )}
      />
    ),
    h3: ({ node: _node, className, ...props }) => (
      <h3
        {...props}
        className={cn(
          "font-bold first:mt-0",
          article ? "mt-6 mb-2 text-2xl" : "mt-2.5 mb-1 text-lg",
          className,
        )}
      />
    ),
    ul: ({ node: _node, className, ...props }) => (
      <ul
        {...props}
        className={cn(
          "list-disc pl-5 first:mt-0 last:mb-0",
          article ? "my-3 text-xl leading-[1.7]" : "my-2",
          className,
        )}
      />
    ),
    ol: ({ node: _node, className, ...props }) => (
      <ol
        {...props}
        className={cn(
          "list-decimal pl-5 first:mt-0 last:mb-0",
          article ? "my-3 text-xl leading-[1.7]" : "my-2",
          className,
        )}
      />
    ),
    // GFM 的任务清单项自带 `task-list-item`:圆点与前面那颗勾重复说同一件事,去掉圆点。
    li: ({ node: _node, className, ...props }) => (
      <li
        {...props}
        className={cn(
          "break-words",
          article ? "my-1 text-xl leading-[1.7]" : "my-0.5 text-lg",
          // 任务清单项悬挂缩进:图标挂在左边那一格,文字折行后与第一行对齐,不钻到图标下面。
          typeof className === "string" && className.includes("task-list-item")
            ? "relative -ml-5 list-none pl-6"
            : "",
          className,
        )}
      />
    ),
    /*
     * 任务清单的勾选框。GFM 给的是一个 `disabled` 的原生 checkbox——浏览器画的灰方框既不是
     * 这套设计的材质,又长得像一个点不动的控件。换成静态图标,状态给读屏留一句话。
     */
    input: ({ node: _node, type, checked, ...props }: ComponentProps<"input"> & { node?: unknown }) => {
      if (type !== "checkbox") return <input {...props} type={type} checked={checked} />;
      const Icon = checked === true ? CheckCircledIcon : CircleIcon;
      return (
        // 状态挂在图标自己的 `aria-label` 上,不另放一个 `sr-only` 的 span:它是绝对定位的,
        // 夹在带滚动的弹窗里会按弹窗外层定位、落在几千像素之下,把外层也撑出一条滚动条
        // (spec 弹窗因此双层滚动、标题被滚走)。
        <Icon
          role="img"
          aria-label={checked === true ? "已完成" : "未完成"}
          className={cn(
              "absolute top-[0.3em] left-0",
              checked === true ? "text-success-icon" : "text-text-disabled",
            )}
        />
      );
    },
    strong: ({ node: _node, className, ...props }) => (
      <strong {...props} className={cn("font-semibold", className)} />
    ),
    a: ({ node: _node, className, ...props }) => (
      <a
        {...props}
        target="_blank"
        rel="noreferrer"
        className={cn("break-all text-primary underline underline-offset-2", className)}
      />
    ),
    blockquote: ({ node: _node, className, ...props }) => (
      <blockquote
        {...props}
        className={cn("my-2 border-l-2 border-line pl-3 text-text-secondary", className)}
      />
    ),
    hr: ({ node: _node, className, ...props }) => (
      <hr {...props} className={cn("my-3 border-line", className)} />
    ),
    pre: ({ node, ...props }) => {
      const { text, mermaid } = fenceSource(node);
      const block = <CodeBlock {...props} source={text} article={article} />;
      return mermaid && text !== "" ? <MermaidDiagram code={text} source={block} /> : block;
    },
    // 行内 code 套灰底;围栏里的那一份由上面 `CodeBlock` 清掉。
    code: ({ node: _node, className, ...props }: ComponentProps<"code"> & { node?: unknown }) => (
      <code
        {...props}
        className={cn(
          // 行内 code 的字号跟着它所在那一行走(`0.9em`):写死一档会让它在标题里显得过小、
          // 在小字里显得过大。`Statement` 那一处同值。
          "rounded-chip bg-fill px-1 py-0.5 font-mono text-[0.9em]",
          className,
        )}
      />
    ),
    table: ({ node: _node, className, ...props }) => (
      <div className="my-2 min-w-0 overflow-x-auto">
        <table {...props} className={cn("border-collapse text-base", className)} />
      </div>
    ),
    th: ({ node: _node, className, ...props }) => (
      <th
        {...props}
        className={cn("border border-line bg-sunken px-2 py-1 text-left text-sm font-bold", className)}
      />
    ),
    td: ({ node: _node, className, ...props }) => (
      <td {...props} className={cn("border border-line px-2 py-1 align-top", className)} />
    ),
  };
}

/** 两档排版各自的 `Components` 表在模块加载时建好一次,`size` 只用来挑一张——不必每次渲染
    重新拼一遍类名。 */
const CHAT_COMPONENTS = markdownComponents("chat");
const ARTICLE_COMPONENTS = markdownComponents("article");

/**
 * agent 回复的 Markdown 渲染(spec #329 的会话页)。模型交出来的正文带标题、列表、代码块与
 * 表格,原样摊成纯文本读不动;这里把 GFM 映射到产品排版令牌。`skipHtml`:内嵌 HTML 一律
 * 丢掉,模型的文字不是可信 HTML。
 *
 * 流式生成时同一段文字每帧重渲一次,半截的代码围栏或表格 react-markdown 也能给出合法结果。
 *
 * 包一层 `memo`:正文没变就不重新解析。会话页一屏几十条回复,外层随便一次重渲染(来一帧流式
 * 文字、展开一条)都把每一条重解析一遍的话,主线程一次要占几百毫秒。
 *
 * `size="article"`(阅读视图 `ReplyReader` 用):字号上提一档、行距放宽,宽度随容器
 * ——长文当文章读,不是当聊天气泡读。默认 `"chat"`,对话流里的密度不变。
 */
export const Markdown = memo(function Markdown({
  text,
  className,
  size = "chat",
}: {
  text: string;
  className?: string;
  size?: "chat" | "article";
}) {
  return (
    <div className={cn("min-w-0", className)}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        components={size === "article" ? ARTICLE_COMPONENTS : CHAT_COMPONENTS}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
