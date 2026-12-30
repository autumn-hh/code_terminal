import { createContext, memo, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Brain, Check, ChevronRight, Copy, FileCode, ListChecks, Search, Terminal, Wrench, X } from "lucide-react";
import Markdown, { defaultUrlTransform, type Components } from "react-markdown";
import { invoke as hostInvoke } from "./tauriRuntime";
import { invoke, isTauri } from "@tauri-apps/api/core";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { copyTerminalText } from "./terminalClipboard";
import { groupActivities, messageImages, partsText, questionReply, searchActivities, statusText, toolOutput, type AsyncQuestion, type Change, type Item, type Turn } from "./chatActivities";
import "./chatMessages.css";
import { ChatImageViewer } from "./ChatImageViewer";

const ImageProject = createContext("");

export function ChatImage({ path, alt = "图片", projectId, zoomable }: { path: string; alt?: string; projectId?: string; zoomable?: boolean }) {
  const project = useContext(ImageProject);
  const id = projectId || project;
  return <ImagePreview key={id + "\0" + path} id={id} path={path} alt={alt} thumbnail={!!projectId && !zoomable} />;
}

function ImagePreview({ id, path, alt, thumbnail }: { id: string; path: string; alt: string; thumbnail: boolean }) {
  const [src, setSrc] = useState("");
  const [error, setError] = useState("");
  const [authorize, setAuthorize] = useState(false);
  const [pending, setPending] = useState(false);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const inline = /^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(path);
  const remote = /^https?:\/\//i.test(path);
  useEffect(() => {
    if (inline || remote || !id || !ref.current) return;
    let active = true;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(e => e.isIntersecting)) return;
      observer.disconnect();
      void hostInvoke<string>("codex_chat", { projectId: id, request: { action: "chatImage", path } })
        .then(data => { if (active) setSrc(data); })
        .catch(reason => {
          if (!active) return;
          if (isTauri() && String(reason).includes("不在当前项目和上传目录内")) setAuthorize(true);
          else setError(String(reason));
        });
    }, { rootMargin: "240px" });
    observer.observe(ref.current);
    return () => { active = false; observer.disconnect(); };
  }, [id, path, inline, remote]);
  async function loadLocal() {
    setPending(true);
    try {
      setSrc(await invoke<string>("preview_local_image", { projectId: id, path }));
      setAuthorize(false);
      setError("");
    } catch (reason) { setError(String(reason)); }
    finally { setPending(false); }
  }
  const url = inline ? path : src;
  const picture = url && !error && <img src={url} alt={alt} referrerPolicy="no-referrer"
    onError={() => setError(remote ? "网络图片加载失败" : "图片损坏或无法解码")} />;
  if (thumbnail) return <span ref={ref} className="chat-image" title={error || path}>{picture || alt}</span>;
  return <span ref={ref} className="chat-image" title={inline ? alt : path}>
    {authorize && <><bdi>{path}</bdi> <button type="button" disabled={pending} onClick={loadLocal}>
      {pending ? "等待授权…" : "预览本地图片"}</button></>}
    {remote && !picture && <><button type="button" onClick={() => { setError(""); setSrc(path); }}>
      加载网络图片 · <bdi>{path}</bdi></button> <a href={path} target="_blank" rel="noreferrer">打开链接</a></>}
    {error && <span role="status"> {error} · {alt}</span>}
    {picture ? <button type="button" className="chat-image-zoom" aria-label={"放大查看 " + alt}
      onClick={() => setOpen(true)}>{picture}</button> : !error && !authorize && !remote && alt}
    {open && <ChatImageViewer src={url} alt={alt} onClose={() => setOpen(false)} />}
  </span>;
}

export function CopyButton({ text, label }: { text: () => string; label: string }) {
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
  img: ({ src, alt }) => src ? <ChatImage path={decodeImagePath(src)} alt={alt || "图片"} /> : <span>{alt || "图片"}</span>,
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

function decodeImagePath(src: string) {
  if (/^https?:\/\//i.test(src)) return src;
  try { return decodeURIComponent(src); } catch { return src; }
}

export const MessageBody = memo(function MessageBody({ text }: { text: string }) {
  return (
    <div className="chat-markdown">
      <Markdown
        skipHtml
        urlTransform={(url, key) => key === "src" && /^(?:[a-z]:[\\/]|data:image\/(?:png|jpeg|gif|webp);base64,)/i.test(url) ? url : defaultUrlTransform(url)}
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
    <section className="chat-file-diff">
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
  const readingOffset = useRef<number>();
  const reasoning = item.type === "reasoning";
  return (
    <details className={reasoning ? "chat-activity chat-reasoning" : "chat-activity"}
      onToggle={(event) => {
        const details = event.currentTarget;
        setOpen(details.open);
        if (details.open || readingOffset.current === undefined) return;
        const log = details.closest<HTMLElement>(".chat-log");
        if (log) log.scrollTop += details.getBoundingClientRect().top - log.getBoundingClientRect().top - readingOffset.current;
        readingOffset.current = undefined;
      }}>
      <summary onClick={event => {
        if (!reasoning || open) return;
        const log = event.currentTarget.closest<HTMLElement>(".chat-log");
        if (log) readingOffset.current = event.currentTarget.getBoundingClientRect().top - log.getBoundingClientRect().top;
      }}>
        {icon}
        <span title={title}>{title}</span>
        {item.status && <small data-status={item.status}>{statusText[item.status] || item.status}</small>}
        {item.durationMs != null && <small>{(item.durationMs / 1000).toFixed(1)} s</small>}
        {reasoning && open && <small>收起</small>}
        <ChevronRight size={14} />
      </summary>
      {open && <div className="chat-activity-body">{children}
        {reasoning && <button type="button" className="chat-copy" onClick={event => {
          const details = event.currentTarget.closest("details");
          if (details) {
            details.open = false;
            details.querySelector("summary")?.focus({ preventScroll: true });
          }
        }}>收起思考摘要</button>}
      </div>}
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
    case "imageView":
      return item.path ? <ChatImage path={item.path} /> : null;
    case "imageGeneration": {
      const path = typeof item.result === "string" && item.result
        ? (item.result.startsWith("data:") ? item.result : "data:image/png;base64," + item.result)
        : item.savedPath;
      return path ? <ChatImage path={path} alt="生成的图片" /> : null;
    }
    case "userMessage":
    case "agentMessage": {
      const user = item.type === "userMessage";
      const text = user ? partsText(item.content?.filter(part => typeof part === "string" || part.type !== "image" || !part.url) as Item["content"]) : item.text;
      const images = user ? messageImages(item.content) : [];
      if (!text && !images.length) return null;
      return (
        <article className={user ? "chat-question" : "chat-answer"} aria-label={user ? "你" : "助手"}>
          {user ? <div>{text?.split("\n").filter(line => !images.includes(line.trim())).join("\n")}
            {images.map((path, index) => <ChatImage key={index} path={path} />)}</div> : <MessageBody text={text ?? ""} />}
          <footer>
            <CopyButton text={() => text ?? ""} label="复制消息" />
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

type Answer = (text: string, onSuccess: () => void) => void;

function QuestionForm({ questions, answer, disabled }: { questions: AsyncQuestion[]; answer: Answer; disabled?: boolean }) {
  const [values, setValues] = useState<string[]>([]);
  const [sent, setSent] = useState(false);
  const [selected, setSelected] = useState<Record<number, number>>({});
  const text = questionReply(questions, values);
  function choose(i: number, value: string, option = -1) {
    setSelected(old => ({ ...old, [i]: option }));
    const next = values.slice();
    next[i] = value;
    setValues(next);
  }
  if (sent) return <div className="chat-event" role="status">已提交回答<pre>{text}</pre></div>;
  return <form className="chat-approval chat-questions" onSubmit={event => {
    event.preventDefault();
    if (text && !disabled) answer(text, () => setSent(true));
  }}>
    {questions.map((q, i) => <fieldset key={i} disabled={disabled}>
      <legend>{q.title}</legend>
      {q.options?.map((option, j) => <label key={j}>
        <input type="radio" name={"answer-" + i} checked={selected[i] === j} onChange={() => choose(i, option, j)} />
        {option}
      </label>)}
      <input aria-label={q.title + " 自填回答"} placeholder="也可以直接填写回答" value={selected[i] >= 0 ? "" : values[i] ?? ""}
        onChange={e => choose(i, e.target.value)} />
    </fieldset>)}
    <button className="chat-primary" disabled={!text || disabled}>提交回答</button>
  </form>;
}

function turnMessages(turn: Turn, answer?: Answer, disabled?: boolean) {
  const rows = groupActivities(turn.items);
  const running = turn.status === "inProgress";
  const messages: ReactNode[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const next = rows[i + 1];
    if (!Array.isArray(row) && row.type === "agentMessage" && row.questions?.length && answer) {
      messages.push(<QuestionForm key={row.id} questions={row.questions} answer={answer} disabled={disabled} />);
      continue;
    }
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

export function ChatMessages({ turns, answer, disabled, projectId }: { turns: Turn[]; answer?: Answer; disabled?: boolean; projectId: string }) {
  return (
    <ImageProject.Provider value={projectId}>
    <div className="chat-messages">
      {turns.map((turn) => (
        <section key={turn.id} className="chat-turn">
          {turnMessages(turn, turn === turns[turns.length - 1] && !["failed", "interrupted"].includes(turn.status) ? answer : undefined, disabled)}
          {turn.status === "interrupted" && <p className="chat-event">已中断</p>}
          {turn.status === "failed" && (
            <p className="chat-event" role="alert">
              {turn.error?.message || "本轮执行失败"}
            </p>
          )}
        </section>
      ))}
    </div>
    </ImageProject.Provider>
  );
}
