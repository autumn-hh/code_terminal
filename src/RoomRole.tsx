import { useRef, useState } from "react";
import { Check, ChevronDown, Pencil, Plus, Trash2, X } from "lucide-react";
import { rolePromptFor, type Member } from "./roomLogic";
import { builtins, roleSummary, type Role } from "./roomRoles";
import "./roomRole.css";

type Props = {
  member: Member;
  disabled: boolean;
  custom: Role[];
  onCustom: (roles: Role[]) => void;
  onChange: (role: Role) => void;
};

type Action = { kind: "apply" | "remove"; item: Role }
  | { kind: "edit"; item: Role; original?: Role };

export function RoomRole({ member, disabled, custom, onCustom, onChange }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [action, setAction] = useState<Action>();
  const [error, setError] = useState("");
  const roles = [...builtins, ...custom];
  const current = roles.find(r => r.role === member.role);
  const prompt = rolePromptFor(member);
  const modified = current ? prompt !== current.rolePrompt : !!prompt;

  function show(next?: Action) {
    setError(""); setAction(next);
    dialog.current?.scrollTo(0, 0);
  }
  function apply(item: Role) {
    if (disabled) return;
    onChange({ role: item.role, rolePrompt: item.rolePrompt });
    dialog.current?.close();
  }
  function commit() {
    if (!action || disabled) return;
    if (action.kind === "apply") return apply(action.item);
    try {
      if (action.kind === "remove") {
        onCustom(custom.filter(r => r !== action.item));
        show();
      } else if (action.kind === "edit") {
        const item = { ...action.item, role: action.item.role.trim() };
        if (!item.role || item.role.length > 80) return setError("请输入 1 至 80 个字符的角色名。");
        if (roles.some(r => r !== action.original && r.role === item.role)) return setError("角色名已存在，请换一个名称。");
        onCustom(action.original ? custom.map(r => r === action.original ? item : r) : [...custom, item]);
        apply(item);
      }
    } catch (e) {
      setError(e instanceof Error && !(e instanceof DOMException) ? e.message : "保存失败，请检查本地存储权限和空间。");
    }
  }
  function choice(item: Role) {
    const selected = item === current;
    const summary = roleSummary(item);
    return <button type="button" className="role-choice" key={item.role} aria-pressed={selected}
      disabled={disabled} title={summary} onClick={() => {
        if (modified && item.rolePrompt !== prompt) show({ kind: "apply", item });
        else apply(item);
      }}>
      <span>{item.role}<small>{summary}</small></span>{selected && <Check size={15} aria-hidden="true" />}
    </button>;
  }

  return <>
    <button type="button" className="role-trigger" disabled={disabled} aria-haspopup="dialog"
      aria-label={member.name + " 的角色，" + (member.role || "未设置")} title={member.role}
      onClick={() => { show(); dialog.current?.showModal(); }}>
      <small>角色</small><span>{member.role || "选择角色"}</span><ChevronDown size={14} aria-hidden="true" />
    </button>
    <dialog className="role-library" ref={dialog} aria-label="角色库">
      <div className="role-row"><strong>{member.name} · 选择角色</strong>
        <button type="button" aria-label="关闭角色库" onClick={() => dialog.current?.close()}><X size={16} /></button>
      </div>
      {!action ? <>
        <p>选择角色后自动填入提示词，可在成员卡片里调整。</p>
        {modified && current && <button type="button" className="role-primary" disabled={disabled}
          onClick={() => show({ kind: "apply", item: current })}>恢复当前角色的预设提示词</button>}
        <div className="role-row"><strong>自定义角色</strong>
          <button type="button" disabled={disabled} onClick={() => show({ kind: "edit",
            item: { role: current ? "" : member.role, rolePrompt: prompt } })}><Plus size={14}/>新建角色</button>
        </div>
        {custom.map(item => <div key={item.role} className="role-row">
          {choice(item)}
          <button type="button" disabled={disabled} aria-label={"编辑 " + item.role}
            onClick={() => show({ kind: "edit", original: item, item })}><Pencil size={14}/></button>
          <button type="button" disabled={disabled} aria-label={"删除 " + item.role}
            onClick={() => show({ kind: "remove", item })}><Trash2 size={14}/></button>
        </div>)}
        <strong>内置角色</strong>
        <div className="role-options">{builtins.map(choice)}</div>
      </> : <form onSubmit={e => { e.preventDefault(); commit(); }}>
        {action.kind === "edit" ? <>
          <label>角色名称<input autoFocus maxLength={80} value={action.item.role} placeholder="例如，需求分析师"
            onChange={e => setAction({ ...action, item: { ...action.item, role: e.target.value } })}/></label>
          <label>角色提示词<textarea rows={5} value={action.item.rolePrompt} placeholder="描述职责、关注点和输出要求"
            onChange={e => setAction({ ...action, item: { ...action.item, rolePrompt: e.target.value } })}/></label>
          <p>保存后更新本地角色库，并替换当前成员的角色和提示词。其他成员和已存模板保持原样。</p>
        </> : action.kind === "remove" ? <p>从角色库删除「{action.item.role}」？现有成员和已存模板保持原样。</p>
          : <><p>应用「{action.item.role}」会覆盖当前成员修改过的提示词。</p>
            <p>{action.item.rolePrompt || "此角色的提示词为空。"}</p></>}
        {error && <p role="alert">{error}</p>}
        <div className="role-row">
          <button type="button" onClick={() => show()}>取消</button>
          <button className="role-primary" type="submit" disabled={disabled}>
            {action.kind === "edit" ? "保存并应用" : action.kind === "remove" ? "确认删除" : "确认替换"}
          </button>
        </div>
      </form>}
    </dialog>
  </>;
}
