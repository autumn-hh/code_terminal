/// <reference types="vite/client" />
import {
  Ban,
  ChevronLeft,
  Columns2,
  Folder,
  GripVertical,
  ExternalLink,
  FolderOpen,
  FolderPlus,
  Maximize2,
  MessageSquare,
  MessagesSquare,
  Minus,
  Minimize2,
  Palette,
  PanelLeftClose,
  PanelLeftOpen,
  PanelTop,
  Pin,
  ArrowDownWideNarrow,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  Square,
  SquareStack,
  SquareTerminal,
  Trash2,
  X,
} from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { availablePane, bindingKey, bindSlot, observeTurn, protectedChat, restoreBoard, type Board, focusTile, hideTile, layouts, paneKey, panes, projectChats, readTiles, resizeTiles, type Layout, type Pane, type Tiles } from "./chatPanes";
import type { ChatTarget } from "./CodexChat";
import { ChatPicker } from "./ChatPicker";
import { AppAbout } from "./AppAbout";
import { ChatTasks, type TimedChat } from "./ChatTasks";
import { CodexSessionCache, codexSessionProjectKey, deleteWithPeerRelease, orderedProjects, recentSessions } from "./codexSessionCache";
import { CopySessionLink, readSessionLink, SessionLinkPreview } from "./SessionLink";
import {
  canUseNativeOpenDialog,
  closeWindow,
  invoke,
  isTauriRuntime,
  isMacPlatform,
  minimizeWindow,
  openDialog,
  setWindowTitle,
  startWindowDrag,
  supportsServerSessionLease,
  toggleWindowMaximize,
} from "./tauriRuntime";
import {
  TerminalPane,
  type CodexSessionResumeRequest,
  type TerminalPaneControlAction,
  type TerminalPaneControlRequest,
  type TerminalPaneControlState,
} from "./TerminalPane";
import {
  clampTerminalFontSize,
  clampTerminalLineHeight,
  defaultTerminalAppearance,
  getTerminalChrome,
  getTerminalFontFamily,
  terminalFontOptions,
  terminalFontWeights,
  normalizeTerminalFontWeight,
  getTerminalPresetAppearance,
  normalizeTerminalAppearance,
  terminalThemePresetOrder,
  terminalThemePresets,
} from "./terminalThemes";
import type {
  BuiltInTerminalThemePreset,
  CodexSessionSummary,
  TerminalAppearanceSettings,
  TerminalColorKey,
  WorkbenchState,
  DirectoryListing,
  ServerTerminalSession,
} from "./types";
import type { CSSProperties } from "react";

const ChatRoom = lazy(() => import("./ChatRoom"));
const CodexChat = lazy(() => import("./CodexChat").then(module => ({ default: module.CodexChat })));
const emptyState: WorkbenchState = {
  projects: [],
  activeProjectId: null,
};
const emptyProjectTitle = "未选择项目";
const appWindowTitle = "Code Terminal";
const appWindowSubtitle = "AI Workbench";
const christmasEdition = import.meta.env.VITE_EDITION === "christmas";
const appearanceStorageKey = "opencode-workbench.terminal-appearance" + (christmasEdition ? ".christmas" : "");
const availablePresets = terminalThemePresetOrder.filter(preset => christmasEdition || preset !== "christmas");
const terminalWeightStorageKey = "opencode-workbench.terminal-font-weight";
const terminalFontStorageKey = "opencode-workbench.terminal-font-family";
const sidebarLayoutStorageKey = "opencode-workbench.sidebar-layout";
const mobileChromeStorageKey = "opencode-workbench.mobile-chrome-hidden";
const defaultSidebarWidth = 292;
const minSidebarWidth = 236;
const maxSidebarWidth = 420;
const colorFields: Array<{ key: TerminalColorKey; label: string }> = [
  { key: "background", label: "背景" },
  { key: "foreground", label: "文字" },
  { key: "cursor", label: "光标" },
];
const customThemeLabel = "自定义";
type ProjectDropPlacement = "before" | "after";
interface SidebarLayoutSettings {
  width: number;
  collapsed: boolean;
}

function clampSidebarWidth(value: number) {
  if (!Number.isFinite(value)) return defaultSidebarWidth;
  return Math.min(maxSidebarWidth, Math.max(minSidebarWidth, Math.round(value)));
}

function normalizeSidebarLayout(value?: Partial<SidebarLayoutSettings> | null): SidebarLayoutSettings {
  return {
    width: clampSidebarWidth(value?.width ?? defaultSidebarWidth),
    collapsed: Boolean(value?.collapsed),
  };
}

function readStoredTerminalAppearance(key = appearanceStorageKey): TerminalAppearanceSettings {
  const fallback = christmasEdition ? getTerminalPresetAppearance("christmas") : defaultTerminalAppearance;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;

    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return fallback;
    return normalizeTerminalAppearance(parsed as Partial<TerminalAppearanceSettings>);
  } catch {
    return fallback;
  }
}

function cacheTerminalAppearance(appearance: TerminalAppearanceSettings) {
  window.localStorage.setItem(appearanceStorageKey, JSON.stringify(appearance));
}

function readStoredSidebarLayout(): SidebarLayoutSettings {
  try {
    const raw = window.localStorage.getItem(sidebarLayoutStorageKey);
    if (!raw) return normalizeSidebarLayout();

    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return normalizeSidebarLayout();
    return normalizeSidebarLayout(parsed as Partial<SidebarLayoutSettings>);
  } catch {
    return normalizeSidebarLayout();
  }
}

function cacheSidebarLayout(layout: SidebarLayoutSettings) {
  window.localStorage.setItem(sidebarLayoutStorageKey, JSON.stringify(normalizeSidebarLayout(layout)));
}

function readStoredMobileChromeHidden() {
  try {
    return window.localStorage.getItem(mobileChromeStorageKey) === "true";
  } catch {
    return false;
  }
}

function cacheMobileChromeHidden(hidden: boolean) {
  try {
    window.localStorage.setItem(mobileChromeStorageKey, hidden ? "true" : "false");
  } catch {
    // Ignore storage failures; the in-session preference still applies.
  }
}

function getWindowProjectId() {
  try {
    return new URLSearchParams(window.location.search).get("projectId");
  } catch {
    return null;
  }
}

function elapsed(value: number) {
  if (!value) return "";

  const seconds = Math.max(0, Math.floor(Date.now() / 1000) - value);
  const minutes = Math.max(1, Math.floor(seconds / 60));
  if (minutes < 60) return `${minutes} 分钟`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时`;

  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天`;

  const months = Math.floor(days / 30);
  return `${months} 月`;
}

function formatRelativeTime(value: number) {
  if (!value) return "—";
  return Date.now() / 1000 - value < 60 ? "刚刚" : elapsed(value) + "前";
}

function getStableViewportHeight() {
  // Pinch zoom changes the visual viewport too; it must not resize the terminal.
  const viewport = window.visualViewport;
  const visualHeight = !viewport || Math.abs(viewport.scale - 1) < 0.05 ? viewport?.height : undefined;
  const heights = [window.innerHeight, visualHeight, document.documentElement.clientHeight]
    .filter((height): height is number => typeof height === "number" && Number.isFinite(height) && height > 0);

  if (heights.length === 0) return null;
  return Math.max(1, Math.floor(Math.min(...heights)));
}

function directoryErrorMessage(error: unknown, action: string) {
  const detail = String(error);
  if (/permission denied|access is denied|os error (13|5)\b|read-only file system/i.test(detail)) {
    return `${action}失败：当前目录没有所需权限。请点击“工作目录”返回项目存放位置后重试。`;
  }
  return `${action}失败：${detail.replace(/^Error:\s*/, "")}`;
}

function normalizeProjectSearch(value: string) {
  return value.toLowerCase().replace(/\\/g, "/");
}

const orderKey = "code-terminal.project-order.v1";
const activityPrefix = orderKey + ".used.";
function readOrder() {
  try {
    const saved = JSON.parse(localStorage.getItem(orderKey) ?? "null");
    return { manual: saved?.manual === true, pinned: (Array.isArray(saved?.pinned) ? saved.pinned : []) as string[] };
  } catch { return { manual: false, pinned: [] as string[] }; }
}

export function App() {
  const [sessionLink, setSessionLink] = useState(() => isTauriRuntime() ? null : readSessionLink());
  const [windowProjectId, setWindowProjectId] = useState<string | null>(() =>
    sessionLink && sessionLink !== "invalid" ? sessionLink.projectId : getWindowProjectId());
  const [state, setState] = useState<WorkbenchState>(emptyState);
  const [isStateLoaded, setIsStateLoaded] = useState(false);
  const [view, setView] = useState<"terminal" | "chat" | "room">("chat");
  const terminalMode = view === "terminal";
  const setTerminalMode = (terminal: boolean) => setView(terminal ? "terminal" : "chat");
  const [terminalMounted, setTerminalMounted] = useState(false);
  const [terminalProject, setTerminalProject] = useState<WorkbenchState["projects"][number] | null>(null);
  const [legacySplit] = useState(() => {
    try { return localStorage.getItem("code-terminal.chat.split") === "true"; }
    catch { return false; }
  });
  const [legacyFocus] = useState<Record<string, Pane>>(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem("code-terminal.chat.focus") || "{}");
      return Object.fromEntries(Object.keys(saved).filter((id) => saved[id] === 1).map((id) => [id, 1 as const]));
    } catch { return {}; }
  });
  const boardKey = useRef("code-terminal.chat.board.v2." + (windowProjectId || "default"));
  const [savedBoard, setBoard] = useState<Board>();
  const [recent, setRecent] = useState<string[]>([]);
  const [lastPane, setLastPane] = useState<Record<string, Pane>>({});
  function initialBoard(projects: WorkbenchState["projects"], id: string) {
    const ids = [id, ...projects.map(p => p.id).filter(other => other !== id)];
    let legacy, saved;
    try {
      saved = JSON.parse(localStorage.getItem(boardKey.current) || "null");
      legacy = JSON.parse(localStorage.getItem("code-terminal.chat.tiles.v1") || "{}")[id];
    } catch { /* Storage may be unavailable. */ }
    return restoreBoard(saved, ids, readTiles(legacy, legacySplit, legacyFocus[id]));
  }
  useEffect(() => {
    if (!savedBoard || sessionLink) return;
    try { localStorage.setItem(boardKey.current, JSON.stringify(savedBoard)); }
    catch { /* Keep layout changes for the current window. */ }
  }, [savedBoard, sessionLink]);
  const [chatTargets, setChatTargets] = useState<Record<string, ChatTarget>>({});
  const [chatToolbar, setChatToolbar] = useState<HTMLDivElement | null>(null);
  const [chatStates, setChatStates] = useState<Record<string, TimedChat>>({});
  const [error, setError] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [backgroundMenuOpen, setBackgroundMenuOpen] = useState(false);
  const [mobileProjectsOpen, setMobileProjectsOpen] = useState(false);
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [mobileChromeHidden, setMobileChromeHidden] = useState(readStoredMobileChromeHidden);
  const [directoryListing, setDirectoryListing] = useState<DirectoryListing | null>(null);
  const [directoryPathInput, setDirectoryPathInput] = useState("");
  const [newDirectoryName, setNewDirectoryName] = useState("");
  const [directoryPickerError, setDirectoryPickerError] = useState<string | null>(null);
  const [isDirectoryLoading, setIsDirectoryLoading] = useState(false);
  const [isDirectoryCreating, setIsDirectoryCreating] = useState(false);
  const [isDirectorySelecting, setIsDirectorySelecting] = useState(false);
  const [draggedProjectId, setDraggedProjectId] = useState<string | null>(null);
  const [projectDropTarget, setProjectDropTarget] = useState<{
    id: string;
    placement: ProjectDropPlacement;
  } | null>(null);
  const [openingProjectWindowId, setOpeningProjectWindowId] = useState<string | null>(null);
  const [openingProjectFolderId, setOpeningProjectFolderId] = useState<string | null>(null);
  const [removingProjectId, setRemovingProjectId] = useState<string | null>(null);
  const [codexSessionCache] = useState(() => new CodexSessionCache(() => window.localStorage));
  const [codexSessionsByProject, setCodexSessionsByProject] = useState<Record<string, CodexSessionSummary[]>>({});
  const [loadingCodexSessionProjectIds, setLoadingCodexSessionProjectIds] = useState<Set<string>>(new Set());
  const [codexSessionErrors, setCodexSessionErrors] = useState<Record<string, string | null>>({});
  const [selectedCodexSessionId, setSelectedCodexSessionId] = useState<string | null>(null);
  const historyDialog = useRef<HTMLDialogElement>(null);
  const [deletion, setDeletion] = useState<{ project: WorkbenchState["projects"][number]; session: CodexSessionSummary }>();
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [expandedSessionProjectId, setExpandedSessionProjectId] = useState<string | null>(null);
  const [terminalAppearance, setTerminalAppearance] = useState<TerminalAppearanceSettings>(
    readStoredTerminalAppearance,
  );
  const [sidebarLayout, setSidebarLayout] = useState<SidebarLayoutSettings>(readStoredSidebarLayout);
  const [isSidebarResizing, setIsSidebarResizing] = useState(false);
  const [customTerminalAppearance, setCustomTerminalAppearance] = useState<TerminalAppearanceSettings>(() =>
    normalizeTerminalAppearance({ ...readStoredTerminalAppearance(christmasEdition ? appearanceStorageKey + ".custom" : appearanceStorageKey), preset: "custom" }),
  );
  const [terminalFont, setTerminalFont] = useState(() => {
    try { return window.localStorage.getItem(terminalFontStorageKey) || ""; }
    catch { return ""; }
  });
  const [terminalWeight, setTerminalWeight] = useState(() => {
    try { return normalizeTerminalFontWeight(window.localStorage.getItem(terminalWeightStorageKey)); }
    catch { return 400; }
  });
  const [fontInput, setFontInput] = useState(terminalFont);
  const terminalFontFamily = getTerminalFontFamily(terminalFont);
  const sessionAppearance = useMemo(() => ({
    ...terminalAppearance,
    fontFamily: terminalFontFamily,
    fontWeight: terminalWeight,
  }), [terminalAppearance, terminalFontFamily, terminalWeight]);
  const [fontSizeInput, setFontSizeInput] = useState(() => String(terminalAppearance.fontSize));
  const [lineHeightInput, setLineHeightInput] = useState(() => terminalAppearance.lineHeight.toFixed(2));
  const [terminalControlRequest, setTerminalControlRequest] = useState<TerminalPaneControlRequest | null>(null);
  const [sessionResumeRequest, setSessionResumeRequest] = useState<CodexSessionResumeRequest | null>(null);
  const [terminalAttachRequest, setTerminalAttachRequest] = useState<{ id: number; session: ServerTerminalSession } | null>(null);
  const [webSessionLeaseSupported, setWebSessionLeaseSupported] = useState(false);
  const [backgroundSessions, setBackgroundSessions] = useState<ServerTerminalSession[]>([]);
  const [backgroundSessionsError, setBackgroundSessionsError] = useState<string | null>(null);
  const [backgroundSessionsLoading, setBackgroundSessionsLoading] = useState(false);
  const [backgroundSessionBusy, setBackgroundSessionBusy] = useState<string | null>(null);
  const [terminalControlState, setTerminalControlState] = useState<TerminalPaneControlState>({
    sessionId: null,
    backgroundSupported: false,
    backgroundBusy: false,
    keepAlive: false,
    displayMode: "tiles",
    canInterrupt: false,
    canRestart: true,
    canStop: false,
  });
  const projectListRef = useRef<HTMLElement | null>(null);
  const projectSearchRef = useRef<HTMLInputElement>(null);
  const [projectSearch, setProjectSearch] = useState("");
  const [order, setOrder] = useState(readOrder);
  const [activity, setActivity] = useState<Record<string, number>>({});
  function recordUse(id: string) {
    const now = Date.now() / 1000;
    setActivity(previous => ({ ...previous, [id]: now }));
    try { localStorage.setItem(activityPrefix + id, String(now)); } catch { /* In-memory activity */ }
  }
  useEffect(() => {
    try { localStorage.setItem(orderKey, JSON.stringify(order)); } catch { /* In-memory preferences */ }
  }, [order]);
  useEffect(() => {
    const update = (event: StorageEvent) => {
      if (!event.key?.startsWith(activityPrefix)) return;
      const id = event.key.slice(activityPrefix.length);
      const time = Number(event.newValue);
      if (Number.isFinite(time)) setActivity(previous => ({ ...previous, [id]: time }));
    };
    window.addEventListener("storage", update);
    return () => window.removeEventListener("storage", update);
  }, []);
  const sortedProjects = useMemo(() => orderedProjects(state.projects, activity, order.pinned, order.manual),
    [state.projects, activity, order]);
  const projectQuery = normalizeProjectSearch(projectSearch.trim());
  const visibleProjects = useMemo(() => projectQuery
    ? sortedProjects.filter(project => normalizeProjectSearch(project.name).includes(projectQuery)
      || normalizeProjectSearch(project.path).includes(projectQuery))
    : sortedProjects, [sortedProjects, projectQuery]);

  useEffect(() => {
    if (projectListRef.current) projectListRef.current.scrollTop = 0;
  }, [projectQuery]);
  const settingsMenuRef = useRef<HTMLDivElement | null>(null);
  const backgroundTriggerRef = useRef<HTMLButtonElement | null>(null);
  const backgroundPopoverRef = useRef<HTMLElement | null>(null);
  const terminalControlRequestIdRef = useRef(0);
  const sessionResumeRequestIdRef = useRef(0);
  const terminalAttachRequestIdRef = useRef(0);
  const sidebarLayoutRef = useRef(sidebarLayout);
  const sidebarResizeRef = useRef<{
    pointerId: number;
    startClientX: number;
    startWidth: number;
  } | null>(null);

  const activeProject = useMemo(
    () => state.projects.find((project) => project.id === state.activeProjectId) ?? null,
    [state.activeProjectId, state.projects],
  );
  const windowProject = useMemo(
    () => state.projects.find((project) => project.id === windowProjectId) ?? null,
    [state.projects, windowProjectId],
  );
  const fallbackProject = windowProject || activeProject || state.projects[0];
  const board = savedBoard ?? restoreBoard(null, [fallbackProject?.id ?? ""], readTiles(null, false));
  const { tiles, slots } = board;
  const activePane = tiles.focus;
  const currentProject = state.projects.find(p => p.id === slots[activePane].projectId) ?? fallbackProject;
  const showChat = !!currentProject && view === "chat";
  const terminalBinding = terminalMode ? currentProject : terminalProject;
  const currentId = currentProject?.id ?? "";
  function updateBoard(next: Board) {
    const binding = next.slots[next.tiles.focus];
    setBoard(next);
    setLastPane(prev => ({ ...prev, [currentId]: slots[activePane].pane, [binding.projectId]: binding.pane }));
    if (binding.projectId !== currentId) void setActive(binding.projectId).catch(e => setError(String(e)));
  }
  function setTiles(next: Tiles) {
    updateBoard({ slots, tiles: next });
  }
  function selectPane(projectId: string, pane: Pane) {
    const slot = panes.find(i => bindingKey(slots[i]) === paneKey(projectId, pane));
    if (slot === activePane) return;
    updateBoard(slot === undefined || (!tiles.open.includes(slot) && tiles.mode !== "auto")
      ? bindSlot(board, activePane, { projectId, pane })
      : { slots, tiles: focusTile(tiles, slot) });
  }
  function switchProject(projectId: string, slot = activePane) {
    const pane = availablePane(board, slot, projectId, lastPane[projectId] ?? 0);
    updateBoard(bindSlot(board, slot, { projectId, pane }));
    setMobileProjectsOpen(false);
  }
  const displayed = tiles.zoom === undefined ? tiles.open : [tiles.zoom];
  const splitChat = tiles.open.length > 1;
  const layoutPicker = <select className="chat-layout-select" aria-label="对话布局" value={tiles.mode}
    onChange={e => setTiles(resizeTiles(tiles, e.target.value as Layout))}>
    {Object.entries(layouts).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
  </select>;
  const activeKey = bindingKey(slots[activePane]);
  // Keep a bounded set of inactive views warm. Running turns and drafts are always retained.
  useEffect(() => {
    if (!savedBoard) return;
    const keys = savedBoard.tiles.open.map(i => bindingKey(savedBoard.slots[i]));
    setRecent(prev => [...new Set([...keys, ...prev])].slice(0, 8));
  }, [savedBoard]);
  const tileGrid = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (showChat) tileGrid.current?.querySelector(".chat-pane.is-selected:not([hidden])")
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [showChat, activeKey, tiles.mode, tiles.zoom, displayed.length]);
  const conversations = state.projects.flatMap(project => panes.map(pane => {
    const key = paneKey(project.id, pane);
    const slot = panes.find(i => bindingKey(slots[i]) === key);
    const status = chatStates[key];
    const chat = chatTargets[key];
    const history = status?.threadId && codexSessionsByProject[codexSessionProjectKey(project)]
      ?.find(row => row.id === status.threadId && (row.provider ?? "codex") === status.provider);
    const title = chat?.title || (history && history.title) || (status?.occupied ? status.provider : "新对话");
    return { key, project, pane, slot, status, chat, title };
  })).filter(c => c.slot !== undefined || protectedChat(c.status) || c.status?.occupied || c.status?.threadId)
    .sort((a, b) => (a.slot ?? 6) - (b.slot ?? 6));
  const target = chatTargets[activeKey];
  const chatStatus = chatStates[activeKey] ?? { busy: false, pending: false };
  const chatBlocked = "当前对话仍在运行，请先中断或等待回复完成。";
  const draftBlocked = "该窗口有未发送的草稿，请先处理草稿或另选窗口。";
  useEffect(() => {
    if (!chatStatus.hasDraft) setError(error => error === draftBlocked ? null : error);
  }, [chatStatus.hasDraft, activeKey]);
  useEffect(() => {
    if (!chatStatus.busy) setError((error) => error === chatBlocked ? null : error);
  }, [chatStatus.busy, currentProject?.id]);
  useEffect(() => {
    if (isStateLoaded && terminalMode) {
      setTerminalMounted(true);
      setTerminalProject(currentProject);
    }
  }, [isStateLoaded, terminalMode, currentProject]);
  const windowChromeTitle = appWindowTitle;
  const windowChromeSubtitle = appWindowSubtitle;
  const windowChromeTooltip = currentProject?.name
    ? `${currentProject.name} - ${appWindowTitle}`
    : appWindowTitle;
  const hasCustomWindowChrome = isTauriRuntime();
  const isMacNativeChrome = hasCustomWindowChrome && isMacPlatform();
  const isSidebarCollapsed = sidebarLayout.collapsed;
  const terminalChromeVars = useMemo(() => {
    const chrome = getTerminalChrome(terminalAppearance);
    const sidebarWidth = sidebarLayout.collapsed ? 0 : sidebarLayout.width;
    return {
      "--terminal-bg": chrome.background,
      "--terminal-fg": chrome.foreground,
      "--terminal-panel": chrome.panel,
      "--terminal-border": chrome.border,
      "--terminal-muted": chrome.muted,
      "--terminal-accent": chrome.accent,
      "--app-sidebar": chrome.sidebar,
      "--app-sidebar-strong": chrome.sidebarStrong,
      "--app-border": chrome.sidebarBorder,
      "--app-text": chrome.sidebarText,
      "--app-muted": chrome.sidebarMuted,
      "--app-soft": chrome.sidebarSoft,
      "--sidebar-width": `${sidebarWidth}px`,
      "--sidebar-background-width": `${sidebarWidth}px`,
      "--terminal-font-family": terminalFontFamily,
      "--terminal-font-weight": terminalWeight,
      "--terminal-font-size": `${terminalAppearance.fontSize}px`,
      "--terminal-line-height": String(terminalAppearance.lineHeight),
      "--terminal-dialog-line-height": `${Math.round(
        terminalAppearance.fontSize * terminalAppearance.lineHeight + 2,
      )}px`,
    } as CSSProperties;
  }, [sidebarLayout.collapsed, sidebarLayout.width, terminalAppearance, terminalFontFamily, terminalWeight]);

  function handleWindowDrag(event: React.PointerEvent<HTMLElement>) {
    if (event.button !== 0 || event.detail > 1) return;

    void startWindowDrag().catch(() => undefined);
  }

  function handleWindowChromeDoubleClick(event: React.MouseEvent<HTMLElement>) {
    if (event.button !== 0) return;

    void toggleWindowMaximize().catch(() => undefined);
  }

  async function loadState() {
    const [loaded, initialProjectId] = await Promise.all([
      invoke<WorkbenchState>("load_state"),
      windowProjectId
        ? Promise.resolve(windowProjectId)
        : invoke<string | null>("initial_project_id").catch(() => null),
    ]);

    if (initialProjectId && initialProjectId !== windowProjectId) {
      boardKey.current = "code-terminal.chat.board.v2." + initialProjectId;
      setWindowProjectId(initialProjectId);
    }

    const savedActivity: Record<string, number> = {};
    for (const project of loaded.projects) {
      const cached = codexSessionCache.get(project)?.[0]?.updatedAt ?? 0;
      let used = 0;
      try { used = Number(localStorage.getItem(activityPrefix + project.id)); } catch { /* Optional */ }
      savedActivity[project.id] = Math.max(cached, Number.isFinite(used) ? used : 0);
    }
    setActivity(previous => ({ ...savedActivity, ...previous }));
    const nextState = applyWindowProject(loaded, initialProjectId || loaded.activeProjectId || loaded.projects[0]?.id);
    if (nextState.projects.length) {
      const id = nextState.activeProjectId || nextState.projects[0].id;
      setBoard(prev => {
        if (prev) return prev;
        const restored = initialBoard(nextState.projects, id);
        return initialProjectId && restored.slots[restored.tiles.focus].projectId !== id
          ? bindSlot(restored, restored.tiles.focus, { projectId: id, pane: 0 }) : restored;
      });
    }
    setState(nextState);
    // The seasonal executable shares projects, but keeps its palette local.
    if (christmasEdition) return nextState;
    if (loaded.terminalAppearance) {
      setTerminalAppearance(normalizeTerminalAppearance(loaded.terminalAppearance));
    }
    if (loaded.customTerminalAppearance) {
      setCustomTerminalAppearance(
        normalizeTerminalAppearance({ ...loaded.customTerminalAppearance, preset: "custom" }),
      );
    } else if (loaded.terminalAppearance?.preset === "custom") {
      setCustomTerminalAppearance(normalizeTerminalAppearance(loaded.terminalAppearance));
    }
    return nextState;
  }

  function applyWindowProject(
    loaded: WorkbenchState,
    projectId = windowProjectId,
  ): WorkbenchState {
    if (!projectId || !loaded.projects.some((project) => project.id === projectId)) {
      return loaded;
    }

    return {
      ...loaded,
      activeProjectId: projectId,
    };
  }

  useEffect(() => {
    if (!isStateLoaded || isTauriRuntime()) return;
    let cancelled = false;
    setBackgroundSessionsError(null);
    setBackgroundSessionsLoading(settingsOpen || backgroundMenuOpen);
    void supportsServerSessionLease().then(async supported => {
      if (cancelled) return;
      setWebSessionLeaseSupported(supported);
      if (!supported || (!settingsOpen && !backgroundMenuOpen)) return;
      const sessions = await invoke<ServerTerminalSession[]>("terminal_sessions");
      if (!cancelled) setBackgroundSessions(sessions.filter(session => session.keepAlive));
    }).catch(error => { if (!cancelled) setBackgroundSessionsError(String(error)); })
      .finally(() => { if (!cancelled) setBackgroundSessionsLoading(false); });
    return () => { cancelled = true; };
  }, [isStateLoaded, settingsOpen, backgroundMenuOpen, terminalControlState.keepAlive, terminalControlState.sessionId]);

  useEffect(() => {
    if (settingsOpen) setBackgroundMenuOpen(false);
  }, [settingsOpen]);

  useEffect(() => {
    if (!backgroundMenuOpen || settingsOpen) return;
    // Focus a non-input control so opening the panel never opens a phone keyboard.
    backgroundPopoverRef.current?.querySelector<HTMLButtonElement>(".background-popover-close")?.focus({ preventScroll: true });
    const close = () => {
      setBackgroundMenuOpen(false);
      backgroundTriggerRef.current?.focus({ preventScroll: true });
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); close(); }
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!backgroundPopoverRef.current?.contains(target) && !backgroundTriggerRef.current?.contains(target)) {
        setBackgroundMenuOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown);
    };
  }, [backgroundMenuOpen, settingsOpen]);

  useEffect(() => {
    let resizeFrame: number | null = null;
    const root = document.documentElement;
    const visualViewport = window.visualViewport;
    const touchViewport = window.matchMedia("(pointer: coarse), (max-width: 480px)");
    let viewportWidth = window.innerWidth;
    let expandedHeight = Math.max(window.innerHeight, root.clientHeight);

    const applyViewportHeight = () => {
      const height = getStableViewportHeight();
      if (height) {
        root.style.setProperty("--app-viewport-height", `${height}px`);
        // Track each orientation separately, including browsers that resize the
        // layout viewport. Browser chrome changes are smaller than this threshold.
        if (viewportWidth !== window.innerWidth) {
          viewportWidth = window.innerWidth;
          expandedHeight = Math.max(window.innerHeight, root.clientHeight);
        }
        const unzoomed = !visualViewport || Math.abs(visualViewport.scale - 1) < 0.05;
        if (unzoomed) expandedHeight = Math.max(expandedHeight, window.innerHeight, height);
        const active = document.activeElement;
        const terminalFocused = !!active?.closest(".terminal-pane, .codex-chat")
          || (active === document.body && root.classList.contains("touch-keyboard-open"));
        root.classList.toggle("touch-keyboard-open", touchViewport.matches && unzoomed
          && terminalFocused && expandedHeight - height > Math.max(120, expandedHeight * 0.2));
      }
    };

    const scheduleViewportHeight = () => {
      if (resizeFrame !== null) {
        window.cancelAnimationFrame(resizeFrame);
      }

      resizeFrame = window.requestAnimationFrame(() => {
        resizeFrame = null;
        applyViewportHeight();
      });
    };

    applyViewportHeight();
    window.addEventListener("resize", scheduleViewportHeight);
    window.addEventListener("orientationchange", scheduleViewportHeight);
    document.addEventListener("fullscreenchange", scheduleViewportHeight);
    document.addEventListener("focusin", scheduleViewportHeight);
    touchViewport.addEventListener("change", scheduleViewportHeight);
    visualViewport?.addEventListener("resize", scheduleViewportHeight);
    visualViewport?.addEventListener("scroll", scheduleViewportHeight);

    return () => {
      if (resizeFrame !== null) {
        window.cancelAnimationFrame(resizeFrame);
      }
      window.removeEventListener("resize", scheduleViewportHeight);
      window.removeEventListener("orientationchange", scheduleViewportHeight);
      document.removeEventListener("fullscreenchange", scheduleViewportHeight);
      document.removeEventListener("focusin", scheduleViewportHeight);
      touchViewport.removeEventListener("change", scheduleViewportHeight);
      visualViewport?.removeEventListener("resize", scheduleViewportHeight);
      visualViewport?.removeEventListener("scroll", scheduleViewportHeight);
      root.style.removeProperty("--app-viewport-height");
      root.classList.remove("touch-keyboard-open");
    };
  }, []);

  useEffect(() => {
    loadState()
      .catch((err) => setError(String(err)))
      .finally(() => setIsStateLoaded(true));
  }, []);

  useEffect(() => {
    if (!mobileProjectsOpen) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMobileProjectsOpen(false);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [mobileProjectsOpen]);

  useEffect(() => {
    if (!settingsOpen) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSettingsOpen(false);
      }
    };
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement;
      if (!settingsMenuRef.current?.contains(target) && !target.closest(".settings-popover, .terminal-mobile-action")) {
        setSettingsOpen(false);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("pointerdown", handlePointerDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [settingsOpen]);

  useEffect(() => {
    if (!projectPickerOpen) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setProjectPickerOpen(false);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [projectPickerOpen]);

  useEffect(() => {
    cacheTerminalAppearance(terminalAppearance);
  }, [terminalAppearance]);

  useEffect(() => {
    cacheMobileChromeHidden(mobileChromeHidden);
  }, [mobileChromeHidden]);

  useEffect(() => {
    sidebarLayoutRef.current = sidebarLayout;
  }, [sidebarLayout]);

  useEffect(() => {
    setFontSizeInput(String(terminalAppearance.fontSize));
  }, [terminalAppearance.fontSize]);

  useEffect(() => {
    setLineHeightInput(terminalAppearance.lineHeight.toFixed(2));
  }, [terminalAppearance.lineHeight]);

  useEffect(() => {
    const title = currentProject?.name ? `${currentProject.name} - ${appWindowTitle}` : appWindowTitle;
    setWindowTitle(title).catch(() => undefined);
  }, [currentProject?.name]);

  useEffect(() => {
    if (sessionLink || !currentProject?.id) return;

    setExpandedSessionProjectId(currentProject.id);
  }, [currentProject?.id, currentProject?.path, sessionLink]);

  useEffect(() => {
    if (sessionLink || !currentProject || expandedSessionProjectId !== currentProject.id ||
      (isSidebarCollapsed && !mobileProjectsOpen)) return;

    const refresh = () => {
      if (document.visibilityState === "visible") void loadCodexSessions(currentProject);
    };
    refresh();
    const timer = window.setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [currentProject?.id, currentProject?.path, expandedSessionProjectId, isSidebarCollapsed, mobileProjectsOpen, sessionLink]);

  useEffect(() => {
    if (!draggedProjectId) return;

    const handlePointerMove = (event: PointerEvent) => {
      event.preventDefault();
      setProjectDropTarget(getProjectDropTarget(event.clientY));
    };
    const handlePointerUp = (event: PointerEvent) => {
      event.preventDefault();
      const target = getProjectDropTarget(event.clientY);
      if (target) {
        void finishProjectDrag(draggedProjectId, target.id, target.placement);
      } else {
        setDraggedProjectId(null);
        setProjectDropTarget(null);
      }
    };
    const handlePointerCancel = () => {
      setDraggedProjectId(null);
      setProjectDropTarget(null);
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerCancel);
    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerCancel);
    };
  }, [draggedProjectId, sortedProjects]);

  async function chooseProject() {
    setError(null);
    if (!canUseNativeOpenDialog()) {
      openProjectPicker();
      return;
    }

    const selected = await openDialog({ directory: true, multiple: false });
    if (!selected || Array.isArray(selected)) return;

    await addProjectPath(selected);
  }

  async function addProjectPath(path: string) {
    const updated = await invoke<WorkbenchState>("upsert_project", { path });
    if (windowProjectId && updated.activeProjectId) {
      setWindowProjectId(updated.activeProjectId);
    }
    setState(windowProjectId ? applyWindowProject(updated, updated.activeProjectId) : updated);
    if (updated.activeProjectId) {
      if (currentProject) switchProject(updated.activeProjectId);
      else setBoard(initialBoard(updated.projects, updated.activeProjectId));
    }
    if (!currentProject) setTerminalMode(false);
    setMobileProjectsOpen(false);
    setProjectPickerOpen(false);
  }

  function openProjectPicker() {
    setProjectPickerOpen(true);
    setDirectoryPickerError(null);
    setNewDirectoryName("");

    const initialPath = currentProject?.path || "";
    void loadDirectory(initialPath || undefined);
  }

  async function loadDirectory(path?: string) {
    setIsDirectoryLoading(true);
    setDirectoryPickerError(null);
    setDirectoryListing(null);
    setDirectoryPathInput(path || "");
    try {
      const listing = await invoke<DirectoryListing>("list_directory", { path });
      setDirectoryListing(listing);
      setDirectoryPathInput(listing.path);
    } catch (err) {
      setDirectoryPickerError(directoryErrorMessage(err, "打开目录"));
    } finally {
      setIsDirectoryLoading(false);
    }
  }

  async function submitDirectoryPath(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await loadDirectory(directoryPathInput);
  }

  async function createDirectory(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!directoryListing || isDirectoryLoading || isDirectoryCreating || isDirectorySelecting) return;

    setIsDirectoryCreating(true);
    setDirectoryPickerError(null);
    try {
      const listing = await invoke<DirectoryListing>("create_directory", {
        parentPath: directoryListing.path,
        name: newDirectoryName,
      });
      const created = listing.entries.find((entry) => entry.name === newDirectoryName.trim());
      setNewDirectoryName("");
      await loadDirectory(created?.path || listing.path);
    } catch (err) {
      setDirectoryPickerError(directoryErrorMessage(err, "新建文件夹"));
    } finally {
      setIsDirectoryCreating(false);
    }
  }

  async function selectCurrentDirectory() {
    if (!directoryListing || isDirectoryLoading || isDirectoryCreating || isDirectorySelecting) return;

    setIsDirectorySelecting(true);
    setDirectoryPickerError(null);
    try {
      await addProjectPath(directoryListing.path);
    } catch (err) {
      setDirectoryPickerError(directoryErrorMessage(err, "选择项目"));
    } finally {
      setIsDirectorySelecting(false);
    }
  }

  async function setActive(projectId: string) {
    recordUse(projectId);
    setError(null);
    if (windowProjectId) {
      setWindowProjectId(projectId);
      setState((current) => ({
        ...current,
        activeProjectId: projectId,
      }));
      setMobileProjectsOpen(false);
      return;
    }

    const updated = await invoke<WorkbenchState>("set_active_project", { projectId });
    setState(updated);
    setMobileProjectsOpen(false);
  }

  async function loadCodexSessions(project: { id: string; path: string }) {
    const key = codexSessionProjectKey(project);

    setLoadingCodexSessionProjectIds((current) => new Set(current).add(key));
    setCodexSessionErrors((current) => ({ ...current, [key]: null }));
    try {
      const [codex, claude, gemini] = await Promise.allSettled([
        codexSessionCache.load(project, () => invoke<CodexSessionSummary[]>("list_codex_sessions", { projectId: project.id }), "complete"),
        invoke<CodexSessionSummary[]>("codex_chat", { projectId: project.id, request: { action: "claudeHistory", provider: "claude" } }),
        invoke<CodexSessionSummary[]>("codex_chat", { projectId: project.id, request: { action: "geminiHistory", provider: "gemini" } }),
      ]);
      const failure = [codex, claude, gemini].find((result) => result.status === "rejected");
      if (failure) {
        const reason = failure.reason;
        setCodexSessionErrors((current) => ({ ...current, [key]: String(reason) }));
      }
      setCodexSessionsByProject(current => {
        const previous = current[key] ?? [];
        const sessions = recentSessions([
          ...(codex.status === "fulfilled" ? codex.value : codexSessionCache.get(project) ?? []),
          ...(claude.status === "fulfilled" ? claude.value : previous.filter(row => row.provider === "claude")),
          ...(gemini.status === "fulfilled" ? gemini.value : previous.filter(row => row.provider === "gemini")),
        ]);
        return { ...current, [key]: codexSessionCache.visible(project, sessions) };
      });
    } catch (err) {
      setCodexSessionErrors((current) => ({ ...current, [key]: String(err) }));
    } finally {
      setLoadingCodexSessionProjectIds((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  }

  useEffect(() => {
    if (!isTauriRuntime() || typeof BroadcastChannel === "undefined") return;
    const updates = new BroadcastChannel("code-terminal.deleted.v1");
    updates.onmessage = ({ data }) => {
      const project = state.projects.find(p => codexSessionProjectKey(p) === data?.key);
      if (!project || typeof data?.id !== "string") return;
      const key = codexSessionProjectKey(project);
      codexSessionCache.remove(project, { id: data.id, title: "", cwd: project.path, updatedAt: 0 });
      setCodexSessionsByProject(prev => ({ ...prev, [key]: codexSessionCache.visible(project,
        prev[key] ?? codexSessionCache.get(project) ?? []) }));
      setSelectedCodexSessionId(prev => prev === data.id ? null : prev);
    };
    return () => updates.close();
  }, [state.projects, codexSessionCache]);

  async function deleteSession() {
    if (!deletion || deleting) return;
    const { project, session } = deletion;
    const provider = session.provider ?? "codex";
    const pane = projectChats(chatStates, project.id).find(session.id, provider);
    if (pane !== undefined && protectedChat(chatStates[paneKey(project.id, pane)])) {
      setDeleteError("请先结束当前任务、处理待确认项或保存输入框草稿，再删除此会话。");
      return;
    }
    setDeleting(true);
    setDeleteError("");
    try {
      const remove = () => invoke<void>("codex_chat", { projectId: project.id, request: {
        action: "deleteHistory", provider, threadId: session.id, confirmed: true,
      } });
      if (provider === "codex" && isTauriRuntime()) await deleteWithPeerRelease(project, session.id, remove);
      else await remove();
      const key = codexSessionProjectKey(project);
      codexSessionCache.remove(project, session);
      setCodexSessionsByProject(prev => ({ ...prev, [key]: codexSessionCache.visible(project,
        prev[key] ?? codexSessionCache.get(project) ?? []) }));
      for (const slot of panes) {
        const binding = paneKey(project.id, slot);
        const storageKey = "code-terminal.chat." + binding + (provider === "codex" ? "" : "." + provider);
        try {
          if (JSON.parse(sessionStorage.getItem(storageKey) || "null")?.threadId === session.id) sessionStorage.removeItem(storageKey);
          localStorage.removeItem(storageKey + ".sandbox." + session.id);
        } catch { /* Session storage may be disabled. */ }
        if (slot !== pane) continue;
        setChatTargets(prev => ({ ...prev, [binding]: { projectId: project.id, provider, serial: (prev[binding]?.serial ?? 0) + 1 } }));
        setChatStates(prev => ({ ...prev, [binding]: { provider, busy: false, pending: false } }));
      }
      if (provider === "codex") {
        if (isTauriRuntime() && typeof BroadcastChannel !== "undefined") {
          const updates = new BroadcastChannel("code-terminal.deleted.v1");
          updates.postMessage({ key, id: session.id });
          updates.close();
        }
        setSelectedCodexSessionId(prev => prev === session.id ? null : prev);
        setSessionResumeRequest(prev => prev?.sessionId === session.id ? null : prev);
        try { localStorage.removeItem("code-terminal.chat." + project.id + ".codex.usage." + session.id); } catch { /* Optional cache */ }
      }
      historyDialog.current?.close();
      setDeletion(undefined);
    } catch (err) {
      setDeleteError("删除失败，" + String(err));
    } finally { setDeleting(false); }
  }

  async function selectProject(projectId: string) {
    if (currentProject?.id === projectId) {
      if (expandedSessionProjectId !== projectId) recordUse(projectId);
      setExpandedSessionProjectId((current) => (current === projectId ? null : projectId));
      return;
    }

    setExpandedSessionProjectId(projectId);
    switchProject(projectId);
  }

  function openChat(projectId: string, threadId?: string, title?: string, provider?: ChatTarget["provider"]) {
    const chats = projectChats(chatStates, projectId);
    const existing = chats.find(threadId, provider);
    const slot = tiles.mode === "auto" && existing === undefined
      ? [...tiles.open, ...panes].find(i => {
          const s = chatStates[bindingKey(slots[i])];
          return !tiles.open.includes(i) || (slots[i].projectId === projectId && !protectedChat(s) && !s?.occupied && !s?.threadId);
        }) ?? activePane : activePane;
    const pane = existing ?? availablePane(board, slot, projectId, slots[slot].pane, chatStates);
    if (pane === undefined) {
      setError(chatStatus.hasDraft ? draftBlocked : chatBlocked);
      return;
    }
    const key = paneKey(projectId, pane);
    setError(null);
    setTerminalMode(false);
    setMobileProjectsOpen(false);
    setSettingsOpen(false);
    setBackgroundMenuOpen(false);
    if (existing !== undefined) {
      selectPane(projectId, existing);
      return;
    }
    updateBoard(bindSlot(board, slot, { projectId, pane }));
    setChatTargets((prev) => ({
      ...prev,
      [key]: { projectId, threadId, title, provider, serial: (prev[key]?.serial ?? 0) + 1 },
    }));
    setChatStates((prev) => ({ ...prev, [key]: { busy: false, pending: false, threadId, provider } }));
  }

  async function resumeCodexSession(projectId: string, sessionId: string, title: string, inTerminal = false) {
    const existing = projectChats(chatStates, projectId).find(sessionId);
    if (inTerminal && existing !== undefined && chatStates[paneKey(projectId, existing)].busy) {
      selectPane(projectId, existing);
      setError("该对话正在运行，请在对话中继续。");
      setTerminalMode(false);
      setMobileProjectsOpen(false);
      return;
    }
    if (!inTerminal) {
      openChat(projectId, sessionId, title);
      return;
    }
    setTerminalMode(true);
    setError(null);
    setSelectedCodexSessionId(sessionId);
    if (currentProject?.id !== projectId) {
      switchProject(projectId);
    }

    sessionResumeRequestIdRef.current += 1;
    setSessionResumeRequest({
      id: sessionResumeRequestIdRef.current,
      projectId,
      sessionId,
      title,
    });
    setMobileProjectsOpen(false);
  }

  async function refreshProjectData() {
    const updated = await loadState();
    const projectId = currentProject?.id || updated.activeProjectId || updated.projects[0]?.id;
    const project = updated.projects.find((item) => item.id === projectId) ??
      updated.projects.find((item) => item.id === updated.activeProjectId) ?? updated.projects[0];
    if (project) {
      await loadCodexSessions(project);
    }
  }

  function moveProject(
    projects: WorkbenchState["projects"],
    projectId: string,
    targetProjectId: string,
    placement: ProjectDropPlacement,
  ) {
    const fromIndex = projects.findIndex((project) => project.id === projectId);
    const toIndex = projects.findIndex((project) => project.id === targetProjectId);
    if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return projects;

    const orderedProjects = [...projects];
    const [project] = orderedProjects.splice(fromIndex, 1);
    const nextTargetIndex = orderedProjects.findIndex((item) => item.id === targetProjectId);
    const insertIndex = placement === "after" ? nextTargetIndex + 1 : nextTargetIndex;
    orderedProjects.splice(insertIndex, 0, project);
    return orderedProjects;
  }

  async function persistProjectOrder(projects: WorkbenchState["projects"]) {
    const updated = await invoke<WorkbenchState>("reorder_projects", {
      projectIds: projects.map((project) => project.id),
    });
    setState(applyWindowProject(updated));
  }

  function getProjectDropTarget(clientY: number) {
    const projectList = projectListRef.current;
    if (!projectList) return null;

    const projectElements = Array.from(
      projectList.querySelectorAll<HTMLElement>(".project-item[data-project-id]"),
    ).filter((element) => element.dataset.projectId && element.dataset.projectId !== draggedProjectId);
    if (projectElements.length === 0) return null;

    for (const element of projectElements) {
      const rect = element.getBoundingClientRect();
      if (clientY >= rect.top && clientY <= rect.bottom) {
        return {
          id: element.dataset.projectId as string,
          placement: clientY > rect.top + rect.height / 2 ? "after" : "before",
        } satisfies { id: string; placement: ProjectDropPlacement };
      }
    }

    const firstElement = projectElements[0];
    const lastElement = projectElements[projectElements.length - 1];
    if (clientY < firstElement.getBoundingClientRect().top) {
      return { id: firstElement.dataset.projectId as string, placement: "before" as const };
    }

    return { id: lastElement.dataset.projectId as string, placement: "after" as const };
  }

  async function finishProjectDrag(
    sourceProjectId: string,
    targetProjectId: string,
    placement: ProjectDropPlacement,
  ) {
    setDraggedProjectId(null);
    setProjectDropTarget(null);

    if (sourceProjectId === targetProjectId) return;

    if (order.pinned.includes(sourceProjectId) !== order.pinned.includes(targetProjectId)) return;
    const orderedProjects = moveProject(sortedProjects, sourceProjectId, targetProjectId, placement);
    if (orderedProjects === sortedProjects) return;
    const manual = orderedProjects.map(row => state.projects.find(p => p.id === row.id)!);

    setState((current) => ({
      ...current,
      projects: manual,
    }));
    try {
      await persistProjectOrder(manual);
      setOrder(current => ({ ...current, manual: true }));
    } catch (err) {
      setError(String(err));
      void loadState().catch((loadError) => setError(String(loadError)));
    }
  }

  function startProjectDrag(projectId: string, event: React.PointerEvent<HTMLButtonElement>) {
    if (event.button !== 0) return;

    event.preventDefault();
    event.stopPropagation();
    setDraggedProjectId(projectId);
    setProjectDropTarget(null);
  }

  function updateSidebarLayout(nextLayout: SidebarLayoutSettings, shouldCache = true) {
    const normalized = normalizeSidebarLayout(nextLayout);
    sidebarLayoutRef.current = normalized;
    setSidebarLayout(normalized);
    if (shouldCache) {
      cacheSidebarLayout(normalized);
    }
  }

  function setSidebarCollapsed(collapsed: boolean) {
    updateSidebarLayout({
      ...sidebarLayoutRef.current,
      collapsed,
    });
  }

  function closeProjectPanel() {
    if (mobileProjectsOpen) {
      setMobileProjectsOpen(false);
      return;
    }

    setSidebarCollapsed(true);
  }

  function requestTerminalControl(action: TerminalPaneControlAction, closeSettings = false) {
    terminalControlRequestIdRef.current += 1;
    setTerminalControlRequest({
      id: terminalControlRequestIdRef.current,
      action,
    });
    if (closeSettings) {
      setSettingsOpen(false);
    }
  }

  function startSidebarResize(event: React.PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;

    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);

    const currentLayout = {
      ...sidebarLayoutRef.current,
      collapsed: false,
    };
    updateSidebarLayout(currentLayout, false);
    sidebarResizeRef.current = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startWidth: currentLayout.width,
    };
    setIsSidebarResizing(true);
  }

  function updateSidebarResize(event: React.PointerEvent<HTMLDivElement>) {
    const resize = sidebarResizeRef.current;
    if (!resize || resize.pointerId !== event.pointerId) return;

    event.preventDefault();
    const nextWidth = clampSidebarWidth(resize.startWidth + event.clientX - resize.startClientX);
    updateSidebarLayout(
      {
        width: nextWidth,
        collapsed: false,
      },
      false,
    );
  }

  function finishSidebarResize(event: React.PointerEvent<HTMLDivElement>) {
    const resize = sidebarResizeRef.current;
    if (!resize || resize.pointerId !== event.pointerId) return;

    event.preventDefault();
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }

    sidebarResizeRef.current = null;
    setIsSidebarResizing(false);
    cacheSidebarLayout(sidebarLayoutRef.current);
  }

  function resetSidebarWidth() {
    updateSidebarLayout({
      width: defaultSidebarWidth,
      collapsed: false,
    });
  }

  async function removeProject(projectId: string) {
    const project = state.projects.find((item) => item.id === projectId);
    if (!project || removingProjectId) return;

    if (projectChats(chatStates, projectId).busy || projectChats(chatStates, projectId).pending) {
      setError("当前对话正在运行，请先中断或等待回复完成。");
      return;
    }
    const shouldRemove = window.confirm(
      `从项目列表移除“${project.name}”？\n\n项目文件夹会保留在磁盘上，但该项目正在运行的终端和 Codex 对话将停止。`,
    );
    if (!shouldRemove) return;

    setError(null);
    setRemovingProjectId(projectId);
    try {
      const updated = await invoke<WorkbenchState>("remove_project", { projectId });
      setBoard(updated.projects.length ? restoreBoard(board, updated.projects.map(p => p.id), tiles) : undefined);
      if (windowProjectId === projectId) {
        setWindowProjectId(updated.activeProjectId || null);
        setState(applyWindowProject(updated, updated.activeProjectId));
        return;
      }
      setState(applyWindowProject(updated));
    } catch (err) {
      setError(String(err));
    } finally {
      setRemovingProjectId(null);
    }
  }

  async function openProjectWindow(projectId: string) {
    setError(null);
    if (openingProjectWindowId) return;

    setOpeningProjectWindowId(projectId);
    try {
      await invoke("open_project_window", { projectId });
      recordUse(projectId);
    } catch (err) {
      setError(String(err));
    } finally {
      setOpeningProjectWindowId(null);
    }
  }

  async function openProjectFolder(projectId: string) {
    setError(null);
    if (openingProjectFolderId) return;

    setOpeningProjectFolderId(projectId);
    try {
      await invoke("open_project_folder", { projectId });
    } catch (err) {
      setError(String(err));
    } finally {
      setOpeningProjectFolderId(null);
    }
  }

  function applyThemePreset(preset: BuiltInTerminalThemePreset) {
    updateTerminalAppearance((current) => getTerminalPresetAppearance(preset, current.fontSize, current.lineHeight));
  }

  function applyCustomTheme() {
    updateTerminalAppearance((current) =>
      normalizeTerminalAppearance({
        ...customTerminalAppearance,
        preset: "custom",
        fontSize: current.fontSize,
        lineHeight: current.lineHeight,
      }),
    );
  }

  function commitTerminalFont(value: string) {
    const font = value.trim();
    if (font && getTerminalFontFamily(font) === getTerminalFontFamily("")) {
      setFontInput(terminalFont);
      return;
    }
    setFontInput(font);
    setTerminalFont(font);
    try {
      if (font) window.localStorage.setItem(terminalFontStorageKey, font);
      else window.localStorage.removeItem(terminalFontStorageKey);
    } catch { /* Keep the font for the current window. */ }
  }

  function changeFontSize(delta: number) {
    updateTerminalAppearance((current) => ({
      ...current,
      fontSize: clampTerminalFontSize(current.fontSize + delta),
    }));
  }

  function commitFontSizeInput(value = fontSizeInput) {
    const parsed = Number(value);
    const nextFontSize = Number.isFinite(parsed)
      ? clampTerminalFontSize(parsed)
      : terminalAppearance.fontSize;

    updateTerminalAppearance((current) => ({
      ...current,
      fontSize: nextFontSize,
    }));
    setFontSizeInput(String(nextFontSize));
  }

  function changeLineHeight(delta: number) {
    updateTerminalAppearance((current) => ({
      ...current,
      lineHeight: clampTerminalLineHeight(current.lineHeight + delta),
    }));
  }

  function commitLineHeightInput(value = lineHeightInput) {
    const parsed = Number(value);
    const nextLineHeight = Number.isFinite(parsed)
      ? clampTerminalLineHeight(parsed)
      : terminalAppearance.lineHeight;

    updateTerminalAppearance((current) => ({
      ...current,
      lineHeight: nextLineHeight,
    }));
    setLineHeightInput(nextLineHeight.toFixed(2));
  }

  function updateTerminalColor(key: TerminalColorKey, value: string) {
    updateTerminalAppearance((current) =>
      normalizeTerminalAppearance({
        ...current,
        preset: "custom",
        [key]: value,
      }),
    );
  }

  function updateTerminalAppearance(
    updater: (current: TerminalAppearanceSettings) => TerminalAppearanceSettings,
  ) {
    setTerminalAppearance((current) => {
      const nextAppearance = normalizeTerminalAppearance(updater(current));
      if (nextAppearance.preset === "custom") {
        setCustomTerminalAppearance(nextAppearance);
      }
      cacheTerminalAppearance(nextAppearance);
      if (christmasEdition) {
        if (nextAppearance.preset === "custom") {
          window.localStorage.setItem(appearanceStorageKey + ".custom", JSON.stringify(nextAppearance));
        }
        return nextAppearance;
      }
      void invoke<WorkbenchState>("set_terminal_appearance", { appearance: nextAppearance }).catch((err) =>
        setError(String(err)),
      );
      return nextAppearance;
    });
  }

  function renderBackgroundControls() {
    if (isTauriRuntime() || !webSessionLeaseSupported) return null;
    return (
      <section className="settings-session-lifecycle" aria-label="网页会话保留">
        <div className="settings-row settings-background-row">
          <span className="settings-row-label">后台保留</span>
          <div className="settings-background-control" aria-busy={terminalControlState.backgroundBusy}>
            <label className="settings-background-toggle">
              <span>关闭网页后继续运行</span>
              <span className="settings-background-switch">
                <input type="checkbox" aria-label="后台保留当前会话"
                  aria-describedby="background-session-hint" checked={terminalControlState.keepAlive}
                  disabled={!terminalControlState.backgroundSupported || terminalControlState.backgroundBusy}
                  onChange={() => requestTerminalControl("toggle-background")} />
                <span className="settings-background-switch-track" aria-hidden="true" />
              </span>
            </label>
            <p id="background-session-hint">{terminalControlState.backgroundBusy
              ? "正在更新…"
              : terminalControlState.keepAlive
                ? "已开启 · 下次可在此打开，停止或关闭终端会结束任务。"
                : "断开 10 分钟后回收，长任务可开启保留。"}</p>
          </div>
        </div>
        {backgroundSessions.filter(session => session.sessionId !== terminalControlState.sessionId).length > 0 && (
          <div className="settings-background-list">
            <div className="settings-background-list-heading">后台会话<span>打开可继续</span></div>
            <ul className="settings-background-sessions" aria-label="后台保留的会话">
              {backgroundSessions.filter(session => session.sessionId !== terminalControlState.sessionId).map(session => (
                <li key={session.sessionId}>
                  <span className="settings-background-session-name" title={`${session.cwd} · ${session.sessionId}`}>
                    {session.cwd}<small>{session.shell} · {session.sessionId.slice(0, 8)}</small>
                  </span>
                  <button type="button" className="settings-background-open" disabled={backgroundSessionBusy !== null}
                    aria-label={`打开后台会话 ${session.cwd}`}
                    onClick={() => {
                      setTerminalMode(true);
                      setTerminalAttachRequest({ id: ++terminalAttachRequestIdRef.current, session });
                      setSettingsOpen(false);
                      setBackgroundMenuOpen(false);
                    }}>打开</button>
                  <button type="button" className="settings-background-stop" disabled={backgroundSessionBusy !== null}
                    aria-label={`结束后台会话 ${session.cwd}`}
                    onClick={() => {
                      setBackgroundSessionBusy(session.sessionId);
                      setBackgroundSessionsError(null);
                      void invoke("terminal_stop", { sessionId: session.sessionId }).then(() => {
                        setBackgroundSessions(current => current.filter(item => item.sessionId !== session.sessionId));
                      }).catch(error => setBackgroundSessionsError(String(error)))
                        .finally(() => setBackgroundSessionBusy(null));
                    }}>结束</button>
                </li>
              ))}
            </ul>
          </div>
        )}
        {backgroundMenuOpen && !settingsOpen && backgroundSessionsLoading && <p className="background-menu-status" role="status">正在加载后台会话…</p>}
        {backgroundMenuOpen && !settingsOpen && !backgroundSessionsLoading && !backgroundSessionsError &&
          !backgroundSessions.some(session => session.sessionId !== terminalControlState.sessionId) && (
            <p className="background-menu-status">暂无其他后台会话。开启保留后，下次可从这里继续。</p>
          )}
        {backgroundSessionsError && <p role="alert">{backgroundSessionsError}</p>}
      </section>
    );
  }

  if (sessionLink) {
    return <SessionLinkPreview reference={sessionLink} loading={!isStateLoaded} error={error}
      project={state.projects.find(project => sessionLink !== "invalid" && project.id === sessionLink.projectId)}
      onOpen={(projectId, session) => {
        void resumeCodexSession(projectId, session.id, session.title);
        setSessionLink(null);
      }} />;
  }

  const showSidebarBrand = !hasCustomWindowChrome || isMacNativeChrome || mobileProjectsOpen;
  const projectActions = (
    <div className="project-root-actions">
      <button className="sidebar-icon" type="button" aria-pressed={!order.manual}
        title={order.manual ? "切换为最近使用排序" : "当前按最近使用排序，点击切换为手动排序"}
        aria-label="按最近使用排序" onClick={() => setOrder(current => ({ ...current, manual: !current.manual }))}>
        {order.manual ? <GripVertical size={16} /> : <ArrowDownWideNarrow size={16} />}
      </button>
      <button className="sidebar-icon" type="button" title="打开项目" aria-label="打开项目" onClick={chooseProject}>
        <FolderPlus size={16} />
      </button>
      <button className="sidebar-icon" type="button" title="隐藏项目栏" aria-label="隐藏项目栏" onClick={closeProjectPanel}>
        <PanelLeftClose size={16} />
      </button>
    </div>
  );

  return (
    <main
      className={`shell ${isSidebarCollapsed ? "sidebar-collapsed" : ""} ${
        isSidebarResizing ? "sidebar-resizing" : ""
      } ${mobileProjectsOpen ? "mobile-projects-open" : ""} ${
        mobileChromeHidden ? "mobile-chrome-hidden" : ""
      } ${hasCustomWindowChrome ? "custom-window-chrome" : ""} ${
        isMacNativeChrome ? "mac-native-chrome" : ""
      }`}
      style={terminalChromeVars}
      data-theme={terminalAppearance.preset}
    >
      {mobileProjectsOpen && (
        <button
          aria-label="关闭项目列表"
          className="mobile-project-backdrop"
          type="button"
          onClick={() => setMobileProjectsOpen(false)}
        />
      )}

      {hasCustomWindowChrome && (
        <header
          className="window-chrome"
          onDoubleClick={handleWindowChromeDoubleClick}
          onPointerDown={handleWindowDrag}
        >
          <div className="window-title-cluster" title={windowChromeTooltip}>
            <span className="window-brand-mark">
              <SquareTerminal size={15} />
            </span>
            <span className="window-title-copy">
              <strong>{windowChromeTitle}</strong>
              <small>{windowChromeSubtitle}</small>
            </span>
          </div>
          <div className="window-workspace-region">
            <button
              aria-expanded={mobileProjectsOpen}
              className="window-chrome-button window-mobile-project-menu-button"
              title="切换项目"
              type="button"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={() => setMobileProjectsOpen(true)}
            >
              <PanelLeftOpen size={15} />
            </button>
            {isSidebarCollapsed && (
              <button
                className="window-chrome-button window-sidebar-open-button"
                title="显示项目栏"
                type="button"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={() => setSidebarCollapsed(false)}
              >
                <PanelLeftOpen size={15} />
              </button>
            )}
            <span
              className="window-workspace-copy"
              title={currentProject?.path || "尚未选择工作区"}
            >
              <small>当前工作区</small>
              <strong>{currentProject?.name || emptyProjectTitle}</strong>
            </span>
          </div>
          <div
            className="window-workspace-actions"
            ref={settingsMenuRef}
            onDoubleClick={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
          >
            <button
              aria-expanded={settingsOpen}
              aria-haspopup="dialog"
              aria-label="设置"
              className={`window-settings-button ${settingsOpen ? "active" : ""}`}
              title="设置"
              type="button"
              onClick={() => setSettingsOpen((open) => !open)}
            >
              <Settings size={15} />
            </button>
          </div>
          {!isMacNativeChrome && (
            <div
              className="window-controls"
              onDoubleClick={(event) => event.stopPropagation()}
              onPointerDown={(event) => event.stopPropagation()}
            >
              <button
                className="window-control"
                title="最小化"
                type="button"
                onClick={() => void minimizeWindow().catch(() => undefined)}
              >
                <Minus size={15} />
              </button>
              <button
                className="window-control"
                title="最大化 / 还原"
                type="button"
                onClick={() => void toggleWindowMaximize().catch(() => undefined)}
              >
                <Maximize2 size={13} />
              </button>
              <button
                className="window-control close"
                title={!windowProjectId && /Windows/i.test(navigator.userAgent) ? "隐藏到系统托盘" : "关闭"}
                type="button"
                onClick={() => void closeWindow().catch(() => undefined)}
              >
                <X size={15} />
              </button>
            </div>
          )}
        </header>
      )}

      <button
        className="mobile-chrome-restore-button"
        title="显示顶部功能"
        type="button"
        onClick={() => setMobileChromeHidden(false)}
      >
        <Minimize2 size={16} />
      </button>

      {projectPickerOpen && (
        <div className="project-picker-shell" role="dialog" aria-modal="true" aria-label="选择项目目录">
          <section className="project-picker-panel" aria-busy={isDirectoryLoading}>
            <header className="project-picker-header">
              <div>
                <span className="project-picker-kicker">服务器目录</span>
                <h2>选择项目目录</h2>
              </div>
              <button
                className="project-picker-icon-button"
                title="关闭"
                type="button"
                onClick={() => setProjectPickerOpen(false)}
              >
                <X size={18} />
              </button>
            </header>

            <div className="project-picker-body">
              <form className="project-picker-path-form" onSubmit={submitDirectoryPath}>
                <input
                  aria-label="当前目录路径"
                  disabled={isDirectoryLoading || isDirectoryCreating || isDirectorySelecting}
                  spellCheck={false}
                  value={directoryPathInput}
                  onChange={(event) => setDirectoryPathInput(event.target.value)}
                />
                <button className="project-picker-button" disabled={isDirectoryLoading || isDirectoryCreating || isDirectorySelecting} type="submit">
                  <FolderOpen size={16} />
                  打开
                </button>
              </form>

              <div className="project-picker-toolbar">
                <button
                  className="project-picker-button"
                  disabled={isDirectoryLoading || isDirectoryCreating || isDirectorySelecting}
                  type="button"
                  onClick={() => loadDirectory()}
                >
                  <FolderOpen size={16} />
                  工作目录
                </button>
                <button
                  className="project-picker-button"
                  disabled={!directoryListing?.parentPath || isDirectoryLoading || isDirectoryCreating || isDirectorySelecting}
                  type="button"
                  onClick={() => loadDirectory(directoryListing?.parentPath || undefined)}
                >
                  <ChevronLeft size={16} />
                  上一级
                </button>
                <button
                  className="project-picker-button"
                  disabled={isDirectoryLoading || isDirectoryCreating || isDirectorySelecting}
                  type="button"
                  onClick={() => loadDirectory(directoryListing?.path || directoryPathInput || undefined)}
                >
                  <RefreshCw size={15} />
                  刷新
                </button>
              </div>

              <form className="project-picker-create-form" onSubmit={createDirectory}>
                <input
                  aria-label="新文件夹名称"
                  autoComplete="off"
                  disabled={!directoryListing || isDirectoryLoading || isDirectoryCreating || isDirectorySelecting}
                  placeholder="新文件夹名称"
                  value={newDirectoryName}
                  onChange={(event) => setNewDirectoryName(event.target.value)}
                />
                <button
                  className="project-picker-button"
                  disabled={!directoryListing || !newDirectoryName.trim() || isDirectoryLoading || isDirectoryCreating || isDirectorySelecting}
                  type="submit"
                >
                  <Plus size={16} />
                  新建
                </button>
              </form>

              {directoryPickerError && <div className="project-picker-error" role="alert">{directoryPickerError}</div>}

              <div className="project-picker-current" title={directoryListing?.path || directoryPathInput}>
                {directoryListing?.path || (isDirectoryLoading ? "正在读取目录..." : directoryPathInput || "请选择目录")}
              </div>

              <div className="project-picker-list" role="list">
                {isDirectoryLoading && !directoryListing ? (
                  <div className="project-picker-empty">正在读取目录</div>
                ) : directoryListing?.entries.length ? (
                  directoryListing.entries.map((entry) => (
                    <button
                      className="project-picker-entry"
                      disabled={isDirectoryLoading || isDirectoryCreating || isDirectorySelecting}
                      key={entry.path}
                      title={entry.path}
                      type="button"
                      onClick={() => loadDirectory(entry.path)}
                    >
                      <Folder size={17} />
                      <span>
                        <strong>{entry.name}</strong>
                        <small>{entry.path}</small>
                      </span>
                    </button>
                  ))
                ) : (
                  <div className="project-picker-empty">{directoryListing ? "当前目录没有子文件夹，可在上方新建后选择" : "目录未打开，请修改路径或返回工作目录"}</div>
                )}
              </div>

            </div>

            <footer className="project-picker-footer">
              <button
                className="project-picker-secondary"
                type="button"
                onClick={() => setProjectPickerOpen(false)}
              >
                取消
              </button>
              <button
                className="project-picker-primary"
                disabled={!directoryListing || isDirectoryLoading || isDirectoryCreating || isDirectorySelecting}
                type="button"
                onClick={selectCurrentDirectory}
              >
                <FolderOpen size={17} />
                选择当前目录
              </button>
            </footer>
          </section>
        </div>
      )}

      {(!isSidebarCollapsed || mobileProjectsOpen) && (
        <aside className={`sidebar ${mobileProjectsOpen ? "mobile-open" : ""}`} aria-label="项目列表">
          {showSidebarBrand && (
            <div className="project-root">
              <div className="project-root-title" title={appWindowTitle}>
                <span className="brand-mark">
                  <SquareTerminal size={18} />
                </span>
                <span className="brand-copy">
                  <strong>{appWindowTitle}</strong>
                  <small>{appWindowSubtitle}</small>
                </span>
              </div>
              {projectActions}
            </div>
          )}

          <div className="workspace-create">
            <button type="button" className="sidebar-new-terminal" disabled={!isStateLoaded}
              onClick={() => currentProject ? openChat(currentProject.id) : void chooseProject()}>
              <Plus size={16} aria-hidden="true" />新对话
            </button>
            <button type="button" className="sidebar-new-terminal" disabled={!isStateLoaded} onClick={() => {
              setMobileProjectsOpen(false);
              setTerminalMode(true);
              if (terminalMounted) requestTerminalControl("new-tab", true);
            }}>
              <SquareTerminal size={16} aria-hidden="true" />新建终端
            </button>
          </div>

          <div className="sidebar-section-heading">
            <span>工作区 <small>{projectQuery && visibleProjects.length + "/"}{state.projects.length}</small></span>
            {!showSidebarBrand && projectActions}
          </div>

          <div className="project-search">
            <Search size={14} aria-hidden="true" />
            <input
              ref={projectSearchRef}
              aria-label="搜索项目名称或路径"
              placeholder="搜索项目名称或路径"
              value={projectSearch}
              onChange={event => setProjectSearch(event.target.value)}
              onKeyDown={event => {
                if (event.key !== "Escape" || !projectSearch) return;
                event.stopPropagation();
                if (event.nativeEvent.isComposing) return;
                event.preventDefault();
                setProjectSearch("");
              }}
            />
            {projectSearch && (
              <button type="button" aria-label="清空搜索" onClick={() => {
                setProjectSearch("");
                projectSearchRef.current?.focus();
              }}>
                <X size={14} aria-hidden="true" />
              </button>
            )}
          </div>

          <nav
            className={`project-list ${draggedProjectId ? "dragging" : ""}`}
            ref={projectListRef}
            aria-label="项目列表"
          >
            {state.projects.length === 0 ? (
              <button className="empty-project-button" onClick={chooseProject}>
                打开一个项目目录
              </button>
            ) : (
              visibleProjects.length === 0 ? (
                <div className="project-search-empty" role="status">未找到匹配的项目</div>
              ) : visibleProjects.map((project) => {
                const isActiveProject = project.id === currentProject?.id;
                const sessionsHere = panes.map(p => chatStates[paneKey(project.id, p)]);
                const running = sessionsHere.filter(s => s?.turnActive).length;
                const pending = sessionsHere.filter(s => s?.pending).length;
                const finished = sessionsHere.filter(s => s?.ended).length;
                const isSessionsExpanded = isActiveProject && expandedSessionProjectId === project.id;
                const sessionKey = codexSessionProjectKey(project);
                const sessions = codexSessionsByProject[sessionKey] ?? codexSessionCache.get(project) ?? [];
                const sessionsLoading = loadingCodexSessionProjectIds.has(sessionKey);
                const sessionsError = codexSessionErrors[sessionKey];

                return (
                  <div className="project-group" key={project.id}>
                    <div
                      data-project-id={project.id}
                      className={`project-item ${isActiveProject ? "active" : ""} ${
                        project.id === draggedProjectId ? "dragging" : ""
                      } ${
                        projectDropTarget?.id === project.id ? `drag-over ${projectDropTarget.placement}` : ""
                      }`}
                      title={project.path}
                    >
                      <button
                        className="project-drag-handle"
                        title="拖动调整项目顺序"
                        onPointerDown={(event) => startProjectDrag(project.id, event)}
                      >
                        <GripVertical size={14} />
                      </button>
                      <button
                        className="project-folder-button"
                        disabled={openingProjectFolderId === project.id}
                        title="在文件管理器中打开目录"
                        aria-label={`打开 ${project.name} 目录`}
                        onClick={() => openProjectFolder(project.id)}
                      >
                        <FolderOpen className="project-item-icon" size={15} />
                      </button>
                      <button
                        aria-controls={`project-sessions-${project.id}`}
                        aria-expanded={isSessionsExpanded}
                        className="project-select"
                        title={project.path}
                        onClick={() => void selectProject(project.id)}
                      >
                        <span className="project-copy">
                          <span className="project-title">{pending ? pending + " 待确认 · " : running ? running + " 运行中 · " : finished ? finished + " 已结束 · " : ""}{project.name}</span>
                          <span className="project-path">{project.path}</span>
                        </span>
                      </button>
                      <button className="project-time" type="button" aria-pressed={order.pinned.includes(project.id)}
                        title={(order.pinned.includes(project.id) ? "取消置顶" : "置顶项目") + " · " + formatRelativeTime(project.lastOpenedAt)}
                        aria-label={"置顶项目 " + project.name}
                        onClick={() => setOrder(current => ({ ...current, pinned: current.pinned.includes(project.id)
                          ? current.pinned.filter(id => id !== project.id) : [...current.pinned, project.id] }))}>
                        <Pin size={12} /><span>{formatRelativeTime(project.lastOpenedAt)}</span>
                      </button>
                      <button
                        aria-label={`从列表移除项目 ${project.name}`}
                        className="project-remove-button"
                        disabled={removingProjectId === project.id}
                        title="从列表移除项目（保留文件夹）"
                        type="button"
                        onClick={() => void removeProject(project.id)}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>

                    {isSessionsExpanded && (
                      <div
                        className="project-sessions"
                        id={`project-sessions-${project.id}`}
                        aria-label={`${project.name} 历史会话`}
                      >
                        <div className="project-sessions-heading">
                          <span>历史会话</span>
                          <small>{sessions.length}</small>
                        </div>
                        {sessionsLoading && sessions.length === 0 && (
                          <div className="project-session-status">正在读取...</div>
                        )}
                        {sessionsError && (
                          <button
                            className="project-session-status action"
                            type="button"
                            title={sessionsError}
                            onClick={() => void loadCodexSessions(project)}
                          >
                            读取失败，点击重试
                          </button>
                        )}
                        {!sessionsLoading && !sessionsError && sessions.length === 0 && (
                          <div className="project-session-status">暂无历史会话</div>
                        )}
                        {sessions.map((session) => (
                          <div key={(session.provider ?? "codex") + session.id} className="project-session-row">
                            <button
                              className={`project-session-item ${
                                view !== "room" && (showChat ? chatStatus.threadId : selectedCodexSessionId) === session.id &&
                                (showChat ? chatStatus.provider : "codex") === (session.provider ?? "codex") ? "active" : ""
                              }`}
                              type="button"
                              title={`${session.title}\n${session.cwd}`}
                              onClick={() => {
                                recordUse(project.id);
                                if (session.provider && session.provider !== "codex") openChat(project.id, session.id, session.title, session.provider);
                                else void resumeCodexSession(project.id, session.id, session.title, terminalMode);
                              }}
                            >
                              <i aria-hidden="true" className={"chat-brand chat-brand-" + (session.provider ?? "codex")} />
                              <span>{session.provider === "claude" ? "Claude · " : session.provider === "gemini" ? "Gemini · " : ""}{session.title}</span>
                              <small>{formatRelativeTime(session.updatedAt)}</small>
                            </button>
                            <div className="session-row-actions">
                              {!isTauriRuntime() && (session.provider ?? "codex") === "codex" && <CopySessionLink projectId={project.id}
                                sessionId={session.id} title={session.title} />}
                              <button type="button" className="session-delete" title="删除历史会话" aria-label={"删除历史会话 " + session.title}
                                aria-haspopup="dialog" onClick={() => {
                                  setDeleteError(""); setDeletion({ project, session }); historyDialog.current?.showModal();
                                }}><Trash2 size={15}/></button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </nav>

          <div className="sidebar-footer">
            <span className="project-count">{state.projects.length} 个项目</span>
            <button
              className="footer-button"
              title="刷新项目"
              onClick={() => void refreshProjectData()}
            >
              <RefreshCw size={16} />
              <span>刷新项目</span>
            </button>
          </div>
          <div
            aria-label="调整项目栏宽度"
            aria-orientation="vertical"
            className="sidebar-resize-handle"
            role="separator"
            title="拖动调整项目栏宽度，双击重置"
            onDoubleClick={resetSidebarWidth}
            onPointerCancel={finishSidebarResize}
            onPointerDown={startSidebarResize}
            onPointerMove={updateSidebarResize}
            onPointerUp={finishSidebarResize}
          />
        </aside>
      )}

      <dialog className="history-delete-dialog" ref={historyDialog} aria-labelledby="history-delete-title"
        onCancel={e => { if (deleting) e.preventDefault(); }} onClose={() => setDeletion(undefined)}>
        <h3 id="history-delete-title">永久删除这条会话？</h3>
        {deletion && <>
          <small>{deletion.project.name} · {({ codex: "Codex", claude: "Claude", gemini: "Gemini" })[deletion.session.provider ?? "codex"]}</small>
          <p className="history-delete-name">{deletion.session.title}</p>
          <small>{deletion.session.id}</small>
        </>}
        <p>将同时删除模型客户端的原始会话记录，无法撤销。项目文件和已上传的附件会保留。</p>
        {deletion && (deletion.session.provider ?? "codex") === "codex" && <p>其他工作台窗口中打开的这条空闲会话会自动关闭。运行中、待确认或有草稿的会话将保留。</p>}
        {deleteError && <p role="alert">{deleteError}</p>}
        <footer>
          <button type="button" disabled={deleting} onClick={() => historyDialog.current?.close()}>取消</button>
          <button type="button" disabled={deleting} onClick={() => void deleteSession()}>{deleting ? "正在删除…" : "永久删除"}</button>
        </footer>
      </dialog>
      <section className="workspace">
        {!hasCustomWindowChrome && (
          <header className="workspace-bar">
            <div className="project-heading">
              <button
                className="icon-button mobile-project-menu-button"
                aria-expanded={mobileProjectsOpen}
                title="切换项目"
                onClick={() => setMobileProjectsOpen(true)}
              >
                <PanelLeftOpen size={16} />
              </button>
              {isSidebarCollapsed && (
                <button
                  className="icon-button desktop-sidebar-open-button"
                  title="显示项目栏"
                  onClick={() => setSidebarCollapsed(false)}
                >
                  <PanelLeftOpen size={16} />
                </button>
              )}
              <div className="workspace-context" title={currentProject?.path || "尚未选择工作区"}>
                <span className="workspace-kicker">当前工作区</span>
                <h2>{currentProject?.name || emptyProjectTitle}</h2>
              </div>
            </div>

            <div className="workspace-actions" ref={settingsMenuRef}>
              <button
                aria-expanded={settingsOpen}
                aria-haspopup="dialog"
                aria-label="设置"
                className={`settings-trigger ${settingsOpen ? "active" : ""}`}
                title="设置"
                type="button"
                onClick={() => setSettingsOpen((open) => !open)}
              >
                <Settings size={16} />
              </button>
            </div>
          </header>
        )}

        {error && <div className="error-strip">{error}</div>}
        {settingsOpen && (
          <section className="settings-popover workspace-settings" role="dialog" aria-label="工作区设置">
            <header className="settings-popover-header">
              <strong><Settings size={18} aria-hidden="true" />工作区设置</strong>
              <button title="关闭设置" type="button" onClick={() => setSettingsOpen(false)}>
                <X size={15} />
              </button>
            </header>

            {showChat && (
              <div className="settings-row">
                <span className="settings-row-label">对话布局</span>
                {layoutPicker}
              </div>
            )}
            {terminalMode && <>
            <div className="settings-row">
              <span className="settings-row-label">终端布局</span>
              <div className="settings-segments" role="group" aria-label="终端显示方式">
                <button
                  className={terminalControlState.displayMode === "tabs" ? "active" : ""}
                  type="button"
                  onClick={() => requestTerminalControl("show-tabs")}
                >
                  <PanelTop size={14} />
                  单 Tab
                </button>
                <button
                  className={terminalControlState.displayMode === "tiles" ? "active" : ""}
                  type="button"
                  onClick={() => requestTerminalControl("show-tiles")}
                >
                  <SquareStack size={14} />
                  多瓦片
                </button>
              </div>
            </div>

            <div className="settings-row">
              <span className="settings-row-label">当前会话</span>
              <div className="settings-command-grid">
                <button
                  disabled={!terminalControlState.canInterrupt}
                  type="button"
                  onClick={() => requestTerminalControl("interrupt", true)}
                >
                  <Ban size={14} />
                  中止
                </button>
                <button
                  disabled={!terminalControlState.canRestart}
                  type="button"
                  onClick={() => requestTerminalControl("restart", true)}
                >
                  <RotateCcw size={14} />
                  重启
                </button>
                <button
                  disabled={!terminalControlState.canStop}
                  type="button"
                  onClick={() => requestTerminalControl("stop", true)}
                >
                  <Square size={13} />
                  停止
                </button>
              </div>
            </div>

            {renderBackgroundControls()}
            </>}

            {currentProject && (
              <div className="settings-row settings-project-actions">
                <span className="settings-row-label">工作区</span>
                <div className="settings-command-grid">
                  <button
                    disabled={openingProjectWindowId === currentProject.id}
                    type="button"
                    onClick={() => void openProjectWindow(currentProject.id)}
                  >
                    <ExternalLink size={14} />
                    新窗口
                  </button>
                  <button
                    className="danger"
                    type="button"
                    onClick={() => {
                      setSettingsOpen(false);
                      void removeProject(currentProject.id);
                    }}
                  >
                    <Trash2 size={14} />
                    移除项目
                  </button>
                </div>
              </div>
            )}

            <div className="settings-row settings-mobile-actions">
              <span className="settings-row-label">界面</span>
              <div className="settings-command-grid">
                <button
                  type="button"
                  onClick={() => {
                    setSettingsOpen(false);
                    setMobileChromeHidden(true);
                  }}
                >
                  <Maximize2 size={14} />
                  隐藏顶部
                </button>
              </div>
            </div>

            <div className="settings-divider" />
            <div className="settings-section-title">
              <Palette size={17} aria-hidden="true" />
              <span>终端外观</span>
            </div>
            <div className="settings-preview" aria-hidden="true" style={{
              backgroundColor: terminalAppearance.background,
              color: terminalAppearance.foreground,
              lineHeight: terminalAppearance.lineHeight,
            }}>
              <div className="settings-preview-header">
                <SquareTerminal size={14} />
                <span>终端预览</span>
                <span>{terminalAppearance.fontSize}px · {terminalAppearance.lineHeight.toFixed(2)}</span>
              </div>
              <div className="settings-preview-code" style={{ fontFamily: terminalFontFamily, fontWeight: terminalWeight, fontSize: terminalAppearance.fontSize }}>
                <div><b>❯</b> echo "你好，Hello!"</div>
                <div>你好，Hello!</div>
                <div><b>❯</b> <i style={{ backgroundColor: terminalAppearance.cursor }} /></div>
              </div>
            </div>
            <div className="appearance-group theme-group">
              <span className="appearance-label">主题</span>
              <div className="theme-segments">
                {availablePresets.map((preset) => {
                  const palette = terminalThemePresets[preset];
                  return (
                    <button
                      key={preset}
                      className={`theme-choice ${terminalAppearance.preset === preset ? "active" : ""}`}
                      aria-pressed={terminalAppearance.preset === preset}
                      title={`${palette.label}主题`}
                      onClick={() => applyThemePreset(preset)}
                    >
                      <span
                        className="theme-swatch"
                        style={{ background: palette.background, borderColor: palette.cursor }}
                      />
                      {palette.label}
                    </button>
                  );
                })}
                <button
                  className={`theme-choice ${terminalAppearance.preset === "custom" ? "active" : ""}`}
                  aria-pressed={terminalAppearance.preset === "custom"}
                  title="切换到自定义主题"
                  onClick={applyCustomTheme}
                >
                  <span
                    className="theme-swatch"
                    style={{
                      background: customTerminalAppearance.background || defaultTerminalAppearance.background,
                      borderColor: customTerminalAppearance.cursor || defaultTerminalAppearance.cursor,
                    }}
                  />
                  {customThemeLabel}
                </button>
              </div>
            </div>

            <div className="appearance-group terminal-font-group">
              <label className="appearance-label" htmlFor="terminal-font">字体</label>
              <div className="terminal-font-control">
                <input
                  id="terminal-font"
                  list="terminal-font-options"
                  placeholder="选择或输入字体，如宋体、微软雅黑"
                  title="选择或输入本机已安装的字体，按回车或移开焦点应用。推荐使用等宽字体以保持终端字符对齐。"
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={80}
                  value={fontInput}
                  onChange={(event) => {
                    const value = event.target.value;
                    setFontInput(value);
                    if (!value || terminalFontOptions.includes(value)) commitTerminalFont(value);
                  }}
                  onBlur={(event) => commitTerminalFont(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.nativeEvent.isComposing) event.currentTarget.blur();
                  }}
                />
                <datalist id="terminal-font-options">
                  {terminalFontOptions.map(font => <option key={font} value={font} />)}
                </datalist>
                <button type="button" title="恢复默认字体" aria-label="恢复默认字体"
                  onClick={() => commitTerminalFont("")}>
                  <RotateCcw size={14} />
                </button>
              </div>
            </div>

            <div className="appearance-group">
              <label className="appearance-label" htmlFor="terminal-weight">字重</label>
              <select id="terminal-weight" value={terminalWeight} onChange={event => {
                const weight = normalizeTerminalFontWeight(event.target.value);
                setTerminalWeight(weight);
                try { window.localStorage.setItem(terminalWeightStorageKey, String(weight)); }
                catch { /* Keep the current window's preference. */ }
              }}>
                {terminalFontWeights.map(weight => <option key={weight} value={weight}>
                  {weight}{weight === 400 ? "（默认）" : ""}
                </option>)}
              </select>
            </div>

            <div className="appearance-group">
              <span className="appearance-label">字号</span>
              <div className="value-stepper">
                <button title="减小字号" onClick={() => changeFontSize(-1)}>
                  <Minus size={13} />
                </button>
                <input
                  aria-label="字号"
                  className="value-input"
                  inputMode="numeric"
                  max="22"
                  min="10"
                  step="1"
                  title="输入 10 到 22 之间的字号"
                  type="number"
                  value={fontSizeInput}
                  onBlur={() => commitFontSizeInput()}
                  onChange={(event) => setFontSizeInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.currentTarget.blur();
                    }
                  }}
                />
                <button title="增大字号" onClick={() => changeFontSize(1)}>
                  <Plus size={13} />
                </button>
              </div>
            </div>

            <div className="appearance-group">
              <span className="appearance-label">行距</span>
              <div className="value-stepper">
                <button title="减小行间距" onClick={() => changeLineHeight(-0.04)}>
                  <Minus size={13} />
                </button>
                <input
                  aria-label="行间距"
                  className="value-input"
                  inputMode="decimal"
                  max="1.8"
                  min="1"
                  step="0.01"
                  title="输入 1.00 到 1.80 之间的行间距"
                  type="number"
                  value={lineHeightInput}
                  onBlur={() => commitLineHeightInput()}
                  onChange={(event) => setLineHeightInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.currentTarget.blur();
                    }
                  }}
                />
                <button title="增大行间距" onClick={() => changeLineHeight(0.04)}>
                  <Plus size={13} />
                </button>
              </div>
            </div>

            <div className="appearance-group color-group">
              {colorFields.map((field) => (
                <label className="color-field" key={field.key}>
                  <span>{field.label}</span>
                  <small>{terminalAppearance[field.key].toUpperCase()}</small>
                  <input
                    type="color"
                    aria-label={field.label}
                    value={terminalAppearance[field.key]}
                    onChange={(event) => updateTerminalColor(field.key, event.target.value)}
                  />
                </label>
              ))}
            </div>
            {isTauriRuntime() && <AppAbout />}
          </section>
        )}

        {backgroundMenuOpen && !settingsOpen && webSessionLeaseSupported && (
          <section ref={backgroundPopoverRef} id="background-session-popover"
            className="settings-popover background-session-popover" role="dialog" aria-label="后台会话">
            <header className="settings-popover-header">
              <strong>后台会话</strong>
              <button className="background-popover-close" type="button" title="关闭后台会话面板"
                onClick={() => { setBackgroundMenuOpen(false); backgroundTriggerRef.current?.focus({ preventScroll: true }); }}>
                <X size={15} />
              </button>
            </header>
            {renderBackgroundControls()}
          </section>
        )}

        {isStateLoaded && currentProject && <>
          <nav className="workbench-tools" aria-label="工作区工具">
            <button className="mobile-project-menu-button" aria-label="切换项目" onClick={()=>setMobileProjectsOpen(true)}><PanelLeftOpen size={17}/></button>
            <button aria-pressed={showChat} onClick={()=>{setTerminalMode(false);setBackgroundMenuOpen(false);}}>
              <MessageSquare size={15} aria-hidden="true" />对话
            </button>
            <ChatTasks entries={conversations} onLocate={({project, pane}) => {
              selectPane(project.id, pane);
              setTerminalMode(false);
              setBackgroundMenuOpen(false);
              setSettingsOpen(false);
              setMobileProjectsOpen(false);
            }} />
            <button aria-pressed={view === "room"} onClick={() => { setView("room"); setBackgroundMenuOpen(false); }}>
              <MessagesSquare size={15} aria-hidden="true" />聊天室
            </button>
            <button aria-pressed={terminalMode} onClick={()=>setTerminalMode(true)}>
              <SquareTerminal size={15} aria-hidden="true" />终端
            </button>
            {showChat && <span title={target?.title || currentProject.path}>{target?.title || currentProject.name}</span>}
            {showChat && <div className="chat-layout-controls" ref={setChatToolbar}>
              <Columns2 size={16} aria-hidden="true" />{layoutPicker}
              <select className="chat-layout-select" aria-label="切换或恢复对话窗口" value={activeKey}
                onChange={e => {
                  const item = conversations.find(c => c.key === e.target.value);
                  if (item) selectPane(item.project.id, item.pane);
                }}>
                {conversations.map(({ key, slot, project, status, title }) => {
                  const hidden = slot === undefined || !displayed.includes(slot);
                  if (hidden && !protectedChat(status) && !status?.occupied && !status?.threadId) return null;
                  return <option key={key} value={key}>
                    {hidden ? "后台" : "窗口 " + (slot + 1)} · {project.name} · {title}
                    {status?.pending ? " · 待确认" : status?.turnActive ? " · 运行中" : status?.hasDraft ? " · 草稿" : status?.ended ? " · 已结束" : status?.occupied ? " · 空闲" : ""}
                  </option>;
                })}
              </select>
              {tiles.open.length < panes.length && <button type="button" aria-label="增加瓦片" title="增加瓦片并自动排列"
                onClick={() => setTiles(focusTile({ ...tiles, mode: "auto", zoom: undefined }, panes.find(p => !tiles.open.includes(p))!))}>
                <Plus size={16}/></button>}
            </div>}
            <div className="terminal-mobile-action"><button title="设置" aria-label="设置" onClick={()=>setSettingsOpen(v=>!v)}><Settings size={17}/></button></div>
          </nav>
          {view === "room" && <Suspense fallback={<p role="status">正在加载聊天室…</p>}>
            <ChatRoom key={currentId} projectId={currentId}
              seeds={displayed.filter(i => slots[i].projectId === currentId).map(i => chatStates[bindingKey(slots[i])] ?? {})}
              canHandoff={!protectedChat(chatStatus)}
              onHandoff={(member, draft) => {
                setChatTargets((prev) => ({ ...prev, [activeKey]: {
                  projectId: currentId, provider: member.provider as ChatTarget["provider"],
                  serial: (prev[activeKey]?.serial ?? 0) + 1, initialDraft: draft, initialModel: member.model,
                } }));
                setView("chat");
              }} />
          </Suspense>}
          <Suspense fallback={showChat ? <p role="status">正在加载对话…</p> : null}>
            <div className={"chat-workspace" + (displayed.length > 1 ? " is-split" : "")} hidden={!showChat}>
              <div className="chat-tile-grid" data-count={displayed.length} ref={tileGrid}>
              {conversations.map(({ key, project, pane, slot, status, chat, title }) => {
                const selected = key === activeKey;
                const shown = slot !== undefined && displayed.includes(slot);
                const visible = showChat && shown;
                if (!shown && !protectedChat(status) && !(status && recent.includes(key))) return null;
                const label = slot === undefined ? "后台对话" : "窗口 " + (slot + 1);
                const activate = () => selectPane(project.id, pane);
                return (
                  <section key={key} hidden={!visible} aria-label={label} data-leading={slot === displayed[0]}
                    className={"chat-pane" + (selected ? " is-selected" : "")}
                    onPointerDownCapture={activate} onFocusCapture={activate}>
                    {splitChat && slot !== undefined && <div className="chat-pane-tools">
                    {visible && <ChatPicker kind="project" label={label + " · 切换项目"}
                      icon={<Folder size={14} />} caption={project.name} hint={project.path} value={project.id}
                      searchable choices={sortedProjects.map(p => ({ value: p.id, label: p.name, detail: p.path }))}
                      onChange={id => { if (id !== project.id) switchProject(id, slot); }} />}
                    <button type="button" className="chat-pane-heading" aria-pressed={selected}
                      onClick={activate} title={title}>
                      <i aria-hidden="true" className={"chat-brand chat-brand-" + (status?.provider ?? "codex")} />
                      <span>{label} · {title}</span>
                      <small>{status?.pending ? "待确认" : status?.busy ? "处理中" : selected ? "当前窗口" : ""}</small>
                    </button>
                    <button type="button" title={tiles.zoom === undefined ? "最大化" : "恢复布局"}
                      aria-label={(tiles.zoom === undefined ? "最大化" : "恢复布局") + label}
                      onClick={() => setTiles({ ...tiles, focus: slot, zoom: tiles.zoom === undefined ? slot : undefined })}>
                      {tiles.zoom === undefined ? <Maximize2 size={14}/> : <Minimize2 size={14}/>}
                    </button>
                    <button type="button" title="关闭瓦片，保留会话和草稿" aria-label={"关闭瓦片" + label}
                      onClick={() => setTiles(hideTile(tiles, slot))}><X size={15}/></button></div>}
                    <CodexChat
                      key={chat?.serial ?? 0}
                      toolbar={selected && visible ? chatToolbar : null}
                      pane={pane}
                      project={project}
                      target={chat}
                      visible={visible}
                      onStatus={(status) => {
                        const now = Date.now();
                        setChatStates(prev => ({ ...prev, [key]: { ...status, ...observeTurn(prev[key], status.task, now) } }));
                        if (status.provider !== chat?.provider || (status.threadId && status.threadId !== chat?.threadId)) {
                          setChatTargets((prev) => ({ ...prev, [key]: {
                            projectId: project.id, serial: chat?.serial ?? 0,
                            title: status.provider === (chat?.provider ?? "codex") ? chat?.title : undefined,
                            provider: status.provider, threadId: status.threadId,
                          } }));
                        }
                      }}
                      onFinish={() => void loadCodexSessions(project)}
                      onSent={() => recordUse(project.id)}
                      onRelease={(provider) => {
                        setChatTargets(prev => ({ ...prev, [key]: { projectId: project.id, provider, serial: (prev[key]?.serial ?? 0) + 1 } }));
                        setChatStates(prev => ({ ...prev, [key]: { provider, busy: false, pending: false } }));
                      }}
                      onTerminal={(id) => void resumeCodexSession(project.id, id, chat?.title || "Codex", true)}
                    />
                  </section>
                );
              })}
              </div>
            </div>
          </Suspense>
        </>}
        {isStateLoaded && (terminalMounted || terminalMode) && (
          <div className="terminal-workspace" hidden={!terminalMode}>
          <TerminalPane
            headerActions={!isTauriRuntime() && webSessionLeaseSupported ? (
              <button ref={backgroundTriggerRef} type="button"
                className={`terminal-background-trigger ${terminalControlState.keepAlive ? "retained" : ""} ${backgroundMenuOpen && !settingsOpen ? "active" : ""}`}
                title={terminalControlState.keepAlive ? "当前会话已后台保留 · 管理后台会话" : "后台保留与打开后台会话"}
                aria-label={terminalControlState.keepAlive ? "后台会话，当前已保留" : "后台会话"}
                aria-haspopup="dialog" aria-controls="background-session-popover" aria-expanded={backgroundMenuOpen && !settingsOpen}
                onClick={() => { setSettingsOpen(false); setBackgroundMenuOpen(open => !open); }}>
                <span className="terminal-background-dot" aria-hidden="true" />
                <span>后台</span>
              </button>
            ) : null}
            mobileHeaderStart={
              <button className="icon-button mobile-project-menu-button" title="切换项目"
                aria-expanded={mobileProjectsOpen} onClick={() => setMobileProjectsOpen(true)}>
                <PanelLeftOpen size={18} />
              </button>
            }
            mobileHeaderEnd={
              <button className={`settings-trigger ${settingsOpen ? "active" : ""}`}
                aria-label="设置" title="设置" aria-haspopup="dialog" aria-expanded={settingsOpen}
                onClick={() => setSettingsOpen(open => !open)}>
                <Settings size={18} />
              </button>
            }
            activeProjectId={terminalBinding?.id || null}
            activeProjectName={terminalBinding?.name || null}
            activeProjectPath={terminalBinding?.path || null}
            appearance={sessionAppearance}
            controlRequest={terminalControlRequest}
            sessionResumeRequest={sessionResumeRequest}
            terminalAttachRequest={terminalAttachRequest}
            onError={setError}
            onControlStateChange={setTerminalControlState}
            onProjectFocus={id => { if (terminalMode && id !== currentId) switchProject(id); }}
          />
          </div>
        )}
      </section>
    </main>
  );
}
