import { useEffect, useState } from "react";

type Server = { name: string; state: string | null; error?: string; count?: number };
const states: Record<string, string> = {
  connected: "已连接", starting: "连接中", notStarted: "未启动", failed: "连接失败",
  authenticationRequired: "需要登录", cancelled: "已取消", disabled: "已停用",
};

export function McpPanel({ sessionId, call, active, close }: {
  sessionId: string;
  call: <T>(request: object) => Promise<T>;
  active: boolean;
  close: () => void;
}) {
  const [rows, setRows] = useState<Server[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  async function refresh(reload = false) {
    setLoading(true);
    setError("");
    try {
      if (reload) await call({ action: "mcpReload", sessionId });
      setRows(await call<Server[]>({ action: "mcpStatus", sessionId }));
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    const timer = window.setTimeout(() => void refresh(), 0);
    return () => window.clearTimeout(timer);
  }, [sessionId]);
  useEffect(() => {
    if (loading || error || !rows.some((s) => s.state === "starting")) return;
    const timer = window.setTimeout(() => void refresh(), 3000);
    return () => window.clearTimeout(timer);
  }, [loading, rows, error]);
  return (
    <section className="chat-mcp" aria-label="MCP 服务">
      <header><strong>MCP 服务</strong>
        <button type="button" disabled={loading} onClick={() => void refresh()}>刷新</button>
        <button type="button" disabled={loading || active} onClick={() => void refresh(true)}>重载全部连接</button>
        <button type="button" onClick={close}>收起</button>
      </header>
      {error ? <p role="alert">{error}</p> : !rows.length && <p>{loading ? "查询中…" : "未发现 MCP 服务"}</p>}
      {!error && rows.map((row, i) => <div key={row.name + i}>
        <strong>{row.name}</strong>
        <span>{row.state ? states[row.state] ?? row.state : "状态未知"}{row.count != null && " · " + row.count + " 个工具"}</span>
        {row.error && <small>{/timeout|timed out|超时/i.test(row.error) ? "超时" : /denied|forbidden|rejected|拒绝/i.test(row.error) ? "权限拒绝" : row.state === "connected" ? "工具列表异常" : "连接异常"} · {row.error}</small>}
      </div>)}
    </section>
  );
}
