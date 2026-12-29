import { mergeTurn, receive, type ChatEvent, type Stream, type Turn } from "./chatStream.js";
import { promptFor, type Job, type Member, type Post, type ProjectMemory, type Room } from "./roomLogic.js";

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
  private drafts = new Map<string, Post>();
  private memory?: { topic: Post; result: Promise<ProjectMemory[] | null> };
  get draftCount() { return this.drafts.size; }
  hasDraft(memberId: string) { return this.drafts.has(memberId); }
  get replies() { return [...this.drafts.values()]; }
  constructor(private projectId: string, private invoke: Invoke, private readonly claudeFull = false) {}

  clear() {
    this.memory = undefined;
    this.drafts.clear();
    for (const session of this.idle.values()) void session.close();
    this.idle.clear();
  }

  searchMemory(query: string) {
    return this.invoke<ProjectMemory[]>("codex_chat", {
      projectId: this.projectId, request: { action: "roomMemory", query },
    });
  }

  saveMemory(roomId: string, title: string, content: string) {
    return this.invoke<{ id: string }>("codex_chat", {
      projectId: this.projectId, request: { action: "saveRoomMemory", roomId, title, content },
    });
  }

  // Share one in-memory snapshot across rounds, retries and a manual summary. A new
  // user post always starts a new lookup, even when the text is identical.
  memoryFor(room: Room): Promise<ProjectMemory[] | null> {
    const topic = [...room.posts].reverse().find(p => !p.provider && p.shared !== false);
    if (!topic) return Promise.resolve([]);
    if (this.memory?.topic !== topic) {
      const text = topic.text.replace(/^@[^\s，,：:。]+[\s，,：:。]*/u, "").replace(/\s+/gu, " ").trim();
      const query = Array.from(text).slice(0, 256).join("");
      this.memory = { topic, result: query ? this.lookup(query) : Promise.resolve([]) };
    }
    return this.memory.result;
  }

  private async lookup(query: string) {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const rows = await Promise.race([
        this.searchMemory(query),
        new Promise<null>(resolve => { timeout = setTimeout(() => resolve(null), 6000); }),
      ]);
      return rows?.slice(0, 4) ?? null;
    } catch { return null; }
    finally { clearTimeout(timeout); }
  }

  discardDrafts() {
    for (const id of this.drafts.keys()) {
      void this.idle.get(id)?.close();
      this.idle.delete(id);
    }
    this.drafts.clear();
  }

  // Keep successful answers across pause/retry without exposing them to unfinished speakers.
  async independent(room: Room, jobs: Job[], signal: AbortSignal, progress: (count: number) => void, memories?: ProjectMemory[]) {
    const results = await Promise.allSettled(jobs.map(async job => {
      if (this.drafts.has(job.id)) return;
      const member = room.members.find(m => m.id === job.id)!;
      const text = await this.speak(room, member, job, signal, () => {}, memories);
      if (signal.aborted) {
        // A sibling may have triggered cancellation after speak retained this answer.
        void this.idle.get(job.id)?.close();
        this.idle.delete(job.id);
        return;
      }
      this.drafts.set(job.id, { memberId: member.id, name: member.name, provider: member.provider, text,
        ...(room.mode === "direct" ? { shared: !!room.shared, model: member.model } : { role: member.role, stage: "第 1 轮 · 独立分析" }) });
      progress(this.drafts.size);
    }));
    if (signal.aborted) throw new DOMException("已停止讨论", "AbortError");
    const errors = results.flatMap((r, i) => r.status === "rejected"
      ? [room.members.find(m => m.id === jobs[i].id)?.name + " 发言失败，" + String(r.reason)] : []);
    return errors;
  }

  publishDrafts(jobs: Job[], completionOrder = false) {
    const posts = completionOrder ? this.replies : jobs.flatMap(j => this.drafts.get(j.id) ?? []);
    this.drafts.clear();
    return posts;
  }

  async speak(room: Room, member: Member, job: Job, signal: AbortSignal,
    onText: (full: string) => void, memories?: ProjectMemory[]): Promise<string> {
    const provider = member.provider;
    const full = room.mode !== "direct" && provider === "claude" && this.claudeFull;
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
      const opened = await call<Snapshot>("open", { sandbox: full ? "danger-full-access" : "read-only", model, discussion: true });
      const { sessionId } = opened;
      const close = async () => { await call("close", { sessionId }).catch(() => {}); };
      if (opened.sandbox.type !== (full ? "dangerFullAccess" : "readOnly")) {
        await close();
        if (full) throw new Error("工作台主机未确认 Claude 完全访问，请更新该主机的工作台服务或切回只读。");
        throw new Error("未能开启只读讨论，请检查 CLI 版本。");
      }
      return { sessionId, threadId: opened.thread.id, cursor: opened.cursor ?? 0, seen: 0, close };
    };
    const send = (target: Session) => {
      check();
      return call<{ turn: Turn }>("send", {
        sessionId: target.sessionId, text: promptFor(room, member, job, target.seen, memories, full), model,
        discussion: true, approvalMode: full ? "yolo" : provider === "gemini" ? "plan" : undefined,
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
        if (state.pending.length) throw new Error("该成员请求额外权限，已停止本次发言。");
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
          // Claude room sessions use --no-session-persistence in both modes.
          if (provider !== "claude") {
            session.cursor = after;
            // Concurrent answers can be published in any position after the shared snapshot.
            session.seen = room.posts.length + (job.phase === "independent" ? 0 : 1);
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
