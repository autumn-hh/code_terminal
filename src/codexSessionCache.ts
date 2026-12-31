import type { CodexSessionSummary, Project } from "./types";

export function orderedProjects(projects: Project[], activity: Record<string, number>, pinned: string[], manual: boolean) {
  const pins = new Set(pinned);
  return projects.map(project => ({ ...project,
    lastOpenedAt: Math.max(project.lastOpenedAt, activity[project.id] ?? 0),
  })).sort((a, b) => Number(pins.has(b.id)) - Number(pins.has(a.id)) ||
    (manual || pins.has(a.id) ? 0 : b.lastOpenedAt - a.lastOpenedAt));
}

export function recentSessions(rows: CodexSessionSummary[]) {
  const unique = new Map<string, CodexSessionSummary>();
  for (const row of rows) {
    const key = (row.provider ?? "codex") + ":" + row.id;
    const prev = unique.get(key);
    if (!prev || row.updatedAt > prev.updatedAt) unique.set(key, row);
  }
  return [...unique.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

type ProjectIdentity = { id: string; path: string };
type CacheStorage = Pick<Storage, "getItem" | "setItem">;
const storagePrefix = "opencode-workbench.codex-sessions.v1:";

export function openChatRequest(sandbox: string, model: string, threadId?: string) {
  return { action: "open", sandbox, model: model || undefined, threadId };
}

// Keep project catalogs in this window only. Empty results are valid cache hits.
export class ProjectCatalog<T> {
  private values = new Map<string, T>();
  private pending = new Map<string, Promise<T>>();

  get(key: string) { return this.values.get(key); }

  load(key: string, fetch: () => Promise<T>, refresh = false): Promise<T> {
    const cached = this.get(key);
    if (!refresh && cached !== undefined) return Promise.resolve(cached);
    const pending = this.pending.get(key);
    if (pending && !refresh) return pending;
    const request = Promise.resolve().then(fetch).then(value => {
      if (this.pending.get(key) === request) this.values.set(key, value);
      return value;
    }).finally(() => {
      if (this.pending.get(key) === request) this.pending.delete(key);
    });
    this.pending.set(key, request);
    return request;
  }
}

// Only coordinate idle disconnects. The confirming window alone performs deletion.
export function historyChannel(project: ProjectIdentity, id: string) {
  return "code-terminal.release.v1:" + codexSessionProjectKey(project) + ":" + id;
}

export async function deleteWithPeerRelease(project: ProjectIdentity, id: string, remove: () => Promise<void>, timeout = 3500) {
  try { await remove(); return; }
  catch (error) {
    if (!String(error).includes("此会话仍被占用") || typeof BroadcastChannel === "undefined") throw error;
    const channel = new BroadcastChannel(historyChannel(project, id));
    try {
      const response = await new Promise<string>(resolve => {
        const timer = setTimeout(() => resolve("timeout"), timeout);
        channel.onmessage = ({ data }) => {
          if (data !== "released" && data !== "protected") return;
          clearTimeout(timer);
          resolve(data);
        };
        channel.postMessage({ releaseBefore: Date.now() + timeout });
      });
      if (response === "protected") throw new Error("其他窗口正在处理该会话或有未保存草稿，请先在原窗口处理。");
      if (response !== "released") throw error;
    } finally { channel.close(); }
    await remove();
  }
}

export function codexSessionProjectKey(project: ProjectIdentity) {
  const windows = /^[a-z]:[\\/]/i.test(project.path) || project.path.startsWith("\\\\");
  let path = windows ? project.path.replace(/\\/g, "/").toLowerCase() : project.path;
  const unc = path.startsWith("//");
  path = path.replace(/\/+/g, "/").replace(/\/$/, "");
  if (unc) path = "/" + path;
  if (!path) path = "/";
  return JSON.stringify([project.id, path]);
}

function parseSessions(value: unknown): CodexSessionSummary[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const sessions: CodexSessionSummary[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || typeof entry.id !== "string" || !entry.id ||
      typeof entry.title !== "string" || typeof entry.cwd !== "string" ||
      typeof entry.updatedAt !== "number" || !Number.isFinite(entry.updatedAt) || entry.updatedAt < 0) return undefined;
    sessions.push({ id: entry.id, title: entry.title, cwd: entry.cwd, updatedAt: entry.updatedAt });
  }
  return sessions;
}

// Missing records in a limited recent-history response are not deletions.
// Keep every previously loaded ID; a refresh replaces fields for matching IDs.
function mergeSessions(previous: CodexSessionSummary[], incoming: CodexSessionSummary[]) {
  const merged = new Map<string, CodexSessionSummary>();
  for (const session of incoming) merged.set(session.id, session);
  for (const session of previous) if (!merged.has(session.id)) merged.set(session.id, session);
  return [...merged.values()];
}

export class CodexSessionCache {
  private deleted = new Set<string>();
  private memory = new Map<string, CodexSessionSummary[]>();
  private readKeys = new Set<string>();
  private pending = new Map<string, Promise<CodexSessionSummary[]>>();

  constructor(private storage: () => CacheStorage) {}

  private identity(project: ProjectIdentity, session: CodexSessionSummary) {
    return JSON.stringify([codexSessionProjectKey(project), session.provider ?? "codex", session.id]);
  }

  visible(project: ProjectIdentity, rows: CodexSessionSummary[]) {
    return rows.filter(row => !this.deleted.has(this.identity(project, row)));
  }

  remove(project: ProjectIdentity, session: CodexSessionSummary) {
    this.deleted.add(this.identity(project, session));
    if ((session.provider ?? "codex") !== "codex") return;
    const key = codexSessionProjectKey(project);
    const sessions = this.visible(project, this.get(project) ?? []);
    this.memory.set(key, sessions);
    try {
      this.storage().setItem(storagePrefix + key, JSON.stringify({ version: 1, sessions }));
    } catch { /* Keep the in-memory list consistent when storage is unavailable. */ }
  }

  get(project: ProjectIdentity): CodexSessionSummary[] | undefined {
    const key = codexSessionProjectKey(project);
    if (!this.readKeys.has(key)) {
      this.readKeys.add(key);
      try {
        const raw = this.storage().getItem(storagePrefix + key);
        const saved: unknown = raw ? JSON.parse(raw) : null;
        if (saved && typeof saved === "object" && "version" in saved && saved.version === 1 && "sessions" in saved) {
          const sessions = parseSessions(saved.sessions);
          if (sessions) this.memory.set(key, recentSessions(sessions));
        }
      } catch {
        // Private browsing, invalid JSON and disabled storage still allow live history.
      }
    }
    return this.memory.get(key);
  }

  load(project: ProjectIdentity, fetchSessions: () => Promise<CodexSessionSummary[]>, force: boolean | "complete" = false): Promise<CodexSessionSummary[]> {
    const key = codexSessionProjectKey(project);
    const cached = this.get(project);
    if (!force && cached !== undefined) return Promise.resolve(cached);
    const pending = this.pending.get(key);
    if (pending) return pending;
    // One request per identity, including repeated refresh clicks. Different
    // projects/paths never share pending results, even if their names match.
    const request = Promise.resolve().then(fetchSessions).then(value => {
      const sessions = parseSessions(value);
      if (!sessions) throw new Error("历史会话数据格式无效");
      const merged = this.visible(project, force === "complete" ? recentSessions(sessions) : mergeSessions(this.memory.get(key) ?? [], sessions));
      this.memory.set(key, merged);
      try {
        this.storage().setItem(storagePrefix + key, JSON.stringify({ version: 1, sessions: merged }));
      } catch {
        // Retain the complete in-memory result if persistence is unavailable/full.
      }
      return merged;
    }).finally(() => {
      if (this.pending.get(key) === request) this.pending.delete(key);
    });
    this.pending.set(key, request);
    return request;
  }
}
