import { useEffect, useRef, useState } from "react";
import { AtSign, Maximize2, Minimize2, X } from "lucide-react";
import { MessageBody } from "./ChatMessages";
import { RoomPost, type RoomPostActions } from "./RoomPost";
import { brands, hostOf, memberKey, type Job, type Member, type Room } from "./roomLogic";
import "./roomTiles.css";

type Props = {
  room: Room;
  queue: Job[];
  partial: string;
  paused: boolean;
  hasDraft: (id: string) => boolean;
  selected: string[];
  actions: RoomPostActions;
  onRecipient: (id: string) => void;
};

function MemberLog({ room, member, live, hidden, actions }: {
  room: Room; member: Member; live?: string; hidden: boolean; actions: RoomPostActions;
}) {
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useEffect(() => {
    if (!hidden && follow.current && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [room.posts, live, hidden]);
  return <div className="room-log chat-messages" ref={log} tabIndex={0} onScroll={e => {
    const el = e.currentTarget;
    if (!hidden) follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 70;
  }}>
    {room.posts.map((post, index) => {
      if (post.provider && post.memberId !== member.id) return null;
      if (!post.provider && post.audience && !post.audience.includes(memberKey(member))) return null;
      return <RoomPost key={index} index={index} post={post} room={room} actions={actions}/>;
    })}
    {live && <MessageBody text={live}/>}
  </div>;
}

export function RoomTiles({ room, queue, partial, paused, hasDraft, selected, actions, onRecipient }: Props) {
  const [zoom, setZoom] = useState("");
  const [closed, setClosed] = useState<string[]>([]);
  const shown = room.members.filter(m => !closed.includes(m.id));
  const visible = shown.length ? shown : room.members;
  const focused = visible.some(m => m.id === zoom);
  const job = queue[0];
  const parallel = job?.phase === "independent";
  const direct = room.mode === "direct";
  const archived = room.posts.some(p => p.provider && !room.members.some(m => p.memberId === m.id));
  return <div className="room-tiles">
    {!room.posts.length && <small className="room-progress">输入共同议题，或点名成员单独提问。发言消耗模型额度，离开聊天室会停止讨论。</small>}
    {archived && <small className="room-progress">部分历史发言没有对应的当前成员，关闭成员分屏可查看完整时间线。</small>}
    {shown.length < room.members.length && <button type="button" className="room-restore" onClick={() => {
      setClosed([]); setZoom("");
    }}>恢复全部成员 · 已隐藏 {room.members.length - shown.length} 人（仍参与讨论）</button>}
    <div className="room-tile-grid" data-count={focused ? 1 : visible.length}>
      {room.members.map(member => {
        const hidden = !visible.includes(member) || (focused && zoom !== member.id);
        const active = direct ? queue.some(j => j.id === member.id) : parallel ? queue.some(j => j.phase === "independent" && j.id === member.id) : job?.id === member.id;
        const ready = parallel && hasDraft(member.id);
        const targeted = selected.includes(member.id);
        const detail = [!direct && hostOf(room) === member && "主持", !direct && member.role, brands[member.provider], member.model].filter(Boolean).join(" · ");
        const status = ready ? (direct ? "已回复" : "已完成，待统一展示") : active ? paused ? "已暂停" : direct ? "回复中" : parallel ? "独立分析中" : job.summary ? "总结中" : "发言中"
          : queue.some(j => j.id === member.id) ? "等待发言" : "";
        return <section key={member.id} className="room-tile" hidden={hidden} data-leading={visible[0] === member} aria-label={member.name + "的发言"}
          data-active={active && !paused && !ready}>
          <header>
            <i className={"chat-brand chat-brand-" + member.provider}/>
            <div><strong title={member.name}>{member.name}</strong><small title={detail}>{detail}</small></div>
            {status && <small role="status">{status}</small>}
            <button aria-pressed={targeted} title={(targeted ? "取消点名 " : "点名 ") + member.name}
              onClick={() => onRecipient(member.id)}><AtSign size={15}/></button>
            {visible.length > 1 && <button title={focused ? "还原分屏" : "放大 " + member.name} onClick={() => setZoom(focused ? "" : member.id)}>
              {focused ? <Minimize2 size={15}/> : <Maximize2 size={15}/>}
            </button>}
            {visible.length > 1 && <button aria-label={"隐藏 " + member.name} title="仅隐藏瓦片，仍参与讨论" onClick={() => {
              setZoom(""); setClosed([...closed, member.id]);
            }}><X size={15}/></button>}
          </header>
          <MemberLog room={room} member={member} hidden={hidden} actions={actions}
            live={!direct && active && !paused && !parallel ? partial || "正在思考…" : undefined}/>
        </section>;
      })}
    </div>
  </div>;
}
