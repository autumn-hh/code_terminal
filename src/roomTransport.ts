import { invoke } from "./tauriRuntime";
import { mergeTurn, receive, type ChatEvent, type Stream, type Turn } from "./chatStream";
import type { Member } from "./roomLogic";

type Snapshot = {
  sessionId: string;
  thread: { id: string; turns: Turn[] };
  sandbox: { type: string };
  pending?: Stream["pending"];
  cursor?: number;
};
type Batch = { events: ChatEvent[]; cursor: number; gap: boolean };

// Each speaker receives the room transcript, never a private pane's history.
export async function speak(projectId: string, member: Member, text: string, signal: AbortSignal,
  onText: (full: string) => void): Promise<string> {
  const provider = member.provider;
  const model = member.model || undefined;
  const call = <T>(action: string, args: object) => invoke<T>("codex_chat", {
    projectId, request: { provider, action, ...args },
  });
  const check = () => {
    if (signal.aborted) throw new DOMException("已停止讨论", "AbortError");
  };
  check();
  const opened = await call<Snapshot>("open", { sandbox: "read-only", model, discussion: true });
  const { sessionId } = opened;
  let active: string | undefined;
  try {
    check();
    if (opened.sandbox.type !== "readOnly") throw new Error("未能开启只读讨论，请检查 CLI 版本。");
    const { turn } = await call<{ turn: Turn }>("send", {
      sessionId, text, model, discussion: true, approvalMode: provider === "gemini" ? "plan" : undefined,
    });
    active = turn.id;
    let state = mergeTurn({ threadId: opened.thread.id, pending: [], turns: [] }, turn);
    let after = opened.cursor ?? 0;
    let previous = "";
    const deadline = Date.now() + 10 * 60_000;
    for (;;) {
      check();
      if (Date.now() > deadline) throw new Error("成员发言超时，请重试。");
      const batch = await call<Batch>("poll", { sessionId, after });
      if (batch.gap) {
        const snapshot = await call<Snapshot>("snapshot", { sessionId });
        state = { threadId: snapshot.thread.id, turns: snapshot.thread.turns, pending: snapshot.pending ?? [] };
        after = snapshot.cursor ?? 0;
      } else {
        state = batch.events.reduce(receive, state);
        after = batch.cursor;
      }
      check();
      if (state.pending.length) throw new Error("该成员请求额外权限，已停止本次只读发言。");
      const current = state.turns.find(t => t.id === turn.id);
      if (!current) throw new Error("无法恢复成员发言，请重试。");
      const reply = current.items.filter(i => i.type === "agentMessage").map(i => i.text).join("\n\n");
      if (reply !== previous) {
        previous = reply;
        onText(reply);
      }
      if (current.status !== "inProgress") {
        active = undefined;
        if (current.status !== "completed") throw new Error(current.error?.message || state.warning || "成员发言中断");
        if (!reply.trim()) throw new Error("成员没有返回内容。");
        return reply.trim();
      }
      if (batch.events.length < 256) await new Promise(resolve => setTimeout(resolve, 180));
    }
  } finally {
    if (active) await call("interrupt", { sessionId, turnId: active }).catch(() => {});
    await call("close", { sessionId }).catch(() => {});
  }
}
