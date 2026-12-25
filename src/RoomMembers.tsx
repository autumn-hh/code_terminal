import { useEffect, useState } from "react";
import { ArrowUp, Box, ChevronRight, Plus, X } from "lucide-react";
import { ChatPicker } from "./ChatPicker";
import { brands, invalidName, rolePromptFor, type Member } from "./roomLogic";
import { invoke } from "./tauriRuntime";
import "./roomMembers.css";

type Props = {
  projectId: string;
  members: Member[];
  disabled: boolean;
  onDetected: (providers: string[]) => void;
  onChange: (members: Member[]) => void;
};

type Catalog = { model: string; hidden?: boolean }[];
function cached(key: string) {
  try { return JSON.parse(localStorage.getItem(key) || "null"); }
  catch { return null; }
}
function brand(provider: string) {
  return <i aria-hidden="true" className={"chat-brand chat-brand-" + provider} />;
}

export function RoomMembers({ projectId, members, disabled, onChange, onDetected }: Props) {
  const base = "code-terminal.chat." + projectId;
  const [installed, setInstalled] = useState<string[]>();
  const [codex, setCodex] = useState<Catalog>(() => {
    const rows = cached(base + ".catalog");
    return Array.isArray(rows) ? rows.filter(m => typeof m?.model === "string") : [];
  });
  const [labels, setLabels] = useState<Record<string, string>>(() => cached(base + ".claude.labels") || {});
  const [gemini, setGemini] = useState<string[]>(() => {
    const rows = cached(base + ".gemini.catalog");
    return Array.isArray(rows) ? rows.filter(m => typeof m === "string") : [];
  });
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    const load = <T,>(provider: string, action: string, apply: (result: T) => void) => {
      void invoke<T>("codex_chat", { projectId, request: { provider, action } })
        .then(result => { if (active) apply(result); })
        .catch(() => { if (active) setError(action === "providers" ? "无法检测主机上的 CLI" : "部分模型列表刷新失败，可使用已有配置"); });
    };
    const timer = window.setTimeout(() => load<string[]>("codex", "providers", available => {
      setInstalled(available);
      onDetected(available);
      if (available.includes("codex")) load<{data: Catalog}>("codex", "modelCatalog", r => setCodex(r.data));
      if (available.includes("claude")) load<Record<string,string>>("claude", "claudeModels", setLabels);
      if (available.includes("gemini")) load<string[]>("gemini", "geminiModels", setGemini);
    }), 0);
    return () => { active = false; window.clearTimeout(timer); };
  }, [projectId, onDetected]);

  const available = Object.keys(brands).filter(id => !installed || installed.includes(id));
  function freeName(provider: string, except?: string) {
    let name = brands[provider];
    let suffix = 2;
    while (members.some(m => m.id !== except && m.name === name)) name = brands[provider] + suffix++;
    return name;
  }
  function add() {
    const provider = available.find(id => !members.some(m => m.provider === id)) || available[0];
    if (!provider || disabled || members.length >= 5) return;
    onChange([...members, { id: Date.now().toString(36), provider, name: freeName(provider), role: "讨论者", model: "" }]);
  }
  return <aside className="room-members" aria-label="讨论成员">
    <strong>讨论成员 · {members.length}</strong>
    <small>首位成员负责主持和总结</small>
    {members.map((m, index) => {
      function update(patch: Partial<Member>) {
        if (!disabled) onChange(members.map(item => item === m ? { ...item, ...patch } : item));
      }
      const missing = !available.includes(m.provider);
      const options = m.provider === "codex" ? codex.filter(row => !row.hidden).map(row => row.model)
        : m.provider === "claude" ? ["sonnet", "opus", "haiku"] : m.provider === "gemini" ? gemini : [];
      const label = (value: string) => m.provider === "claude" && typeof labels[value] === "string"
        ? (value ? "" : "默认 · ") + labels[value] : value || "默认模型";
      const invalid = invalidName(m, members);
      const prompt = rolePromptFor(m);
      return <div className="room-member" key={m.id} role="group" aria-label={"成员 " + (index + 1)}>
        <div className="room-member-line">
          {index > 0 && <button type="button" disabled={disabled} title="向前移动，首位负责主持" aria-label={"上移 " + m.name}
            onClick={() => {
              const next = members.slice();
              [next[index-1], next[index]] = [m, next[index-1]];
              onChange(next);
            }}><ArrowUp size={14}/></button>}
          <input aria-label="成员名" placeholder="成员名" maxLength={24} disabled={disabled} value={m.name}
            aria-invalid={invalid} onChange={e => update({ name: e.target.value })} />
          <input aria-label="角色" placeholder="角色" maxLength={80} disabled={disabled} value={m.role}
            title={m.role} onChange={e => update({ role: e.target.value })} />
          <button type="button" aria-label={"移除 " + m.name} disabled={disabled || members.length <= 2}
            onClick={() => onChange(members.filter(item => item !== m))}><X size={15} /></button>
        </div>
        <div className="room-member-line">
          <ChatPicker kind="provider" label="连接" value={m.provider} caption={brands[m.provider]} disabled={disabled}
            icon={brand(m.provider)} choices={Object.entries(brands).map(([value,label]) => ({ value, label,
              icon: brand(value), disabled: !available.includes(value), detail: available.includes(value) ? undefined : "主机未检测到" }))}
            onChange={provider => {
              if (provider !== m.provider) update({ provider, model: "", name: m.name === brands[m.provider] ? freeName(provider, m.id) : m.name });
            }} />
          <ChatPicker kind="model" label="模型" icon={<Box size={14} />} value={m.model} caption={label(m.model)}
            disabled={disabled || missing || (!options.length && !m.model)} searchable
            choices={[...new Set(["", ...options, m.model])].map(value => ({ value, label: label(value) }))}
            onChange={model => update({ model })} />
        </div>
        <details className="room-role-prompt">
          <summary>
            <ChevronRight size={14} aria-hidden="true" />角色提示词
            <span>{prompt.trim() ? "已设置" : "可选"}</span>
          </summary>
          <textarea aria-label={(m.name || "成员 " + (index + 1)) + " 的角色提示词"}
            rows={4} disabled={disabled} value={prompt}
            placeholder="例如，重点检查边界条件，给出可复现的测试步骤。"
            onChange={e => update({ rolePrompt: e.target.value })} />
        </details>
        {invalid && <small>名称需唯一且方便 @点名，请避开空格、标点和“所有人”。</small>}
        {missing && <small>主机未检测到 {brands[m.provider]}，请切换连接。</small>}
      </div>;
    })}
    {error && <small role="status">{error}</small>}
    <button type="button" disabled={disabled || members.length >= 5 || !available.length} onClick={add}>
      <Plus size={14} /> 添加成员 · {members.length}/5
    </button>
  </aside>;
}
