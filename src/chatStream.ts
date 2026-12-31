export type Item = {
  id: string;
  type: string;
  text?: string;
  summary?: string[];
  aggregatedOutput?: string;
  changes?: { path: string; diff: string; kind: { type: string } }[];
};
export type Turn = { id: string; status: string; items: Item[]; error?: { message: string } | null };
export type Prompt = {
  id: string | number;
  method: string;
  params: {
    itemId?: string;
    serverName?: string;
    message?: string;
    mode?: string;
    url?: string;
    requestedSchema?: { properties?: Record<string, unknown>; required?: string[] };
    reason?: string;
    command?: string;
    cwd?: string;
    grantRoot?: string;
    networkApprovalContext?: { host: string; protocol: string };
    questions?: {
      id: string;
      question: string;
      isSecret: boolean;
      options?: { label: string; description: string }[];
    }[];
  };
};
type Usage = {
  total: { totalTokens: number };
  last: { totalTokens: number };
  modelContextWindow: number | null;
};

export function contextPercent(usage?: Usage) {
  const limit = usage?.modelContextWindow;
  if (!usage || !limit || limit <= 0) return undefined;
  return Math.min(100, Math.max(0, Math.round(usage.last.totalTokens * 1000 / limit) / 10));
}

function validUsage(value?: Usage | null): value is Usage {
  return !!value && Number.isSafeInteger(value.total?.totalTokens) && value.total.totalTokens >= 0 &&
    Number.isSafeInteger(value.last?.totalTokens) && value.last.totalTokens >= 0 &&
    (value.modelContextWindow == null || Number.isSafeInteger(value.modelContextWindow));
}

export function restoreUsage(previous: Stream, threadId: string, snapshot?: Usage, cached?: string) {
  if (validUsage(snapshot)) return snapshot;
  if (previous.threadId === threadId && previous.usage) return previous.usage;
  if (!cached) return undefined;
  try {
    const value = JSON.parse(cached);
    return validUsage(value) ? value : undefined;
  } catch { return undefined; }
}
export type ChatEvent = {
  method: string;
  id?: Prompt["id"];
  params: {
    threadId: string;
    turn?: Turn;
    turnId?: string;
    item?: Item;
    itemId?: string;
    delta?: string;
    summaryIndex?: number;
    requestId?: Prompt["id"];
    tokenUsage?: Usage;
    willRetry?: boolean;
    error?: { message: string };
  };
};
export type Stream = {
  threadId: string;
  turns: Turn[];
  historyCursor?: string | null;
  pending: Prompt[];
  active?: string;
  usage?: Usage;
  warning?: string;
  retry?: { turnId?: string; message: string };
};

export function prependHistory(state: Stream, page: { turns: Turn[]; historyCursor: string | null }): Stream {
  // A page may overlap a turn already updated by live events.
  const seen = new Set(state.turns.map(turn => turn.id));
  const older = page.turns.filter(turn => {
    if (seen.has(turn.id)) return false;
    seen.add(turn.id);
    return true;
  });
  return { ...state, turns: [...older, ...state.turns], historyCursor: page.historyCursor };
}

// A completion may omit items that have already arrived individually.
export function mergeTurn(state: Stream, turn: Turn): Stream {
  const turns = state.turns.slice();
  const index = turns.findIndex((t) => t.id === turn.id);
  const old = turns[index];
  if (old && old.status !== "inProgress" && turn.status === "inProgress") return state;
  const items = new Map(old?.items.map((item) => [item.id, item]));
  for (const item of turn.items ?? []) items.set(item.id, item);
  turns[index < 0 ? turns.length : index] = { ...turn, items: [...items.values()] };
  const running = turn.status === "inProgress";
  return {
    ...state,
    turns,
    active: running ? turn.id : undefined,
    pending: running ? state.pending : [],
    warning: undefined,
    retry: undefined,
  };
}

export function receive(state: Stream, event: ChatEvent): Stream {
  const { method, params: p } = event;
  if (!p || p.threadId !== state.threadId) return state;
  if (event.id != null && (p.itemId || method === "mcpServer/elicitation/request") && !state.pending.some((q) => q.id === event.id)) {
    return {
      ...state,
      pending: [...state.pending, { method, id: event.id, params: { ...p, itemId: p.itemId } }],
    };
  }
  if (method === "serverRequest/resolved")
    return { ...state, pending: state.pending.filter((q) => q.id !== p.requestId) };
  if (method === "thread/tokenUsage/updated") return validUsage(p.tokenUsage) ? { ...state, usage: p.tokenUsage } : state;
  if (method === "error") {
    const message = p.error?.message;
    const attempt = message?.match(/^Reconnecting(?:\.{3}|…)\s*(\d+\s*\/\s*\d+)\b/i);
    if (p.willRetry ?? !!attempt) {
      if (p.turnId && state.active && p.turnId !== state.active) return state;
      const text = attempt ? '正在重新连接 ' + attempt[1] : '正在自动重试';
      return { ...state, retry: { turnId: p.turnId ?? state.active, message: text } };
    }
    return { ...state, warning: message, retry: undefined };
  }
  if ((method === "turn/started" || method === "turn/completed") && p.turn) return mergeTurn(state, p.turn);
  if (!p.turnId || !method.startsWith("item/")) return state;
  const index = state.turns.findIndex((t) => t.id === p.turnId);
  const turn = state.turns[index] ?? { id: p.turnId, items: [], status: "inProgress" };
  const items = turn.items.slice();
  const at = items.findIndex((item) => item.id === (p.item?.id ?? p.itemId));
  const old = at < 0 ? undefined : items[at];
  let next: Item;
  if (p.item && (method === "item/started" || method === "item/completed")) next = p.item;
  else if (p.itemId && typeof p.delta === "string") {
    const base = old ?? { id: p.itemId, type: method.split("/")[1] };
    switch (method) {
      case "item/agentMessage/delta":
      case "item/plan/delta":
        next = { ...base, text: (old?.text ?? "") + p.delta };
        break;
      case "item/commandExecution/outputDelta":
        next = { ...base, aggregatedOutput: (old?.aggregatedOutput ?? "") + p.delta };
        break;
      case "item/reasoning/summaryTextDelta": {
        const summary = old?.summary?.slice() ?? [];
        const i = p.summaryIndex ?? 0;
        summary[i] = (summary[i] ?? "") + p.delta;
        next = { ...base, summary };
        break;
      }
      default:
        return state;
    }
  } else return state;
  items[at < 0 ? items.length : at] = next;
  const turns = state.turns.slice();
  turns[index < 0 ? turns.length : index] = { ...turn, items };
  const retry = state.retry?.turnId && state.retry.turnId !== p.turnId ? state.retry : undefined;
  return { ...state, turns, retry };
}
