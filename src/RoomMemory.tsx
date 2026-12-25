import { useRef, useState } from "react";
import { BookOpen, X } from "lucide-react";
import type { ProjectMemory, Room } from "./roomLogic";
import type { RoomSessions } from "./roomTransport";
import "./roomMemory.css";

type Props = {
  sessions: Pick<RoomSessions, "searchMemory" | "saveMemory">;
  room: Room;
  enabled: boolean;
  disabled: boolean;
  onChange: (enabled: boolean) => void;
};

export function RoomMemory({ sessions, room, enabled, disabled, onChange }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const lastSearch = useRef(0);
  const [query, setQuery] = useState("");
  const [searched, setSearched] = useState("");
  const [items, setItems] = useState<ProjectMemory[]>([]);
  const [loading, setLoading] = useState(false);
  const [readError, setReadError] = useState("");
  const [draft, setDraft] = useState<{ title: string; content: string }>();
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [saved, setSaved] = useState("");
  const tooLong = draft && Array.from(draft.content.trim()).length > 4000;
  const canSave = !!draft?.title.trim() && !!draft.content.trim() && !disabled && !saving && !tooLong;

  async function search(value: string) {
    const id = ++lastSearch.current;
    setLoading(true); setReadError(""); setSearched(value);
    try {
      const matches = await sessions.searchMemory(value);
      if (id === lastSearch.current) setItems(matches);
    } catch (err) {
      if (id === lastSearch.current) setReadError(String(err).includes("移除敏感信息") ? "请先移除敏感信息和 Git 差异。"
        : "项目记忆读取失败，请检查主机上的 Codex 和 project-context MCP。你可以继续讨论。");
    } finally {
      if (id === lastSearch.current) setLoading(false);
    }
  }

  function edit() {
    const posts = [...room.posts].reverse();
    const latest = posts.findIndex(p => !p.provider);
    const summary = posts.find((p, i) => i < latest && p.summary);
    setDraft({ title: "", content: summary?.text ?? "" });
    setSaveError(""); setSaved("");
  }

  async function save() {
    if (!draft || !canSave) return;
    setSaving(true); setSaveError("");
    try {
      await sessions.saveMemory(room.id, draft.title.trim(), draft.content.trim());
      setSaved(draft.title.trim()); setDraft(undefined); setQuery("");
      if (dialog.current?.open) void search("");
    } catch (err) {
      setSaveError(String(err).includes("移除敏感信息") ? "请先移除敏感信息和 Git 差异。"
        : "未能确认保存结果，请检查项目记忆后重试。草稿已保留。");
    } finally { setSaving(false); }
  }

  return <>
    <button type="button" className="memory-trigger" aria-haspopup="dialog" data-enabled={enabled}
      title={enabled ? "项目记忆 · 已开启自动引用" : "查看项目记忆和保存讨论结论"}
      onClick={() => { dialog.current?.showModal(); if (!saving) void search(query.trim()); }}>
      <BookOpen size={15} aria-hidden="true"/>项目记忆
    </button>
    <dialog ref={dialog} className="room-memory" aria-label="项目记忆">
      <div className="memory-line">
        <strong>项目记忆 · MCP</strong>
        <button type="button" aria-label="关闭项目记忆" onClick={() => dialog.current?.close()}><X size={15}/></button>
      </div>
      <label><input type="checkbox" checked={enabled} disabled={disabled} onChange={e => onChange(e.target.checked)}/>
        自动引用当前项目的相关记忆</label>
      <p>使用主机 Codex 中配置的 project-context MCP。开启后，当前项目的新议题会将最多 4 条相关记忆发给参与讨论的模型。{disabled && "讨论结束后可以更改设置。"}</p>
      {draft ? <section aria-label="保存讨论结论">
        <p>请核对结论，移除敏感信息。只将下方标题和正文写入当前项目。</p>
        <input aria-label="结论标题" placeholder="结论标题" maxLength={120} value={draft.title} disabled={saving}
          onChange={e => setDraft({ ...draft, title: e.target.value })}/>
        <textarea aria-label="结论正文" placeholder="输入需要保留的讨论结论" rows={6} value={draft.content} disabled={saving}
          onChange={e => setDraft({ ...draft, content: e.target.value })}/>
        {tooLong && <p role="alert">结论超过 4000 字，请精简后再保存。</p>}
        {saveError && <p role="alert">{saveError}</p>}
        <div className="memory-actions">
          <button type="button" disabled={saving} onClick={() => setDraft(undefined)}>取消</button>
          <button type="button" className="memory-save" onClick={() => void save()}
            disabled={!canSave}>{saving ? "保存中…" : "确认保存"}</button>
        </div>
      </section> : <div className="memory-line">
        <strong>当前项目</strong>
        <button type="button" disabled={disabled || !room.posts.some(p => p.provider)} onClick={edit}>保存讨论结论</button>
      </div>}
      {saved && <p role="status">已保存「{saved}」</p>}
      <form className="memory-line" role="search" onSubmit={e => { e.preventDefault(); if (!saving && !loading) void search(query.trim()); }}>
        <input type="search" aria-label="搜索项目记忆" placeholder="按关键词搜索项目记忆" maxLength={256} value={query}
          onChange={e => setQuery(e.target.value)}/>
        <button type="submit" disabled={loading || saving}>{query.trim() ? "搜索" : "刷新"}</button>
      </form>
      {loading ? <p role="status">正在读取项目记忆…</p> : readError ? <p role="alert">{readError}</p> : <>
        <p role="status">{items.length ? (searched ? "“" + searched + "”" : "最近记忆") + " · " + items.length + " 条"
          : searched ? "未找到与“" + searched + "”匹配的记忆。" : "当前项目还没有记忆。"}</p>
        {items.map(item => <details key={item.id}>
          <summary>{item.title}</summary>
          <p>{item.content}</p>
        </details>)}
      </>}
    </dialog>
  </>;
}
