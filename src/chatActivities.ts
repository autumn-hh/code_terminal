// Only fields displayed by the client. New app-server item types are ignored.
type TextPart = { type: string; text?: string; path?: string; name?: string };
export type Change = { path: string; diff: string; kind: { type: string; move_path?: string | null } };
export type Item = {
  id: string;
  type: string;
  status?: string;
  text?: string;
  content?: TextPart[] | string[];
  summary?: string[];
  command?: string;
  aggregatedOutput?: string | null;
  exitCode?: number | null;
  changes?: Change[];
  server?: string;
  tool?: string;
  name?: string;
  arguments?: unknown;
  result?: { content?: TextPart[]; structuredContent?: unknown } | null;
  error?: { message?: string } | null;
  contentItems?: TextPart[] | null;
  output?: string | TextPart[];
  query?: string;
  review?: string;
  durationMs?: number | null;
  completedAtMs?: number | null;
};

export type Turn = { id: string; items: Item[]; status: string; error?: { message?: string } | null };

export function partsText(parts?: TextPart[] | string[] | null) {
  return (
    parts
      ?.map((part) => {
        if (typeof part === "string") return part;
        if (typeof part?.text === "string") return part.text;
        if (part?.name || part?.path) return part.name || part.path;
        return /audio/i.test(part?.type) ? "〔音频〕" : /image/i.test(part?.type) ? "〔图片〕" : "";
      })
      .filter(Boolean)
      .join("\n") ?? ""
  );
}

export const statusText: Record<string, string> = {
  inProgress: "执行中",
  completed: "完成",
  failed: "失败",
  declined: "已拒绝",
  interrupted: "已中断",
};

const toolTypes = new Set(["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall",
  "functionCallOutput", "collabAgentToolCall"]);

export function groupActivities(items: Item[]) {
  const rows: (Item | Item[])[] = [];
  for (const item of items) {
    if (item.type === "reasoning" && !item.summary?.join("")) continue;
    const last = rows[rows.length - 1];
    if (!toolTypes.has(item.type)) rows.push(item);
    else if (Array.isArray(last)) last.push(item);
    else rows.push([item]);
  }
  return rows;
}

export function toolOutput(item: Item) {
  const result = typeof item.output === "string" ? item.output
    : partsText(item.output ?? item.contentItems ?? item.result?.content);
  return item.error?.message || result || JSON.stringify(item.result?.structuredContent, null, 2)
    || item.tool || item.name;
}

export function searchActivities(items: Item[], query: string) {
  const needle = query.trim().toLowerCase();
  if (!needle) return items;
  const matches = (value?: string | null) => value?.toLowerCase().includes(needle);
  return items.filter(item =>
    [item.server, item.tool, item.name, item.command, item.aggregatedOutput,
      item.status && (statusText[item.status] || item.status),
      item.exitCode != null ? "退出码 " + item.exitCode : undefined].some(matches) ||
    item.changes?.some(change => matches(change.path) || matches(change.kind?.move_path) || matches(change.diff)) ||
    matches(JSON.stringify(item.arguments, null, 2)) || matches(toolOutput(item)));
}
