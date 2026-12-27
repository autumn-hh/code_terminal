import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { Brain, Check, ChevronRight, Copy, FileCode, ListChecks, Search, Terminal, Wrench, X } from "lucide-react";
import Markdown, { type Components } from "react-markdown";
import { invoke, isTauri } from "@tauri-apps/api/core";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { copyTerminalText } from "./terminalClipboard";
import { groupActivities, partsText, searchActivities, statusText, toolOutput, type Change, type Item, type Turn } from "./chatActivities";
import "./chatMessages.css";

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
  return (
    <>
      {item.arguments != null && <pre>{JSON.stringify(item.arguments, null, 2)}</pre>}
      <pre>{toolOutput(item)}</pre>
    </>
  );
}

const Message = memo(function Message({ item, children }: { item: Item; children?: ReactNode }) {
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
            {children}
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

function ToolGroup({ items, running }: { items: Item[]; running: boolean }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const results = open ? searchActivities(items, query) : [];
  const failed = items.filter(item => item.status === "failed" || (item.exitCode != null && item.exitCode !== 0)).length;
  const active = running && items.some(item => item.status === "inProgress");
  return (
    <details className="chat-activity chat-tool-group" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>
        <ListChecks size={15} />
        <span>执行记录 · {items.length} 条</span>
        {active && <small>执行中</small>}
        {failed > 0 && <small data-status="failed">失败 {failed}</small>}
        <ChevronRight size={14} />
      </summary>
      {open && <div className="chat-tool-body">
        <label className="chat-tool-search">
          <Search size={14} />
          <input type="search" aria-label="搜索本组执行记录" placeholder="搜索命令、工具、文件或输出"
            value={query} onChange={event => setQuery(event.target.value)} />
          <small aria-live="polite">{results.length} / {items.length}</small>
        </label>
        <div className="chat-tool-results">
          {results.map(item => <Message key={item.id} item={item} />)}
          {!results.length && <p className="chat-event">本组没有匹配的记录</p>}
        </div>
      </div>}
    </details>
  );
}

function turnMessages(turn: Turn) {
  const rows = groupActivities(turn.items);
  const running = turn.status === "inProgress";
  const messages: ReactNode[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const next = rows[i + 1];
    if (Array.isArray(row)) {
      messages.push(<ToolGroup key={row[0].id} items={row} running={running} />);
    } else if (row.type === "agentMessage" && row.text && Array.isArray(next)) {
      messages.push(
        <Message key={row.id} item={row}>
          <ToolGroup key={next[0].id} items={next} running={running} />
        </Message>
      );
      i++;
    } else {
      messages.push(<Message key={row.id} item={row} />);
    }
  }
  return messages;
}

export function ChatMessages({ turns }: { turns: Turn[] }) {
  return (
    <div className="chat-messages">
      {turns.map((turn) => (
        <section key={turn.id} className="chat-turn">
          {turnMessages(turn)}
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
