export interface ProjectTerminalTab {
  id: string;
  projectId?: string | null;
  historySessionId?: string;
}

export function getHistoryTarget(
  current: { tabs: ProjectTerminalTab[]; activeTabId: string },
  projectId: string, historySessionId: string, activeShellIdle: boolean,
) {
  const existing = current.tabs.find(tab => tab.projectId === projectId && tab.historySessionId === historySessionId);
  if (existing) return { action: "focus", tabId: existing.id } as const;
  const active = current.tabs.find(tab => tab.id === current.activeTabId);
  if (activeShellIdle && active?.projectId === projectId && !active.historySessionId) {
    return { action: "resume", tabId: active.id } as const;
  }
  return { action: "create" } as const;
}

export function isEmptyShellPrompt(line: string) {
  // Match the entire prompt so a partially typed command is never submitted.
  return /^(?:PS [^>]+>|[A-Z]:[^>]*>|[\w.-]+@[\w.-]+:[^#$]*[#$]|(?:bash|sh)(?:-[\d.]+)?[#$]|[$#%])\s*$/i.test(line);
}

export function getTabIdForProjectFocus(
  tabs: ProjectTerminalTab[],
  activeTabId: string,
  projectId: string | null | undefined,
) {
  if (!projectId) return null;

  const activeTab = tabs.find((tab) => tab.id === activeTabId);
  if (activeTab?.projectId === projectId) return activeTab.id;

  return tabs.find((tab) => tab.projectId === projectId)?.id ?? null;
}
