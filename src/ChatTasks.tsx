import { useEffect, useRef, useState } from "react";
import { autoUpdate, flip, FloatingFocusManager, FloatingPortal, offset, shift, size,
  useClick, useDismiss, useFloating, useInteractions, useRole } from "@floating-ui/react";
import { ListChecks, X } from "lucide-react";
import type { ChatStatus } from "./CodexChat";
import type { Pane } from "./chatPanes";
import { invoke } from "./tauriRuntime";
import "./chatTasks.css";

export type TimedChat = ChatStatus & { started?: number; ended?: number };
type Entry = { key: string; pane: Pane; project: { id: string; name: string; path: string };
  title?: string; status?: TimedChat };
const providers = { codex: "Codex", claude: "Claude", gemini: "Gemini", grok: "Grok", dsh: "DSH" };

function taskKey(entry: Entry) {
  const task = entry.status?.task;
  return JSON.stringify([entry.key, task?.sessionId, task?.turnId]);
}

function label(s: TimedChat) {
  if (s.pending) return "待确认";
  if (s.task?.offline && s.turnActive) return "连接中断";
  if (s.turnActive) return s.task?.phase || "运行中";
  if (s.task?.state === "failed") return "失败";
  if (s.task?.state === "interrupted") return "已停止";
  return s.task?.state === "completed" ? "已完成" : "已结束";
}
function age(ms: number) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return Math.max(0, Math.floor(ms / 1000)) + " 秒";
  return minutes < 60 ? minutes + " 分钟" : Math.floor(minutes / 60) + " 小时 " + minutes % 60 + " 分";
}

function StopTurn({ entry }: { entry: Entry }) {
  const [mode, setMode] = useState<"ready" | "confirm" | "sending">("ready");
  const [error, setError] = useState("");
  const s = entry.status;
  if (!s?.turnActive || !s.task || !s.provider || s.task.offline) return null;
  const { sessionId, turnId } = s.task;
  async function stop() {
    if (mode === "ready") { setMode("confirm"); return; }
    setMode("sending");
    setError("");
    try {
      await invoke("codex_chat", { projectId: entry.project.id,
        request: { action: "interrupt", provider: s?.provider, sessionId, turnId } });
    } catch (e) {
      setMode("ready");
      setError(String(e));
    }
  }
  return <>
    {mode === "confirm" && <button onClick={() => setMode("ready")}>取消</button>}
    <button className="task-stop" disabled={mode === "sending"} onClick={stop}>
      {mode === "ready" ? "停止" : mode === "confirm" ? "确认停止" : "停止中…"}
    </button>
    {error && <small role="alert">{error}</small>}
  </>;
}

export function ChatTasks({ entries, onLocate }: { entries: Entry[]; onLocate: (entry: Entry) => void }) {
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(Date.now);
  const [notice, setNotice] = useState<{ text: string }>();
  const previous = useRef(new Set<string>());
  const { refs, floatingStyles, context } = useFloating({ open, onOpenChange: setOpen,
    placement: "bottom-start", strategy: "fixed", whileElementsMounted: autoUpdate,
    middleware: [offset(8), flip({ padding: 10 }), shift({ padding: 10 }),
      size({ padding: 10, apply({ availableHeight, elements }) {
        elements.floating.style.maxHeight = Math.max(0, Math.min(510, availableHeight)) + "px";
      } })],
  });
  const { getReferenceProps, getFloatingProps } = useInteractions([useClick(context), useDismiss(context), useRole(context)]);
  const active = entries.filter(e => e.status?.turnActive || e.status?.pending);
  const waiting = active.filter(e => e.status?.pending);
  const running = active.filter(e => !e.status?.pending);
  const finished = entries.filter(e => e.status?.ended && !e.status.pending && !e.status.turnActive)
    .sort((a,b) => b.status!.ended! - a.status!.ended!);
  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    setNotice(undefined);
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [open]);
  useEffect(() => {
    const fresh = finished.filter(entry => !previous.current.has(taskKey(entry)));
    previous.current = new Set(finished.map(taskKey));
    if (open || !fresh.length) return;
    setNotice({ text: fresh.length > 1 ? fresh.length + " 个任务已结束"
      : fresh[0].project.name + " · " + label(fresh[0].status!) });
  }, [finished, open]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(undefined), 6000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const sections = [["待确认", waiting], ["进行中", running], ["最近结束", finished]] as const;
  return <>
    <button ref={refs.setReference} aria-pressed={open} title="后台任务中心" {...getReferenceProps()}>
      <ListChecks size={16}/>任务{active.length ? " " + active.length : ""}
      {!!waiting.length && <b className="task-wait">待确认 {waiting.length}</b>}
    </button>
    {(open || notice) && <FloatingPortal root={refs.domReference.current?.closest<HTMLElement>(".shell")}>
      {notice && !open && <div className="task-notice" role="status">
        <button onClick={() => setOpen(true)}>{notice.text} · 查看任务</button>
      </div>}
      {open && <FloatingFocusManager context={context} modal={false}>
        <section className="chat-tasks" ref={refs.setFloating} style={floatingStyles} aria-label="后台任务中心" {...getFloatingProps()}>
          <header><strong>后台任务</strong><span>本窗口 · 普通对话</span>
            <button aria-label="关闭后台任务中心" onClick={() => setOpen(false)}><X size={16}/></button></header>
          <div className="task-list">
            {!active.length && !finished.length && <p>暂无任务，发送消息后可在这里查看进度。</p>}
            {sections.map(([heading, rows]) => rows.length > 0 && <div key={heading}>
              <h3>{heading} · {rows.length}</h3>
              {rows.map(entry => {
                const s = entry.status!;
                const elapsed = s.ended ?? s.started;
                return <div className="task-row" key={taskKey(entry)}>
                  <button className="task-link" title={entry.project.path + "\n" + (entry.title || "")}
                    onClick={() => { setOpen(false); onLocate(entry); }}>
                    <strong>{entry.project.name} · {s.provider && providers[s.provider]} · 对话 {entry.pane + 1}</strong>
                    <span>{entry.title && entry.title !== s.provider ? entry.title : s.model || "新对话"}</span>
                    <small>{label(s)}{elapsed ? " · " + age(now - elapsed) + (s.ended ? "前" : "") : ""}
                      {s.ended && s.started ? " · 用时 " + age(s.ended - s.started) : ""}</small>
                  </button>
                  <StopTurn entry={entry}/>
                </div>;
              })}
            </div>)}
          </div>
        </section>
      </FloatingFocusManager>}
    </FloatingPortal>}
  </>;
}
