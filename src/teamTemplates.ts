import { brands, createRoom, hostOf, invalidName, modes, type Room } from "./roomLogic.js";
import { builtin, upgradedPrompt } from "./roomRoles.js";

type Settings = Pick<Room, "hostId" | "members" | "mode" | "rounds" | "consensus" | "summarize" | "maxSpeeches" | "maxMinutes">;
export type TeamTemplate = Settings & { name: string };

export const presets = [
  { name: "全栈开发团队", mode: "team", roles: ["架构师", "前端工程师", "后端工程师", "测试工程师"] },
  { name: "代码评审团队", mode: "review", roles: ["架构师", "代码评审员", "安全专家"] },
  { name: "产品设计团队", mode: "team", roles: ["产品经理", "UI/UX 设计师", "前端工程师"] },
  { name: "技术攻坚团队", mode: "smart", roles: ["架构师", "性能专家", "反方辩手"] },
  { name: "自由讨论团队", mode: "free", roles: ["技术顾问", "讨论者", "反方辩手"] },
] as const;

export function roomFromPreset(preset: typeof presets[number], room: Room, installed?: string[]): Room {
  const connections = room.members.filter(m => !installed || installed.includes(m.provider))
    .map(({ provider, model }) => ({ provider, model }));
  if (!connections.length) {
    const fallback = installed?.find(id => Object.prototype.hasOwnProperty.call(brands, id));
    if (fallback) connections.push({ provider: fallback, model: "" });
  }
  if (!connections.length) throw new Error("主机未检测到可用连接，请检查 CLI。");
  const names = new Set<string>();
  const members = preset.roles.map((role, i) => {
    const connection = connections[i % connections.length];
    const base = brands[connection.provider];
    let name = base;
    for (let n = 2; names.has(name); n++) name = base + n;
    names.add(name);
    return { id: String(i), ...connection, name, ...builtin(role) };
  });
  return { ...createRoom([]), members, mode: preset.mode, hostId: members[0].id };
}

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
  const hostId = String(settings.members.indexOf(hostOf(settings)));
  return { name: name.trim(), members, hostId, mode, rounds, summarize, consensus, maxMinutes, maxSpeeches };
}

export function parseTemplates(raw: string): TeamTemplate[] {
  const result: TeamTemplate[] = [];
  let rows: unknown;
  try { rows = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(rows)) return [];
  for (const row of rows) {
    try {
      const template = makeTemplate(row.name, row);
      for (const member of template.members) {
        member.rolePrompt = upgradedPrompt(member.role, member.rolePrompt);
      }
      if (!result.some(t => t.name === template.name)) result.push(template);
    } catch { /* One damaged entry should not hide other teams. */ }
  }
  return result;
}

export function roomFromTemplate(template: TeamTemplate): Room {
  const { name: _, ...settings } = makeTemplate(template.name, template);
  return { ...createRoom([]), ...settings };
}
