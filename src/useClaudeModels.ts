import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "./tauriRuntime";

type Labels = Record<string, string>;

function labelsOf(value: unknown): Labels {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("无效的 Claude 模型配置");
  const data = value as Labels;
  return Object.fromEntries(["", "sonnet", "opus", "haiku"]
    .filter(key => typeof data[key] === "string" && data[key].trim())
    .map(key => [key, data[key].trim()]));
}

export function useClaudeModels(projectId: string, installed: boolean) {
  const key = "code-terminal.chat." + projectId + ".claude.labels";
  const [labels, setLabels] = useState<Labels>(() => {
    try { return labelsOf(JSON.parse(localStorage.getItem(key) || "{}")); }
    catch { return {}; }
  });
  const [failed, setFailed] = useState(false);
  const sequence = useRef(0);
  const refresh = useCallback(async () => {
    const current = ++sequence.current;
    try {
      const result = await invoke<Labels>("codex_chat", { projectId, request: { provider: "claude", action: "claudeModels" } });
      if (current !== sequence.current) return;
      const next = labelsOf(result);
      setLabels(next);
      setFailed(false);
      try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* Session only. */ }
    } catch {
      if (current === sequence.current) setFailed(true);
    }
  }, [key, projectId]);
  useEffect(() => {
    if (installed) void refresh();
    return () => { sequence.current++; };
  }, [installed, refresh]);
  return { labels, refresh, failed };
}
