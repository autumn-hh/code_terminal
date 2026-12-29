import { Ellipsis, Reply } from "lucide-react";
import { CopyButton, MessageBody } from "./ChatMessages";
import type { Post, Room } from "./roomLogic";
import "./roomPost.css";

export type RoomPostActions = {
  onTarget: (id: string) => void;
  onQuote: (post: Post) => void;
  onHandoff?: (post: Post) => void;
};

export function RoomPost({ post, room, actions }: { post: Post; room: Room; actions: RoomPostActions }) {
  if (!post.provider) return <article className="room-user">
    {!!post.to?.length && <small className="room-post-to">{post.to.map(name => "@" + name).join(" ")}</small>}
    {post.quote && <blockquote className="room-post-quote">
      <strong>{post.quote.name}</strong> {post.quote.text}
    </blockquote>}
    {post.text}
  </article>;

  const member = room.members.find(m => m.id === post.memberId && m.provider === post.provider);
  const direct = room.mode === "direct";
  const detail = post.summary ? "讨论总结" : [post.role, typeof post.stage === "string" && post.stage].filter(Boolean).join(" · ");
  return <article className="room-answer">
    <div className="room-post-heading">
      {direct && member ? <button type="button" className="room-post-name" title={"单独提问 " + member.name}
        onClick={() => actions.onTarget(member.id)}>
        <i className={"chat-brand chat-brand-" + post.provider}/>{post.name}
      </button> : <><i className={"chat-brand chat-brand-" + post.provider}/><strong>{post.name}</strong></>}
      {detail && <small>{detail}</small>}
      <div className="room-post-actions">
        {direct && <button type="button" aria-label={"引用 " + post.name + " 的回复"} title="引用回复"
          onClick={() => actions.onQuote(post)}><Reply size={15}/></button>}
        <CopyButton text={() => post.text} label="复制回复"/>
        {actions.onHandoff && <details onBlur={event => {
          if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
        }} onKeyDown={event => {
          if (event.key === "Escape") {
            event.currentTarget.open = false;
            event.currentTarget.querySelector("summary")?.focus();
          }
        }}>
          <summary aria-label="更多消息操作" title="更多消息操作"><Ellipsis size={16}/></summary>
          <button type="button" onClick={event => {
            event.currentTarget.closest("details")?.removeAttribute("open");
            actions.onHandoff?.(post);
          }}>转到对话确认执行</button>
        </details>}
      </div>
    </div>
    <MessageBody text={post.text}/>
  </article>;
}
