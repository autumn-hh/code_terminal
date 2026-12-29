import { useEffect, useId, useState, type RefObject } from "react";
import { autoUpdate, flip, FloatingPortal, offset, shift, size, useFloating } from "@floating-ui/react";
import { Check, Lock, Plus, Unlock, Users } from "lucide-react";
import type { Member } from "./roomLogic";
import "./roomComposer.css";

type Props = {
  members: Member[];
  selected: string[];
  pinned: boolean;
  onSelect: (ids: string[], pinned: boolean) => void;
  draft: string;
  setDraft: (text: string) => void;
  onSend: () => void;
  composer: RefObject<HTMLTextAreaElement>;
  busy: boolean;
  onAdd: () => void;
  canAdd: boolean;
};

export function RoomComposer({ members, selected, pinned, onSelect, draft, setDraft, onSend,
  composer, busy, onAdd, canAdd }: Props) {
  const listId = useId();
  const [mention, setMention] = useState<{ start: number; end: number; query: string }>();
  const [index, setIndex] = useState(0);
  const options = [{ id: "", name: "所有人", model: "", provider: "" }, ...members]
    .filter(m => m.name.toLowerCase().includes(mention?.query.toLowerCase() ?? ""));
  const open = !!mention && options.length > 0 && draft.slice(mention.start, mention.end) === "@" + mention.query;
  const active = index < options.length ? index : 0;
  const { refs, floatingStyles } = useFloating({
    open, placement: "top-start", strategy: "fixed", elements: { reference: composer.current },
    whileElementsMounted: autoUpdate,
    middleware: [offset(6), flip({ padding: 8 }), shift({ padding: 8 }), size({
      padding: 8, apply({ availableHeight, elements }) {
        elements.floating.style.maxHeight = Math.max(0, Math.min(310, availableHeight)) + "px";
      },
    })],
  });
  useEffect(() => {
    if (open) document.getElementById(listId + active)?.scrollIntoView({ block: "nearest" });
  }, [open, listId, active]);

  function search(input: HTMLTextAreaElement) {
    const end = input.selectionStart;
    const match = /(?:^|[\s，,：:。])@([^\s@，,：:。]*)$/u.exec(input.value.slice(0, end));
    setMention(match && end === input.selectionEnd ? { start: end - match[1].length - 1, end, query: match[1] } : undefined);
    setIndex(0);
  }

  function select(ids: string[], lock = pinned) {
    onSelect(ids, !!ids.length && lock);
    composer.current?.focus();
  }

  function choose(id: string) {
    if (!mention) return;
    setDraft(draft.slice(0, mention.start) + draft.slice(mention.end));
    select(id ? [...new Set([...selected, id])] : []);
    setMention(undefined);
    requestAnimationFrame(() => composer.current?.setSelectionRange(mention.start, mention.start));
  }

  return <>
    <div className="room-recipients" role="group" aria-label="消息接收人">
      <button type="button" aria-pressed={!selected.length} onClick={() => select([])}>
        <Users size={14}/>所有人
      </button>
      {members.map(member => {
        const checked = selected.includes(member.id);
        return <button key={member.id} type="button" aria-pressed={checked}
          title={[member.name, member.model].filter(Boolean).join(" · ")}
          onClick={() => select(checked ? selected.filter(id => id !== member.id) : [...selected, member.id])}>
          <i className={"chat-brand chat-brand-" + member.provider}/><span>{member.name}</span>
          {checked && (pinned ? <Lock size={13}/> : <Check size={13}/>)}
        </button>;
      })}
      <button type="button" disabled={!selected.length} aria-pressed={pinned} aria-label="锁定接收人"
        title={pinned ? "解除锁定，发送后恢复所有人" : "锁定接收人，连续追问"}
        onClick={() => select(selected, !pinned)}>
        {pinned ? <Lock size={14}/> : <Unlock size={14}/>}{pinned ? "已锁定" : "锁定"}
      </button>
      <button type="button" disabled={!canAdd} title="添加成员" aria-label="添加聊天成员" onClick={onAdd}><Plus size={16}/></button>
    </div>
    <textarea ref={composer} aria-label="讨论消息" rows={2} maxLength={8000} value={draft}
      placeholder={busy ? "发送新消息会中断当前回复" : "输入消息，输入 @ 选择成员…"}
      aria-autocomplete="list" aria-controls={open ? listId : undefined}
      aria-activedescendant={open ? listId + active : undefined}
      onChange={e => { setDraft(e.target.value); search(e.target); }}
      onClick={e => search(e.currentTarget)} onBlur={() => setMention(undefined)}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
          e.preventDefault();
          setIndex((active + (e.key === "ArrowDown" ? 1 : -1) + options.length) % options.length);
        } else if (open && e.key === "Escape") {
          e.preventDefault(); e.stopPropagation(); setMention(undefined);
        } else if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          if (open) choose(options[active].id);
          else onSend();
        } else if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) setMention(undefined);
      }}/>
    {open && <FloatingPortal>
      <div ref={refs.setFloating} style={floatingStyles} className="chat-picker-panel room-mentions" id={listId}
        role="listbox" aria-label="选择成员">
        <div className="chat-picker-list">
          {options.map((option, i) => <button type="button" tabIndex={-1} role="option" key={option.id}
            id={listId + i} aria-selected={i === active} onMouseDown={e => e.preventDefault()}
            onClick={() => choose(option.id)}>
            {option.id ? <i className={"chat-brand chat-brand-" + option.provider}/> : <Users size={16}/>}
            <span>{option.name}{option.model && <small>{option.model}</small>}</span>
            {(option.id ? selected.includes(option.id) : !selected.length) && <Check size={14}/>}
          </button>)}
        </div>
      </div>
    </FloatingPortal>}
  </>;
}
