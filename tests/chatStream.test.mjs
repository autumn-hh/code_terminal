import assert from "node:assert/strict";
import test from "node:test";
import { contextPercent, mergeTurn, prependHistory, receive, restoreUsage } from "../.test-dist/chatStream.js";

test("earlier history preserves the live turn, prompts and page order across overlaps", () => {
  const live = { id: "3", status: "inProgress", items: [{ id: "streaming" }] };
  const state = { threadId: "t", turns: [live], active: "3", pending: [{ id: "prompt" }], historyCursor: "older" };
  const page = { turns: ["1", "2", "2", "3"].map(id => ({ id, status: "completed", items: [] })), historyCursor: null };
  const result = prependHistory(state, page);
  assert.deepEqual(result.turns.map(turn => turn.id), ["1", "2", "3"]);
  assert.equal(result.turns[2], live);
  assert.equal(result.active, state.active);
  assert.equal(result.pending, state.pending);
  assert.equal(result.historyCursor, null);
  assert.deepEqual(state.turns, [live]);
});

test("context ring uses the current window rather than cumulative usage and handles missing capacity", () => {
  const usage = { total: { totalTokens: 950000 }, last: { totalTokens: 12500 }, modelContextWindow: 100000 };
  assert.equal(contextPercent(usage), 12.5);
  assert.equal(contextPercent({ ...usage, modelContextWindow: 100 }), 100);
  assert.equal(contextPercent({ ...usage, modelContextWindow: 0 }), undefined);
  assert.equal(contextPercent({ ...usage, modelContextWindow: null }), undefined);
  assert.equal(contextPercent({ ...usage, last: { totalTokens: 0 } }), 0);
});
import { observeTurn } from "../.test-dist/chatPanes.js";
import { groupActivities, searchActivities, questionReply, messageImages } from "../.test-dist/chatActivities.js";

test("uploaded paths and Codex image parts produce distinct previews", () => {
  const path = "C:\\Users\\me\\AppData\\Local\\Temp\\code-terminal\\uploads\\1a40d2c2-704c-466e-8152-c2e781b1744d\\file-image.png";
  const web = "/srv/data/uploads/1a40d2c2-704c-466e-8152-c2e781b1744d/file-image.jpg";
  assert.deepEqual(messageImages([{ type: "text", text: "查看图片\n" + path + "\r\n" + web },
    { type: "localImage", path }, { type: "image", url: "data:image/png;base64,AAAA" }]),
    [path, web, "data:image/png;base64,AAAA"]);
  assert.deepEqual(messageImages(["/private/data.png", path + ".txt"]), []);
});

test("async Codex questions preserve options and combine selected and free answers", () => {
  const questions = [{ title: "哪种图片？", options: ["上传", "回复"] }, { title: "补充信息？", options: null }];
  const item = { id: "q", type: "agentMessage", questions, text: "问题" };
  const state = receive({ threadId: "t", turns: [], pending: [] }, {
    method: "item/completed", params: { threadId: "t", turnId: "turn", item },
  });
  assert.deepEqual(state.turns[0].items[0].questions, questions);
  assert.equal(questionReply(questions, ["上传"]), "");
  assert.equal(questionReply(questions, ["上传", " 粘贴 "]), "哪种图片？\n上传\n\n补充信息？\n粘贴");
});

test("streamed tools stay together without swallowing visible replies or reasoning", () => {
  const cmd = {id:"1", type:"commandExecution"};
  const tool = {id:"2", type:"mcpToolCall"};
  const reply = {id:"3", type:"agentMessage", text:"进度"};
  const thought = {id:"4", type:"reasoning", summary:["分析"]};
  const file = {id:"5", type:"fileChange"};
  const items = [cmd, {id:"6", type:"reasoning", summary:[]}, tool, reply, thought, file];
  assert.deepEqual(groupActivities([cmd]), [[cmd]]);
  assert.deepEqual(groupActivities(items), [[cmd,tool], reply, thought, [file]]);
  assert.equal(items.length, 6);
});

test("tool search includes full commands, outputs, arguments, errors and changes", () => {
  const cmd = {command:"pwsh Get-Content", aggregatedOutput:"BUILD SUCCESS", exitCode:0};
  const mcp = {server:"project-context", tool:"project_open", arguments:{root:"repo"}, result:{content:[{text:"索引完成"}]}};
  const file = {changes:[{path:"src/app.ts", diff:"+ added"}]};
  const err = {status:"failed", error:{message:"timeout"}};
  const items = [cmd,mcp,file,err];
  for (const [item, queries] of [[cmd,[" GET-content ","success","退出码 0"]],
    [mcp,["context","PROJECT_OPEN","repo","索引"]], [file,["APP.ts","+ added"]], [err,["失败","timeout"]]]) {
    for (const q of queries) assert.deepEqual(searchActivities(items,q), [item]);
  }
  assert.equal(searchActivities(items,"  "),items);
  assert.deepEqual(searchActivities(items,"missing"),[]);
});

test("task clock ignores history and preserves timing across progress, completion and reconnects", () => {
  const task = {sessionId: "s", turnId: "t", state: "inProgress"};
  const done = {...task, state: "completed"};
  assert.deepEqual(observeTurn(undefined, done, 5), {});
  const first = {task, ...observeTurn(undefined, task, 10)};
  assert.deepEqual(observeTurn(first, task, 15), {started:10});
  const finished = observeTurn(first, done, 20);
  assert.deepEqual(finished, {started:10, ended:20});
  assert.deepEqual(observeTurn({...finished, task:done}, done, 30), finished);
  assert.deepEqual(observeTurn(first, {...done, sessionId:"other"}, 40), {});
  assert.deepEqual(observeTurn(first, {...task, turnId:"next"}, 50), {started:50});
  assert.deepEqual(observeTurn(first, undefined, 60), {});
});

import { availablePane, bindSlot, bindingKey, protectedChat, restoreBoard, focusTile, hideTile, layouts, paneKey, panes, projectChats, readTiles, resizeTiles } from "../.test-dist/chatPanes.js";

test("cross-project bindings survive zoom, hide, resize and storage round trips", () => {
  const old = readTiles(null, true, 1);
  const initial = restoreBoard(null, ["a", "b"], old);
  const board = bindSlot(initial, 1, { projectId: "b", pane: 0 });
  assert.deepEqual(board.slots.slice(0, 2).map(bindingKey), ["a", "b"]);
  assert.equal(initial.slots[1].projectId, "a");
  assert.equal(availablePane(board, 1, "a", 0), 1);
  const focused = bindSlot(board, 1, board.slots[0]);
  assert.equal(focused.tiles.focus, 0);
  assert.deepEqual(focused.slots, board.slots);
  const hidden = hideTile({ ...board.tiles, zoom: 1 }, 1);
  assert.equal(hidden.focus, 0);
  const restored = restoreBoard(JSON.parse(JSON.stringify({ ...board, tiles: hidden })), ["b", "a"], old);
  assert.deepEqual(restored.slots, board.slots);
  assert.deepEqual(resizeTiles(restored.tiles, "2").open, [0, 1]);
  const removed = restoreBoard(restored, ["a"], old);
  assert.equal(new Set(removed.slots.map(bindingKey)).size, 6);
  assert.ok(removed.slots.every(b => b.projectId === "a"));
});

test("new conversations skip other visible panes, running turns, approvals and drafts", () => {
  const board = restoreBoard(null, ["a"], readTiles(null, true));
  const states = { a: {busy:true}, "a.pane3": {pending:true}, "a.pane4": {hasDraft:true} };
  assert.ok(Object.values(states).every(protectedChat));
  assert.equal(availablePane(board, 0, "a", 0, states), 4);
  const next = bindSlot(board, 0, {projectId:"a", pane:4});
  assert.deepEqual(next.slots.map(bindingKey), ["a.pane5","a.pane2","a.pane3","a.pane4","a","a.pane6"]);
  assert.deepEqual(bindSlot(next, 0, board.slots[0]), board);
  states["a.pane5"] = states["a.pane6"] = { busy:true };
  assert.equal(availablePane(board, 0, "a", 0, states), undefined);
  assert.equal(availablePane(board, 0, "b", 0, states), 0);
});

test("six chat slots retain old keys and can focus hidden history during zoom", () => {
  assert.deepEqual(panes.map(p => paneKey("p", p)), ["p","p.pane2","p.pane3","p.pane4","p.pane5","p.pane6"]);
  const states = { "p.pane6": { provider: "claude", threadId: "last", busy: true, pending: true } };
  const chats = projectChats(states, "p");
  assert.ok(chats.busy && chats.pending);
  assert.equal(chats.find("last", "claude"), 5);
  assert.equal(chats.find("last"), undefined);
  const split = readTiles(null, true, 1);
  assert.deepEqual(split.open, [0, 1]);
  const focused = focusTile({ ...split, zoom: 1 }, 5);
  assert.deepEqual(focused.open, [0, 5]);
  assert.equal(focused.zoom, 5);
  assert.deepEqual(readTiles(focused, false), { mode: "2", focus: 5, open: [0, 5] });
});

test("all layouts preserve focus and recover from invalid stored slots", () => {
  const initial = readTiles(null, false);
  for (const open of [[], [0,0], [0,6], [2]]) {
    assert.deepEqual(readTiles({ mode: "auto", open, focus: 0 }, false), initial);
  }
  for (const mode of Object.keys(layouts)) for (const p of panes) {
    const next = resizeTiles(focusTile(initial, p), mode);
    assert.ok(next.open.includes(p));
    assert.equal(new Set(next.open).size, mode === "auto" ? 1 : Number(mode));
    assert.deepEqual(readTiles(next, true), next);
  }
});

test("automatic tiling fills empty slots, avoids drafts and restores dismissed panes", () => {
  const initial = resizeTiles(readTiles(null, false), "auto");
  const chats = projectChats({ p: { hasDraft: true }, "p.pane2": { busy: true }, "p.pane3": { threadId: "saved" } }, "p");
  const next = focusTile(initial, chats.destination(initial));
  assert.deepEqual(next.open, [0, 3]);
  assert.equal(next.focus, 3);
  const closed = hideTile(next, 3);
  assert.deepEqual(closed, initial);
  assert.deepEqual(focusTile(closed, 3).open, next.open);
  assert.deepEqual(hideTile(closed, 0), closed);
});

test("chat panes isolate projects and focus an existing thread by provider", () => {
  assert.equal(paneKey("p", 0), "p");
  const states = {
    [paneKey("p", 0)]: { provider: "codex", threadId: "same", busy: false, pending: false },
    [paneKey("p", 1)]: { provider: "gemini", threadId: "same", busy: true, pending: true },
  };
  const chats = projectChats(states, "p");
  assert.equal(chats.find("same"), 0);
  assert.equal(chats.find("same", "gemini"), 1);
  assert.equal(chats.find("same", "claude"), undefined);
  assert.equal(chats.find(), undefined);
  assert.equal(chats.busy, true);
  assert.equal(chats.pending, true);
  assert.equal(projectChats(states, "other").busy, false);
});

import { advance, context, createRoom, directMessage, DiscussionBudget, enterRooms, promptFor, schedule, smartRounds } from "../.test-dist/roomLogic.js";
import { makeTemplate, parseTemplates, presets, roomFromPreset, roomFromTemplate } from "../.test-dist/teamTemplates.js";
import { builtins, parseRoles, roleSummary, upgradedPrompt } from "../.test-dist/roomRoles.js";
import { changeRecipients, hostOf } from "../.test-dist/roomLogic.js";

test("one-off targets, quotes and typed mentions override locked recipients until send", () => {
  const room = createRoom([]);
  room.members.push({ ...room.members[0], id: "2", name: "Gemini", provider: "gemini" });
  const locked = changeRecipients({ pinned: [], once: ["0"] }, { type: "pin" });
  const route = (state, text = "ok", quote) => directMessage(room, text, state.once, quote, state.pinned).post.to;
  assert.deepEqual(route(locked), ["Codex"]);
  assert.deepEqual(route(locked, "@claude ok"), ["Claude"]);
  assert.equal(route(locked, "@所有人 ok"), undefined);
  for (const type of ["toggle", "mention", "target"]) {
    const temporary = changeRecipients(locked, { type, id: "1" });
    assert.deepEqual(route(temporary, "ok", { name: "Claude", text: "quote" }), ["Claude"]);
    assert.throws(() => route(temporary, "@missing ok"));
    assert.deepEqual(route(temporary), ["Claude"]);
    const pair = changeRecipients(temporary, { type: "mention", id: "2" });
    assert.deepEqual(route(pair), ["Claude", "Gemini"]);
    assert.deepEqual(changeRecipients(pair, { type: "sent" }), locked);
    assert.deepEqual(changeRecipients(temporary, { type: "members", members: [room.members[0]] }), locked);
    assert.deepEqual(changeRecipients(temporary, { type: "all" }), { pinned: [], once: [] });
  }
});

test("built-in role prompts are independent from models, custom roles and saved snapshots", () => {
  assert.equal(new Set(builtins.map(r => r.role)).size, 15);
  assert.equal(new Set(builtins.map(r => r.rolePrompt.trim()).filter(Boolean)).size, 15);
  const room = createRoom([{ provider: "claude" }, { provider: "codex" }]);
  assert.deepEqual(room.members.map(m => m.role), ["架构师", "代码评审员"]);
  assert.match(room.members[0].rolePrompt, /架构/);
  const role = { role: "领域专家", rolePrompt: "核对术语" };
  const roles = parseRoles(JSON.stringify([role, null, role, builtins[0], {role: "x"}]));
  assert.deepEqual(roles, [role]);
  Object.assign(room.members[0], roles[0]);
  const saved = makeTemplate("custom", room);
  roles[0].rolePrompt = "新提示";
  roles.pop();
  assert.equal(roomFromTemplate(saved).members[0].rolePrompt, role.rolePrompt);
  assert.equal(room.members[0].provider, "claude");
});

test("preset teams can reuse a single installed model and never copy history", () => {
  const room = createRoom([{ provider: "codex", model: "chosen" }]);
  room.posts.push({ name: "我", text: "private" });
  assert.equal(presets.length, 5);
  for (const preset of presets) {
    const fresh = roomFromPreset(preset, room, ["codex"]);
    assert.deepEqual(fresh.posts, []);
    assert.deepEqual(fresh.members.map(m => m.role), preset.roles);
    assert.ok(fresh.members.every(m => m.provider === "codex" && m.model === "chosen" && m.rolePrompt));
    assert.equal(schedule(fresh, "topic", "").at(-1).id, fresh.hostId);
  }
  assert.ok(roomFromPreset(presets[0], room, ["gemini"]).members.every(m => m.provider === "gemini" && !m.model));
  assert.throws(() => roomFromPreset(presets[0], room, []));
  assert.equal(room.posts.length, 1);
});

test("host selection controls nominations, decisions and summaries through template id changes", () => {
  const room = roomFromPreset(presets[3], createRoom([]));
  room.members[1].id = room.hostId = "custom-id";
  const restored = roomFromTemplate(makeTemplate("hosts", room));
  assert.equal(restored.hostId, "1");
  const host = hostOf(restored);
  const jobs = schedule(restored, "topic", "");
  assert.ok(jobs.some(j => j.phase === "review" && j.id === "0"));
  const decision = jobs.findIndex(j => j.phase === "decision");
  assert.equal(jobs[decision].id, host.id);
  assert.equal(jobs.at(-1).id, host.id);
  assert.deepEqual(advance(restored, jobs.slice(decision), "【结束】", new Set()), [jobs.at(-1)]);
  restored.mode = "host";
  const order = schedule(restored, "topic", "");
  assert.equal(order[0].id, host.id);
  assert.match(promptFor(restored, host, order[0]), /主持讨论/);
  assert.equal(advance(restored, order, "@" + restored.members[2].name, new Set())[0].id, "2");
  restored.members.unshift(restored.members.pop());
  assert.equal(hostOf(restored), host);
  restored.members.pop();
  assert.equal(hostOf(restored), restored.members[0]);
  delete restored.hostId;
  assert.equal(roomFromTemplate(makeTemplate("legacy", restored)).hostId, "0");
});

test("team templates retain role and limits without history or private sessions", () => {
  const room = { ...createRoom([]), mode: "smart", maxMinutes: 10, maxSpeeches: 15 };
  room.posts.push({ name: "我", text: "private" });
  Object.assign(room.members[0], { rolePrompt: "design", sessionId: "private" });
  const team = makeTemplate(" Design ", room);
  assert.doesNotMatch(JSON.stringify(team), /private|posts|sessionId/);
  const teams = parseTemplates(JSON.stringify([null, { ...team, name: "bad", maxMinutes: -1 }, team, team]));
  assert.deepEqual(teams, [team]);
  const fresh = roomFromTemplate(teams[0]);
  assert.deepEqual(fresh.posts, []);
  assert.equal(fresh.members[0].rolePrompt, "design");
  assert.equal(fresh.maxSpeeches, 15);
  assert.equal(fresh.maxMinutes, 10);
  fresh.members[0].name = "Other";
  assert.notEqual(team.members[0].name, "Other");
});

test("speech limit counts retries, protects the final summary and never splits a batch", () => {
  const room = { ...createRoom([]), mode: "smart", maxSpeeches: 5 };
  const jobs = schedule(room, "topic", "");
  const run = new DiscussionBudget(room);
  assert.equal(run.reserve(jobs, 2), "run");
  assert.equal(run.reserve(jobs, 1), "run");
  assert.equal(run.reserve(jobs.slice(2), 1), "run");
  assert.equal(run.reserve(jobs, 2), "stop");
  assert.equal(run.reserve(jobs.slice(3), 1), "summarize");
  assert.equal(run.reserve(jobs.slice(-1), 1), "run");
  assert.equal(run.reserve(jobs.slice(-1), 1), "stop");
  assert.equal(run.used, 5);
  for (let i = 2; i < 5; i++) room.members.push({ ...room.members[0], id: String(i), name: "member" + i });
  assert.throws(() => schedule(room, "topic", ""), /提高上限/);
  assert.equal(schedule(room, "topic", "0").length, 1);
  assert.equal(schedule({ ...room, summarize: false }, "topic", "")[0].phase, "independent");
});

test("wall clock budget expires across a pause and disabled limits preserve old rooms", () => {
  const room = createRoom([]);
  const jobs = schedule(room, "topic", "");
  const run = new DiscussionBudget({ ...room, maxMinutes: 1 }, 1000);
  assert.equal(run.reserve(jobs, 1, 60999), "run");
  assert.equal(run.reserve(jobs, 1, 61000), "timeout");
  assert.equal(run.used, 1);
  assert.equal(new DiscussionBudget(room).reserve(jobs, 101, 1e15), "run");
});
import { DirectReplies, directSource, RoomSessions } from "../.test-dist/roomTransport.js";
import { acceptsImages, imagesFor, memberKey } from "../.test-dist/roomLogic.js";

test("room images use the selected audience and stay out of other prompts and later turns", () => {
  const room = createRoom([]);
  room.shared = true;
  const [a, b] = room.members;
  const images = ["/uploads/a.png", "/uploads/b.jpg"];
  const { post, jobs } = directMessage(room, "@" + b.name, [], undefined, [a.id], images);
  assert.deepEqual(jobs.map(j => j.id), [b.id]);
  assert.equal(post.text, "请分析图片内容。");
  room.posts.push(JSON.parse(JSON.stringify(post)));
  assert.deepEqual(imagesFor(room, b), images);
  assert.equal(imagesFor(room, a), undefined);
  assert.equal(imagesFor(room, b, 1), undefined);
  assert.equal(imagesFor({ ...room, mode: "smart" }, b), undefined);
  room.posts.push(directMessage(room, "follow up", []).post);
  assert.equal(imagesFor(room, b), undefined);
  assert.doesNotMatch(promptFor(room, a, jobs[0]), /uploads/);
  assert.equal(acceptsImages({ ...a, provider: "dsh" }, []), false);
  assert.equal(acceptsImages(a, [a.model]), false);
  assert.equal(acceptsImages(b, []), true);
});

test("room uploads route document paths and image parts only with the intended message", async () => {
  const { room, pool, requests } = discussionFixture("codex", undefined, false, "direct");
  const [a, b] = room.members;
  const files = ["/uploads/file-report.pdf"];
  const images = ["/uploads/file-shot.png"];
  room.posts = [directMessage(room, "@" + a.name, [], undefined, [b.id], images, files).post];
  assert.deepEqual(room.posts[0].files, files);
  assert.equal(room.posts[0].text, "请分析附件内容。");
  await pool.speak(room, a, { id: a.id, round: 1 }, new AbortController().signal, () => {});
  room.posts.push(directMessage(room, "follow up", [b.id]).post);
  await pool.speak(room, b, { id: b.id, round: 1 }, new AbortController().signal, () => {});
  const [first, second] = requests("send");
  assert.ok(first.text.includes(files[0]));
  assert.deepEqual(first.images, images);
  assert.equal(second.images, undefined);
  assert.equal(second.text, "follow up");
  pool.clear();
});

test("all image recipients get the original files, including a later targeted regeneration", async () => {
  const { room, pool, requests } = discussionFixture("codex", undefined, false, "direct");
  const images = ["/uploads/a.png", "/uploads/b.jpg"];
  const { post } = directMessage(room, "compare", [], undefined, [], images);
  room.posts = [post, ...room.members.map(({ id, name, model, provider }) =>
    ({ memberId: id, name, model, provider, text: "", shared: false }))];
  const replies = new DirectReplies(pool, () => {}, (i, result) => { room.posts[i] = result; });
  await Promise.all([replies.run(room, 1), replies.run(room, 2)]);
  room.posts.push(directMessage(room, "later", []).post);
  await replies.run(room, 2, true);
  assert.equal(requests("send").length, 3);
  for (const send of requests("send")) {
    assert.deepEqual(send.images, images);
    assert.equal(send.text, "compare");
  }
  pool.clear();
});

test("discussion images respect member identity and are not replayed on a reused session", () => {
  const room = createRoom([]);
  room.mode = "round";
  const [a,b] = room.members;
  room.posts.push({ name: "我", text: "review", images: ["shot.png"], audience: [memberKey(a)] });
  assert.deepEqual(imagesFor(room, a), ["shot.png"]);
  assert.equal(imagesFor(room, b), undefined);
  assert.equal(imagesFor(room, { ...a, model: "replacement" }), undefined);
  assert.equal(imagesFor(room, a, 1), undefined);
});

function directFixture() {
  const room = createRoom([]);
  const members = room.members.slice(0, 2);
  room.posts = [directMessage(room, "reply ok no tools", members.map(m => m.id)).post,
    ...members.map(({ id, name, model, provider }) => ({ memberId: id, name, model, provider, shared: false, text: "", interrupted: "已停止" }))];
  const pending = [], live = new Map();
  const sessions = {
    isolated: () => sessions, clear() {},
    speak(snapshot, member, job, signal, show) {
      return new Promise((resolve, reject) => pending.push({ snapshot, member, job, signal, show, resolve, reject }));
    },
  };
  const replies = new DirectReplies(sessions, (i, post) => post ? live.set(i, post.text) : live.delete(i),
    (i, post) => { room.posts[i] = post; });
  return { room, replies, pending, live };
}

test("parallel direct replies stream independently and ignore late output after a local stop", async () => {
  const { room, replies, pending, live } = directFixture();
  const a = replies.run(room, 1), b = replies.run(room, 2);
  pending[0].show("a"); pending[1].show("b");
  assert.deepEqual([...live.values()], ["a", "b"]);
  replies.stop(1);
  assert.equal(pending[0].signal.aborted, true);
  assert.equal(pending[1].signal.aborted, false);
  const retry = replies.run(room, 1, true);
  pending[2].show("new"); pending[0].show("late"); pending[0].resolve("obsolete");
  await a;
  assert.equal(live.get(1), "new");
  pending[1].resolve("ok"); pending[2].resolve("new ok");
  await Promise.all([b, retry]);
  assert.deepEqual(room.posts.slice(1).map(p => p.text), ["new ok", "ok"]);
  assert.equal(live.size, 0);
});

test("retry and regeneration isolate the original question and preserve a good answer on failure", async () => {
  const { room, replies, pending } = directFixture();
  const first = replies.run(room, 2);
  pending[0].reject(new Error("offline")); await first;
  assert.match(room.posts[2].interrupted, /offline/);
  room.posts.push(directMessage(room, "later", []).post);
  const retry = replies.run(room, 2, true);
  const { snapshot, member, job } = pending[1];
  assert.equal(promptFor(snapshot, member, job), "reply ok no tools");
  pending[1].resolve("ok"); await retry;
  const again = replies.run(room, 2, true);
  pending[2].reject(new Error("failed")); await again;
  assert.equal(room.posts[2].text, "ok");
  assert.doesNotMatch(promptFor(room, member, job), /failed/);
  assert.equal(directSource({ ...room, shared: true }, 2), undefined);
  member.model = "changed";
  assert.equal(directSource(room, 2), undefined);
});

test("abort interrupts a pending poll immediately and only once", async () => {
  const calls = [];
  let release;
  const sessions = new RoomSessions("project", async (_, { request }) => {
    calls.push(request.action);
    if (request.action === "open") return { sessionId: "s", thread: { id: "t" }, sandbox: { type: "readOnly" } };
    if (request.action === "send") return { turn: { id: "r", items: [], status: "inProgress" } };
    if (request.action === "poll") return new Promise(resolve => { release = resolve; });
  });
  const { room } = directFixture();
  const controller = new AbortController();
  const result = sessions.speak(room, room.members[0], { id: "0", round: 1 }, controller.signal, () => {});
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  assert.equal(calls.at(-1), "interrupt");
  release({ events: [] });
  await assert.rejects(result, { name: "AbortError" });
  assert.deepEqual(calls, ["open", "send", "poll", "interrupt", "close"]);
});

function discussionFixture(provider = "codex", search = () => [], full = false, mode = "round") {
  const room = createRoom([{ provider }, { provider }]);
  room.mode = mode;
  room.posts.push({ name: "我", text: "original topic" });
  room.members[0].rolePrompt = "design advice";
  const calls = [];
  let fault;
  const turns = new Map();
  const pool = new RoomSessions("project", async (command, { projectId, request: r }) => {
    assert.equal(command, "codex_chat");
    assert.equal(projectId, "project");
    calls.push(r);
    if (r.action === "roomMemory") return search(r.query);
    if (r.action === "open") {
      const elevated = full && r.provider === "claude";
      assert.equal(r.sandbox, elevated ? "danger-full-access" : "read-only");
      assert.equal(r.discussion, true);
      const id = String(calls.length);
      return { sessionId: id, thread: { id }, sandbox: { type: elevated ? "dangerFullAccess" : "readOnly" } };
    }
    if (r.action === "send") {
      if (fault) { const err = fault; fault = undefined; throw err; }
      const turn = { id: String(calls.length), status: "inProgress", items: [] };
      turns.set(r.sessionId, turn);
      return { turn };
    }
    if (r.action === "poll") {
      const turn = turns.get(r.sessionId);
      const items = [{ type: "agentMessage", text: "answer-" + r.sessionId }];
      const params = { threadId: r.sessionId, turn: { ...turn, status: "completed", items } };
      return { cursor: r.after + 1, events: [{ method: "turn/completed", params }] };
    }
  }, full);
  async function run(index, signal = new AbortController().signal, memories) {
    const member = room.members[index];
    const text = await pool.speak(room, member, { id: member.id, round: 1 }, signal, () => {}, memories);
    room.posts.push({ name: member.name, provider, text });
  }
  return { room, pool, run, requests: action => calls.filter(c => c.action === action), fail: e => { fault = e; } };
}

test("entering the room defaults to direct chat and keeps prior discussions intact", () => {
  const [first] = enterRooms([], [{ provider: "codex", model: "test" }]);
  assert.equal(first.mode, "direct");
  const old = { ...first, id: "old", mode: "free", posts: [{ name: "我", text: "topic" }] };
  const rooms = enterRooms([old], []);
  assert.equal(rooms[0].mode, "direct");
  assert.equal(rooms[0].members[0].model, "test");
  assert.deepEqual(rooms[0].posts, []);
  assert.equal(rooms[1].mode, "free");
  assert.equal(rooms[1].posts[0].text, "topic");
  assert.equal(enterRooms(rooms, []), rooms);
});

test("new rooms send the latest message once per member in parallel without discussion prompts", async () => {
  assert.equal(createRoom([]).mode, "direct");
  const { room, pool, requests } = discussionFixture("codex", undefined, false, "direct");
  const text = "reply ok no tools";
  room.posts.push({ name: "我", text });
  const jobs = schedule(room, text, "");
  assert.deepEqual(jobs, room.members.map(({ id }) => ({ id, round: 1, phase: "independent" })));
  const memories = [{ id: "1", title: "private", content: "do not share" }];
  const pending = pool.independent(room, jobs, new AbortController().signal, () => {}, memories);
  assert.equal(requests("open").length, 2);
  assert.deepEqual(await pending, []);
  assert.deepEqual(requests("send").map(r => r.text), [text, text]);
  const posts = pool.publishDrafts(jobs);
  assert.deepEqual(posts.map(p => p.memberId), room.members.map(m => m.id));
  room.posts.push(...posts, { name: "我", text: "second message" });
  assert.equal(promptFor(room, room.members[1], jobs[1], 2, memories), "second message");
  assert.deepEqual(schedule(room, "@Codex2 hello", "").map(j => j.id), [room.members[1].id]);
  pool.clear();
});

test("Claude full access stays local to Claude and requires host confirmation", async () => {
  const { room, run, requests } = discussionFixture("claude", undefined, true);
  room.members[0].provider = "codex";
  await run(0);
  await run(1);
  const [codex, claude] = requests("send");
  assert.match(codex.text, /只读讨论/);
  assert.equal(codex.approvalMode, undefined);
  assert.equal(claude.approvalMode, "yolo");
  assert.match(claude.text, /完全访问/);
  assert.doesNotMatch(claude.text, /只读限制|只读讨论/);
  const actions = [];
  const old = new RoomSessions("project", async (_, { request }) => {
    actions.push(request.action);
    return { sessionId: "old", sandbox: { type: "readOnly" } };
  }, true);
  await assert.rejects(old.speak(room, room.members[1], { id: "1", round: 1 }, new AbortController().signal, () => {}), /未确认/);
  assert.deepEqual(actions, ["open", "close"]);
});

test("room shares one bounded lookup across the first batch, retries and fresh sessions", async () => {
  const rows = Array.from({length: 6}, (_, i) => ({ id: "mem_" + i, title: "note-" + i,
    content: "x".repeat(1000) + "hidden tail", source: "private path" }));
  const { room, pool, requests, fail, run } = discussionFixture("codex", () => rows);
  room.mode = "smart";
  room.posts[0].text = "@所有人， original\n topic";
  const first = schedule(room, room.posts[0].text, "").slice(0, 2);
  const signal = new AbortController().signal;
  const lookup = pool.memoryFor(room);
  assert.equal(pool.memoryFor(room), lookup);
  const memories = await lookup;
  assert.equal(memories.length, 4);
  fail(new Error("offline"));
  assert.equal((await pool.independent(room, first, signal, () => {}, memories)).length, 1);
  assert.deepEqual(await pool.independent(room, first, signal, () => {}, await pool.memoryFor(room)), []);
  room.posts.push(...pool.publishDrafts(first));
  for (const {text} of requests("send")) {
    assert.match(text, /项目记忆仅供参考/);
    assert.match(text, /note-0/);
    assert.match(text, /note-3/);
    assert.doesNotMatch(text, /hidden tail|note-4|private path|mem_0|answer-/);
  }
  assert.doesNotMatch(JSON.stringify(room), /note-0|mem_0/);
  await run(0, signal, await pool.memoryFor(room));
  assert.doesNotMatch(requests("send").at(-1).text, /note-0/);
  fail("会话已关闭或不属于该项目");
  await run(0, signal, await pool.memoryFor(room));
  assert.match(requests("send").at(-1).text, /note-0/);
  assert.deepEqual(requests("roomMemory"), [{ action: "roomMemory", query: "original topic" }]);
  assert.equal(requests("saveRoomMemory").length, 0);
  await pool.saveMemory(room.id, "Decision", "Only this");
  assert.deepEqual(requests("saveRoomMemory"), [
    { action: "saveRoomMemory", roomId: room.id, title: "Decision", content: "Only this" },
  ]);
  pool.clear();
});

test("new user posts replace pending memory and offline lookups keep discussion usable", async () => {
  let finish;
  const { room, pool, requests, run } = discussionFixture("gemini", query => {
    if (query === "original topic") return new Promise(resolve => { finish = resolve; });
    if (query === "offline") throw new Error("MCP unavailable");
    return [{ title: "New note", content: query }];
  });
  const previous = pool.memoryFor(room);
  room.posts.push({ name: "我", text: "@Gemini " + "新".repeat(300) });
  const next = pool.memoryFor(room);
  finish([{ title: "Stale note", content: "previous" }]);
  await previous;
  assert.equal(next, pool.memoryFor(room));
  assert.equal(requests("roomMemory")[1].query, "新".repeat(256));
  await run(0, undefined, await next);
  assert.match(requests("send")[0].text, /New note/);
  assert.doesNotMatch(requests("send")[0].text, /Stale note/);
  room.posts.push({ name: "我", text: "offline" });
  assert.equal(await pool.memoryFor(room), null);
  await run(0);
  assert.doesNotMatch(requests("send")[1].text, /New note|项目记忆/);
  assert.equal(requests("roomMemory").length, 3);
  room.posts.push({ name: "我", text: "offline" });
  assert.equal(await pool.memoryFor(room), null);
  assert.equal(requests("roomMemory").length, 4);
  pool.clear();
});

test("Claude receives the references again in its non-persistent read-only sessions", async () => {
  const { room, pool, run, requests } = discussionFixture("claude", () => [{ title: "MCP", content: "Shared result" }]);
  await run(0);
  assert.equal(requests("roomMemory").length, 0);
  await run(0, undefined, await pool.memoryFor(room));
  await run(0, undefined, await pool.memoryFor(room));
  assert.equal(requests("roomMemory").length, 1);
  for (const { text } of requests("send").slice(1)) assert.match(text, /Shared result/);
  pool.clear();
});

test("a stalled MCP lookup times out once and cannot change the discussion when it returns", async t => {
  let finish;
  const { room, pool, requests } = discussionFixture("dsh", () => new Promise(resolve => { finish = resolve; }));
  const timer = t.mock.method(globalThis, "setTimeout", (fn, ms) => {
    assert.equal(ms, 6000);
    queueMicrotask(fn);
  });
  assert.equal(await pool.memoryFor(room), null);
  timer.mock.restore();
  finish([{ title: "Too late", content: "ignored" }]);
  assert.equal(await pool.memoryFor(room), null);
  assert.equal(requests("roomMemory").length, 1);
  pool.clear();
});

test("session rules and roles are sent once, while topic references follow user updates", async () => {
  const { room, pool, run, requests, fail } = discussionFixture();
  const refs = [{ title: "source", content: "fact" }];
  await run(0, undefined, refs);
  await run(0, undefined, refs);
  room.posts.push({ name: "我", text: "revised request" });
  await run(0, undefined, refs);
  fail("会话已关闭或不属于该项目");
  await run(0, undefined, refs);
  const [initial, next, revised, , restored] = requests("send").map(r => r.text);
  for (const text of [initial, restored]) {
    assert.match(text, /【讨论规范】.*【成员分工】.*design advice.*source.*【本轮任务】/s);
    assert.equal(text.split("original topic").length, 2);
  }
  for (const text of [next, revised]) {
    assert.doesNotMatch(text, /讨论规范|成员分工|design advice/);
    assert.match(text, /只读讨论.*本轮任务/s);
  }
  assert.doesNotMatch(next, /source|original topic/);
  assert.match(revised, /更新要求.*source.*revised request/s);
  pool.clear();
});

test("summary and disabled consensus omit scheduling markers", () => {
  const room = { ...createRoom([]), mode: "round" };
  const member = room.members[0];
  const job = { id: member.id, round: 2 };
  assert.match(promptFor(room, member, job), /【同意】/);
  assert.doesNotMatch(promptFor({ ...room, consensus: false }, member, job), /【同意】/);
  const summary = promptFor(room, member, { ...job, summary: true }, 1);
  assert.match(summary, /总结讨论.*验收/);
  assert.doesNotMatch(summary, /【同意】|【结束】|【角色要求】/);
});

test("same-provider speakers reuse separate sessions and only receive unseen posts", async () => {
  const { room, pool, run, requests } = discussionFixture();
  await run(0); await run(1);
  room.posts.push({ name: "我", text: "new requirement" });
  await run(0);
  const [first, other, next] = requests("send");
  assert.notEqual(first.sessionId, other.sessionId);
  assert.equal(first.sessionId, next.sessionId);
  assert.match(next.text, new RegExp("answer-" + other.sessionId));
  assert.match(next.text, /new requirement/);
  assert.doesNotMatch(next.text, /original topic|design advice|answer-1/);
  assert.deepEqual(requests("poll").map(r => r.after), [0, 0, 1]);
  pool.clear(); pool.clear();
  assert.equal(requests("close").length, 2);
});

test("expired session restores context once, ambiguous failures never auto-resend", async () => {
  const { run, requests, fail } = discussionFixture("gemini");
  await run(0);
  fail("会话已关闭或不属于该项目");
  await run(0);
  assert.match(requests("send")[2].text, /original topic/);
  assert.match(requests("send")[2].text, /design advice/);
  fail(new Error("offline"));
  await assert.rejects(run(0), /offline/);
  assert.equal(requests("send").length, 4);
  assert.equal(requests("close").length, 1);
});

test("aborted open releases the session and Claude uses fresh read-only history", async () => {
  const { run, requests } = discussionFixture("claude");
  const controller = new AbortController();
  const pending = run(0, controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  await run(0); await run(0);
  assert.equal(requests("close").length, 3);
  assert.equal(requests("send").length, 2);
  assert.match(requests("send")[1].text, /original topic/);
});

test("discussion only seeds public model choices and gives duplicate providers distinct names", () => {
  const room = createRoom([{ provider: "codex", model: "local", threadId: "private" }, {provider:"codex"}]);
  room.mode = "round";
  assert.equal(room.members[0].model, "local");
  assert.notEqual(room.members[0].name, room.members[1].name);
  assert.equal(JSON.stringify(room).includes("private"), false);
  assert.equal(schedule(room, "question", "").length, 7);
  assert.equal(schedule({...room, rounds:50}, "question", "").length, 11);
  assert.equal(schedule(room, "@Codex2，评审", "")[0].id, "1");
  assert.throws(() => schedule(room, "@missing question", ""));
  assert.throws(() => schedule({...room,mode:"manual"}, "question", ""));
  assert.equal(schedule({...room,mode:"manual"}, "@所有人 question", "").length, 2);
});

test("discussion restores each speaker's own instructions across rounds and summary", () => {
  const room = createRoom([{ provider: "codex" }, { provider: "codex" }]);
  room.mode = "round";
  room.members[0].rolePrompt = "先列依赖\n再估算成本";
  room.members[1].rolePrompt = "检查异常分支";
  const saved = JSON.parse(JSON.stringify(room));
  for (const job of schedule(saved, "topic", "")) {
    const member = saved.members.find(m => m.id === job.id);
    const prompt = promptFor(saved, member, job);
    assert.ok(prompt.includes(member.rolePrompt));
    assert.ok(!prompt.includes(saved.members.find(m => m !== member).rolePrompt));
    assert.match(prompt, /只读讨论/);
    if (job.summary) assert.match(prompt, /总结讨论/);
  }
});

test("only unchanged legacy room presets upgrade, including saved templates", () => {
  for (const item of builtins) {
    const summary = roleSummary(item);
    assert.ok(summary && summary.length < item.rolePrompt.length);
    for (const label of ["分析方法", "【决策取舍】", "【协作】", "交付内容", "验收标准", "只读"]) assert.ok(item.rolePrompt.includes(label));
    assert.equal(upgradedPrompt(item.role, summary), item.rolePrompt);
    for (const value of [undefined, "", summary + " ", "我的要求"]) {
      assert.equal(upgradedPrompt(item.role, value), value);
    }
    assert.equal(upgradedPrompt("自定义", summary), summary);
  }
  const saved = makeTemplate("legacy", { ...createRoom([]), mode: "round" });
  saved.members[0].rolePrompt = "梳理目标与约束，比较架构方案的复杂度和演进成本，明确模块边界、依赖关系与关键取舍。";
  const room = roomFromTemplate(parseTemplates(JSON.stringify([saved]))[0]);
  const member = room.members[0];
  assert.equal(member.rolePrompt, builtins.find(r => r.role === "架构师").rolePrompt);
  const job = schedule(room, "topic", "")[0];
  assert.ok(promptFor(room, member, job).includes(member.rolePrompt));
  assert.ok(!promptFor(room, member, job, 1).includes(member.rolePrompt));
});

test("previous full architect preset upgrades only on an exact match", () => {
  const old = [
    "你是架构师。梳理目标与约束，比较架构方案的复杂度和演进成本，明确模块边界、依赖关系与关键取舍。",
    "分析方法·沿一条核心请求追踪组件、数据所有权和失败边界。以现有实现为基线，按负载、维护成本与迁移难度比较可行方案，指出哪些约束会改变选择。",
    "交付内容·先给推荐与依据，再交代模块职责、接口契约、分阶段迁移和回退路径。",
    "验收标准·用一个依赖失效场景检验降级方案，说明新旧版本能否共存以及如何确认切换成功。",
    "遵守聊天室只读限制和本轮分工。按问题复杂度取舍，简单问题直接回答。仅引用可核实的信息，明确区分建议与实际验证结果。",
  ].join("\n");
  assert.match(upgradedPrompt("架构师", old), /【协作】/);
  assert.equal(upgradedPrompt("架构师", old + "!"), old + "!");
  assert.equal(upgradedPrompt("顾问", old), old);
});

test("empty or malformed role instructions preserve the legacy prompt", () => {
  const room = { ...createRoom([]), mode: "round" };
  const member = room.members[0];
  delete member.rolePrompt;
  const job = schedule(room, "topic", "")[0];
  const original = promptFor(room, member, job);
  for (const rolePrompt of ["", " \n ", null, 123]) {
    assert.equal(promptFor(room, { ...member, rolePrompt }, job), original);
  }
});

test("discussion shares completed posts and stops on unanimous agreement with one summary", () => {
  const room = { ...createRoom([]), mode: "round" };
  let jobs = schedule(room, "topic", "");
  room.posts.push({ name:"我",text:"topic" }, { name:"Codex", provider:"codex", text:"proposal" });
  assert.match(promptFor(room,room.members[1],jobs[1]), /proposal/);
  const votes = new Set();
  jobs = advance(room,jobs,"【同意】",votes);
  jobs = advance(room,jobs,"反对",votes);
  assert.equal(votes.size,0);
  jobs = advance(room,jobs,"【同意】",votes);
  jobs = advance(room,jobs,"【同意】",votes);
  assert.equal(jobs.length,1);
  assert.equal(jobs[0].summary,true);
  assert.deepEqual(advance(room,jobs,"summary",votes),[]);
  const long = Array(30).fill({provider:"codex", name:"a", text:"x".repeat(8000)});
  const clipped = context([...room.posts,...long]);
  assert.match(clipped,/topic/);
  assert.ok(clipped.length < 33000);
});

test("parallel first turns share a snapshot, retry only failures and deliver peers to review", async () => {
  const { room, pool, requests, fail } = discussionFixture();
  room.mode = "smart";
  const queue = schedule(room, "topic", "");
  const first = queue.slice(0, 2);
  const signal = new AbortController().signal;
  fail(new Error("offline"));
  const progress = [];
  const batch = () => pool.independent(room, first, signal, n => progress.push(n));
  const pending = batch();
  assert.equal(requests("open").length, 2);
  assert.match((await pending)[0], /offline/);
  assert.equal(room.posts.length, 1);
  assert.deepEqual(await batch(), []);
  assert.deepEqual(progress, [1, 2]);
  assert.equal(requests("send").length, 3);
  for (const r of requests("send")) assert.doesNotMatch(r.text, /answer-/);
  const posts = pool.publishDrafts(first);
  assert.deepEqual(posts.map(p => p.memberId), room.members.map(m => m.id));
  assert.deepEqual(posts.map(p => p.name), room.members.map(m => m.name));
  room.posts.push(...posts);
  await pool.speak(room, room.members[1], queue[2], signal, () => {});
  const review = requests("send")[3].text;
  assert.ok(review.includes(posts[0].text));
  assert.ok(!review.includes(posts[1].text));
  pool.clear();
});

test("pausing independent analysis preserves finished answers until resume or interruption", async () => {
  const { room, pool, requests } = discussionFixture();
  room.mode = "smart";
  const first = schedule(room, "topic", "").slice(0, 2);
  const controller = new AbortController();
  await assert.rejects(pool.independent(room, first, controller.signal, () => controller.abort()), { name: "AbortError" });
  pool.discardDrafts();
  assert.deepEqual(pool.publishDrafts(first), []);
  assert.equal(requests("close").length, 2);
});

test("smart mode bounds rounds, separates independent work from review and honors direct mentions", () => {
  const room = { ...createRoom([]), mode: "smart", rounds: 1 };
  const [host, reviewer] = room.members;
  assert.equal(smartRounds(room), 2);
  assert.equal(schedule({ ...room, rounds: 99 }, "topic", "").length, 41);
  const jobs = schedule(room, "topic", "");
  assert.deepEqual(jobs, [
    { id: host.id, round: 1, phase: "independent" },
    { id: reviewer.id, round: 1, phase: "independent" },
    { id: reviewer.id, round: 2, phase: "review" },
    { id: host.id, round: 2, phase: "decision" },
    { id: host.id, round: 2, summary: true },
  ]);
  assert.match(promptFor(room, host, jobs[0]), /独立分析/);
  assert.match(promptFor(room, reviewer, jobs[2]), /交叉评审/);
  assert.match(promptFor(room, host, jobs[3]), /最后一轮/);
  const direct = schedule(room, "@" + reviewer.name + " hello", "");
  assert.deepEqual(direct, [{ id: reviewer.id, round: 1 }]);
  assert.match(promptFor(room, reviewer, direct[0]), /点名/);
});

test("only smart host decisions can end early or nominate a reviewer for the next round", () => {
  const room = { ...createRoom([]), mode: "smart" };
  room.members.push({ ...room.members[1], name: "Test", id: "2" });
  const queue = schedule(room, "topic", "");
  const votes = new Set(room.members.map(m => m.id));
  const decision = queue.slice(5);
  assert.match(promptFor(room, room.members[0], decision[0]), /【结束】/);
  assert.deepEqual(advance(room, queue, "【结束】", votes), queue.slice(1));
  assert.deepEqual(advance(room, queue.slice(4), "【结束】", votes), decision);
  assert.deepEqual(advance(room, decision, "【同意】", votes), decision.slice(1));
  assert.deepEqual(advance(room, decision, "请补充 @Test", votes).map(j => j.id), ["2", "1", "0", "0"]);
  assert.deepEqual(advance(room, decision, "@Codex", votes), decision.slice(1));
  assert.deepEqual(advance(room, decision, "结束讨论【结束】 ", votes), queue.slice(-1));
  assert.deepEqual(advance(room, decision.slice(0, -1), "【结束】", votes), []);
  room.consensus = false;
  assert.doesNotMatch(promptFor(room, room.members[0], decision[0]), /【结束】/);
  assert.deepEqual(advance(room, decision, "【结束】", votes), decision.slice(1));
});

test("host nominations only reorder the current round", () => {
  const room = createRoom([]);
  room.mode = "host";
  room.members.push({ ...room.members[1], name:"Test", id:"2" });
  const queue = schedule(room,"topic","");
  const next = advance(room,queue,"@Test",new Set());
  assert.deepEqual(next.slice(0,3).map(j => j.id), ["2","1","0"]);
  assert.equal(next.length, queue.length - 1);
});

const initial = { threadId: "thread", turns: [], pending: [] };

test("MCP requests without itemId stay scoped, deduplicated and resolvable", () => {
  const request = { method: "mcpServer/elicitation/request", id: 0, params: { threadId: "thread", serverName: "test" } };
  const state = receive(receive(initial, request), request);
  assert.equal(state.pending.length, 1);
  assert.equal(state.pending[0].params.serverName, "test");
  assert.equal(receive({ ...initial, threadId: "other" }, request).pending.length, 0);
  assert.equal(receive(state, event("serverRequest/resolved", { requestId: 0 })).pending.length, 0);
});
const turn = { id: "turn", status: "inProgress", items: [] };
const event = (method, fields = {}, id) => ({
  method,
  id,
  params: { threadId: "thread", turnId: "turn", itemId: "i", ...fields },
});

test("streamed reply is replaced once, empty completion and late send acknowledgement do not erase it", () => {
  const partial = [
    event("turn/started", { turn }),
    event("item/agentMessage/delta", { delta: "hello " }),
    event("item/agentMessage/delta", { delta: "world" }),
  ].reduce(receive, initial);
  assert.equal(partial.turns[0].items[0].text, "hello world");
  const final = [
    event("item/completed", { item: { type: "agentMessage", id: "i", text: "hello world!" } }),
    event("turn/completed", { turn: { ...turn, status: "completed" } }),
  ].reduce(receive, partial);
  assert.equal(final.turns[0].items.length, 1);
  assert.equal(final.turns[0].items[0].text, "hello world!");
  assert.equal(final.active, undefined);
  assert.equal(mergeTurn(final, turn), final);
  assert.equal(initial.turns.length, 0);
});

test("approvals are scoped, deduplicated and cleared by resolution or interruption", () => {
  const ask = event("item/commandExecution/requestApproval", {}, 0);
  const pending = [
    ask,
    ask,
    event("item/fileChange/requestApproval", {}, "b"),
    event("item/tool/requestUserInput", { threadId: "other" }, "x"),
  ].reduce(receive, initial);
  assert.deepEqual(
    pending.pending.map((p) => p.id),
    [0, "b"],
  );
  const next = receive(pending, event("serverRequest/resolved", { requestId: 0 }));
  assert.deepEqual(
    next.pending.map((p) => p.id),
    ["b"],
  );
  assert.deepEqual(mergeTurn(next, { ...turn, status: "interrupted" }).pending, []);
});

test("token snapshots take precedence and missing updates never lose or mix thread counts", () => {
  const usage = { total: { totalTokens: 154052024 }, last: { totalTokens: 74608 }, modelContextWindow: 475000 };
  const state = {...initial, usage};
  const next = {...usage, last: {totalTokens: 1200}};
  assert.equal(restoreUsage(state, "thread", next), next);
  assert.equal(restoreUsage(state, "thread"), usage);
  assert.equal(restoreUsage(state, "other"), undefined);
  assert.deepEqual(restoreUsage(initial, "thread", null, JSON.stringify(usage)), usage);
  for (const bad of ["{", "{}", "null"]) assert.equal(restoreUsage(initial, "thread", undefined, bad), undefined);
  assert.equal(receive(state, event("thread/tokenUsage/updated", {tokenUsage: null})), state);
  assert.equal(receive(state, event("thread/tokenUsage/updated", {tokenUsage: next})).usage, next);
});

test("only reasoning summaries are rendered and tool output and usage remain separate", () => {
  const usage = { total: { totalTokens: 24 }, last: { totalTokens: 10 }, modelContextWindow: 100 };
  const state = [
    event("item/reasoning/textDelta", { delta: "raw" }),
    event("item/reasoning/summaryTextDelta", { delta: "summary", summaryIndex: 0 }),
    event("item/commandExecution/outputDelta", { itemId: "c", delta: "test" }),
    event("thread/tokenUsage/updated", { tokenUsage: usage }),
  ].reduce(receive, initial);
  assert.deepEqual(state.turns[0].items[0].summary, ["summary"]);
  assert.equal(state.turns[0].items[1].aggregatedOutput, "test");
  assert.equal(state.usage, usage);
  assert.ok(!JSON.stringify(state).includes("raw"));
});
test("retry notices follow the current turn without hiding permanent errors", () => {
  const initial = { threadId: "t", turns: [], pending: [], active: "a" };
  const event = (method, params) => ({ method, params: { threadId: "t", turnId: "a", ...params } });
  const error = { message: "Reconnecting... 1/5" };
  const retry = receive(initial, event("error", { error }));
  assert.equal(retry.warning, undefined);
  assert.equal(retry.retry.message, "正在重新连接 1/5");
  const next = receive(retry, event("error", { willRetry: true, error: { message: "Reconnecting… 2/5" } }));
  assert.equal(next.retry.message, "正在重新连接 2/5");
  const delta = { itemId: "i", delta: "ok" };
  assert.equal(receive(next, event("item/agentMessage/delta", { ...delta, turnId: "b" })).retry, next.retry);
  assert.equal(receive(next, event("item/agentMessage/delta", delta)).retry, undefined);
  assert.equal(mergeTurn(next, { id: "a", status: "completed", items: [] }).retry, undefined);
  const failed = receive(next, event("error", { error, willRetry: false }));
  assert.equal(failed.retry, undefined);
  assert.equal(receive(failed, event("item/agentMessage/delta", delta)).warning, error.message);
});
test("direct chat resolves chips and multiple mentions without sending routing text", () => {
  const room = createRoom([]);
  room.members.push({ ...room.members[0], id: "2", name: "Gemini", provider: "gemini" });
  const one = directMessage(room, "@codex，hello", []);
  assert.deepEqual(one.jobs, [{ id: "0", round: 1 }]);
  assert.equal(one.post.text, "hello");
  const pair = directMessage(room, "@Claude @codex: reply ok no tools", ["0"]);
  assert.deepEqual(pair.post.to, ["Codex", "Claude"]);
  assert.equal(pair.post.text, "reply ok no tools");
  assert.deepEqual(pair.jobs.map(j => [j.id, j.phase]), [["0", "independent"], ["1", "independent"]]);
  assert.equal(directMessage(room, "@所有人 hello", ["0"]).jobs.length, 3);
  assert.equal(directMessage(room, "mail a@b.test", []).post.text, "mail a@b.test");
  assert.throws(() => directMessage(room, "@missing hello", []));
  assert.throws(() => directMessage(room, "@Codex", []));
  assert.throws(() => directMessage(room, "hello", ["removed"]));
});

test("room history isolates private turns, shares opted-in turns and forwards only an explicit quote", () => {
  const room = createRoom([]);
  const [a,b] = room.members;
  const prompt = (m, seen = 0) => promptFor(room, m, { id: m.id, round: 1 }, seen);
  room.posts.push(directMessage(room, "private question", [a.id]).post,
    { memberId: a.id, provider: a.provider, model: a.model, name: a.name, text: "private answer", shared: false },
    directMessage(room, "hello", []).post);
  assert.match(prompt(a), /private answer/);
  assert.equal(prompt(a, 2), "hello");
  assert.equal(prompt(b), "hello");
  assert.equal(prompt({ ...a, model: "other" }), "hello");
  room.shared = true;
  room.posts.push(directMessage(room, "public question", [a.id]).post,
    { memberId: a.id, name: a.name, provider: a.provider, model: a.model, text: "public answer", shared: true },
    directMessage(room, "thoughts?", [b.id]).post);
  assert.match(prompt(b), /public answer/);
  assert.doesNotMatch(prompt(b), /private/);
  room.shared = false;
  room.posts.push(directMessage(room, "review", [b.id], { name: a.name, text: "chosen excerpt" }).post);
  assert.match(prompt(b), /chosen excerpt/);
  assert.doesNotMatch(prompt(b), /private|public/);
  room.mode = "round";
  assert.doesNotMatch(prompt(b), /private question|private answer|chosen excerpt/);
});
