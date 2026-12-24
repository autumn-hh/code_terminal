import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Paperclip, ShieldCheck, Square, X } from "lucide-react";
import { invoke, uploadAttachment } from "./tauriRuntime";
import { ChatMessages } from "./ChatMessages";
import { ChatApproval } from "./ChatApproval";
import { mergeTurn, receive, type ChatEvent, type Stream, type Turn } from "./chatStream";
import type { Project } from "./types";
import "./codexChat.css";

const providers = { codex: "Codex", claude: "Claude Code", dsh: "DeepSeek Harness", grok: "Grok" };
type Provider = keyof typeof providers;
const levels: Record<string, string> = {
  none: "关闭",
  minimal: "最低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "超高",
  max: "最高",
};
type Model = {
  model: string;
  hidden: boolean;
  supportedReasoningEfforts?: { reasoningEffort: string }[];
  defaultReasoningEffort?: string;
};
function preference(key: string, value?: string) {
  try {
    if (value !== undefined) localStorage.setItem(key, value);
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}
type Snapshot = {
  effort?: string;
  sessionId: string;
  thread: { id: string; turns: Turn[] };
  model: string;
  sandbox: { type: string };
  activeTurnId?: string;
  pending?: Stream["pending"];
  cursor?: number;
};
type Batch = { events: ChatEvent[]; cursor: number; gap: boolean };
type Connection = { sessionId: string; threadId: string; sandbox: string };
const empty: Stream = { threadId: "", turns: [], pending: [] };

export interface ChatTarget {
  projectId: string;
  provider?: Provider;
  threadId?: string;
  title?: string;
  serial: number;
}
export interface ChatStatus {
  provider?: Provider;
  busy: boolean;
  threadId?: string;
  pending: boolean;
}

function cached(key: string): Connection | null {
  try {
    return JSON.parse(sessionStorage.getItem(key) || "null");
  } catch {
    return null;
  }
}
function remember(key: string, value?: Connection) {
  try {
    if (value) sessionStorage.setItem(key, JSON.stringify(value));
    else sessionStorage.removeItem(key);
  } catch {
    /* Storage can be disabled in a WebView. */
  }
}

export function CodexChat({
  project,
  target,
  visible,
  onStatus,
  onFinish,
  onTerminal,
}: {
  project: Project;
  target?: ChatTarget;
  visible: boolean;
  onStatus: (status: ChatStatus) => void;
  onFinish: () => void;
  onTerminal: (threadId: string) => void;
}) {
  const base = "code-terminal.chat." + project.id;
  const [provider, setProvider] = useState<Provider>(() => {
    const saved = preference(base + ".provider");
    return (
      target?.provider ??
      (target?.threadId || !Object.prototype.hasOwnProperty.call(providers, saved)
        ? "codex"
        : (saved as Provider))
    );
  });
  const [installed, setInstalled] = useState<string[]>();
  const codex = provider === "codex";
  const name = providers[provider];
  const key = codex ? base : base + "." + provider;
  const [effort, setEffort] = useState(() => preference(key + ".effort"));
  const [stream, setStream] = useState<Stream>(empty);
  const [session, setSession] = useState("");
  const [draft, setDraft] = useState("");
  const [paths, setPaths] = useState<string[]>([]);
  const [model, setModel] = useState("");
  const [models, setModels] = useState<Model[]>([]);
  const selected = models.find((m) => m.model === model);
  const options = codex
    ? (selected?.supportedReasoningEfforts?.map((e) => e.reasoningEffort) ?? [
        "low",
        "medium",
        "high",
        "xhigh",
      ])
    : provider === "claude"
      ? ["low", "medium", "high", "xhigh", "max"]
      : provider === "grok"
        ? ["low", "medium", "high"]
        : [];
  const chosen = options.includes(effort) ? effort : "";
  const available = codex
    ? models.map((m) => m.model)
    : provider === "claude"
      ? ["", "sonnet", "opus", "haiku"]
      : [];
  const missing = installed && !installed.includes(provider);
  const [sandbox, setSandbox] = useState("workspace-write");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [offline, setOffline] = useState("");
  const [retry, setRetry] = useState(0);
  const [below, setBelow] = useState(false);
  const log = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const upload = useRef<HTMLInputElement>(null);
  const following = useRef(true);
  const cursor = useRef(0);
  const connection = useRef("");
  const locked = useRef(false);
  const current = useRef({ onFinish, onStatus });
  current.current = { onFinish, onStatus };
  const call = <T,>(request: object) =>
    invoke<T>("codex_chat", { projectId: project.id, request: { ...request, provider } });
  useEffect(() => {
    void call<string[]>({ action: "providers" })
      .then(setInstalled)
      .catch(() => {});
  }, []);
  const active = stream.active;
  const prompt = stream.pending[0];
  const threadId = stream.threadId || (codex ? target?.threadId : undefined) || "";
  const live = useRef(false);
  live.current = !!active || busy;
  useEffect(() => {
    current.current.onStatus({
      provider,
      busy: !!active || busy,
      threadId: codex ? threadId : undefined,
      pending: !!prompt,
    });
  }, [active, busy, threadId, prompt, provider]);

  function adopt(data: Snapshot) {
    const { sessionId, thread } = data;
    connection.current = sessionId;
    cursor.current = data.cursor ?? 0;
    remember(key, {
      sessionId,
      threadId: thread.id,
      sandbox: data.sandbox.type === "readOnly" ? "read-only" : "workspace-write",
    });
    try {
      localStorage.setItem(key + ".sandbox." + thread.id, data.sandbox.type);
    } catch {
      // Some WebViews disable persistent storage.
    }
    setSession(sessionId);
    setStream({
      threadId: thread.id,
      turns: thread.turns ?? [],
      pending: data.pending ?? [],
      active: data.activeTurnId,
    });
    if (codex || data.thread.turns?.length) setModel(data.model);
    setSandbox(data.sandbox.type === "readOnly" ? "read-only" : "workspace-write");
    setOffline("");
    if (!codex) return;
    void call<{ data: Model[] }>({ action: "models", sessionId })
      .then((result) => {
        if (connection.current === sessionId) setModels(result.data.filter((m) => !m.hidden));
      })
      .catch(() => setModels([]));
  }

  // Delay opening until after React StrictMode's throwaway mount.
  useEffect(() => {
    let gone = false;
    const saved = cached(key);
    const resume = threadId;
    const timer = window.setTimeout(async () => {
      if (!resume && (!saved || (!retry && target?.serial && !target.provider))) {
        if (saved && !retry && target?.serial && !target.provider) {
          remember(key);
          void call({ action: "close", sessionId: saved.sessionId }).catch(() => {});
        }
        return;
      }
      setBusy(true);
      locked.current = true;
      try {
        let data: Snapshot | undefined;
        if (saved && resume && saved.threadId !== resume) {
          await call({ action: "close", sessionId: saved.sessionId }).catch(() => {});
          remember(key);
        }
        if (saved && (!resume || saved.threadId === resume)) {
          try {
            data = await call<Snapshot>({ action: "snapshot", sessionId: saved.sessionId });
          } catch (e) {
            if (!/会话已关闭|服务已断开/.test(String(e))) throw e;
            if (gone) return;
            if (!codex) remember(key);
            await call({ action: "close", sessionId: saved.sessionId }).catch(() => {});
          }
        }
        if (gone) return;
        if (!data) {
          const id = resume || saved?.threadId;
          let permission = saved && saved.threadId === id ? saved.sandbox : sandbox;
          try {
            if (localStorage.getItem(key + ".sandbox." + id) === "readOnly") permission = "read-only";
          } catch {
            // Keep the current session permission.
          }
          data = await call<Snapshot>({ action: "open", threadId: id, sandbox: permission });
        }
        if (gone) {
          void call({ action: "close", sessionId: data.sessionId }).catch(() => {});
          return;
        }
        adopt(data);
      } catch (e) {
        if (!gone) setOffline(String(e));
      } finally {
        if (!gone) {
          setBusy(false);
          locked.current = false;
        }
      }
    }, 0);
    return () => {
      gone = true;
      window.clearTimeout(timer);
    };
  }, [retry, provider]);

  useEffect(() => {
    return () => {
      const sessionId = connection.current;
      if (codex && sessionId && !live.current) {
        if (cached(key)?.sessionId === sessionId) remember(key);
        void call({ action: "close", sessionId }).catch(() => {});
      }
      connection.current = "";
    };
  }, [provider]);

  useEffect(() => {
    if (!session) return;
    let gone = false;
    let timer = 0,
      failures = 0;
    async function poll() {
      let delay = live.current ? 140 : 3000;
      try {
        const result = await call<Batch>({ action: "poll", sessionId: session, after: cursor.current });
        if (gone) return;
        if (result.gap) {
          const data = await call<Snapshot>({ action: "snapshot", sessionId: session });
          if (!gone) adopt(data);
        } else {
          cursor.current = result.cursor;
          if (result.events.length) {
            setStream((prev) => result.events.reduce(receive, prev));
            if (codex && result.events.some((e) => e.method === "turn/completed")) current.current.onFinish();
            delay = result.events.length >= 256 ? 0 : 120;
          }
        }
        failures = 0;
        setOffline("");
      } catch (e) {
        if (gone) return;
        setOffline(String(e));
        delay = Math.min(15000, 1000 * 2 ** failures++);
      }
      if (!gone) timer = window.setTimeout(poll, delay);
    }
    void poll();
    return () => {
      gone = true;
      window.clearTimeout(timer);
    };
  }, [session, !!active]);

  function bottom() {
    following.current = true;
    setBelow(false);
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }
  useLayoutEffect(() => {
    if (visible && following.current) bottom();
  }, [stream.turns, visible, prompt]);
  useLayoutEffect(() => {
    const node = input.current;
    if (node && visible) {
      node.style.height = "auto";
      node.style.height = node.scrollHeight + "px";
    }
  }, [draft, visible]);

  async function run(work: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (e) {
      setError(String(e));
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  function changeProvider(next: Provider) {
    if (busy || active || locked.current || provider === next) return;
    // Restore this provider on return without exposing its messages to the other CLI.
    if (session && codex && stream.turns.length) connection.current = "";
    preference(base + ".provider", next);
    setProvider(next);
    setEffort(preference((next === "codex" ? base : base + "." + next) + ".effort"));
    setModel("");
    setModels([]);
    setSession("");
    setStream(empty);
    setOffline("");
    setError("");
    setSandbox("workspace-write");
    setBelow(false);
    setRetry((n) => n + 1);
    following.current = true;
  }
  function send() {
    if (missing || active || offline || prompt || (!draft.trim() && !paths.length)) return;
    void run(async () => {
      let sessionId = session;
      if (!sessionId) {
        const data = await call<Snapshot>({ action: "open", sandbox });
        adopt(data);
        sessionId = data.sessionId;
      }
      const text = [draft, ...paths].filter(Boolean).join("\n");
      const result = await call<{ turn: Turn }>({
        action: "send",
        sessionId,
        text,
        model: model || undefined,
        effort: chosen || selected?.defaultReasoningEffort || undefined,
      });
      setStream((prev) => mergeTurn(prev, result.turn));
      setDraft("");
      setPaths([]);
      bottom();
      input.current?.focus();
    });
  }
  function attach(files: File[]) {
    if (files.length > 10) {
      setError("每次最多选择 10 个文件");
      return;
    }
    void run(async () => {
      for (const file of files) {
        const path = await uploadAttachment(file);
        setPaths((old) => [...old, path]);
      }
    });
  }
  const usage = stream.usage;
  return (
    <section className="codex-chat" aria-label={name + " 对话"} hidden={!visible}>
      <div
        ref={log}
        className="chat-log"
        onScroll={(event) => {
          const el = event.currentTarget;
          following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
          setBelow(!following.current);
        }}
      >
        <div className="chat-column">
          {!stream.turns.length && !offline && (
            <div className="chat-empty">
              <h2>{busy ? "正在连接 " + name + "…" : (codex && target?.title) || "今天想做什么？"}</h2>
              <span title={project.path}>{project.name}</span>
            </div>
          )}
          <ChatMessages turns={stream.turns} />
          {active && (
            <p role="status" className="chat-progress">
              {prompt ? "等待确认" : name + " 正在处理…"}
            </p>
          )}
        </div>
      </div>
      <div className="chat-column chat-bottom">
        {below && (
          <button className="chat-latest" aria-label="跳到最新消息" onClick={bottom}>
            <ArrowDown size={17} />
          </button>
        )}
        {(offline || error || stream.warning) && (
          <div className="chat-error" role="alert">
            {offline || error || stream.warning}
            {offline && (
              <button
                disabled={busy}
                onClick={() => {
                  setSession("");
                  setRetry((n) => n + 1);
                }}
              >
                重新连接
              </button>
            )}
            {codex && threadId && !active && (
              <button disabled={busy} onClick={() => onTerminal(threadId)}>
                在终端打开
              </button>
            )}
          </div>
        )}
        {prompt && active && (
          <button
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await call({ action: "interrupt", sessionId: session, turnId: active });
              })
            }
          >
            中断任务
          </button>
        )}
        {prompt && (
          <ChatApproval
            key={prompt.id}
            prompt={prompt}
            turns={stream.turns}
            busy={busy}
            respond={(result) =>
              void run(async () => {
                await call({ action: "respond", sessionId: session, id: prompt.id, result });
                setStream((prev) => ({ ...prev, pending: prev.pending.filter((q) => q.id !== prompt.id) }));
              })
            }
          />
        )}
        <div className="chat-editor">
          {!!paths.length && (
            <div className="chat-files">
              {paths.map((path, i) => (
                <button
                  key={i}
                  title={path}
                  disabled={busy}
                  onClick={() => setPaths(paths.filter((_, at) => at !== i))}
                >
                  <span>{path}</span>
                  <X size={14} />
                </button>
              ))}
            </div>
          )}
          <textarea
            ref={input}
            rows={2}
            aria-label={"发送给 " + name}
            placeholder="发送消息或描述任务"
            value={draft}
            readOnly={busy}
            onChange={(e) => setDraft(e.target.value)}
            onPaste={(e) => {
              if (e.clipboardData.files.length) {
                e.preventDefault();
                attach(Array.from(e.clipboardData.files));
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                send();
              }
            }}
          />
          <div className="chat-tools">
            <input
              hidden
              type="file"
              multiple
              ref={upload}
              onChange={(e) => {
                attach(Array.from(e.target.files ?? []));
                e.target.value = "";
              }}
            />
            <button
              disabled={busy}
              title="添加文件路径"
              aria-label="添加文件"
              onClick={() => upload.current?.click()}
            >
              <Paperclip size={17} />
            </button>
            <select
              aria-label="连接本机 CLI"
              title="选择工作台主机上的 CLI，各自保留独立对话"
              value={provider}
              disabled={busy || !!active}
              onChange={(e) => changeProvider(e.target.value as Provider)}
            >
              {Object.entries(providers).map(([id, label]) => (
                <option key={id} value={id} disabled={!!installed && !installed.includes(id)}>
                  {label}
                  {installed && !installed.includes(id) ? "（未安装）" : ""}
                </option>
              ))}
            </select>
            {codex && (
              <>
                <ShieldCheck size={15} />
                <select
                  aria-label="对话权限"
                  value={sandbox}
                  disabled={!!session || busy}
                  title="会话开始后权限固定，额外操作需审批"
                  onChange={(e) => setSandbox(e.target.value)}
                >
                  <option value="workspace-write">工作区写入</option>
                  <option value="read-only">只读</option>
                </select>
              </>
            )}
            {codex && !session && !threadId ? (
              <button
                className="chat-model"
                disabled={busy || !!offline}
                title="连接 Codex 后选择模型"
                onClick={() =>
                  void run(async () => {
                    adopt(await call<Snapshot>({ action: "open", sandbox }));
                  })
                }
              >
                默认模型 ▾
              </button>
            ) : (
              <select
                className="chat-model"
                aria-label="模型"
                title={model || "使用 " + name + " 默认模型"}
                value={model}
                disabled={busy || !!active || !available.length}
                onChange={(e) => setModel(e.target.value)}
              >
                {[...new Set([model, ...available])].map((name) => (
                  <option key={name} value={name}>
                    {name || "默认模型"}
                  </option>
                ))}
              </select>
            )}
            <select
              aria-label="推理强度"
              title="推理强度"
              disabled={busy || !!active || !options.length}
              value={chosen}
              onChange={(e) => {
                setEffort(e.target.value);
                preference(key + ".effort", e.target.value);
              }}
            >
              <option value="">强度 · {options.length ? "默认" : "跟随配置"}</option>
              {options.map((level) => (
                <option key={level} value={level}>
                  强度 · {levels[level] ?? level}
                </option>
              ))}
            </select>
            {active ? (
              <button
                className="chat-primary"
                aria-label="中断回复"
                title="中断回复"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await call({ action: "interrupt", sessionId: session, turnId: active });
                  })
                }
              >
                <Square size={15} fill="currentColor" />
              </button>
            ) : (
              <button
                className="chat-primary"
                disabled={missing || !!offline || busy || !!prompt || (!draft.trim() && !paths.length)}
                onClick={send}
                aria-label="发送"
              >
                <ArrowUp size={19} />
              </button>
            )}
          </div>
        </div>
        <div className="chat-meta">
          {missing ? (
            "工作台主机未找到 " + name
          ) : !codex ? (
            name +
            (provider === "dsh"
              ? " · 只读 · 使用主机配置"
              : " · 使用主机登录与配置 · 需要交互授权时请使用终端")
          ) : usage ? (
            <>
              用量 {usage.total.totalTokens.toLocaleString()} tok · 上下文{" "}
              {usage.last.totalTokens.toLocaleString()}
              {usage.modelContextWindow ? " / " + usage.modelContextWindow.toLocaleString() : ""}
            </>
          ) : (
            "Enter 发送 · Shift+Enter 换行"
          )}
        </div>
      </div>
    </section>
  );
}
