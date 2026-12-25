import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { Brain, Check, ChevronRight, Copy, FileCode, ListChecks, Terminal, Wrench, X } from "lucide-react";
import Markdown, { type Components } from "react-markdown";
import { invoke, isTauri } from "@tauri-apps/api/core";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { copyTerminalText } from "./terminalClipboard";
import "./chatMessages.css";

// Only fields displayed by the client. New app-server item types are ignored.
type TextPart = { type: string; text?: string; path?: string; name?: string };
type Change = { path: string; diff: string; kind: { type: string; move_path?: string | null } };
type Item = {
  id: string;
  type: string;
  status?: string;
  text?: string;
  content?: TextPart[] | string[];
  summary?: string[];
  command?: string;
  aggregatedOutput?: string | null;
  exitCode?: number | null;
  changes?: Change[];
  server?: string;
  tool?: string;
  name?: string;
  arguments?: unknown;
  result?: { content?: TextPart[]; structuredContent?: unknown } | null;
  error?: { message?: string } | null;
  contentItems?: TextPart[] | null;
  output?: string | TextPart[];
  query?: string;
  review?: string;
  durationMs?: number | null;
  completedAtMs?: number | null;
};

type Turn = { id: string; items: Item[]; status: string; error?: { message?: string } | null };

function CopyButton({ text, label }: { text: () => string; label: string }) {
  const [state, setState] = useState<"ready" | "done" | "failed">("ready");
  useEffect(() => {
    if (state === "ready") return;
    const timer = window.setTimeout(() => setState("ready"), 1800);
    return () => window.clearTimeout(timer);
  }, [state]);
  const Icon = state === "ready" ? Copy : state === "done" ? Check : X;
  const title = state === "ready" ? label : state === "done" ? "已复制" : "复制失败，请手动复制";
  return (
    <button
      type="button"
      className="chat-copy"
      aria-label={title}
      title={title}
      onClick={() =>
        void copyTerminalText(text()).then(
          () => setState("done"),
          () => setState("failed"),
        )
      }
    >
      <Icon size={15} aria-hidden="true" />
      {state !== "ready" && <span role="status">{title}</span>}
    </button>
  );
}

function CodeBlock({ children, language }: { children?: ReactNode; language?: string }) {
  const code = useRef<HTMLPreElement>(null);
  return (
    <div className="chat-code">
      <div className="chat-code-toolbar">
        <span>{language || "代码"}</span>
        <CopyButton label="复制代码" text={() => code.current?.textContent?.replace(/\n$/, "") ?? ""} />
      </div>
      <pre ref={code}>{children}</pre>
    </div>
  );
}

const markdownComponents: Components = {
  pre({ node, children }) {
    const code = node?.children[0];
    const classes = code?.type === "element" ? code.properties.className : null;
    const language = Array.isArray(classes)
      ? classes
          .map(String)
          .find((name) => name.startsWith("language-"))
          ?.slice(9)
      : undefined;
    return <CodeBlock language={language}>{children}</CodeBlock>;
  },
  table: ({ children }) => (
    <div className="chat-table">
      <table>{children}</table>
    </div>
  ),
  img: ({ alt }) => <span>〔图片{alt ? " · " + alt : ""}〕</span>,
  a: ({ href, children }) =>
    href && /^https?:\/\//i.test(href) ? (
      <a
        href={href}
        rel="noopener noreferrer"
        target="_blank"
        onClick={(event) => {
          if (!isTauri() || event.defaultPrevented) return;
          event.preventDefault();
          void invoke("open_external_web_url", { url: event.currentTarget.href }).catch(() => {
            window.alert("无法打开默认浏览器，请右键复制链接后在浏览器中打开。");
          });
        }}
      >
        {children}
      </a>
    ) : (
      <span>
        {children}
        {href && href !== children && <code> {href}</code>}
      </span>
    ),
};

export const MessageBody = memo(function MessageBody({ text }: { text: string }) {
  return (
    <div className="chat-markdown">
      <Markdown
        skipHtml
        components={markdownComponents}
        remarkPlugins={[remarkGfm]}
        rehypePlugins={text.length < 80000 ? [rehypeHighlight] : []}
      >
        {text}
      </Markdown>
    </div>
  );
});

function partsText(parts?: TextPart[] | string[] | null) {
  return (
    parts
      ?.map((part) => {
        if (typeof part === "string") return part;
        if (typeof part?.text === "string") return part.text;
        if (part?.name || part?.path) return part.name || part.path;
        return /audio/i.test(part?.type) ? "〔音频〕" : /image/i.test(part?.type) ? "〔图片〕" : "";
      })
      .filter(Boolean)
      .join("\n") ?? ""
  );
}

function FileDiff({ change }: { change: Change }) {
  const kind = change.kind?.type;
  const label = kind === "add" ? "新增" : kind === "delete" ? "删除" : "修改";
  return (
    <section className="chat-file">
      <strong>
        {label} · {change.path}
        {change.kind?.move_path && " → " + change.kind.move_path}
      </strong>
      <CodeBlock language="diff">
        {change.diff.split("\n").map((line, index, lines) => (
          <span
            key={index}
            className={line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : undefined}
          >
            {line}
            {index < lines.length - 1 ? "\n" : ""}
          </span>
        ))}
      </CodeBlock>
    </section>
  );
}

const statusText: Record<string, string> = {
  inProgress: "执行中",
  completed: "完成",
  failed: "失败",
  declined: "已拒绝",
  interrupted: "已中断",
};

function Activity({
  item,
  title,
  icon,
  children,
}: {
  item: Item;
  title: string;
  icon: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details className="chat-activity" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        {icon}
        <span title={title}>{title}</span>
        {item.status && <small data-status={item.status}>{statusText[item.status] || item.status}</small>}
        {item.durationMs != null && <small>{(item.durationMs / 1000).toFixed(1)} s</small>}
        <ChevronRight size={14} />
      </summary>
      {open && <div className="chat-activity-body">{children}</div>}
    </details>
  );
}

function ToolResult({ item }: { item: Item }) {
  const result =
    typeof item.output === "string"
      ? item.output
      : partsText(item.output ?? item.contentItems ?? item.result?.content);
  return (
    <>
      {item.arguments != null && <pre>{JSON.stringify(item.arguments, null, 2)}</pre>}
      <pre>
        {item.error?.message ||
          result ||
          JSON.stringify(item.result?.structuredContent, null, 2) ||
          item.tool ||
          item.name}
      </pre>
    </>
  );
}

const Message = memo(function Message({ item }: { item: Item }) {
  switch (item.type) {
    case "userMessage":
    case "agentMessage": {
      const user = item.type === "userMessage";
      const text = user ? partsText(item.content) : item.text;
      if (!text) return null;
      return (
        <article className={user ? "chat-question" : "chat-answer"} aria-label={user ? "你" : "助手"}>
          {user ? <div>{text}</div> : <MessageBody text={text} />}
          <footer>
            <CopyButton text={() => text} label="复制消息" />
            {item.completedAtMs != null && (
              <time>
                {new Date(item.completedAtMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
              </time>
            )}
          </footer>
        </article>
      );
    }
    case "reasoning": {
      const summary = item.summary?.join("\n\n");
      return summary ? (
        <Activity item={item} title="思考摘要" icon={<Brain size={15} />}>
          <MessageBody text={summary} />
        </Activity>
      ) : null;
    }
    case "plan":
      return (
        <Activity item={item} title="执行计划" icon={<ListChecks size={15} />}>
          <MessageBody text={item.text ?? ""} />
        </Activity>
      );
    case "commandExecution":
      return (
        <Activity item={item} title={item.command || "执行命令"} icon={<Terminal size={15} />}>
          <pre>{item.command}</pre>
          {item.aggregatedOutput && <pre>{item.aggregatedOutput}</pre>}
          {item.exitCode != null && <small>退出码 {item.exitCode}</small>}
        </Activity>
      );
    case "fileChange":
      return (
        <Activity
          item={item}
          title={"文件变更 · " + (item.changes?.length ?? 0)}
          icon={<FileCode size={15} />}
        >
          {item.changes?.map((change, index) => <FileDiff key={index} change={change} />)}
        </Activity>
      );
    case "mcpToolCall":
    case "dynamicToolCall":
    case "functionCallOutput":
    case "collabAgentToolCall":
      return (
        <Activity
          item={item}
          title={[item.server, item.tool || item.name].filter(Boolean).join(" · ") || "工具调用"}
          icon={<Wrench size={15} />}
        >
          <ToolResult item={item} />
        </Activity>
      );
    case "webSearch":
      return <p className="chat-event">搜索 · {item.query}</p>;
    case "contextCompaction":
      return <p className="chat-event">上下文已压缩</p>;
    case "enteredReviewMode":
    case "exitedReviewMode":
      return <MessageBody text={item.review ?? ""} />;
    default:
      return null;
  }
});

export function ChatMessages({ turns }: { turns: Turn[] }) {
  return (
    <div className="chat-messages">
      {turns.map((turn) => (
        <section key={turn.id} className="chat-turn">
          {turn.items.map((item) => (
            <Message key={item.id} item={item} />
          ))}
          {turn.status === "interrupted" && <p className="chat-event">已中断</p>}
          {turn.status === "failed" && (
            <p className="chat-event" role="alert">
              {turn.error?.message || "本轮执行失败"}
            </p>
          )}
        </section>
      ))}
    </div>
  );
}
