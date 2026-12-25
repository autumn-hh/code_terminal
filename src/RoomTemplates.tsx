import { useRef, useState } from "react";
import { LayoutTemplate, X } from "lucide-react";
import { modes, type Room } from "./roomLogic";
import { makeTemplate, parseTemplates, presets, roomFromPreset, roomFromTemplate, type TeamTemplate } from "./teamTemplates";
import "./roomTemplates.css";

type Props = { projectId: string; room: Room; installed?: string[]; disabled: boolean; onCreate: (room: Room) => void };

export function RoomTemplates({ projectId, room, installed, disabled, onCreate }: Props) {
  const key = "code-terminal.room-templates.v1." + projectId;
  const dialog = useRef<HTMLDialogElement>(null);
  const [teams, setTeams] = useState<TeamTemplate[]>([]);
  const [name, setName] = useState("");
  const [removing, setRemoving] = useState("");
  const [error, setError] = useState("");
  const read = () => parseTemplates(localStorage.getItem(key) ?? "[]");
  function open() {
    setName(""); setRemoving(""); setError("");
    try { setTeams(read()); }
    catch { setTeams([]); setError("无法读取本地模板。"); }
    dialog.current?.showModal();
  }
  function change(remove?: string) {
    if (disabled) return;
    try {
      const current = read();
      if (!remove && current.some(t => t.name === name.trim())) throw new Error("这个模板名已存在，请换一个名称。");
      const next = remove ? current.filter(t => t.name !== remove) : [makeTemplate(name, room), ...current];
      localStorage.setItem(key, JSON.stringify(next));
      setTeams(next); setRemoving(""); setError("");
      if (!remove) setName("");
    } catch (e) {
      setError(e instanceof Error && !(e instanceof DOMException) ? e.message : "保存失败，请检查本地存储权限和可用空间。");
    }
  }
  return <>
    <button type="button" disabled={disabled} aria-haspopup="dialog" onClick={open}><LayoutTemplate size={15}/>一键组队 · 团队模板</button>
    <dialog ref={dialog} className="room-templates" aria-label="团队模板">
      <div><strong>团队模板</strong><button type="button" aria-label="关闭模板" onClick={() => dialog.current?.close()}><X size={15}/></button></div>
      <p>一键组队会新建空白讨论，优先沿用当前可用模型，连接不足时允许复用。首位默认主持，可另选。</p>
      <div className="team-presets">
        {presets.map(t => <button key={t.name} type="button" disabled={disabled} onClick={() => {
          try {
            const next = roomFromPreset(t, room, installed);
            dialog.current?.close(); onCreate(next);
          } catch (e) { setError(String(e)); }
        }}><strong>{t.name}</strong><span>{modes[t.mode]}</span><small>{t.roles.join(" · ")}</small></button>)}
      </div>
      <section><strong>我的模板</strong>
      <p>按项目在本机保存成员、主持人、角色提示词和讨论设置。</p>
      <form onSubmit={e => { e.preventDefault(); change(); }}>
        <input aria-label="模板名称" placeholder="模板名称" maxLength={48} value={name} onChange={e => setName(e.target.value)}/>
        <button disabled={disabled || !name.trim()}>保存当前团队</button>
      </form>
      {error && <p role="alert">{error}</p>}
      {!teams.length && !error && <p>当前项目还没有团队模板。</p>}
      </section>
      {teams.map(t => <section key={t.name} aria-label={t.name}>
        <strong>{t.name}</strong>
        <p>{modes[t.mode]} · {t.members.map(m => m.name + "（" + m.role + (m.id === t.hostId ? " · 主持" : "") + "）").join("、")}</p>
        <div>{removing === t.name ? <>
          <button type="button" onClick={() => setRemoving("")}>取消</button>
          <button type="button" disabled={disabled} onClick={() => change(t.name)}>确认删除模板</button>
        </> : <>
          <button type="button" disabled={disabled} onClick={() => setRemoving(t.name)}>删除</button>
          <button type="button" disabled={disabled} onClick={() => { dialog.current?.close(); onCreate(roomFromTemplate(t)); }}>新建讨论</button>
        </>}</div>
      </section>)}
    </dialog>
  </>;
}
