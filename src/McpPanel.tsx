import { useLayoutEffect, useRef, useState } from "react";
import { ProjectCatalog } from "./codexSessionCache";

type Server = { name: string; state: string | null; error?: string; count?: number };
const catalog = new ProjectCatalog<{ rows: Server[]; updated: string; sessionId: string }>();
const states: Record<string, string> = {
  configured: "已配置",
  connected: "已连接", starting: "连接中", notStarted: "未启动", failed: "连接失败",
  authenticationRequired: "需要登录", cancelled: "已取消", disabled: "已停用",
};

export function McpPanel({ projectKey, sessionId, open, call, connect, active, close }: {
  projectKey: string;
  connect: () => Promise<string>;
  sessionId: string;
  open: boolean;
  call: <T>(request: object) => Promise<T>;
  active: boolean;
  close: () => void;
}) {
  const [snapshot, setSnapshot] = useState(() => catalog.get(projectKey));
  const pending = useRef(false);
  const [loading, setLoading] = useState<"status" | "reload" | null>(null);
  const [error, setError] = useState("");
  async function refresh(reload = false, force = true) {
    if (pending.current) return;
    pending.current = true;
    setLoading(reload ? "reload" : "status");
    setError("");
    try {
      const result = await catalog.load(projectKey, async () => {
        let id = sessionId;
        if (reload && id) await call({ action: "mcpReload", sessionId: id });
        else if (reload) id = await connect();
        const rows = await call<Server[]>(id ? { action: "mcpStatus", sessionId: id } : { action: "mcpCatalog" });
        return { rows, updated: new Date().toLocaleTimeString(), sessionId: id };
      }, force);
      setSnapshot(result);
    } catch (e) {
      setError(String(e));
    } finally {
      pending.current = false;
      setLoading(null);
    }
  }
  useLayoutEffect(() => {
    if (!open || pending.current) return;
    const cached = catalog.get(projectKey);
    if (cached) setSnapshot(cached);
    else void refresh(false, false);
  }, [open, projectKey]);
  if (!open) return null;
  const rows = snapshot?.rows ?? [];
  const source = !snapshot?.sessionId ? "项目配置" : snapshot.sessionId === sessionId ? "当前会话快照" : "项目快照（其他会话）";
  return (
    <section className="chat-mcp" aria-label="MCP 服务">
      <header><strong>MCP 服务 {snapshot && <span>· {source} · {snapshot.updated}</span>}</strong>
        <button type="button" disabled={!!loading} onClick={() => void refresh()}>{loading === "status" ? "查询中…" : sessionId ? "刷新状态" : "刷新配置"}</button>
        <button type="button" disabled={!!loading || active} onClick={() => void refresh(true)}>{loading === "reload" ? "连接中…" : sessionId ? "全部重连" : "连接全部"}</button>
        <button type="button" onClick={close}>收起</button>
      </header>
      <div className="chat-mcp-list" aria-busy={!!loading}>
        {loading && !snapshot && <p role="status">正在加载 MCP 服务…</p>}
        {error ? <p role="alert">{error}</p> : !loading && !rows.length && <p>未发现 MCP 服务</p>}
        {rows.map((row, i) => <div key={row.name + i}>
          <strong>{row.name}</strong>
          <span>{row.state ? states[row.state] ?? row.state : "状态未知"}{row.count != null && " · " + row.count + " 个工具"}</span>
          {row.error && <small>{/timeout|timed out|超时/i.test(row.error) ? "超时" : /denied|forbidden|rejected|拒绝/i.test(row.error) ? "权限拒绝" : row.state === "connected" ? "工具列表异常" : "连接异常"} · {row.error}</small>}
        </div>)}
      </div>
    </section>
  );
}
