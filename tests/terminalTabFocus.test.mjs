import assert from "node:assert/strict";
import test from "node:test";
import { getTabIdForProjectFocus, getHistoryTarget, isEmptyShellPrompt } from "../.test-dist/terminalTabFocus.js";

const tabs = [
  { id: "project-b-first", projectId: "project-b" },
  { id: "project-a", projectId: "project-a" },
  { id: "project-b-second", projectId: "project-b" },
];

test("project focus preserves the explicitly active tab for that project", () => {
  assert.equal(
    getTabIdForProjectFocus(tabs, "project-b-second", "project-b"),
    "project-b-second",
  );
});

test("external project focus selects the first tab when the active tab belongs elsewhere", () => {
  assert.equal(
    getTabIdForProjectFocus(tabs, "project-a", "project-b"),
    "project-b-first",
  );
});

test("project focus without an existing tab leaves creation or binding to the caller", () => {
  assert.equal(getTabIdForProjectFocus(tabs, "project-a", "project-c"), null);
  assert.equal(getTabIdForProjectFocus(tabs, "project-a", null), null);
});

const current = { tabs, activeTabId: "project-b-second" };

test("an idle B opens new history in B, even when A was opened first", () => {
  assert.deepEqual(getHistoryTarget(current, "project-b", "one", true), { action: "resume", tabId: current.activeTabId });
});

test("an existing project/thread wins even over an idle active tab", () => {
  const open = { ...tabs[0], historySessionId: "one" };
  assert.deepEqual(getHistoryTarget({ ...current, tabs: [open, ...tabs.slice(1)] }, "project-b", "one", true),
    { action: "focus", tabId: open.id });
});

test("a busy shell, another project's tab, or a different open thread needs a new tab", () => {
  assert.equal(getHistoryTarget(current, "project-b", "one", false).action, "create");
  assert.equal(getHistoryTarget(current, "project-a", "one", true).action, "create");
  const occupied = { ...tabs[2], historySessionId: "two" };
  assert.equal(getHistoryTarget({ ...current, tabs: [occupied] }, "project-b", "one", true).action, "create");
});

test("distinguishes an empty shell prompt from a draft or a TUI prompt", () => {
  for (const line of ["PS D:\\work> ", "root@dev:/work# ", "$ ", "bash-5.2$ "]) assert.ok(isEmptyShellPrompt(line));
  for (const line of ["PS D:\\work> git", "$ codex", "› ask anything", "Working", ""]) assert.ok(!isEmptyShellPrompt(line));
});
