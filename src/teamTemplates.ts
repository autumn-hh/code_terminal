import { brands, createRoom, invalidName, modes, type Room } from "./roomLogic.js";

type Settings = Pick<Room, "members" | "mode" | "rounds" | "consensus" | "summarize" | "maxSpeeches" | "maxMinutes">;
export type TeamTemplate = Settings & { name: string };

export function makeTemplate(name: string, settings: Settings): TeamTemplate {
  const { mode, rounds, summarize, consensus, maxMinutes, maxSpeeches } = settings;
  if (typeof name !== "string" || !name.trim() || name.trim().length > 48) throw new Error("请填写 1 至 48 个字符的模板名。");
  if (typeof mode !== "string" || !Object.prototype.hasOwnProperty.call(modes, mode) ||
      !Number.isInteger(rounds) || rounds < 1 || rounds > 20 ||
      typeof summarize !== "boolean" || typeof consensus !== "boolean" ||
      (maxMinutes !== undefined && (!Number.isInteger(maxMinutes) || maxMinutes < 1 || maxMinutes > 120)) ||
      (maxSpeeches !== undefined && (!Number.isInteger(maxSpeeches) || maxSpeeches < 5 || maxSpeeches > 101))) {
    throw new Error("请检查讨论模式、轮数和预算。");
  }
  if (!Array.isArray(settings.members) || settings.members.length < 2 || settings.members.length > 5) {
    throw new Error("请选择 2 至 5 名成员。");
  }
  // Copy only editable fields. Regenerate member IDs in their saved order.
  const members = settings.members.map(({ name, provider, model, role, rolePrompt }, i) => {
    if (typeof name !== "string" || typeof model !== "string" || typeof role !== "string" ||
        typeof provider !== "string" || !Object.prototype.hasOwnProperty.call(brands, provider) ||
        (rolePrompt !== undefined && typeof rolePrompt !== "string")) throw new Error("成员配置无效。");
    return { id: String(i), name, provider, model, role, rolePrompt };
  });
  if (members.some(m => invalidName(m, members))) throw new Error("请检查成员名称，确保名称有效且不重复。");
  return { name: name.trim(), members, mode, rounds, summarize, consensus, maxMinutes, maxSpeeches };
}

export function parseTemplates(raw: string): TeamTemplate[] {
  const result: TeamTemplate[] = [];
  let rows: unknown;
  try { rows = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(rows)) return [];
  for (const row of rows) {
    try {
      const template = makeTemplate(row.name, row);
      if (!result.some(t => t.name === template.name)) result.push(template);
    } catch { /* One damaged entry should not hide other teams. */ }
  }
  return result;
}

export function roomFromTemplate(template: TeamTemplate): Room {
  const { name: _, ...settings } = makeTemplate(template.name, template);
  return { ...createRoom([]), ...settings };
}
