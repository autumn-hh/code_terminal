export const panes = [0, 1, 2, 3, 4, 5] as const;
export type Pane = typeof panes[number];

export function paneKey(projectId: string, pane: Pane) {
  // Keep existing preferences and connections in the first pane.
  return pane === 0 ? projectId : projectId + ".pane" + (pane + 1);
}

export const layouts = { "1": "单窗口", "2": "双瓦片", "3": "三瓦片", "4": "四瓦片", "6": "六瓦片", auto: "自适应" };
export type Layout = keyof typeof layouts;
export type Tiles = { mode: Layout; open: Pane[]; focus: Pane; zoom?: Pane };

export function resizeTiles(tiles: Tiles, mode: Layout): Tiles {
  const count = mode === "auto" ? tiles.open.length : Number(mode);
  const open = [...tiles.open, ...panes.filter(p => !tiles.open.includes(p))].slice(0, count);
  if (!open.includes(tiles.focus)) open[count - 1] = tiles.focus;
  return { mode, open: open.sort(), focus: tiles.focus };
}

export function readTiles(raw: unknown, split: boolean, legacyFocus: Pane = 0): Tiles {
  const fallback: Tiles = { mode: split ? "2" : "1", open: split ? [0, 1] : [legacyFocus], focus: legacyFocus };
  if (!raw || typeof raw !== "object") return fallback;
  const { mode, open, focus } = raw as Tiles;
  if (!Object.prototype.hasOwnProperty.call(layouts, mode) || typeof mode !== "string" ||
      !Array.isArray(open) || !open.length || new Set(open).size !== open.length ||
      !open.every(p => panes.includes(p)) || !open.includes(focus)) return fallback;
  return resizeTiles({ mode, open, focus }, mode);
}

export function focusTile(tiles: Tiles, focus: Pane): Tiles {
  if (focus === tiles.focus) return tiles;
  const open = tiles.open.includes(focus) ? tiles.open : tiles.mode === "auto"
    ? [...tiles.open, focus].sort() : tiles.open.map(p => p === tiles.focus ? focus : p).sort();
  return { ...tiles, open, focus, zoom: tiles.zoom === undefined ? undefined : focus };
}

export function hideTile(tiles: Tiles, pane: Pane): Tiles {
  const open = tiles.open.filter(p => p !== pane);
  if (!open.length) return tiles;
  return { mode: "auto", open, focus: tiles.focus === pane ? open[0] : tiles.focus };
}

type Status = { provider?: string; threadId?: string; busy: boolean; pending: boolean; hasDraft?: boolean; occupied?: boolean };

// A slot is a screen position. A binding owns a stable project-local connection.
export type Binding = { projectId: string; pane: Pane };
export type Board = { tiles: Tiles; slots: Binding[] };
export const bindingKey = (b: Binding) => paneKey(b.projectId, b.pane);
export const protectedChat = (s?: Status) => !!(s?.busy || s?.pending || s?.hasDraft);

type ObservedTurn = { sessionId: string; turnId: string; state: string };
type Timing = { started?: number; ended?: number };

// Measure only turns seen running in this window. Loading history must not trigger a notification.
export function observeTurn(previous: (Timing & { task?: ObservedTurn }) | undefined,
  task: ObservedTurn | undefined, now: number): Timing {
  if (!task) return {};
  const same = previous?.task?.sessionId === task.sessionId && previous.task.turnId === task.turnId;
  const started = same ? previous.started : undefined;
  if (task.state === "inProgress") return { started: started ?? now };
  if (started === undefined) return {};
  return { started, ended: previous?.ended ?? now };
}

export function restoreBoard(raw: Partial<Board> | null, ids: string[], fallback: Tiles): Board {
  const tiles = readTiles(raw?.tiles ?? fallback, false);
  const used = new Set<string>();
  const slots = panes.map(i => {
    const b = raw?.slots?.[i];
    if (!b || !ids.includes(b.projectId) || !panes.includes(b.pane) || used.has(bindingKey(b))) return;
    used.add(bindingKey(b));
    return b;
  });
  const projectId = slots[tiles.focus]?.projectId ?? ids[0] ?? '';
  return { tiles, slots: slots.map((b, index) => {
    if (b) return b;
    const i = panes[index];
    const pane = [i, ...panes].find(p => !used.has(paneKey(projectId, p)))!;
    used.add(paneKey(projectId, pane));
    return { projectId, pane };
  }) };
}

export function bindSlot(board: Board, slot: Pane, binding: Binding): Board {
  const slots = [...board.slots];
  const existing = panes.find(i => bindingKey(slots[i]) === bindingKey(binding));
  if (existing !== undefined && board.tiles.open.includes(existing)) {
    return { slots, tiles: focusTile(board.tiles, existing) };
  }
  if (existing !== undefined) slots[existing] = slots[slot];
  slots[slot] = binding;
  return { slots, tiles: focusTile(board.tiles, slot) };
}

export function availablePane(board: Board, slot: Pane, projectId: string, preferred: Pane,
  states?: Record<string, Status>) {
  const available = [preferred, ...panes].filter(p => !board.tiles.open.some(i =>
    i !== slot && bindingKey(board.slots[i]) === paneKey(projectId, p)));
  if (!states) return available[0];
  const status = (p: Pane) => states[paneKey(projectId, p)];
  const safe = available.filter(p => !protectedChat(status(p)));
  return safe.find(p => !status(p)?.occupied && !status(p)?.threadId) ?? safe[0];
}

export function projectChats(states: Record<string, Status>, projectId: string) {
  const status = (pane: Pane) => states[paneKey(projectId, pane)];
  return {
    busy: panes.some((pane) => status(pane)?.busy),
    pending: panes.some((pane) => status(pane)?.pending),
    destination(tiles: Tiles) {
      if (tiles.mode !== "auto") return tiles.focus;
      const free = (p: Pane) => {
        const s = status(p);
        return !s?.occupied && !s?.threadId && !s?.busy && !s?.pending && !s?.hasDraft;
      };
      return [tiles.focus, ...tiles.open, ...panes].find(free) ?? tiles.focus;
    },
    find(threadId?: string, provider = "codex") {
      if (!threadId) return undefined;
      return panes.find((pane) => status(pane)?.threadId === threadId &&
        (status(pane)?.provider ?? "codex") === provider);
    },
  };
}
