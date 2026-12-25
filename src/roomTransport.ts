import { mergeTurn, receive, type ChatEvent, type Stream, type Turn } from "./chatStream.js";
import { promptFor, type Job, type Member, type Room } from "./roomLogic.js";

type Snapshot = {
  sessionId: string;
  thread: { id: string; turns: Turn[] };
  sandbox: { type: string };
  pending?: Stream["pending"];
  cursor?: number;
};
type Batch = { events: ChatEvent[]; cursor: number; gap: boolean };

type Invoke = <T>(command: string, args: Record<string, unknown>) => Promise<T>;
type Session = { sessionId: string; threadId: string; cursor: number; seen: number; close: () => Promise<void> };

// Active turns own their session until completion and handle cancellation separately.
export class RoomSessions {
  private idle = new Map<string, Session>();
  constructor(private projectId: string, private invoke: Invoke) {}

  clear() {
    for (const session of this.idle.values()) void session.close();
    this.idle.clear();
  }

  async speak(room: Room, member: Member, job: Job, signal: AbortSignal,
    onText: (full: string) => void): Promise<string> {
    const provider = member.provider;
    const model = member.model || undefined;
    const call = <T>(action: string, args: object) => this.invoke<T>("codex_chat", {
      projectId: this.projectId, request: { provider, action, ...args },
    });
    const check = () => {
      if (signal.aborted) throw new DOMException("已停止讨论", "AbortError");
    };
    check();
    let session = this.idle.get(member.id);
    this.idle.delete(member.id);
    const open = async (): Promise<Session> => {
      const opened = await call<Snapshot>("open", { sandbox: "read-only", model, discussion: true });
      const { sessionId } = opened;
      const close = async () => { await call("close", { sessionId }).catch(() => {}); };
      if (opened.sandbox.type !== "readOnly") {
        await close();
        throw new Error("未能开启只读讨论，请检查 CLI 版本。");
      }
      return { sessionId, threadId: opened.thread.id, cursor: opened.cursor ?? 0, seen: 0, close };
    };
    const send = (target: Session) => {
      check();
      return call<{ turn: Turn }>("send", {
        sessionId: target.sessionId, text: promptFor(room, member, job, target.seen), model,
        discussion: true, approvalMode: provider === "gemini" ? "plan" : undefined,
      });
    };
    let active: string | undefined;
    let retained = false;
    try {
      session ??= await open();
      let turn: Turn;
      try {
        ({ turn } = await send(session));
      } catch (err) {
        // A network failure may have delivered the turn. Only retry a rejected lookup.
        if (!session.seen || !String(err).includes("会话已关闭或不属于该项目")) throw err;
        check();
        session = await open();
        ({ turn } = await send(session));
      }
      const { sessionId } = session;
      active = turn.id;
      let state = mergeTurn({ threadId: session.threadId, pending: [], turns: [] }, turn);
      let after = session.cursor;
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
          // Claude read-only print sessions use --no-session-persistence.
          if (provider !== "claude") {
            session.cursor = after;
            session.seen = room.posts.length + 1; // the model already knows its own answer
            this.idle.set(member.id, session);
            retained = true;
          }
          return reply.trim();
        }
        if (batch.events.length < 256) await new Promise(resolve => setTimeout(resolve, 180));
      }
    } finally {
      if (session && !retained) {
        if (active) await call("interrupt", { sessionId: session.sessionId, turnId: active }).catch(() => {});
        await session.close();
      }
    }
  }
}
