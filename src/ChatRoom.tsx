import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import { acceptsImages, changeRecipients, memberKey } from "./roomLogic";
import { useRoomImages } from "./RoomImages";
import { ArrowUp, LayoutGrid, MessagesSquare, Plus, SlidersHorizontal, Users } from "lucide-react";
import { RoomTiles } from "./RoomTiles";
import { RoomComposer } from "./RoomComposer";
import { RoomPost, type RoomPostActions } from "./RoomPost";
import { RoomMembers } from "./RoomMembers";
import { RoomMemory } from "./RoomMemory";
import { RoomTemplates } from "./RoomTemplates";
import { MessageBody } from "./ChatMessages";
import { advance, brands, createRoom, directMessage, DiscussionBudget, enterRooms, hostOf, modes, schedule, smartRounds, type Job, type Member, type Quote, type Room } from "./roomLogic";
import { DirectReplies, directSource, RoomSessions } from "./roomTransport";
import { upgradedPrompt } from "./roomRoles";
import { invoke } from "./tauriRuntime";
import "./codexChat.css";
import "./chatRoom.css";

type Props = {
  projectId: string;
  seeds: { provider?: string; model?: string }[];
  canHandoff: boolean;
  onHandoff: (member: Member, draft: string) => void;
};

function readRooms(key: string): Room[] {
  try {
    const saved = JSON.parse(localStorage.getItem(key) || "[]");
    return Array.isArray(saved) ? saved.filter(r => typeof r?.id === "string" && Array.isArray(r.posts) &&
      r.posts.every((p: Room["posts"][number]) => typeof p?.text === "string" && typeof p.name === "string" && (!p.provider || typeof p.provider === "string") && (!p.role || typeof p.role === "string") &&
        (!p.quote || (typeof p.quote.name === "string" && typeof p.quote.text === "string")) &&
        [p.to, p.audience, p.images, p.files].every(ids => ids === undefined || (Array.isArray(ids) && ids.every(id => typeof id === "string")))) &&
      Array.isArray(r.members) && r.members.length >= 2 && r.members.length <= 5 &&
      r.members.every((m: Member) => m && typeof m.id === "string" && typeof m.provider === "string" && Object.hasOwnProperty.call(brands, m.provider) && typeof m.name === "string" && typeof m.model === "string" && typeof m.role === "string") &&
      typeof r.mode === "string" && Object.hasOwnProperty.call(modes, r.mode) && Number.isInteger(r.rounds)) : [];
  } catch { return []; }
}

export default function ChatRoom({ projectId, seeds, canHandoff, onHandoff }: Props) {
  const key = "code-terminal.rooms.v1." + projectId;
  const [rooms, setRooms] = useState<Room[]>(() => {
    const saved = readRooms(key);
    // Resolve pre-tile history before a member can be renamed.
    for (const savedRoom of saved) {
      savedRoom.shared = savedRoom.shared === true;
      for (const member of savedRoom.members) {
        member.rolePrompt = upgradedPrompt(member.role, member.rolePrompt);
      }
      for (const post of savedRoom.posts) {
        if (post.provider && !post.memberId) {
          post.memberId = savedRoom.members.find(m => m.provider === post.provider && m.name === post.name)?.id;
        }
      }
    }
    return enterRooms(saved, seeds);
  });
  const layoutKey = "code-terminal.room-layout.v1." + projectId;
  const [tiled, setTiled] = useState(() => {
    try { return localStorage.getItem(layoutKey) === "tiles"; } catch { return false; }
  });
  const composer = useRef<HTMLTextAreaElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const moreModes = useRef<HTMLDialogElement>(null);
  const room = rooms[0];
  const direct = room.mode === "direct";
  const memoryKey = "code-terminal.room-memory.v1." + projectId;
  const [memoryPreference, setMemoryEnabled] = useState(() => {
    try { return localStorage.getItem(memoryKey) === "on"; } catch { return false; }
  });
  const [memoryNotice, setMemoryNotice] = useState("");
  const memoryEnabled = !direct && memoryPreference;
  const [claudeFull, setClaudeFull] = useState(false);
  const sessions = useMemo(() => new RoomSessions(projectId, invoke, claudeFull), [projectId, room.id, room.members, room.mode, room.hostId, room.shared, claudeFull]);
  useEffect(() => () => sessions.clear(), [sessions]);
  const [membersOpen, setMembersOpen] = useState(true);
  const [queue, setQueue] = useState<Job[]>([]);
  const budget = useRef<DiscussionBudget>();
  const [used, setUsed] = useState(0);
  const [notice, setNotice] = useState("");
  const [paused, setPaused] = useState(false);
  const [completed, setCompleted] = useState(0);
  const [partial, setPartial] = useState("");
  const [error, setError] = useState("");
  const [unsaved, setUnsaved] = useState(false);
  const [recipient, setRecipient] = useState("");
  const [{ pinned, once }, choose] = useReducer(changeRecipients, { pinned: [], once: [] });
  const selected = once.length ? once : pinned;
  const [quote, setQuote] = useState<Quote>();
  const [installed, setInstalled] = useState<string[]>();
  const [textOnly, setTextOnly] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const attachments = useRoomImages();
  const hasImages = attachments.images.length > 0;
  const hasAttachments = hasImages || attachments.documents.length > 0;
  const hasDraft = !!draft || !!quote || hasAttachments || attachments.busy;
  const votes = useRef(new Set<string>());
  const log = useRef<HTMLDivElement>(null);
  const settings = useRef<HTMLDialogElement>(null);
  const follow = useRef(true);
  const job = queue[0];
  const smart = room.mode === "smart";
  const parallel = job?.phase === "independent";
  const independentCount = parallel ? queue.filter(j => j.phase === "independent").length : 0;
  const [streams, setStreams] = useState(new Map<number, Room["posts"][number]>());
  const [suspended, setSuspended] = useState<number[]>([]);
  const replies = useMemo(() => new DirectReplies(sessions, (index, post) => {
    setStreams(previous => {
      const next = new Map(previous);
      if (post) next.set(index, post);
      else next.delete(index);
      return next;
    });
  }, (index, post) => setRooms(previous => {
    const [current, ...rest] = previous;
    if (current.id !== room.id) return previous;
    const posts = current.posts.slice();
    posts[index] = post;
    return [{ ...current, posts }, ...rest];
  })), [sessions, room.id]);
  useEffect(() => () => replies.stopAll(), [replies]);
  const visibleRoom = streams.size || suspended.length ? { ...room, posts: room.posts.map((post, i) =>
    suspended.includes(i) ? { ...post, interrupted: "已暂停" } : streams.get(i) ?? post) } : room;
  const liveJobs = Array.from(streams.keys()).concat(suspended).map(i => ({ id: room.posts[i].memberId!, round: 1 }));
  const rounds = smart ? smartRounds(room) : Math.max(1, Math.min(5, room.rounds));
  const stage = direct ? undefined : job?.phase ? "第 " + job.round + " 轮 · " + (parallel ? "独立分析" : job.phase === "review" ? "交叉评审" : "主持决策") : undefined;
  const speaker = room.members.find(m => m.id === job?.id);
  const host = hostOf(room);
  const executor = room.members.find(m => m.id === recipient) ?? room.members[0];
  const update = (patch: Partial<Room>) => setRooms(prev => [{ ...prev[0], ...patch }, ...prev.slice(1)]);
  useEffect(() => {
    try { localStorage.setItem(key, JSON.stringify(rooms)); setUnsaved(false); }
    catch { setUnsaved(true); }
  }, [rooms, key]);
  useEffect(() => {
    if (follow.current && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [room, partial, job, tiled, completed, streams]);

  function publishIndependent() {
    const jobs = queue.filter(j => j.phase === "independent");
    const posts = sessions.publishDrafts(jobs, direct);
    update({ posts: [...room.posts, ...posts] });
    setCompleted(0);
    setError(""); setPaused(false);
    setQueue(posts.length ? queue.slice(jobs.length) : []);
  }

  function finishBudget(reason: string) {
    const posts = sessions.publishDrafts(queue.filter(j => j.phase === "independent"));
    if (posts.length) update({ posts: [...room.posts, ...posts] });
    start([]);
    setNotice(reason + "，已保留完成的发言。");
  }

  function changeMemory(enabled: boolean) {
    if (job) return;
    // Previously shared references can remain in a provider's conversation history.
    sessions.clear();
    setMemoryEnabled(enabled);
    setMemoryNotice("");
    try { localStorage.setItem(memoryKey, enabled ? "on" : "off"); }
    catch { setMemoryNotice("项目记忆开关仅对本次打开的聊天室生效。"); }
  }

  useEffect(() => {
    if (!job || !speaker) return;
    const controller = new AbortController();
    const { signal } = controller;
    const run = budget.current;
    const expire = () => {
      controller.abort();
      finishBudget("已到讨论时限");
    };
    const timeout = run && Number.isFinite(run.deadline)
      ? window.setTimeout(expire, Math.max(0, run.deadline - Date.now())) : undefined;
    const timer = window.setTimeout(async () => {
      if (paused || signal.aborted) return;
      try {
        const memories = memoryEnabled ? await sessions.memoryFor(room) : [];
        if (signal.aborted) return;
        if (memoryEnabled) {
          setMemoryNotice(!memories ? "项目记忆暂不可用，本次讨论继续。"
            : memories.length ? "本次议题已引用 " + memories.length + " 条项目记忆" : "未匹配到相关项目记忆");
        }
        if (run) {
          const action = run.reserve(queue, parallel ? independentCount - sessions.draftCount : 1);
          if (action === "timeout") return expire();
          if (action === "stop") return finishBudget("剩余发言额度不足");
          if (action === "summarize") {
            setNotice("最后一次发言已留给主持人总结。");
            setQueue(queue.filter(j => j.summary));
            return;
          }
          setUsed(run.used);
        }
        if (parallel) {
          const errors = await sessions.independent(room, queue.filter(j => j.phase === "independent"), signal, setCompleted, memories ?? []);
          if (signal.aborted) return;
          if (errors.length) {
            setError(errors.join("。") + "。继续仅重试未完成的成员。");
            setPaused(true);
          } else publishIndependent();
          return;
        }
        const output = await sessions.speak(room, speaker, job, signal,
          text => { if (!signal.aborted) setPartial(text); }, memories ?? []);
        if (signal.aborted) return;
        if (!output.trim()) throw new Error("未收到文字回复，请检查模型配置。");
        update({ posts: [...room.posts, { memberId: speaker.id, name: speaker.name, role: direct ? undefined : speaker.role,
          model: speaker.model, shared: direct ? !!room.shared : undefined,
          provider: speaker.provider, text: output, summary: job.summary, stage }] });
        setQueue(advance(room, queue, output, votes.current));
      } catch (err) {
        if (signal.aborted) return;
        setError(speaker.name + " 发言失败，可继续重试或跳过。" + String(err));
        setPaused(true);
      } finally {
        if (!signal.aborted) setPartial("");
      }
    }, 100);
    return () => { clearTimeout(timer); clearTimeout(timeout); controller.abort(); };
  }, [sessions, room, queue, paused, job, speaker, memoryEnabled]);

  function start(next: Job[], fresh = false) {
    if (fresh || !next.length) {
      budget.current = fresh && smart ? new DiscussionBudget(room) : undefined;
      setMemoryNotice(fresh && memoryEnabled ? "正在查找相关项目记忆…" : "");
      setUsed(0); setNotice("");
    }
    sessions.discardDrafts();
    setCompleted(0);
    votes.current.clear();
    follow.current = true;
    setPartial(""); setPaused(false); setError(""); setQueue(next);
  }
  function send() {
    const text = draft.trim() || (attachments.documents.length ? "请分析附件内容。" : hasImages ? "请分析图片内容。" : "");
    if (!text || attachments.busy) return;
    try {
      const delivery = direct ? directMessage(room, draft, once, quote, pinned, attachments.images, attachments.documents) : undefined;
      const planned = delivery?.jobs ?? schedule(room, text, recipient);
      const skipped = hasImages ? room.members.filter(m => planned.some(j => j.id === m.id) && !acceptsImages(m, textOnly)) : [];
      const warning = skipped.map(m => m.name).join("、") + " 不支持图片输入。";
      const next = planned.filter(j => !skipped.some(m => m.id === j.id));
      if (!next.length && skipped.length) throw new Error(warning + "请更换成员或移除图片。");
      const missing = room.members.find(m => installed && !installed.includes(m.provider) && next.some(j => j.id === m.id));
      if (!direct && missing) throw new Error("主机未检测到 " + brands[missing.provider] + "，请先更换成员连接。");
      const message = recipient && !text.startsWith("@") ? "@" + executor.name + " " + text : text;
      if (delivery) {
        if (skipped.length) {
          const recipients = room.members.filter(m => next.some(j => j.id === m.id));
          delivery.post.audience = recipients.map(memberKey);
          delivery.post.to = recipients.map(m => m.name);
        }
        replies.stopAll();
        setSuspended([]);
        const answers = next.map(j => {
          const { id, name, provider, model } = room.members.find(m => m.id === j.id)!;
          return { memberId: id, name, provider, model, shared: !!room.shared, text: "", interrupted: "已停止" };
        });
        const posts = [...room.posts, delivery.post, ...answers];
        update({ posts });
        answers.forEach((_, i) => void replies.run({ ...room, posts }, room.posts.length + 1 + i));
      } else {
        const audience = room.members.filter(m => next.some(j => j.id === m.id)).map(memberKey);
        update({ posts: [...room.posts, { name: "我", text: message,
          ...(hasAttachments ? { images: attachments.images, files: attachments.documents, audience } : {}) }] });
      }
      attachments.clear();
      choose({ type: "sent" });
      setQuote(undefined);
      setDraft(""); start(delivery ? [] : next, true);
      if (skipped.length) setNotice(warning + "已跳过，其余成员继续回复。");
    } catch (err) { setError(String(err)); }
  }
  function select(next: Room) {
    setClaudeFull(false);
    setRooms([next, ...rooms.filter(r => r.id !== next.id && r.posts.length)]);
    setRecipient(""); choose({ type: "all" }); setQuote(undefined); start([]);
  }
  const locked = !!job || !!liveJobs.length;
  function switchMode(mode: Room["mode"]) {
    moreModes.current?.close();
    setClaudeFull(false); setRecipient(""); choose({ type: "all" }); setQuote(undefined);
    setMemoryNotice(""); setNotice(""); setError("");
    update({ mode, shared: false });
  }
  const actions: RoomPostActions = {
    control(post, index) {
      if (streams.has(index)) return { label: "停止", run: () => replies.stop(index) };
      if (suspended.includes(index)) return { label: "停止", run: () => setSuspended(prev => prev.filter(i => i !== index)) };
      if (suspended.length || liveJobs.some(j => j.id === post.memberId) || !directSource(room, index)) return;
      return { label: post.interrupted ? "重试" : "重新生成", run: () => void replies.run(room, index, true) };
    },
    projectId,
    onTarget(id) { choose({ type: "target", id }); composer.current?.focus(); },
    onQuote(post) {
      const author = room.members.find(m => m.id === post.memberId && m.provider === post.provider);
      setQuote({ name: post.name, text: post.text.length > 8000 ? post.text.slice(0, 8000) + "…（已截取前 8000 字符）" : post.text });
      if (author) choose({ type: "target", id: author.id });
      else setError("原成员已离开，请确认引用的接收人。");
      composer.current?.focus();
    },
    onHandoff: locked || !canHandoff || hasDraft ? undefined : post => {
      const target = room.members.find(m => m.id === (direct ? selected[0] ?? post.memberId : recipient)) ?? executor;
      onHandoff(target, "请先确认我的要求再执行。以下回复仅供参考。\n" + post.name + "\n" + post.text);
    },
  };
  function summary() {
    try {
      schedule(room, "", host.id);
      if (parallel) {
        const posts = sessions.publishDrafts(queue.filter(j => j.phase === "independent"));
        update({ posts: [...room.posts, ...posts] });
      }
      start([{ id: host.id, round: 1, summary: true }], !locked);
    } catch (err) { setError(String(err)); }
  }
  return <div className="discussion-room">
    <div className={"room-grid" + (membersOpen ? "" : " collapsed")}>
      <RoomMembers key={room.id} projectId={projectId} direct={direct} onDetected={setInstalled} onTextOnly={setTextOnly} members={room.members} disabled={locked}
        addRef={addRef} claudeFull={claudeFull} onClaudeFull={setClaudeFull}
        statusFor={id => {
          if (direct) return liveJobs.some(j => j.id === id) ? suspended.length ? "已暂停" : "回复中" : "";
          if (parallel && sessions.hasDraft(id)) return "已完成";
          if (parallel ? !queue.some(j => j.phase === "independent" && j.id === id) : speaker?.id !== id) return "";
          return paused ? "已暂停" : direct ? "回复中" : parallel ? "分析中" : "发言中";
        }}
        hostId={host.id} onHost={hostId => update({ hostId })}
        onChange={members => {
          setClaudeFull(false);
          update({ members, hostId: hostOf({ members, hostId: host.id }).id });
          if (!members.some(m => m.id === recipient)) setRecipient("");
          choose({ type: "members", members });
        }} />
      <section className="room-main" aria-label="项目聊天室" {...attachments.handlers}>
        <header className="room-bar">
          <button aria-expanded={membersOpen} onClick={() => setMembersOpen(!membersOpen)}><Users size={15}/>成员</button>
          <button aria-pressed={tiled} title={tiled ? "切回完整时间线" : "按成员分屏显示同一场讨论"} onClick={() => {
            follow.current = true;
            setTiled(!tiled);
            try { localStorage.setItem(layoutKey, tiled ? "timeline" : "tiles"); } catch { /* Session only */ }
          }}><LayoutGrid size={15}/>成员分屏</button>
          <select aria-label="历史讨论" value={room.id} disabled={locked || hasDraft}
            onChange={e => select(rooms.find(r => r.id === e.target.value)!)}>
            {rooms.map((r,i) => <option key={r.id} value={r.id}>{r.posts[0]?.text.slice(0,42) || "新讨论 " + (rooms.length-i)}</option>)}
          </select>
          <button disabled={locked || hasDraft} onClick={() => select(createRoom(seeds))}><Plus size={15}/>新讨论</button>
          <RoomTemplates installed={installed} projectId={projectId} room={room} disabled={locked || hasDraft} onCreate={select} />
          {!direct && <RoomMemory key={room.id} room={room} sessions={sessions} enabled={memoryEnabled} disabled={locked} onChange={changeMemory} />}
          <small role="status">{unsaved ? "本地保存失败" : direct ? "自由聊天 · " + (suspended.length ? "已暂停" : streams.size ? streams.size + " 位回复中" : "本地保存")
            : speaker ? (paused ? "已暂停 · " : "") + (stage || (job.summary ? "正在总结" : "第 " + job.round + " 轮")) + " · " + (parallel ? completed + "/" + independentCount : speaker.name)
            : claudeFull ? "Claude 完全访问 · 本地保存" : "只读讨论 · 本地保存"}</small>
        </header>
        {tiled ? <RoomTiles key={room.id} room={visibleRoom} queue={direct ? liveJobs : queue} partial={partial} paused={paused || !!suspended.length}
          hasDraft={id => sessions.hasDraft(id)} selected={direct ? selected : [recipient]} actions={actions}
          onRecipient={id => {
            if (direct) choose({ type: "toggle", id });
            else setRecipient(recipient === id ? "" : id);
            composer.current?.focus();
          }} /> :
        <div className="room-log chat-messages" ref={log} onScroll={e => {
          const el = e.currentTarget; follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 70;
        }}>
          {!room.posts.length && <div className="room-intro"><MessagesSquare size={30}/><h2>{direct ? "自由聊天" : "让不同模型一起讨论"}</h2>
            <p>{direct ? "默认发给所有人。点选成员或输入 @ 可单独提问，锁定后可连续追问。" : "选择成员和分工，输入一个问题。每位成员独立续聊，Claude 每次根据公开记录发言。"}</p>
            <p>发言会发送到所选模型并消耗额度。切换项目或离开聊天室会停止发言。</p></div>}
          {visibleRoom.posts.map((post,i) => <RoomPost key={room.id + i} index={i} post={post} room={room} actions={actions}/>)}
          {parallel && !direct && <p className="room-progress" role="status">独立分析已完成 {completed}/{independentCount}，首轮结束后统一展示。</p>}
          {speaker && !paused && !parallel && <article className="room-answer"><strong><i className={"chat-brand chat-brand-" + speaker.provider}/>{speaker.name}</strong>
            <MessageBody text={partial || "正在思考…"}/></article>}
        </div>}
        <footer className="room-compose">
          {!direct && memoryNotice && <small className="room-progress" role="status">{memoryNotice}</small>}
          {notice && <small className="room-progress" role="status">{notice}</small>}
          {error && <p role="alert">{error}</p>}
          <div className="room-actions">
            {direct && locked ? <>
              <button onClick={() => {
                if (suspended.length) {
                  suspended.forEach(i => void replies.run(room, i, true));
                  setSuspended([]);
                } else {
                  setSuspended([...streams.keys()]);
                  replies.stopAll();
                }
              }}>{suspended.length ? "继续" : "暂停"}</button>
              <button onClick={() => { replies.stopAll(); setSuspended([]); }}>停止回复</button>
            </> : locked ? <>
              <button onClick={() => { setPartial(""); setError(""); setPaused(!paused); }}>{paused ? "继续" : "暂停"}</button>
              {parallel ? paused && <button disabled={!completed} onClick={publishIndependent}>跳过未完成成员</button>
                : <button onClick={() => start(queue.slice(1))}>跳过当前</button>}
              <button onClick={() => { sessions.clear(); start([]); }}>停止讨论</button>
            </> : <>
              {!direct && room.mode !== "manual" && <button type="button" aria-haspopup="dialog" onClick={() => settings.current?.showModal()}>
                <SlidersHorizontal size={14}/>讨论设置 · {rounds} 轮
              </button>}
            </>}
            {!direct && <button disabled={(parallel && !completed) || !room.posts.some(p => p.shared !== false) || !!job?.summary || hasDraft} onClick={summary}>立即总结</button>}
          </div>
          <dialog className="room-options" aria-label="讨论设置" ref={settings}>
            <strong>{modes[room.mode]} · 讨论设置</strong>
            <label>最大轮数<select aria-label="最大轮数" value={rounds} onChange={e => update({ rounds: Number(e.target.value) })}>
              {(smart ? Array.from({ length: 19 }, (_, i) => i + 2) : [1,2,3,4,5]).map(n => <option key={n} value={n}>{n} 轮</option>)}
            </select></label>
            <label><input type="checkbox" checked={room.consensus} onChange={e => update({consensus:e.target.checked})}/>{smart ? "主持人可提前结束" : "一致即停"}</label>
            <label><input type="checkbox" checked={room.summarize} onChange={e => update({summarize:e.target.checked})}/>自动总结</label>
            {smart && <div className="room-budget">
              <label>发言上限<select value={room.maxSpeeches ?? ""} onChange={e => update({ maxSpeeches: Number(e.target.value) || undefined })}>
                <option value="">按轮数</option>
                {Array.from({length: 97}, (_, i) => i + 5).map(n => <option key={n} value={n}>{n} 次</option>)}
              </select></label>
              <label>时间上限<select value={room.maxMinutes ?? ""} onChange={e => update({ maxMinutes: Number(e.target.value) || undefined })}>
                <option value="">不限</option>
                {Array.from({length: 120}, (_, i) => i + 1).map(n => <option key={n} value={n}>{n} 分钟</option>)}
              </select></label>
              <small>全员计划最多 {Math.min(room.maxSpeeches ?? Infinity, rounds * room.members.length + Number(room.summarize))} 次 · 重试计次，暂停计时</small>
            </div>}
            <button type="button" onClick={() => settings.current?.close()}>完成</button>
          </dialog>
          {smart && locked && <small className="room-progress">已安排 {used}{room.maxSpeeches ? " / " + room.maxSpeeches : ""} 次发言{room.maxMinutes && budget.current ? " · 截止 " + new Date(budget.current.deadline).toLocaleTimeString() : ""}</small>}
          {claudeFull && <small className="room-progress" role="status">本次讨论中所有 Claude 成员可在工作台主机上免审批执行命令、修改文件。</small>}
          {direct ? <>
            {quote && <div className="room-actions"><blockquote className="room-post-quote">
              引用 {quote.name} · {quote.text}</blockquote>
              <button type="button" onClick={() => { setQuote(undefined); composer.current?.focus(); }}>取消引用</button></div>}
            <RoomComposer key={room.id} members={room.members} selected={selected} pinned={pinned} temporary={!!once.length} onSelect={choose}
              draft={draft} setDraft={setDraft} onSend={send} composer={composer} busy={locked}
              canAdd={!locked && room.members.length < 5 && installed?.length !== 0}
              onAdd={() => { setMembersOpen(true); addRef.current?.click(); }}/>
          </> : <textarea ref={composer} aria-label="讨论消息" maxLength={8000} rows={2} placeholder={locked ? "发送新问题会打断当前发言，重新安排讨论" : "输入讨论主题，或 @成员名 单独提问"}
            value={draft} onChange={e => setDraft(e.target.value)} onKeyDown={e => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) { e.preventDefault(); send(); }
            }}/>}
          <dialog className="room-options" ref={moreModes} aria-label="更多讨论模式">
            <strong>更多讨论模式</strong>
            <div className="room-actions">{Object.entries(modes).filter(([id]) => !["direct", "round", "smart"].includes(id)).map(([id,label]) =>
              <button key={id} aria-pressed={id === room.mode} onClick={() => switchMode(id as Room["mode"])}>{label}</button>)}</div>
            <button onClick={() => moreModes.current?.close()}>取消</button>
          </dialog>
          <div className="room-actions">
            <select aria-label="讨论模式" disabled={locked || !!quote} value={room.mode} onChange={e => {
              if (e.target.value === "more") moreModes.current?.showModal();
              else switchMode(e.target.value as Room["mode"]);
            }}>
              <option value="direct">自由聊天</option><option value="round">轮流发言</option><option value="smart">智能讨论</option>
              {!["direct", "round", "smart"].includes(room.mode) && <option value={room.mode}>{modes[room.mode]}</option>}
              <option value="more">更多讨论模式…</option>
            </select>
            {direct ? <select aria-label="聊天上下文" disabled={locked} value={room.shared ? "shared" : "private"}
              onChange={e => update({ shared: e.target.value === "shared" })}>
              <option value="private">独立上下文</option><option value="shared">共享上下文</option>
            </select> : <select aria-label="点名成员或指定执行人" value={recipient} onChange={e => setRecipient(e.target.value)}>
              <option value="">{room.mode === "manual" ? "请选择成员" : "@所有人"}</option>
              {room.members.map(m => <option value={m.id} key={m.id}>@{m.name}</option>)}
            </select>}
            {attachments.picker(projectId)}
            <button className="room-send" disabled={attachments.busy || (!draft.trim() && !hasAttachments)} onClick={send}><ArrowUp size={16}/>{locked ? "插话" : "发送"}</button>
          </div>
          {direct && room.shared && <small className="room-progress">共享期间的消息和回复（含点名消息）可供其他成员后续参考。</small>}
        </footer>
      </section>
    </div>
  </div>;
}
