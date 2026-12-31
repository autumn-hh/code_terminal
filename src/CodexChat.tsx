import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowDown, ArrowUp, Box, ChevronDown, ChevronUp, Plus, ShieldCheck, Shield, Zap, Square, X } from "lucide-react";
import { invoke, isTauriRuntime, uploadAttachment } from "./tauriRuntime";
import { McpPanel } from "./McpPanel";
import { historyChannel, codexSessionProjectKey, openChatRequest, ProjectCatalog } from "./codexSessionCache";
import { ChatImage, ChatMessages } from "./ChatMessages";
import { ChatApproval } from "./ChatApproval";
import { contextPercent, mergeTurn, prependHistory, receive, restoreUsage, type ChatEvent, type Stream, type Turn } from "./chatStream";
import { paneKey, panes, type Pane } from "./chatPanes";
import type { Project } from "./types";
import { ChatPicker } from "./ChatPicker";
import { useClaudeModels } from "./useClaudeModels";
import "./codexChat.css";

type Skill = { name: string; path: string; description: string; scope: string };
const skillCatalog = new ProjectCatalog<Skill[]>();

function providerIcon(id: Provider) {
  return <i aria-hidden="true" className={"chat-brand chat-brand-" + id} />;
}

const providers = { codex: "Codex", claude: "Claude Code", gemini: "Gemini", dsh: "DeepSeek Harness", grok: "Grok" };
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
const catalogs = new Map<string, Promise<{ data: Model[] }>>();
function preference(key: string, value?: string) {
  try {
    if (value !== undefined) localStorage.setItem(key, value);
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}
function cachedModels(base: string): Model[] {
  try {
    const rows = JSON.parse(preference(base + ".catalog") || "[]");
    return Array.isArray(rows) ? rows.filter((m) => typeof m?.model === "string" && !m.hidden &&
      (!m.supportedReasoningEfforts || (Array.isArray(m.supportedReasoningEfforts) &&
        m.supportedReasoningEfforts.every((e: { reasoningEffort: string }) => typeof e?.reasoningEffort === "string")))) : [];
  } catch { return []; }
}

const claudePermissions = [
  { value: "default", label: "默认权限", detail: "使用主机配置，拒绝需要交互审批的操作" },
  { value: "yolo", label: "完全访问 · YOLO", detail: "允许在工作台主机上免审批执行命令、修改文件" },
];

const geminiPermissions = [
  { value: "default", label: "默认权限", detail: "需交互审批的操作请在终端执行" },
  { value: "plan", label: "只读计划", detail: "使用 Gemini CLI 的计划模式" },
  { value: "auto_edit", label: "自动编辑", detail: "自动批准编辑工具" },
  { value: "yolo", label: "完全访问 · YOLO", detail: "自动批准主机上的所有工具调用" },
];

function cachedGeminiModels(base: string): string[] {
  try {
    const rows = JSON.parse(preference(base + ".gemini.catalog") || "[]");
    return Array.isArray(rows) ? rows.filter((id) => typeof id === "string") : [];
  } catch { return []; }
}


type Snapshot = {
  tokenUsage?: Stream["usage"];
  permissionMode?: string;
  approvalPolicy?: string | object;
  effort?: string;
  sessionId: string;
  thread: { id: string; turns: Turn[] };
  historyCursor?: string | null;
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
  initialDraft?: string;
  initialModel?: string;
}
export interface ChatStatus {
  task?: { sessionId: string; turnId: string; phase: string; state: string; offline: boolean };
  turnActive?: boolean;
  occupied?: boolean;
  model?: string;
  hasDraft?: boolean;
  provider?: Provider;
  busy: boolean;
  threadId?: string;
  pending: boolean;
}

function taskPhase(type?: string) {
  switch (type) {
    case "reasoning": return "分析问题";
    case "plan": return "制定计划";
    case "agentMessage": return "生成回复";
    case "commandExecution": return "执行命令";
    case "fileChange": return "修改文件";
    case "mcpToolCall": return "调用 MCP 工具";
    case "dynamicToolCall":
    case "functionCallOutput": return "调用工具";
    case "collabAgentToolCall": return "协同处理";
    case "webSearch": return "搜索网页";
    case "contextCompaction": return "压缩上下文";
    default: return "处理中";
  }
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
  toolbar,
  pane,
  project,
  target,
  visible,
  onStatus,
  onFinish,
  onSent,
  onRelease,
  onTerminal,
}: {
  toolbar: HTMLDivElement | null;
  pane: Pane;
  project: Project;
  target?: ChatTarget;
  visible: boolean;
  onStatus: (status: ChatStatus) => void;
  onFinish: () => void;
  onSent: () => void;
  onRelease: (provider: Provider) => void;
  onTerminal: (threadId: string) => void;
}) {
  const catalog = "code-terminal.chat." + project.id;
  const projectKey = codexSessionProjectKey(project);
  const base = "code-terminal.chat." + paneKey(project.id, pane);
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
  const gemini = provider === "gemini";
  const hasHistory = codex || provider === "claude" || gemini;
  const [geminiModels, setGeminiModels] = useState(() => cachedGeminiModels(catalog));
  const [approvalMode, setApprovalMode] = useState("default");
  const name = providers[provider];
  const key = codex ? base : base + "." + provider;
  const [effort, setEffort] = useState(() => preference(key + ".effort"));
  const [stream, setStream] = useState<Stream>(empty);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const historyRequest = useRef(0);
  const historyAnchor = useRef<{ element: Element; top: number }>();
  const usagePrefix = catalog + ".codex.usage.";
  useEffect(() => {
    const usage = stream.usage;
    if (!codex || !stream.threadId || !usage) return;
    preference(usagePrefix + stream.threadId, JSON.stringify({
      total: { totalTokens: usage.total.totalTokens }, last: { totalTokens: usage.last.totalTokens },
      modelContextWindow: usage.modelContextWindow,
    }));
  }, [codex, usagePrefix, stream.threadId, stream.usage]);
  const [session, setSession] = useState("");
  const [draft, setDraft] = useState(target?.initialDraft ?? "");
  const editorId = useId();
  const [composerExpanded, setComposerExpanded] = useState(true);
  const [paths, setPaths] = useState<string[]>([]);
  const [uploadStatus, setUploadStatus] = useState("");
  const [draggingFiles, setDraggingFiles] = useState(false);
  const uploading = useRef<AbortController>();
  useEffect(() => () => uploading.current?.abort(), []);
  const [model, setModel] = useState(target?.initialModel ?? "");
  const [loadingModels, setLoadingModels] = useState(false);
  const [models, setModels] = useState<Model[]>(() => cachedModels(catalog));
  const catalogRequest = useRef(0);
  const refreshed = useRef(0);
  const { labels: claudeModels, refresh: refreshClaude, failed: claudeFailed } = useClaudeModels(project.id, !!installed?.includes("claude"));
  const selected = codex ? models.find((m) => m.model === model) : undefined;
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
      : gemini ? ["", ...geminiModels] : [];
  const missing = installed && !installed.includes(provider);
  const desktop = isTauriRuntime();
  const defaultMode = () => preference(base + ".permission") || (desktop ? "inherit" : "workspace-write");
  const [sandbox, setSandbox] = useState(defaultMode);
  const [effective, setEffective] = useState("");
  const [mcpOpen, setMcpOpen] = useState(false);
  const [skills, setSkills] = useState<Skill[]>(() => skillCatalog.get(projectKey) ?? []);
  const skillRequest = useRef(0);
  const [loadingSkills, setLoadingSkills] = useState(false);
  useLayoutEffect(() => {
    skillRequest.current++;
    setSkills(skillCatalog.get(projectKey) ?? []);
    setLoadingSkills(false);
  }, [projectKey, provider]);
  const [chosenSkills, setChosenSkills] = useState<Skill[]>([]);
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
  const current = useRef({ onFinish, onStatus, onRelease });
  current.current = { onFinish, onStatus, onRelease };
  const call = <T,>(request: object) =>
    invoke<T>("codex_chat", { projectId: project.id, request: { provider, ...request } });
  function detectProviders() {
    void call<string[]>({ action: "providers" }).then(setInstalled).catch(() => {});
  }
  useEffect(detectProviders, [project.id]);
  const geminiRefreshed = useRef(0);
  function refreshGeminiModels() {
    if (Date.now() - geminiRefreshed.current < 300000) return;
    geminiRefreshed.current = Date.now();
    void call<string[]>({ action: "geminiModels", provider: "gemini" })
      .then((rows) => {
        preference(catalog + ".gemini.catalog", JSON.stringify(rows));
        setGeminiModels(rows);
      })
      .catch(() => { geminiRefreshed.current = 0; });
  }
  const geminiInstalled = installed?.includes("gemini");
  useEffect(() => {
    if (geminiInstalled) refreshGeminiModels();
    else geminiRefreshed.current = 0;
  }, [geminiInstalled, project.id]);
  const active = stream.active;
  useEffect(() => {
    const retry = stream.retry;
    if (!retry) return;
    const timer = window.setTimeout(() => {
      setStream(prev => prev.retry === retry ? { ...prev, retry: undefined } : prev);
    }, 5000);
    return () => window.clearTimeout(timer);
  }, [stream.retry]);
  const prompt = stream.pending[0];
  const threadId = stream.threadId || ((target?.provider ?? "codex") === provider ? target?.threadId : undefined) || "";
  const hasDraft = !!draft || !!paths.length || !!uploadStatus || !!chosenSkills.length;
  const canSendDraft = !!draft.trim() || !!paths.length || !!chosenSkills.length;
  const live = useRef(false);
  live.current = !!active || busy || !!prompt;
  const keepOpen = useRef(false);
  keepOpen.current = live.current || hasDraft;
  useEffect(() => {
    if (!codex || !session || !threadId || !isTauriRuntime() || typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(historyChannel(project, threadId));
    let gone = false;
    channel.onmessage = async ({ data }) => {
      if (!Number.isSafeInteger(data?.releaseBefore) || data.releaseBefore < Date.now()) return;
      if (keepOpen.current || locked.current || uploading.current || connection.current !== session) {
        channel.postMessage("protected");
        return;
      }
      await run(async () => {
        try {
          await call({ action: "releaseIdle", sessionId: session, threadId });
          if (gone) return;
          connection.current = "";
          if (cached(key)?.sessionId === session) remember(key);
          channel.postMessage("released");
          current.current.onRelease("codex");
        } catch {
          if (!gone) channel.postMessage("protected");
        }
      });
    };
    return () => { gone = true; channel.close(); };
  }, [codex, session, threadId, key, project.path]);
  // Publish only phase changes, never message text or individual token deltas.
  const latest = stream.turns[stream.turns.length - 1];
  const turn = active && active !== latest?.id ? stream.turns.find(t => t.id === active) : latest;
  const turnId = active || turn?.id;
  const state = active ? "inProgress" : turn?.status;
  const phase = taskPhase(turn?.items?.[turn.items.length - 1]?.type);
  const disconnected = !!offline;
  useEffect(() => {
    current.current.onStatus({
      task: session && turnId && state ? { sessionId: session, turnId, phase, state, offline: disconnected } : undefined,
      provider, model, hasDraft, occupied: !!threadId || !!session,
      busy: !!active || busy, turnActive: !!active,
      threadId: hasHistory ? threadId : undefined,
      pending: !!prompt,
    });
  }, [active, busy, threadId, prompt, provider, model, hasDraft, session, turnId, state, phase, disconnected]);

  function resetHistory() {
    historyRequest.current++;
    historyAnchor.current = undefined;
    setLoadingHistory(false);
    setHistoryError("");
  }

  async function loadHistory() {
    const cursor = stream.historyCursor;
    if (!session || !cursor || loadingHistory) return;
    const request = ++historyRequest.current;
    setLoadingHistory(true);
    setHistoryError("");
    try {
      const page = await call<{ turns: Turn[]; historyCursor: string | null }>({ action: "history", sessionId: session, cursor });
      if (request !== historyRequest.current || connection.current !== session) return;
      if (page.historyCursor === cursor) throw new Error("历史分页未前进，请重试");
      const element = log.current?.querySelector(".chat-turn");
      if (element && log.current?.clientHeight) {
        historyAnchor.current = { element, top: element.getBoundingClientRect().top };
      }
      setStream(prev => prependHistory(prev, page));
    } catch (e) {
      if (request === historyRequest.current && connection.current === session) setHistoryError(String(e));
    } finally {
      if (request === historyRequest.current) setLoadingHistory(false);
    }
  }

  function adopt(data: Snapshot) {
    resetHistory();
    const { sessionId, thread } = data;
    const actual = data.sandbox.type;
    const mode = data.permissionMode ?? (actual === "readOnly" ? "read-only" : "workspace-write");
    const label = ({ readOnly: "只读", workspaceWrite: "工作区写入", dangerFullAccess: "完全访问" } as Record<string,string>)[actual] ?? actual;
    setEffective(label + " · " + (data.approvalPolicy === "never" ? "免审批" : data.approvalPolicy === "on-request" ? "按需审批" : JSON.stringify(data.approvalPolicy ?? "默认")));
    connection.current = sessionId;
    cursor.current = data.cursor ?? 0;
    remember(key, {
      sessionId,
      threadId: thread.id,
      sandbox: mode,
    });
    try {
      localStorage.setItem(key + ".sandbox." + thread.id, mode);
    } catch {
      // Some WebViews disable persistent storage.
    }
    setSession(sessionId);
    const cachedUsage = codex ? preference(usagePrefix + thread.id) : undefined;
    setStream(previous => ({
      threadId: thread.id,
      turns: thread.turns ?? [],
      historyCursor: data.historyCursor,
      pending: data.pending ?? [],
      active: data.activeTurnId,
      usage: codex ? restoreUsage(previous, thread.id, data.tokenUsage, cachedUsage) : undefined,
    }));
    if (codex || data.thread.turns?.length) setModel(data.model);
    setSandbox(mode);
    setOffline("");
    if (!codex) return;
    loadModels(sessionId);
  }

  function loadModels(sessionId?: string) {
    const requestId = ++catalogRequest.current;
    setLoadingModels(true);
    // The host allows one catalog prefetch at a time. All panes can await it.
    let request = sessionId ? call<{ data: Model[] }>({ action: "models", sessionId }) : catalogs.get(catalog);
    if (!request) {
      request = call<{ data: Model[] }>({ action: "modelCatalog" }).finally(() => catalogs.delete(catalog));
      catalogs.set(catalog, request);
    }
    void request
      .then((result) => {
        if (catalogRequest.current !== requestId) return;
        const rows = result.data.filter((m) => !m.hidden).map(({ model, hidden, supportedReasoningEfforts, defaultReasoningEffort }) =>
          ({ model, hidden, supportedReasoningEfforts, defaultReasoningEffort }));
        if (!rows.length) return;
        setModels(rows);
        refreshed.current = Date.now();
        preference(catalog + ".catalog", JSON.stringify(rows));
      })
      .catch((e) => {
        if (catalogRequest.current === requestId && !models.length && sessionId) setError(String(e));
      })
      .finally(() => {
        if (catalogRequest.current === requestId) setLoadingModels(false);
      });
  }

  useEffect(() => {
    if (!visible || !codex || missing || session || threadId || busy || loadingModels || refreshed.current) return;
    const timer = window.setTimeout(() => loadModels(), 100);
    return () => window.clearTimeout(timer);
  }, [visible, codex, missing, session, threadId]);

  // Delay opening until after React StrictMode's throwaway mount.
  useEffect(() => {
    let gone = false;
    const resume = threadId;
    const timer = window.setTimeout(async () => {
      let saved = cached(key);
      // Reuse an inactive provider's connection if its history was opened in this pane.
      if (resume && saved?.threadId !== resume) {
        for (const candidate of panes) {
          if (candidate === pane) continue;
          const otherKey = "code-terminal.chat." + paneKey(project.id, candidate) + (codex ? "" : "." + provider);
          const other = cached(otherKey);
          if (other?.threadId !== resume) continue;
          remember(otherKey);
          if (saved && saved.sessionId !== other.sessionId) {
            void call({ action: "close", sessionId: saved.sessionId }).catch(() => {});
          }
          saved = other;
          remember(key, other);
          break;
        }
      }
      if (!resume && (!saved || (!retry && target?.serial && (!target.provider || target.initialDraft)))) {
        if (saved && !retry && target?.serial && (!target.provider || target.initialDraft)) {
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
            const old = localStorage.getItem(key + ".sandbox." + id);
            if (old) permission = old === "readOnly" ? "read-only" : old === "workspaceWrite" ? "workspace-write" : old;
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
            if (hasHistory && result.events.some((e) =>
              e.method === "turn/completed" || (provider === "claude" && e.method === "turn/started")
            )) current.current.onFinish();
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
    const el = log.current;
    if (!el) return;
    function toggle(event: Event) {
      if (!el || !(event.target instanceof HTMLDetailsElement) || !event.target.classList.contains("chat-reasoning")) return;
      following.current = false;
      requestAnimationFrame(() => {
        if (log.current !== el) return;
        following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 2;
        setBelow(!following.current);
      });
    }
    el.addEventListener("toggle", toggle, true);
    return () => el.removeEventListener("toggle", toggle, true);
  }, []);
  useLayoutEffect(() => {
    const node = input.current;
    if (node && visible && composerExpanded && !prompt) {
      node.style.height = "auto";
      node.style.height = node.scrollHeight + "px";
    }
  }, [draft, visible, composerExpanded, prompt]);
  useLayoutEffect(() => {
    const anchor = historyAnchor.current;
    historyAnchor.current = undefined;
    if (anchor && visible && log.current?.contains(anchor.element)) {
      log.current.scrollTop += anchor.element.getBoundingClientRect().top - anchor.top;
      return;
    }
    if (visible && following.current) bottom();
  }, [stream.turns, visible, prompt, composerExpanded]);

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
  function interrupt() {
    if (active) void run(async () => {
      await call({ action: "interrupt", sessionId: session, turnId: active });
    });
  }
  const closeBlocked = prompt ? "请先处理待确认的请求"
    : active ? "请先中断或等待回复完成"
    : busy ? "请等待当前操作完成"
    : hasDraft ? "请先发送或清空草稿和附件" : "";
  function closeConversation() {
    if (closeBlocked || locked.current || uploading.current) return;
    void run(async () => {
      // A failed reconnect may only have a cached connection left.
      const saved = cached(key);
      const sessionId = session || (saved?.threadId === threadId ? saved.sessionId : undefined);
      if (sessionId) {
        try {
          await call({ action: codex ? "releaseIdle" : "close", sessionId, threadId });
        } catch (e) {
          if (!String(e).includes("会话已关闭")) throw e;
        }
      }
      if (cached(key)?.sessionId === sessionId) remember(key);
      connection.current = "";
      current.current.onRelease(provider);
    });
  }
  function changeProvider(next: Provider) {
    if (busy || active || locked.current || provider === next) return;
    // Restore this provider on return without exposing its messages to the other CLI.
    if (session && codex && stream.turns.length) connection.current = "";
    preference(base + ".provider", next);
    setProvider(next);
    setApprovalMode("default");
    setEffort(preference((next === "codex" ? base : base + "." + next) + ".effort"));
    setModel("");
    setSession("");
    resetHistory();
    setStream(empty);
    setOffline("");
    setError("");
    setMcpOpen(false);
    setChosenSkills([]);
    setSkills([]);
    setSandbox(next === "codex" ? defaultMode() : "workspace-write");
    setBelow(false);
    setRetry((n) => n + 1);
    following.current = true;
  }
  function changePermission(mode: string) {
    if (active || prompt || busy || mode === sandbox) return;
    void run(async () => {
      if (session) {
        await call({ action: "close", sessionId: session });
        remember(key);
        connection.current = "";
        setSession("");
        try {
          const reopened = await call<Snapshot>(openChatRequest(mode, model, threadId));
          // A pending model selection may differ from the thread's last recorded model.
          adopt({ ...reopened, model: model || reopened.model });
        } catch (e) {
          setOffline(String(e));
          throw e;
        }
      } else setSandbox(mode);
      preference(base + ".permission", mode);
    });
  }
  function loadSkills(forceReload = false) {
    if (loadingSkills) return;
    const cached = skillCatalog.get(projectKey);
    if (cached) setSkills(cached);
    if (cached && !forceReload) return;
    const request = ++skillRequest.current;
    setLoadingSkills(true);
    setError("");
    void skillCatalog.load(projectKey, () => call<Skill[]>({
      action: "skills", sessionId: session || undefined, forceReload,
    }), forceReload).then(rows => {
      if (request === skillRequest.current) setSkills(rows);
    }).catch(e => {
      if (request === skillRequest.current) setError(String(e));
    }).finally(() => {
      if (request === skillRequest.current) setLoadingSkills(false);
    });
  }
  async function connectMcp() {
    if (locked.current) throw new Error("请等待当前操作完成");
    locked.current = true;
    setBusy(true);
    try {
      const data = await call<Snapshot>(openChatRequest(sandbox, model));
      adopt(data);
      return data.sessionId;
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  function send(answer?: string, answered?: () => void) {
    if (missing || (active && !codex) || offline || prompt || (!answer && (uploading.current || !canSendDraft))) return;
    void run(async () => {
      let sessionId = session;
      if (!sessionId) {
        const data = await call<Snapshot>(openChatRequest(sandbox, model));
        adopt(data);
        sessionId = data.sessionId;
      }
      const skills = !answer && chosenSkills.length ? chosenSkills.map(({ name, path }) => ({ name, path })) : undefined;
      const text = answer ?? [skills?.map(s => "$" + s.name).join(" "), draft, ...paths].filter(Boolean).join("\n");
      if (active) {
        await call({ action: "steer", sessionId, text, skills, turnId: active });
      } else {
        const result = await call<{ turn: Turn }>({
          action: "send",
          skills,
          sessionId,
          text,
          model: model || undefined,
          approvalMode: gemini || provider === "claude" ? approvalMode : undefined,
          effort: chosen || selected?.defaultReasoningEffort || undefined,
        });
        setStream((prev) => mergeTurn(prev, result.turn));
      }
      onSent();
      if (answer) answered?.();
      else {
        setDraft("");
        setChosenSkills([]);
        setPaths([]);
      }
      bottom();
      if (input.current?.closest(".is-selected") && !input.current.closest("[hidden]")) input.current.focus();
    });
  }
  async function attach(files: File[]) {
    if (!files.length) return;
    if (locked.current || uploading.current) {
      setError("请等待当前操作完成后再添加文件。");
      return;
    }
    if (files.length > 10) {
      setError("每次最多选择 10 个文件");
      return;
    }
    const controller = new AbortController();
    uploading.current = controller;
    setError("");
    const failed: string[] = [];
    for (const [index, file] of files.entries()) {
      const label = "上传 " + (index + 1) + "/" + files.length + " · " + file.name;
      setUploadStatus(label);
      try {
        const path = await uploadAttachment(file, percent => {
          if (!controller.signal.aborted) setUploadStatus(label + " · " + percent + "%");
        }, controller.signal);
        if (controller.signal.aborted) return;
        setPaths(old => [...old, path]);
      } catch (err) {
        if (controller.signal.aborted) return;
        failed.push(file.name + " · " + String(err));
      }
    }
    uploading.current = undefined;
    setUploadStatus("");
    if (failed.length) setError(failed.join("；"));
  }
  const usage = stream.usage;
  const percent = contextPercent(usage);
  const modelName = (value: string) => provider === "claude" && claudeModels[value]
    ? (value ? "" : "默认 · ") + claudeModels[value] : value || "默认模型";
  const modelCaption = modelName(model);
  const readOnly = sandbox === "read-only";
  const toggleLabel = composerExpanded ? "收起辅助输入区" : "展开辅助输入区";
  return (
    <section className="codex-chat" aria-label={name + " 对话"} hidden={!visible}>
      {toolbar && (session || threadId || offline) && createPortal(
        <button type="button" className="chat-close-session" disabled={!!closeBlocked}
          onClick={closeConversation} aria-label="关闭当前会话"
          title={closeBlocked || "关闭当前会话，保留历史记录"}>
          <X size={15} aria-hidden="true" /><span>关闭会话</span>
        </button>, toolbar
      )}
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
          {codex && session && stream.historyCursor && (
            <div className="chat-meta">
              <div className="chat-picker-heading" style={{ justifyContent: "center" }}>
                <button disabled={loadingHistory || busy || !!offline} onClick={loadHistory}>
                  {loadingHistory ? "正在加载…" : "加载更早的消息"}
                </button>
              </div>
              {historyError && <span role="alert">{historyError}</span>}
            </div>
          )}
          {!stream.turns.length && !offline && (
            <div className="chat-empty">
              <h2>{busy ? "正在连接 " + name + "…" : (threadId && target?.title) || "今天想做什么？"}</h2>
              <span title={project.path}>{project.name}</span>
            </div>
          )}
          <ChatMessages projectId={project.id} turns={stream.turns} answer={codex ? send : undefined} disabled={busy || !!offline || !!prompt || !!missing} />
          {active && (
            <p role="status" className="chat-progress">
              {prompt ? "等待确认" : stream.retry?.message ?? (name + " 正在处理…")}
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
            {error || offline || stream.warning}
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
          <button disabled={busy} onClick={interrupt}>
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
        {codex && <McpPanel key={projectKey} projectKey={projectKey} open={mcpOpen && !prompt} sessionId={session}
          call={call} connect={connectMcp} active={!!active || busy} close={() => setMcpOpen(false)} />}
        <div id={editorId} className="chat-editor" hidden={!composerExpanded}
          aria-busy={!!uploadStatus} data-dragging={draggingFiles}
          onDragOver={event => {
            if (!event.dataTransfer.types.includes("Files")) return;
            event.preventDefault();
            const allowed = !busy && !uploading.current;
            event.dataTransfer.dropEffect = allowed ? "copy" : "none";
            setDraggingFiles(allowed);
          }}
          onDragLeave={event => {
            if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDraggingFiles(false);
          }}
          onDrop={event => {
            setDraggingFiles(false);
            if (!event.dataTransfer.types.includes("Files")) return;
            event.preventDefault();
            event.stopPropagation();
            void attach(Array.from(event.dataTransfer.files));
          }}>
          {uploadStatus && <div className="chat-progress" role="status">{uploadStatus}</div>}
          {!!chosenSkills.length && <div className="chat-files">
            {chosenSkills.map(skill => <div key={skill.path} className="chat-file" title={skill.path}>
              <span>${skill.name}</span>
              <button type="button" disabled={busy} aria-label={"移除技能 " + skill.name}
                onClick={() => setChosenSkills(old => old.filter(s => s.path !== skill.path))}><X size={14} /></button>
            </div>)}
          </div>}
          {!!paths.length && (
            <div className="chat-files">
              {paths.map((path, i) => (
                <div key={path} className="chat-file" title={path}>
                  {/\.(png|jpe?g|webp|gif)$/i.test(path) && <ChatImage path={path} projectId={project.id} zoomable />}
                  <span>{path.split(/[\\/]/).pop()}</span>
                  <button type="button" disabled={busy} aria-label={"移除附件 " + path}
                    onClick={() => setPaths(old => old.filter((_, at) => at !== i))}>
                    <X size={14} />
                  </button>
                </div>
              ))}
            </div>
          )}
          <textarea
            ref={input}
            rows={2}
            aria-label={"发送给 " + name}
            placeholder={active && codex ? "追加指令，按 Enter 插入当前任务" : "发送消息或拖入文件和图片"}
            value={draft}
            readOnly={busy}
            onChange={(e) => setDraft(e.target.value)}
            onPaste={(e) => {
              if (e.clipboardData.files.length) {
                e.preventDefault();
                void attach(Array.from(e.clipboardData.files));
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
                void attach(Array.from(e.target.files ?? []));
                e.target.value = "";
              }}
            />
            <button
              disabled={busy || !!uploadStatus}
              className="chat-add"
              title="添加文件或图片，也可拖入输入框。每次最多 10 个，单个不超过 25 MB。"
              aria-label="添加文件"
              onClick={() => upload.current?.click()}
            >
              <Plus size={19} />
            </button>
            <ChatPicker
              kind="provider"
              label="连接本机 CLI"
              value={provider}
              caption={provider === "dsh" ? "DSH" : name}
              icon={providerIcon(provider)}
              disabled={busy || !!active}
              onOpen={detectProviders}
              choices={Object.entries(providers).map(([id, label]) => {
                const unavailable = !!installed && !installed.includes(id);
                return {
                  value: id,
                  label,
                  icon: providerIcon(id as Provider),
                  disabled: unavailable,
                  detail: unavailable ? "主机未检测到" : undefined,
                };
              })}
              onChange={(id) => changeProvider(id as Provider)}
            />
            <span className="chat-divider" aria-hidden="true" />
            <ChatPicker
              kind="model"
              label="模型"
              value={model}
              caption={modelCaption}
              icon={<Box size={15} />}
              searchable
              loading={codex && !models.length && loadingModels}
              disabled={!!active || !!offline || (!codex && !available.length) || busy}
              onOpen={() => {
                if (provider === "claude") void refreshClaude();
                if (gemini) refreshGeminiModels();
                if (codex && !loadingModels && Date.now() - refreshed.current > 300000) loadModels(session);
              }}
              hint={modelCaption}
              choices={[...new Set([model, ...available])].map((value) => ({
                value,
                label: modelName(value),
                detail: provider === "claude" && value && claudeModels[value] ? value : undefined,
              }))}
              onChange={setModel}
            />
            <ChatPicker
              kind="effort"
              label="推理强度"
              icon={<Zap size={15} fill={chosen ? "currentColor" : "none"} />}
              caption={chosen ? (levels[chosen] ?? chosen) : options.length ? "默认强度" : "跟随配置"}
              value={chosen}
              disabled={busy || !!active || !options.length}
              choices={[
                { value: "", label: "默认强度" },
                ...options.map((value) => ({ value, label: levels[value] ?? value })),
              ]}
              onChange={(value) => {
                setEffort(value);
                preference(key + ".effort", value);
              }}
            />
            <div className="chat-actions">
              {codex && <ChatPicker kind="skill" label="选择技能" caption="Skills" icon={null} value=""
                searchable loading={loadingSkills && !skills.length} disabled={!!offline || missing || busy}
                onOpen={() => loadSkills()} onRefresh={() => loadSkills(true)} refreshing={loadingSkills}
                choices={skills.map(skill => ({ value: skill.path, label: skill.name,
                  detail: [skill.scope, skill.description].filter(Boolean).join(" · "),
                  disabled: chosenSkills.some(s => s.path === skill.path) }))}
                onChange={path => {
                  const skill = skills.find(s => s.path === path);
                  if (skill) setChosenSkills(old => [...old, skill]);
                  requestAnimationFrame(() => input.current?.focus());
                }} />}
              {codex && <button type="button" aria-pressed={mcpOpen} disabled={busy || !!offline}
                onClick={() => setMcpOpen(value => !value)}>MCP</button>}
              {codex && (
                <ChatPicker
                  kind="permission"
                  label="对话权限"
                  value={sandbox}
                  caption={session ? effective.split(" · ")[0] : sandbox === "inherit" ? "跟随本机" : sandbox === "danger-full-access" ? "完全访问" : readOnly ? "只读" : "工作区写入"}
                  icon={readOnly ? <Shield size={16} /> : <ShieldCheck size={16} />}
                  disabled={!!active || !!prompt || busy || !!offline}
                  hint={session ? effective + "，切换会重新连接当前会话" : "选择权限，当前项目自动记忆"}
                  choices={[
                    ...(desktop ? [
                      { value: "inherit", label: "跟随本机", detail: "使用 Codex 本机配置", icon: <Shield size={16} /> },
                    ] : []),
                    { value: "danger-full-access", label: "完全访问 · YOLO", detail: "允许在工作台主机上免审批执行命令", icon: <Zap size={16} /> },
                    {
                      value: "workspace-write",
                      label: "工作区写入",
                      icon: <ShieldCheck size={16} />,
                      detail: "允许修改当前工作区文件",
                    },
                    {
                      value: "read-only",
                      label: "只读",
                      icon: <Shield size={16} />,
                      detail: "仅查看文件，限制写入",
                    },
                  ]}
                  onChange={changePermission}
                />
              )}
              {(gemini || provider === "claude") && (
                <ChatPicker
                  kind="permission"
                  label={gemini ? "Gemini 权限" : "Claude 权限"}
                  value={approvalMode}
                  caption={(gemini ? geminiPermissions : claudePermissions).find((item) => item.value === approvalMode)!.label}
                  icon={<ShieldCheck size={16} />}
                  disabled={!!active || busy || !!offline}
                  choices={gemini ? geminiPermissions : claudePermissions}
                  onChange={setApprovalMode}
                />
              )}
              {active && codex && (
                <button
                  type="button"
                  disabled={missing || !!offline || busy || !!uploadStatus || !!prompt || !canSendDraft}
                  title="强制插入当前任务（Enter）"
                  aria-label="强制插入消息"
                  onClick={() => send()}
                >
                  <Zap size={16} /> 插入
                </button>
              )}
              {active ? (
                <button
                  className="chat-primary"
                  aria-label="中断回复"
                  title="中断回复"
                  disabled={busy}
                  onClick={interrupt}
                >
                  <Square size={15} fill="currentColor" />
                </button>
              ) : (
                <button
                  className="chat-primary"
                  disabled={missing || !!offline || busy || !!uploadStatus || !!prompt || !canSendDraft}
                  onClick={() => send()}
                  aria-label="发送"
                >
                  <ArrowUp size={19} />
                </button>
              )}
            </div>
          </div>
        </div>
        <div className="chat-compose-bar">
          {!prompt && (
            <button type="button" className="chat-compose-toggle" aria-controls={editorId}
              aria-expanded={composerExpanded} title={toggleLabel} aria-label={toggleLabel}
              onClick={() => {
                setMcpOpen(false);
                setComposerExpanded(expanded => !expanded);
              }}>
              <span>辅助输入</span>
              {!composerExpanded && hasDraft && <small>有草稿</small>}
              {composerExpanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
            </button>
          )}
          <div className="chat-meta" data-usage={codex && !missing ? "true" : undefined}>
            {missing ? (
              "工作台主机未找到 " + name
            ) : provider === "claude" && claudeFailed ? (
              "Claude 模型刷新失败，重新打开模型列表可重试"
            ) : !codex ? (
              name +
              (provider === "dsh"
                ? " · 只读 · 使用主机配置"
                : provider === "claude" && approvalMode === "yolo"
                ? " · 完全访问 · 工作台主机免审批执行"
                : " · 使用主机登录与配置 · 需要交互授权时请使用终端")
            ) : usage ? (
              <>
                用量 {usage.total.totalTokens.toLocaleString()} tok · 上下文{codex && "（上报值）"}{" "}
                {usage.last.totalTokens.toLocaleString()}
                {usage.modelContextWindow ? " / " + usage.modelContextWindow.toLocaleString() : ""}
                {percent !== undefined && <span className="context-ring" role="meter" aria-label="上下文已用"
                  aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-valuetext={percent + "%"}
                  title={"最近上报的上下文占用 " + percent + "%" + (codex ? "。Codex 还可能计入未上报内容和历史推理，提前触发压缩。" : "，剩余 " + Number((100 - percent).toFixed(1)) + "%")}>
                  <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="3" aria-hidden="true">
                    <circle cx="10" cy="10" r="8" opacity=".22"/>
                    <circle cx="10" cy="10" r="8" pathLength="100" strokeDasharray={percent + " 100"} transform="rotate(-90 10 10)"/>
                  </svg>{percent}%
                </span>}
              </>
            ) : (
              <span title="等待 Codex 返回用量。Enter 发送，Shift+Enter 换行">用量 — tok · 上下文 — / —</span>
            )}
          </div>
          {!composerExpanded && active && !prompt && (
            <button type="button" className="chat-fold-stop" disabled={busy} onClick={interrupt} aria-label="中断回复">
              <Square size={13} fill="currentColor" />中断
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
