export interface ProjectTerminalTab {
  id: string;
  projectId?: string | null;
  historySessionId?: string;
}

export function openHistoryTab<T extends ProjectTerminalTab>(
  current: { tabs: T[]; activeTabId: string },
  requested: T & { projectId: string; historySessionId: string },
) {
  const existing = current.tabs.find(tab => tab.projectId === requested.projectId &&
    tab.historySessionId === requested.historySessionId);
  if (existing) return { ...current, activeTabId: existing.id };
  return { tabs: [...current.tabs, requested], activeTabId: requested.id };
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
