import assert from "node:assert/strict";
import test from "node:test";
import { mergeTurn, receive } from "../.test-dist/chatStream.js";

import { paneKey, projectChats } from "../.test-dist/chatPanes.js";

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
