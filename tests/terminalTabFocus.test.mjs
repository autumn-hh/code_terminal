import assert from "node:assert/strict";
import test from "node:test";
import { getTabIdForProjectFocus, openHistoryTab } from "../.test-dist/terminalTabFocus.js";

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

test("opening history from B keeps A and B and selects a new tab", () => {
  const original = { tabs, activeTabId: "project-b-second" };
  const historyTab = { id: "C", projectId: "project-b", historySessionId: "history-1" };
  const opened = openHistoryTab(original, historyTab);
  assert.deepEqual(opened.tabs, [...tabs, historyTab]);
  assert.equal(opened.activeTabId, "C");

  const reopened = openHistoryTab({ ...opened, activeTabId: original.activeTabId }, { ...historyTab, id: "D" });
  assert.equal(reopened.tabs, opened.tabs);
  assert.equal(reopened.activeTabId, "C");
});

test("history routing requires the same project and thread, independent of title", () => {
  const historyTab = { id: "C", projectId: "project-b", historySessionId: "one", title: "same" };
  const current = { tabs: [historyTab], activeTabId: "C" };
  for (const other of [{ projectId: "project-a" }, { historySessionId: "two" }]) {
    assert.equal(openHistoryTab(current, { ...historyTab, ...other, id: "D" }).tabs.length, 2);
  }
  const stopped = { ...historyTab, historySessionId: undefined };
  assert.equal(openHistoryTab({ ...current, tabs: [stopped] }, { ...historyTab, id: "D" }).activeTabId, "D");
});
