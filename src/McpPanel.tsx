import { useEffect, useRef, useState } from "react";

type Server = { name: string; state: string | null; error?: string; count?: number };
const states: Record<string, string> = {
  connected: "已连接", starting: "连接中", notStarted: "未启动", failed: "连接失败",
  authenticationRequired: "需要登录", cancelled: "已取消", disabled: "已停用",
};

export function McpPanel({ sessionId, open, call, active, close }: {
  sessionId: string;
  open: boolean;
  call: <T>(request: object) => Promise<T>;
  active: boolean;
  close: () => void;
}) {
  const [rows, setRows] = useState<Server[]>([]);
  const queried = useRef(false);
  const [loading, setLoading] = useState<"status" | "reload" | null>("status");
  const [updated, setUpdated] = useState("");
  const [error, setError] = useState("");
  async function refresh(reload = false) {
    setLoading(reload ? "reload" : "status");
    setError("");
    try {
      if (reload) await call({ action: "mcpReload", sessionId });
      setRows(await call<Server[]>({ action: "mcpStatus", sessionId }));
      setUpdated(new Date().toLocaleTimeString());
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(null);
    }
  }
  useEffect(() => {
    // The parent keys this component by session, so closing preserves the last snapshot.
    if (!open || queried.current) return;
    queried.current = true;
    void refresh();
  }, [open]);
  if (!open) return null;
  return (
    <section className="chat-mcp" aria-label="MCP 服务">
      <header><strong>MCP 服务 {updated && <span>· {updated} 更新</span>}</strong>
        <button type="button" disabled={!!loading} onClick={() => void refresh()}>{loading === "status" ? "查询中…" : "刷新状态"}</button>
        <button type="button" disabled={!!loading || active} onClick={() => void refresh(true)}>{loading === "reload" ? "重连中…" : "全部重连"}</button>
        <button type="button" onClick={close}>收起</button>
      </header>
      <div className="chat-mcp-list" aria-busy={!!loading}>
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
