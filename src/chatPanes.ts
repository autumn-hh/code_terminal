export const panes = [0, 1] as const;
export type Pane = typeof panes[number];

export function paneKey(projectId: string, pane: Pane) {
  // Keep existing preferences and connections in the first pane.
  return pane === 0 ? projectId : projectId + ".pane2";
}

type Status = { provider?: string; threadId?: string; busy: boolean; pending: boolean };

export function projectChats(states: Record<string, Status>, projectId: string) {
  const status = (pane: Pane) => states[paneKey(projectId, pane)];
  return {
    busy: panes.some((pane) => status(pane)?.busy),
    pending: panes.some((pane) => status(pane)?.pending),
    find(threadId?: string, provider = "codex") {
      if (!threadId) return undefined;
      return panes.find((pane) => status(pane)?.threadId === threadId &&
        (status(pane)?.provider ?? "codex") === provider);
    },
  };
}
