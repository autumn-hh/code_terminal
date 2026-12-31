import { useEffect, useState } from "react";
import { ArrowUp, Box, ChevronRight, Crown, Plus, X } from "lucide-react";
import { ChatPicker } from "./ChatPicker";
import { useClaudeModels } from "./useClaudeModels";
import { RoomRole } from "./RoomRole";
import { builtin, builtins, parseRoles, type Role } from "./roomRoles";
import { brands, invalidName, rolePromptFor, type Member } from "./roomLogic";
import { invoke } from "./tauriRuntime";
import "./roomMembers.css";

type Props = {
  addRef: React.RefObject<HTMLButtonElement>;
  claudeFull: boolean;
  onClaudeFull: (enabled: boolean) => void;
  direct: boolean;
  projectId: string;
  members: Member[];
  statusFor: (id: string) => string;
  hostId: string;
  onHost: (id: string) => void;
  disabled: boolean;
  onDetected: (providers: string[]) => void;
  onTextOnly: (models: string[]) => void;
  onChange: (members: Member[]) => void;
};

type Catalog = { model: string; hidden?: boolean; inputModalities?: string[]; isDefault?: boolean }[];
function cached(key: string) {
  try { return JSON.parse(localStorage.getItem(key) || "null"); }
  catch { return null; }
}
function brand(provider: string) {
  return <i aria-hidden="true" className={"chat-brand chat-brand-" + provider} />;
}

export function RoomMembers({ projectId, direct, members, statusFor, hostId, onHost, disabled, onChange, onDetected, onTextOnly, addRef, claudeFull, onClaudeFull }: Props) {
  const [expanded, setExpanded] = useState<string>();
  const roleKey = "code-terminal.room-roles.v1." + projectId;
  const [custom, setCustom] = useState<Role[] | null>(() => {
    try { return parseRoles(localStorage.getItem(roleKey) ?? "[]"); }
    catch { return null; }
  });
  function saveRoles(roles: Role[]) {
    if (!custom) throw new Error("角色库读取失败，无法更新。请检查本地存储。");
    localStorage.setItem(roleKey, JSON.stringify(roles));
    setCustom(roles);
  }
  const base = "code-terminal.chat." + projectId;
  const [installed, setInstalled] = useState<string[]>();
  const [codex, setCodex] = useState<Catalog>(() => {
    const rows = cached(base + ".catalog");
    return Array.isArray(rows) ? rows.filter(m => typeof m?.model === "string") : [];
  });
  const { labels, refresh: refreshClaude, failed: claudeFailed } = useClaudeModels(projectId, !!installed?.includes("claude"));
  const [gemini, setGemini] = useState<string[]>(() => {
    const rows = cached(base + ".gemini.catalog");
    return Array.isArray(rows) ? rows.filter(m => typeof m === "string") : [];
  });
  const [error, setError] = useState("");
  useEffect(() => {
    onTextOnly(codex.filter(m => m.inputModalities?.length && !m.inputModalities.includes("image"))
      .flatMap(m => m.isDefault ? [m.model, ""] : [m.model]));
  }, [codex, onTextOnly]);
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
    const id = Date.now().toString(36);
    onChange([...members, { id, provider, name: freeName(provider), ...builtin("讨论者"), model: "" }]);
    setExpanded(id);
  }
  return <aside className="room-members" aria-label="讨论成员">
    <div className="room-members-heading">
      <strong>讨论成员 <small>{members.length}/5</small></strong>
      <button ref={addRef} type="button" aria-label="添加成员" title="添加成员" disabled={disabled || members.length >= 5 || !available.length} onClick={add}>
        <Plus size={16} />
      </button>
    </div>
    {!direct && members.some(m => m.provider === "claude") && <label className="room-member-permission">Claude 权限
      <select aria-label="聊天室 Claude 权限" disabled={disabled} value={claudeFull ? "full" : "read"}
        onChange={e => onClaudeFull(e.target.value === "full")}>
        <option value="read">只读</option><option value="full">完全访问</option>
      </select>
    </label>}
    {custom === null && <small role="alert">本地角色库读取失败，内置角色仍可用。</small>}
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
      const preset = builtins.find(item => item.role === m.role) ?? custom?.find(item => item.role === m.role);
      const open = expanded === m.id;
      const status = invalid ? "名称无效" : missing ? "连接不可用" : statusFor(m.id);
      return <div className="room-member" key={m.id} role="group" aria-label={"成员 " + (index + 1)}>
        <button type="button" className="room-member-summary" aria-expanded={open}
          title={[m.name, !direct && m.role, brands[m.provider], label(m.model)].filter(Boolean).join(" · ")}
          onClick={() => setExpanded(open ? undefined : m.id)}>
          <span className="room-avatar">{brand(m.provider)}</span>
          <span className="room-member-title">
            <strong>{m.name || "未命名"}</strong>
            <small>{direct ? label(m.model) : m.role || "未设置角色"}</small>
          </span>
          {!direct && hostId === m.id && <Crown size={14} aria-label="主持人" />}
          {status && <small className="room-member-status" role="status" data-warning={invalid || missing}>{status}</small>}
          <ChevronRight size={14} aria-hidden="true" />
        </button>
        {open && <div className="room-member-settings">
          <div className="room-member-line">
            {index > 0 && <button type="button" disabled={disabled} title="调整发言顺序" aria-label={"上移 " + m.name}
              onClick={() => {
                const next = members.slice();
                [next[index-1], next[index]] = [m, next[index-1]];
                onChange(next);
              }}><ArrowUp size={14}/></button>}
            <input aria-label="成员名" placeholder="成员名" maxLength={24} disabled={disabled} value={m.name}
              aria-invalid={invalid} onChange={e => update({ name: e.target.value })} />
            {!direct && <label className="room-host" title="负责主持、智能决策和总结">
              <input type="radio" name="room-host" aria-label={"由 " + m.name + " 主持"}
                disabled={disabled} checked={hostId === m.id} onChange={() => onHost(m.id)} />主持
            </label>}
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
              onOpen={m.provider === "claude" ? refreshClaude : undefined}
              choices={[...new Set(["", ...options, m.model])].map(value => ({ value, label: label(value),
                detail: m.provider === "claude" && value && labels[value] ? value : undefined }))}
              onChange={model => update({ model })} />
          </div>
          {!direct && <RoomRole member={m} disabled={disabled} custom={custom ?? []} onCustom={saveRoles} onChange={update} />}
          {!direct && <details className="room-role-prompt">
            <summary>
              <ChevronRight size={14} aria-hidden="true" />角色提示词
              <span>{!prompt.trim() ? "可选" : preset?.rolePrompt === prompt ? "预设" : "自定义"}</span>
            </summary>
            <textarea aria-label={(m.name || "成员 " + (index + 1)) + " 的角色提示词"}
              rows={8} disabled={disabled} value={prompt}
              placeholder="例如，重点检查边界条件，给出可复现的测试步骤。"
              onChange={e => update({ rolePrompt: e.target.value })} />
          </details>}
          {invalid && <small>名称需唯一且方便 @点名，请避开空格、标点和“所有人”。</small>}
          {missing && <small>主机未检测到 {brands[m.provider]}，请切换连接。</small>}
        </div>}
      </div>;
    })}
    {error && <small role="status">{error}</small>}
    {claudeFailed && <small role="status">Claude 模型刷新失败，重新打开模型列表可重试</small>}
  </aside>;
}
