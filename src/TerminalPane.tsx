import {
  ChevronDown,
  ChevronUp,
  Plus,
  Paperclip,
  ArrowUp,
  Terminal,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ReactNode,
  CSSProperties,
  ClipboardEvent as ReactClipboardEvent,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
} from "react";
import {
  TerminalSessionView,
  type TerminalSessionHandle,
  type TerminalSessionRuntime,
} from "./TerminalSessionView";
import { formatPastedImagePath } from "./clipboardImages";
import { uploadAttachment } from "./tauriRuntime";
import { createClientId, isUuid } from "./ids";
import { getTabIdForProjectFocus, getHistoryTarget } from "./terminalTabFocus";
import { parseTabNameCommand, readSessionName, saveSessionName, sessionNameFromTitle } from "./terminalTitle";
import type { ServerTerminalSession, TerminalAppearanceSettings, TerminalCommandRequest } from "./types";

interface TerminalPaneProps {
  mobileHeaderStart?: ReactNode;
  mobileHeaderEnd?: ReactNode;
  headerActions?: ReactNode;
  activeProjectId?: string | null;
  activeProjectName?: string | null;
  activeProjectPath?: string | null;
  appearance: TerminalAppearanceSettings;
  commandRequest?: TerminalCommandRequest | null;
  sessionResumeRequest?: CodexSessionResumeRequest | null;
  terminalAttachRequest?: { id: number; session: ServerTerminalSession } | null;
  controlRequest?: TerminalPaneControlRequest | null;
  onError: (message: string) => void;
  onControlStateChange?: (state: TerminalPaneControlState) => void;
  onProjectFocus?: (projectId: string) => void | Promise<void>;
}

export interface CodexSessionResumeRequest {
  id: number;
  projectId: string;
  sessionId: string;
  title?: string;
}

export type TerminalDisplayMode = "tabs" | "tiles";
export type TerminalPaneControlAction = "new-tab" | "show-tabs" | "show-tiles" | "interrupt" | "restart" | "stop" | "toggle-background";

export interface TerminalPaneControlRequest {
  id: number;
  action: TerminalPaneControlAction;
}

export interface TerminalPaneControlState {
  sessionId: string | null;
  backgroundSupported: boolean;
  backgroundBusy: boolean;
  keepAlive: boolean;
  displayMode: TerminalDisplayMode;
  canInterrupt: boolean;
  canRestart: boolean;
  canStop: boolean;
}

interface TerminalProjectBinding {
  id?: string | null;
  name?: string | null;
  path?: string | null;
}

interface TerminalTab {
  id: string;
  projectId?: string | null;
  projectName?: string | null;
  projectPath?: string | null;
  title: string;
  attachSessionId?: string;
  historySessionId?: string;
  automaticName?: string;
  automaticNameFromHistory?: boolean;
  customName?: string | null;
}

interface TerminalTabsState {
  tabs: TerminalTab[];
  activeTabId: string;
}

type TerminalDockZone = "top" | "right" | "bottom" | "left" | "center";
type TerminalFocusTarget = "composer" | "terminal" | "none";
type ResizeAxis = "column" | "row";
type ComposerTerminalNavigationKey =
  | "ArrowUp"
  | "ArrowDown"
  | "ArrowLeft"
  | "ArrowRight"
  | "PageUp"
  | "PageDown"
  | "Home"
  | "End";

interface ResizeDragState {
  axis: ResizeAxis;
  index: number;
  pointerId: number;
  startClientX: number;
  startClientY: number;
  startSizes: number[];
}

interface TerminalTileDragState {
  tabId: string;
  pointerId: number;
  startClientX: number;
  startClientY: number;
  dragging: boolean;
  target: TerminalDockTarget | null;
}

interface TerminalDockTarget {
  tabId: string;
  zone: TerminalDockZone;
}

type TerminalRuntimeStatus = "starting" | "running" | "stopped";

const composerTerminalNavigationInput: Record<ComposerTerminalNavigationKey, string> = {
  ArrowUp: "\x1b[A",
  ArrowDown: "\x1b[B",
  ArrowRight: "\x1b[C",
  ArrowLeft: "\x1b[D",
  PageUp: "\x1b[5~",
  PageDown: "\x1b[6~",
  Home: "\x1b[H",
  End: "\x1b[F",
};

type TerminalTileArrangement =
  | { kind: "auto" }
  | { kind: "columns" }
  | { kind: "rows" }
  | { kind: "rowSplit"; bottomTabIds: string[] }
  | {
      kind: "columnStack";
      anchorTabId: string;
      dockedTabId: string;
      dockedBefore: boolean;
      stackColumn: "left" | "right";
    };

interface TerminalLayoutPreferences {
  displayMode: TerminalDisplayMode;
  tileArrangement: TerminalTileArrangement;
}

interface TerminalGridLayout {
  displayMode: TerminalDisplayMode;
  tileArrangement: TerminalTileArrangement;
  rows: number;
  columns: number;
  visibleCount: number;
}

const terminalLayoutStorageKey = "opencode-workbench.terminal-layout";
const maxVisibleTerminals = 9;
const defaultLayoutPreferences: TerminalLayoutPreferences = {
  displayMode: "tiles",
  tileArrangement: { kind: "auto" },
};
const tileDragActivationDistance = 16;
const surfaceDockEdgeRatio = 0.14;
const tileDockEdgeRatio = 0.22;
const bottomRowJoinRatio = 0.5;
const dockZoneLabels: Record<TerminalDockZone, string> = {
  top: "停靠到上方",
  right: "停靠到右侧",
  bottom: "停靠到下方",
  left: "停靠到左侧",
  center: "移到此处",
};
const surfaceDockTargetId = "__surface__";

function projectTitle(name?: string | null, index?: number) {
  const trimmedName = name?.trim();
  if (!trimmedName) return `终端 ${index ?? 1}`;
  return index && index > 1 ? `${trimmedName} · ${index}` : trimmedName;
}

function SessionTitle({project, name, fallback}: {project?: string | null; name?: string; fallback: string}) {
  if (!name || !project) return <span className="terminal-session-name">{name || fallback}</span>;
  return <span className="terminal-session-name">
    <span className="terminal-title-project">{project}</span>
    <span className="terminal-title-separator"> · </span>
    <span className="terminal-title-name">{name}</span>
  </span>;
}

function createTerminalTab(index: number, project?: TerminalProjectBinding): TerminalTab {
  const projectName = project?.name?.trim() || null;

  return {
    id: createClientId(),
    projectId: project?.id || null,
    projectName,
    projectPath: project?.path || null,
    title: projectTitle(projectName, index),
  };
}

function bindTerminalTab(tab: TerminalTab, index: number, project: TerminalProjectBinding): TerminalTab {
  const projectName = project.name?.trim() || null;

  return {
    ...tab,
    automaticName: "",
    automaticNameFromHistory: false,
    customName: null,
    projectId: project.id || null,
    projectName,
    projectPath: project.path || null,
    title: projectTitle(projectName, index),
  };
}

function createInitialTabs(project?: TerminalProjectBinding): TerminalTabsState {
  const tab = createTerminalTab(1, project);
  return {
    tabs: [tab],
    activeTabId: tab.id,
  };
}

function formatTerminalPath(path?: string | null) {
  if (!path) return "未绑定项目目录";

  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 3) return path;

  return `.../${parts.slice(-3).join("/")}`;
}

function getTerminalRuntimeStatus(runtime?: TerminalSessionRuntime): {
  status: TerminalRuntimeStatus;
  label: string;
} {
  if (runtime?.isStarting) return { status: "starting", label: "启动中" };
  if (runtime?.session) return { status: "running", label: "运行中" };
  return { status: "stopped", label: "已停止" };
}

function createEqualWeights(count: number) {
  return Array.from({ length: Math.max(1, count) }, () => 1);
}

function formatGridWeights(weights: number[]) {
  return weights.map((weight) => `minmax(0, ${Math.max(0.2, weight).toFixed(4)}fr)`).join(" ");
}

function normalizeGridWeights(weights: number[], count: number) {
  return weights.length === count ? weights : createEqualWeights(count);
}

function getResizeBoundaryPercent(weights: number[], index: number) {
  const total = weights.reduce((sum, weight) => sum + weight, 0) || 1;
  const offset = weights.slice(0, index + 1).reduce((sum, weight) => sum + weight, 0);
  return (offset / total) * 100;
}

function resizeAdjacentWeights(startSizes: number[], index: number, delta: number, containerSize: number) {
  const total = startSizes.reduce((sum, size) => sum + size, 0) || 1;
  const deltaWeight = (delta / Math.max(1, containerSize)) * total;
  const minWeight = 0.35;
  const next = [...startSizes];
  const pairTotal = startSizes[index] + startSizes[index + 1];
  const first = Math.min(pairTotal - minWeight, Math.max(minWeight, startSizes[index] + deltaWeight));

  next[index] = first;
  next[index + 1] = pairTotal - first;

  return next;
}

function clampVisibleCount(tabCount: number) {
  return Math.max(1, Math.min(maxVisibleTerminals, tabCount));
}

function readStoredLayoutPreferences(): TerminalLayoutPreferences {
  try {
    const raw = window.localStorage.getItem(terminalLayoutStorageKey);
    if (!raw) return defaultLayoutPreferences;

    const parsed = JSON.parse(raw) as Partial<TerminalLayoutPreferences> | null;
    const displayMode = parsed?.displayMode === "tabs" ? "tabs" : "tiles";
    return { ...defaultLayoutPreferences, displayMode };
  } catch {
    return defaultLayoutPreferences;
  }
}

function cacheLayoutPreferences(preferences: TerminalLayoutPreferences) {
  window.localStorage.setItem(
    terminalLayoutStorageKey,
    JSON.stringify({ displayMode: preferences.displayMode }),
  );
}

function getGridLayout(preferences: TerminalLayoutPreferences, tabCount: number): TerminalGridLayout {
  const visibleCount = preferences.displayMode === "tabs" ? 1 : clampVisibleCount(tabCount);

  if (preferences.displayMode === "tabs" || visibleCount === 1) {
    return {
      ...preferences,
      rows: 1,
      columns: 1,
      visibleCount,
    };
  }

  if (preferences.tileArrangement.kind === "rows") {
    return {
      ...preferences,
      rows: visibleCount,
      columns: 1,
      visibleCount,
    };
  }

  if (preferences.tileArrangement.kind === "columnStack" && visibleCount >= 3) {
    return {
      ...preferences,
      rows: 2,
      columns: visibleCount - 1,
      visibleCount,
    };
  }

  if (preferences.tileArrangement.kind === "rowSplit" && visibleCount >= 3) {
    const bottomCount = Math.min(visibleCount - 1, Math.max(1, preferences.tileArrangement.bottomTabIds.length));
    return {
      ...preferences,
      rows: 2,
      columns: Math.max(visibleCount - bottomCount, bottomCount),
      visibleCount,
    };
  }

  if (preferences.tileArrangement.kind === "auto" && visibleCount >= 4) {
    const columns = Math.ceil(Math.sqrt(visibleCount));
    const rows = Math.ceil(visibleCount / columns);
    return {
      ...preferences,
      rows,
      columns,
      visibleCount,
    };
  }

  return {
    ...preferences,
    rows: 1,
    columns: visibleCount,
    visibleCount,
  };
}

function getGridCellStyle(
  tabId: string,
  visibleTabs: TerminalTab[],
  layout: TerminalGridLayout,
): CSSProperties | undefined {
  if (layout.displayMode !== "tiles") {
    return undefined;
  }

  if (layout.tileArrangement.kind === "rowSplit") {
    const bottomTabIdSet = new Set(layout.tileArrangement.bottomTabIds);
    const visibleBottomTabs = visibleTabs.filter((tab) => bottomTabIdSet.has(tab.id));
    if (layout.visibleCount < 3 || visibleBottomTabs.length === 0) {
      return undefined;
    }

    const bottomTabs = visibleBottomTabs.length >= layout.visibleCount ? [visibleBottomTabs[0]] : visibleBottomTabs;
    const topTabs = visibleTabs.filter((tab) => !bottomTabs.some((bottomTab) => bottomTab.id === tab.id));
    const isBottomTab = bottomTabs.some((tab) => tab.id === tabId);
    const rowTabs = isBottomTab ? bottomTabs : topTabs;
    const index = rowTabs.findIndex((tab) => tab.id === tabId);
    if (index < 0) return undefined;

    const span = Math.max(1, Math.floor(layout.columns / rowTabs.length));
    const start = index * span + 1;
    const end = index === rowTabs.length - 1 ? -1 : start + span;
    return {
      gridColumn: end === -1 ? `${start} / -1` : `${start} / ${end}`,
      gridRow: isBottomTab ? "2" : "1",
    };
  }

  if (layout.tileArrangement.kind !== "columnStack") {
    return undefined;
  }

  const { anchorTabId, dockedTabId, dockedBefore, stackColumn } = layout.tileArrangement;
  if (
    layout.visibleCount < 3 ||
    !visibleTabs.some((tab) => tab.id === anchorTabId) ||
    !visibleTabs.some((tab) => tab.id === dockedTabId)
  ) {
    return undefined;
  }

  if (tabId === anchorTabId || tabId === dockedTabId) {
    const column = stackColumn === "left" ? 1 : layout.columns;
    const row = tabId === dockedTabId ? (dockedBefore ? 1 : 2) : dockedBefore ? 2 : 1;
    return {
      gridColumn: String(column),
      gridRow: String(row),
    };
  }

  const fillerTabs = visibleTabs.filter((tab) => tab.id !== anchorTabId && tab.id !== dockedTabId);
  const fillerIndex = fillerTabs.findIndex((tab) => tab.id === tabId);
  if (fillerIndex < 0) return undefined;

  const column = stackColumn === "left" ? fillerIndex + 2 : fillerIndex + 1;
  return {
    gridColumn: String(column),
    gridRow: "1 / -1",
  };
}

export function TerminalPane({
  mobileHeaderStart,
  mobileHeaderEnd,
  headerActions,
  activeProjectId,
  activeProjectName,
  activeProjectPath,
  appearance,
  commandRequest,
  sessionResumeRequest,
  terminalAttachRequest,
  controlRequest,
  onError,
  onControlStateChange,
  onProjectFocus,
}: TerminalPaneProps) {
  const nextTabIndexRef = useRef(2);
  const terminalHandlesRef = useRef<Record<string, TerminalSessionHandle | undefined>>({});
  const terminalTabsRef = useRef<HTMLDivElement | null>(null);
  const terminalTabElementsRef = useRef<Record<string, HTMLDivElement | null>>({});
  const terminalSurfaceRef = useRef<HTMLDivElement | null>(null);
  const terminalFitFrameRef = useRef<number | null>(null);
  const terminalFitSettleTimersRef = useRef<number[]>([]);
  const resizeDragRef = useRef<ResizeDragState | null>(null);
  const tileDragRef = useRef<TerminalTileDragState | null>(null);
  const lastRoutedCommandIdRef = useRef<number | null>(null);
  const lastSessionResumeRequestIdRef = useRef<number | null>(null);
  const lastTerminalAttachRequestIdRef = useRef<number | null>(null);
  const lastControlRequestIdRef = useRef<number | null>(null);
  const previousProjectIdRef = useRef(activeProjectId);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const allowNextComposerLineBreakRef = useRef(false);
  const suppressNextComposerLineBreakRef = useRef(false);
  const composerComposingRef = useRef(false);
  const [terminalTabs, setTerminalTabs] = useState<TerminalTabsState>(() =>
    createInitialTabs({ id: activeProjectId, name: activeProjectName, path: activeProjectPath }),
  );
  const [layoutPreferences, setLayoutPreferences] = useState<TerminalLayoutPreferences>(readStoredLayoutPreferences);
  const activeLayout = useMemo(
    () => getGridLayout(layoutPreferences, terminalTabs.tabs.length),
    [layoutPreferences, terminalTabs.tabs.length],
  );
  const [columnWeights, setColumnWeights] = useState(() => createEqualWeights(activeLayout.columns));
  const [rowWeights, setRowWeights] = useState(() => createEqualWeights(activeLayout.rows));
  const [isResizingLayout, setIsResizingLayout] = useState(false);
  const [isDraggingTile, setIsDraggingTile] = useState(false);
  const [dockTarget, setDockTarget] = useState<TerminalDockTarget | null>(null);
  const [tabRuntime, setTabRuntime] = useState<Record<string, TerminalSessionRuntime>>({});
  const [routedCommand, setRoutedCommand] = useState<{
    tabId: string;
    request: TerminalCommandRequest;
  } | null>(null);
  const [composerInputValue, setComposerInputValue] = useState("");
  const attachmentInputRef = useRef<HTMLInputElement>(null);
  const uploadControllerRef = useRef<AbortController | null>(null);
  const [uploadStatus, setUploadStatus] = useState('');
  const [isUploading, setIsUploading] = useState(false);
  const [uploadedAttachments, setUploadedAttachments] = useState<{ name: string; path: string; text: string }[]>([]);
  const draftAttachments = uploadedAttachments.filter(file => composerInputValue.includes(file.text));
  useEffect(() => {
    // The draft is authoritative, including keyboard deletion, Escape and Tab.
    setUploadedAttachments(current => {
      const remaining = current.filter(file => composerInputValue.includes(file.text));
      return remaining.length === current.length ? current : remaining;
    });
    if (!composerInputValue.trim() && !uploadControllerRef.current) setUploadStatus('');
  }, [composerInputValue]);
  useEffect(() => () => uploadControllerRef.current?.abort(), []);
  const [isComposerExpanded, setIsComposerExpanded] = useState(true);
  const renderColumnWeights = useMemo(
    () => normalizeGridWeights(columnWeights, activeLayout.columns),
    [activeLayout.columns, columnWeights],
  );
  const renderRowWeights = useMemo(
    () => normalizeGridWeights(rowWeights, activeLayout.rows),
    [activeLayout.rows, rowWeights],
  );
  const activeProjectBinding = useMemo(
    () => ({
      id: activeProjectId || null,
      name: activeProjectName || null,
      path: activeProjectPath || null,
    }),
    [activeProjectId, activeProjectName, activeProjectPath],
  );

  const activeRuntime = tabRuntime[terminalTabs.activeTabId];
  const hasComposerText = Boolean(composerInputValue.trim());
  const visibleTabs = useMemo(() => {
    if (activeLayout.displayMode === "tabs") {
      const activeTab = terminalTabs.tabs.find((tab) => tab.id === terminalTabs.activeTabId);
      return activeTab ? [activeTab] : terminalTabs.tabs.slice(0, 1);
    }

    const activeIndex = terminalTabs.tabs.findIndex((tab) => tab.id === terminalTabs.activeTabId);
    if (activeIndex < 0) return terminalTabs.tabs.slice(0, activeLayout.visibleCount);

    const pageStart =
      Math.floor(activeIndex / activeLayout.visibleCount) * activeLayout.visibleCount;
    return terminalTabs.tabs.slice(pageStart, pageStart + activeLayout.visibleCount);
  }, [activeLayout.displayMode, activeLayout.visibleCount, terminalTabs.activeTabId, terminalTabs.tabs]);
  const visibleTabIds = useMemo(() => new Set(visibleTabs.map((tab) => tab.id)), [visibleTabs]);

  function updateLayoutPreferences(nextPreferences: TerminalLayoutPreferences) {
    setLayoutPreferences(nextPreferences);
    focusComposer();
  }

  function focusComposer() {
    setIsComposerExpanded(true);
    window.setTimeout(() => composerInputRef.current?.focus(), 0);
  }

  function focusActiveTerminal() {
    const activeTerminal = terminalHandlesRef.current[terminalTabs.activeTabId];
    window.setTimeout(() => activeTerminal?.focus(), 0);
  }

  function submitComposerInput(inputValue = composerInputValue) {
    if (composerComposingRef.current || uploadControllerRef.current) return;
    const value = inputValue.trimEnd();
    if (!value) return;

    const rename = parseTabNameCommand(value);
    if (rename) {
      if (rename.error) { onError(rename.error); return; }
      setTerminalTabs(current => ({
        ...current,
        tabs: current.tabs.map(tab => {
          if (tab.id !== current.activeTabId) return tab;
          const sessionId = tabRuntime[tab.id]?.session?.sessionId;
          if (sessionId) saveSessionName(sessionId, {automatic:tab.automaticName || "",custom:rename.name,fromHistory:tab.automaticNameFromHistory});
          return {...tab,customName:rename.name};
        }),
      }));
      setComposerInputValue("");
      setUploadStatus("");
      focusComposer();
      return;
    }

    const activeTerminal = terminalHandlesRef.current[terminalTabs.activeTabId];
    if (!activeTerminal) return;

    activeTerminal.sendComposerInput(value);
    setComposerInputValue("");
    setUploadStatus('');
    focusComposer();
  }

  function sendComposerEnterToTerminal() {
    if (uploadControllerRef.current) return false;
    const activeTerminal = terminalHandlesRef.current[terminalTabs.activeTabId];
    if (!activeTerminal) return false;

    activeTerminal.sendRawInput("\r");
    return true;
  }

  function sendComposerNavigationKeyToTerminal(key: string) {
    if (composerInputValue.trim()) return false;
    if (!(key in composerTerminalNavigationInput)) return false;

    const activeTerminal = terminalHandlesRef.current[terminalTabs.activeTabId];
    if (!activeTerminal) return false;

    activeTerminal.sendRawInput(composerTerminalNavigationInput[key as ComposerTerminalNavigationKey]);
    return true;
  }

  function handleComposerInputKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if (event.defaultPrevented) return;
    if (event.nativeEvent.isComposing || composerComposingRef.current || event.keyCode === 229) return;

    if (event.key === "Escape") {
      event.preventDefault();
      if (composerInputValue) {
        setComposerInputValue("");
      } else {
        focusActiveTerminal();
      }
      return;
    }

    if (event.key.toLowerCase() === "c" && event.ctrlKey && !event.shiftKey && !event.altKey) {
      const target = event.currentTarget;
      const hasSelection = target.selectionStart !== target.selectionEnd;
      if (!hasSelection) {
        event.preventDefault();
        terminalHandlesRef.current[terminalTabs.activeTabId]?.interrupt();
      }
      return;
    }

    if (event.key === "Enter") {
      if (event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
        allowNextComposerLineBreakRef.current = true;
        return;
      }

      if (!event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
        event.preventDefault();
        event.stopPropagation();
        suppressNextComposerLineBreakRef.current = true;
        window.setTimeout(() => { suppressNextComposerLineBreakRef.current = false; }, 0);
        if (event.currentTarget.value.trim()) {
          submitComposerInput(event.currentTarget.value);
        } else {
          sendComposerEnterToTerminal();
        }
        return;
      }
    }

    if (
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey &&
      sendComposerNavigationKeyToTerminal(event.key)
    ) {
      event.preventDefault();
      return;
    }
  }

  function handleComposerBeforeInput(inputEvent: InputEvent) {
    if (inputEvent.isComposing || composerComposingRef.current) return;
    if (inputEvent.inputType !== "insertLineBreak" && inputEvent.inputType !== "insertParagraph") {
      return;
    }

    if (allowNextComposerLineBreakRef.current) {
      allowNextComposerLineBreakRef.current = false;
      return;
    }

    inputEvent.preventDefault();
    if (suppressNextComposerLineBreakRef.current) {
      suppressNextComposerLineBreakRef.current = false;
      return;
    }

    const input = inputEvent.currentTarget as HTMLTextAreaElement;
    if (input.value.trim()) {
      submitComposerInput(input.value);
    } else {
      sendComposerEnterToTerminal();
    }
  }

  // React's beforeinput polyfill does not reliably expose mobile inputType.
  useEffect(() => {
    const input = composerInputRef.current;
    if (!input) return;
    input.addEventListener("beforeinput", handleComposerBeforeInput);
    return () => input.removeEventListener("beforeinput", handleComposerBeforeInput);
  });

  useEffect(() => {
    const input = composerInputRef.current;
    if (!input || !isComposerExpanded) return;
    input.style.height = "auto";
    input.style.height = `${input.scrollHeight}px`;
  }, [composerInputValue, isComposerExpanded]);

  function sendComposerShortcut(key: string) {
    if (composerComposingRef.current || uploadControllerRef.current) return;
    const terminal = terminalHandlesRef.current[terminalTabs.activeTabId];
    if (!terminal) return;
    if (key === "\x03") {
      terminal.interrupt();
      return;
    }
    if (key === "\t" && composerInputValue) {
      if (/[\r\n]/.test(composerInputValue)) {
        insertComposerText("\t");
        return;
      }
      terminal.sendComposerInput(composerInputValue, "\t");
      setComposerInputValue("");
    } else {
      terminal.sendRawInput(key);
    }
  }

  function insertComposerText(text: string, target?: HTMLTextAreaElement | null) {
    if (!text) return;

    const input = target ?? composerInputRef.current;
    const selectionStart = input?.selectionStart ?? composerInputValue.length;
    const selectionEnd = input?.selectionEnd ?? selectionStart;
    const nextValue =
      composerInputValue.slice(0, selectionStart) + text + composerInputValue.slice(selectionEnd);
    const nextCursor = selectionStart + text.length;

    setComposerInputValue(nextValue);
    window.setTimeout(() => {
      composerInputRef.current?.focus();
      composerInputRef.current?.setSelectionRange(nextCursor, nextCursor);
    }, 0);
  }

  function handleComposerPaste(event: ReactClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(event.clipboardData.files);
    if (!files.length) return;

    event.preventDefault();
    event.stopPropagation();
    void addAttachments(files);
  }

  function removeDraftAttachment(path: string) {
    const file = uploadedAttachments.find(item => item.path === path);
    if (!file) return;
    setComposerInputValue(current => current.split(file.text + ' ').join('').split(file.text).join(''));
    setUploadedAttachments(current => current.filter(item => item.path !== path));
  }

  async function addAttachments(files: File[]) {
    if (!files.length || uploadControllerRef.current) return;
    if (files.length > 10 || files.some(file => file.size > 25 * 1024 * 1024)) {
      onError('每次最多选择 10 个文件，单个文件不能超过 25 MB');
      return;
    }
    const controller = new AbortController();
    uploadControllerRef.current = controller;
    setIsUploading(true);
    setIsComposerExpanded(true);
    try {
      for (const [index, file] of files.entries()) {
        const label = `上传 ${index + 1}/${files.length}：${file.name}`;
        setUploadStatus(label);
        const path = await uploadAttachment(file, percentage => setUploadStatus(`${label} · ${percentage}%`), controller.signal);
        if (controller.signal.aborted) return;
        const text = formatPastedImagePath(path);
        setUploadedAttachments(current => [...current, { name: file.name, path, text }]);
        // Keep text typed while the network request was in flight; never submit automatically.
        setComposerInputValue(current => current + (current && !/\s$/.test(current) ? ' ' : '') + text + ' ');
      }
      setUploadStatus('');
    } catch (error) {
      if (!controller.signal.aborted) {
        setUploadStatus('上传失败，已添加的文件和输入内容已保留');
        onError(String(error));
      }
    } finally {
      if (uploadControllerRef.current === controller) uploadControllerRef.current = null;
      if (!controller.signal.aborted) setIsUploading(false);
    }
  }

  function interruptActiveTerminal() {
    terminalHandlesRef.current[terminalTabs.activeTabId]?.interrupt();
    focusActiveTerminal();
  }

  function fitVisibleTerminals() {
    visibleTabs.forEach((tab) => terminalHandlesRef.current[tab.id]?.fit());
  }

  function clearTerminalFitTimers() {
    if (terminalFitFrameRef.current) {
      window.cancelAnimationFrame(terminalFitFrameRef.current);
      terminalFitFrameRef.current = null;
    }
    terminalFitSettleTimersRef.current.forEach((timer) => window.clearTimeout(timer));
    terminalFitSettleTimersRef.current = [];
  }

  function scheduleVisibleTerminalFit(withSettle = false) {
    if (terminalFitFrameRef.current) {
      window.cancelAnimationFrame(terminalFitFrameRef.current);
    }

    terminalFitFrameRef.current = window.requestAnimationFrame(() => {
      terminalFitFrameRef.current = null;
      fitVisibleTerminals();
    });

    if (!withSettle) return;

    terminalFitSettleTimersRef.current.forEach((timer) => window.clearTimeout(timer));
    terminalFitSettleTimersRef.current = [80, 180, 320].map((delay) =>
      window.setTimeout(fitVisibleTerminals, delay),
    );
  }

  function resetLayoutWeights() {
    setColumnWeights(createEqualWeights(activeLayout.columns));
    setRowWeights(createEqualWeights(activeLayout.rows));
    scheduleVisibleTerminalFit(true);
  }

  function startLayoutResize(
    axis: ResizeAxis,
    index: number,
    event: ReactPointerEvent<HTMLDivElement>,
  ) {
    if (event.button !== 0) return;

    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    resizeDragRef.current = {
      axis,
      index,
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startSizes: axis === "column" ? renderColumnWeights : renderRowWeights,
    };
    setIsResizingLayout(true);
  }

  function updateLayoutResize(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = resizeDragRef.current;
    const surface = terminalSurfaceRef.current;
    if (!drag || drag.pointerId !== event.pointerId || !surface) return;

    event.preventDefault();
    const rect = surface.getBoundingClientRect();
    if (drag.axis === "column") {
      const delta = event.clientX - drag.startClientX;
      setColumnWeights(resizeAdjacentWeights(drag.startSizes, drag.index, delta, rect.width));
    } else {
      const delta = event.clientY - drag.startClientY;
      setRowWeights(resizeAdjacentWeights(drag.startSizes, drag.index, delta, rect.height));
    }
    scheduleVisibleTerminalFit();
  }

  function finishLayoutResize(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = resizeDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;

    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // Pointer capture can already be released when the window loses focus.
    }
    resizeDragRef.current = null;
    setIsResizingLayout(false);
    scheduleVisibleTerminalFit(true);
  }

  function getDockTarget(clientX: number, clientY: number, draggedTabId: string): TerminalDockTarget | null {
    const surface = terminalSurfaceRef.current;
    if (surface && activeLayout.displayMode === "tiles" && activeLayout.visibleCount >= 3) {
      const surfaceRect = surface.getBoundingClientRect();
      const isInsideSurface =
        clientX >= surfaceRect.left &&
        clientX <= surfaceRect.right &&
        clientY >= surfaceRect.top &&
        clientY <= surfaceRect.bottom;
      if (isInsideSurface) {
        const yRatio = (clientY - surfaceRect.top) / Math.max(1, surfaceRect.height);
        if (yRatio < surfaceDockEdgeRatio) return { tabId: surfaceDockTargetId, zone: "top" };
        if (yRatio > 1 - surfaceDockEdgeRatio) return { tabId: surfaceDockTargetId, zone: "bottom" };
      }
    }

    const elements = Array.from(
      surface?.querySelectorAll<HTMLElement>(".terminal-cell.visible[data-tab-id]") ?? [],
    );

    for (const element of elements) {
      const tabId = element.dataset.tabId;
      if (!tabId || tabId === draggedTabId) continue;

      const rect = element.getBoundingClientRect();
      if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) {
        continue;
      }

      const xRatio = (clientX - rect.left) / Math.max(1, rect.width);
      const yRatio = (clientY - rect.top) / Math.max(1, rect.height);
      if (
        activeLayout.tileArrangement.kind === "rowSplit" &&
        activeLayout.tileArrangement.bottomTabIds.includes(tabId) &&
        yRatio > bottomRowJoinRatio
      ) {
        return { tabId: surfaceDockTargetId, zone: "bottom" };
      }

      if (yRatio < tileDockEdgeRatio) return { tabId, zone: "top" };
      if (yRatio > 1 - tileDockEdgeRatio) return { tabId, zone: "bottom" };
      if (xRatio < tileDockEdgeRatio) return { tabId, zone: "left" };
      if (xRatio > 1 - tileDockEdgeRatio) return { tabId, zone: "right" };
      return { tabId, zone: "center" };
    }

    return null;
  }

  function reorderTabsForDock(current: TerminalTab[], draggedTabId: string, target: TerminalDockTarget) {
    if (draggedTabId === target.tabId) return current;

    const draggedIndex = current.findIndex((tab) => tab.id === draggedTabId);
    if (draggedIndex < 0) return current;

    const tabs = [...current];
    const [draggedTab] = tabs.splice(draggedIndex, 1);
    if (target.tabId === surfaceDockTargetId) {
      const insertIndex = target.zone === "top" ? 0 : tabs.length;
      tabs.splice(insertIndex, 0, draggedTab);
      return tabs;
    }

    if (!tabs.some((tab) => tab.id === target.tabId)) return current;

    const nextTargetIndex = tabs.findIndex((tab) => tab.id === target.tabId);
    const insertIndex = target.zone === "right" || target.zone === "bottom" ? nextTargetIndex + 1 : nextTargetIndex;
    tabs.splice(insertIndex, 0, draggedTab);
    return tabs;
  }

  function getArrangementForDock(draggedTabId: string, target: TerminalDockTarget): TerminalTileArrangement {
    if (target.tabId === surfaceDockTargetId && (target.zone === "top" || target.zone === "bottom")) {
      if (target.zone === "top") {
        return {
          kind: "rowSplit",
          bottomTabIds: terminalTabs.tabs
            .filter((tab) => tab.id !== draggedTabId)
            .map((tab) => tab.id),
        };
      }

      const currentArrangement = layoutPreferences.tileArrangement;
      const currentBottomTabIds =
        currentArrangement.kind === "rowSplit" ? currentArrangement.bottomTabIds : [];
      const maxBottomCount = Math.max(1, Math.min(maxVisibleTerminals, terminalTabs.tabs.length) - 1);
      const bottomTabIds = [
        ...currentBottomTabIds.filter((tabId) => tabId !== draggedTabId),
        draggedTabId,
      ].slice(-maxBottomCount);
      return { kind: "rowSplit", bottomTabIds };
    }

    if (target.zone === "top" || target.zone === "bottom") {
      return {
        kind: "columnStack",
        anchorTabId: target.tabId,
        dockedTabId: draggedTabId,
        dockedBefore: target.zone === "top",
        stackColumn: "right",
      };
    }

    if (target.zone === "center") {
      return { kind: "auto" };
    }

    return { kind: "columns" };
  }

  function applyDockTarget(draggedTabId: string, target: TerminalDockTarget) {
    setTerminalTabs((current) => ({
      tabs: reorderTabsForDock(current.tabs, draggedTabId, target),
      activeTabId: draggedTabId,
    }));
    setLayoutPreferences((current) => ({
      ...current,
      displayMode: "tiles",
      tileArrangement: getArrangementForDock(draggedTabId, target),
    }));
    window.setTimeout(() => scheduleVisibleTerminalFit(true), 0);
  }

  function startTileDrag(tabId: string, event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || layoutPreferences.displayMode !== "tiles" || terminalTabs.tabs.length <= 1) return;

    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    tileDragRef.current = {
      tabId,
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      dragging: false,
      target: null,
    };
  }

  function updateTileDrag(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = tileDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;

    event.preventDefault();
    const deltaX = Math.abs(event.clientX - drag.startClientX);
    const deltaY = Math.abs(event.clientY - drag.startClientY);
    if (!drag.dragging && Math.max(deltaX, deltaY) < tileDragActivationDistance) return;

    const target = getDockTarget(event.clientX, event.clientY, drag.tabId);
    const nextDragging = true;
    if (drag.dragging && drag.target?.tabId === target?.tabId && drag.target?.zone === target?.zone) {
      return;
    }

    tileDragRef.current = {
      ...drag,
      dragging: nextDragging,
      target,
    };
    if (!drag.dragging) {
      setIsDraggingTile(true);
    }
    setDockTarget(target);
  }

  function finishTileDrag(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = tileDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;

    event.preventDefault();
    event.stopPropagation();
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // Pointer capture can already be released when the window loses focus.
    }

    tileDragRef.current = null;
    setIsDraggingTile(false);
    setDockTarget(null);
    if (drag.dragging && drag.target) {
      applyDockTarget(drag.tabId, drag.target);
      return;
    }
    focusTerminal(drag.tabId, "terminal");
  }

  const updateRuntime = useCallback((tabId: string, runtime: TerminalSessionRuntime) => {
    setTabRuntime((current) => ({
      ...current,
      [tabId]: runtime,
    }));
    setTerminalTabs(current => {
      let changed = false;
      const tabs = current.tabs.map(tab => {
        if (tab.id !== tabId) return tab;
        const id = runtime.session?.sessionId;
        const saved = id ? readSessionName(id) : null;
        const reported = runtime.windowTitle === null ? null : sessionNameFromTitle(runtime.windowTitle, tab.projectName, runtime.session?.cwd || tab.projectPath);
        const fromHistory = tab.automaticNameFromHistory ?? saved?.fromHistory ?? false;
        const previousName = tab.automaticName ?? saved?.automatic ?? "";
        // An unnamed Codex startup title is just the project; the exact clicked
        // history label is still useful until a real session name takes over.
        const automaticName = reported === "" && fromHistory ? previousName : reported ?? previousName;
        const automaticNameFromHistory = reported ? false : fromHistory;
        const customName = tab.customName === undefined ? saved?.custom ?? null : tab.customName;
        if (id) saveSessionName(id, {automatic:automaticName,custom:customName,fromHistory:automaticNameFromHistory});
        if (automaticName === (tab.automaticName || "") && customName === tab.customName
          && automaticNameFromHistory === tab.automaticNameFromHistory) return tab;
        changed = true;
        return {...tab,automaticName,customName,automaticNameFromHistory};
      });
      return changed ? {...current,tabs} : current;
    });
  }, []);

  useEffect(() => {
    cacheLayoutPreferences(layoutPreferences);
  }, [layoutPreferences]);

  useEffect(() => {
    onControlStateChange?.({
      sessionId: activeRuntime?.session?.sessionId ?? null,
      backgroundSupported: typeof activeRuntime?.session?.keepAlive === "boolean",
      backgroundBusy: activeRuntime?.backgroundBusy ?? false,
      keepAlive: activeRuntime?.session?.keepAlive ?? false,
      displayMode: layoutPreferences.displayMode,
      canInterrupt: Boolean(activeRuntime?.session),
      canRestart: !activeRuntime?.isStarting,
      canStop: Boolean(activeRuntime?.session),
    });
  }, [activeRuntime?.isStarting, activeRuntime?.session, activeRuntime?.backgroundBusy, layoutPreferences.displayMode, onControlStateChange]);

  useEffect(() => {
    if (!controlRequest || lastControlRequestIdRef.current === controlRequest.id) return;

    lastControlRequestIdRef.current = controlRequest.id;
    switch (controlRequest.action) {
      case "new-tab":
        addTerminalTab();
        break;
      case "toggle-background":
        void terminalHandlesRef.current[terminalTabs.activeTabId]?.setBackground(!activeRuntime?.session?.keepAlive);
        break;
      case "show-tabs":
        setLayoutPreferences({ ...layoutPreferences, displayMode: "tabs" });
        break;
      case "show-tiles":
        setLayoutPreferences({ ...layoutPreferences, displayMode: "tiles" });
        break;
      case "interrupt":
        interruptActiveTerminal();
        break;
      case "restart":
        restartActiveTerminal();
        break;
      case "stop":
        stopActiveTerminal();
        break;
    }
  }, [controlRequest?.id]);

  useEffect(() => {
    if (previousProjectIdRef.current === activeProjectId) return;

    previousProjectIdRef.current = activeProjectId;
    setRoutedCommand(null);

    setTerminalTabs((current) => {
      if (!activeProjectId) return current;

      const focusedProjectTabId = getTabIdForProjectFocus(
        current.tabs,
        current.activeTabId,
        activeProjectId,
      );
      if (focusedProjectTabId) {
        return {
          ...current,
          activeTabId: focusedProjectTabId,
        };
      }

      const activeTab = current.tabs.find((tab) => tab.id === current.activeTabId);
      if (activeTab && !activeTab.projectId) {
        const activeTabIndex = current.tabs.findIndex((tab) => tab.id === current.activeTabId);
        const tabs = current.tabs.map((tab, index) =>
          tab.id === current.activeTabId ? bindTerminalTab(tab, index + 1, activeProjectBinding) : tab,
        );
        return {
          tabs,
          activeTabId: tabs[activeTabIndex].id,
        };
      }

      const tab = createTerminalTab(nextTabIndexRef.current, activeProjectBinding);
      nextTabIndexRef.current += 1;
      return {
        tabs: [...current.tabs, tab],
        activeTabId: tab.id,
      };
    });
  }, [activeProjectBinding, activeProjectId]);

  useEffect(() => {
    if (!commandRequest || lastRoutedCommandIdRef.current === commandRequest.id) return;

    lastRoutedCommandIdRef.current = commandRequest.id;
    setRoutedCommand({
      tabId: terminalTabs.activeTabId,
      request: commandRequest,
    });
  }, [commandRequest, terminalTabs.activeTabId]);

  useEffect(() => {
    if (
      !sessionResumeRequest ||
      lastSessionResumeRequestIdRef.current === sessionResumeRequest.id ||
      activeProjectId !== sessionResumeRequest.projectId
    ) {
      return;
    }

    lastSessionResumeRequestIdRef.current = sessionResumeRequest.id;
    const historySessionId = sessionResumeRequest.sessionId.trim().toLowerCase();
    if (!isUuid(historySessionId)) {
      onError("历史会话编号无效");
      return;
    }
    const activeTerminal = terminalHandlesRef.current[terminalTabs.activeTabId];
    const target = getHistoryTarget(terminalTabs, sessionResumeRequest.projectId, historySessionId,
      activeTerminal?.canResumeInShell() ?? false);
    if (target.action === "focus") {
      setTerminalTabs(current => ({ ...current, activeTabId: target.tabId }));
      return;
    }
    const history = {
      historySessionId,
      automaticName: sessionResumeRequest.title || "",
      automaticNameFromHistory: true,
    };
    if (target.action === "resume" && activeTerminal) {
      setTerminalTabs(current => ({ ...current, tabs: current.tabs.map(tab =>
        tab.id === target.tabId ? { ...tab, ...history } : tab) }));
      activeTerminal.resumeInShell(historySessionId);
      return;
    }
    const tab = { ...createTerminalTab(nextTabIndexRef.current++, activeProjectBinding), ...history };
    setTerminalTabs(current => ({ tabs: [...current.tabs, tab], activeTabId: tab.id }));
  }, [activeProjectId, activeProjectBinding, onError, sessionResumeRequest, terminalTabs]);

  const clearHistorySession = useCallback((tabId: string) => {
    setTerminalTabs(current => {
      if (!current.tabs.some(tab => tab.id === tabId && tab.historySessionId)) return current;
      return { ...current, tabs: current.tabs.map(tab => tab.id === tabId ? { ...tab, historySessionId: undefined } : tab) };
    });
  }, []);

  useEffect(() => {
    if (!terminalAttachRequest || lastTerminalAttachRequestIdRef.current === terminalAttachRequest.id) return;
    lastTerminalAttachRequestIdRef.current = terminalAttachRequest.id;
    const session = terminalAttachRequest.session;
    const existing = terminalTabs.tabs.find(tab => tabRuntime[tab.id]?.session?.sessionId === session.sessionId
      || (tab.attachSessionId === session.sessionId && tabRuntime[tab.id]?.isStarting));
    if (existing) {
      focusTerminal(existing.id, "none");
      return;
    }
    const name = session.cwd.replace(/\\/g, "/").split("/").filter(Boolean).pop() || "终端";
    const tab = createTerminalTab(nextTabIndexRef.current++, { id: session.projectId, name, path: session.cwd });
    tab.attachSessionId = session.sessionId;
    const savedName = readSessionName(session.sessionId);
    if (savedName) { tab.automaticName = savedName.automatic; tab.customName = savedName.custom; tab.automaticNameFromHistory = savedName.fromHistory; }
    setTerminalTabs(current => ({ tabs: [...current.tabs, tab], activeTabId: tab.id }));
  }, [terminalAttachRequest]);

  useEffect(() => {
    terminalTabElementsRef.current[terminalTabs.activeTabId]?.scrollIntoView({
      block: "nearest",
      inline: "nearest",
      behavior: "smooth",
    });
    const strip = terminalTabsRef.current;
    if (!strip) return;
    const observer = new ResizeObserver(() => {
      if (strip.clientWidth === 0) return;
      // The background entry and folding can reduce the space for tabs.
      terminalTabElementsRef.current[terminalTabs.activeTabId]?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
    observer.observe(strip);
    return () => observer.disconnect();
  }, [terminalTabs.activeTabId, terminalTabs.tabs.length]);

  useEffect(() => {
    scheduleVisibleTerminalFit(true);
  }, [layoutPreferences]);

  useEffect(() => {
    setColumnWeights(createEqualWeights(activeLayout.columns));
    setRowWeights(createEqualWeights(activeLayout.rows));
    scheduleVisibleTerminalFit(true);
  }, [activeLayout.columns, activeLayout.rows]);

  useEffect(() => () => clearTerminalFitTimers(), []);

  function addTerminalTab() {
    const tab = createTerminalTab(nextTabIndexRef.current, activeProjectBinding);
    nextTabIndexRef.current += 1;

    setTerminalTabs((current) => ({
      tabs: [...current.tabs, tab],
      activeTabId: tab.id,
    }));
    focusComposer();
  }

  function closeTerminalTab(tabId: string) {
    const closingIndex = terminalTabs.tabs.findIndex((tab) => tab.id === tabId);
    if (closingIndex < 0) return;

    void terminalHandlesRef.current[tabId]?.stopSession();
    setTabRuntime((current) => {
      const next = { ...current };
      delete next[tabId];
      return next;
    });
    setRoutedCommand((current) => (current?.tabId === tabId ? null : current));

    if (terminalTabs.tabs.length <= 1) {
      if (terminalTabs.activeTabId === tabId) {
        focusComposer();
      }
      return;
    }

    const isClosingActiveTab = terminalTabs.activeTabId === tabId;
    const tabs = terminalTabs.tabs.filter((tab) => tab.id !== tabId);
    const fallbackTab = tabs[Math.max(0, closingIndex - 1)] ?? tabs[0];
    const activeTabId = isClosingActiveTab ? fallbackTab.id : terminalTabs.activeTabId;

    setTerminalTabs({ tabs, activeTabId });
    if (isClosingActiveTab && fallbackTab.projectId && fallbackTab.projectId !== activeProjectId) {
      void onProjectFocus?.(fallbackTab.projectId);
    }

    window.setTimeout(() => scheduleVisibleTerminalFit(true), 0);
  }

  function restartActiveTerminal() {
    setTerminalTabs(current => ({...current,tabs:current.tabs.map(tab => tab.id === current.activeTabId ? {...tab,automaticName:"",automaticNameFromHistory:false} : tab)}));
    void terminalHandlesRef.current[terminalTabs.activeTabId]?.restartSession();
  }

  function stopActiveTerminal() {
    void terminalHandlesRef.current[terminalTabs.activeTabId]?.stopSession();
  }

  function focusTerminal(tabId: string, target: TerminalFocusTarget = "terminal") {
    const tab = terminalTabs.tabs.find((item) => item.id === tabId);
    setTerminalTabs((current) => ({
      ...current,
      activeTabId: tabId,
    }));
    if (tab?.projectId && tab.projectId !== activeProjectId) {
      onProjectFocus?.(tab.projectId);
    }

    if (target === "composer") {
      focusComposer();
      return;
    }

    if (target === "terminal") {
      window.setTimeout(() => terminalHandlesRef.current[tabId]?.focus(), 0);
    }
  }

  return (
    <section className={`terminal-pane ${visibleTabs.length > 1 ? "multiple-visible" : "single-visible"}`}>
      <header className="terminal-bar">
        <div className="terminal-mobile-action">{mobileHeaderStart}</div>
        <div className="terminal-tab-strip">
          <strong className="terminal-bar-title">终端瓦片</strong>
          <div
            className="terminal-tabs"
            ref={terminalTabsRef}
            role="tablist"
            aria-label="终端列表"
            onWheel={(event) => {
              const tabs = terminalTabsRef.current;
              if (!tabs || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;

              tabs.scrollLeft += event.deltaY;
              event.preventDefault();
            }}
          >
            {terminalTabs.tabs.map((tab) => {
              const runtime = tabRuntime[tab.id];
              const isActive = tab.id === terminalTabs.activeTabId;
              const { status } = getTerminalRuntimeStatus(runtime);
              const name = tab.customName || tab.automaticName;
              const title = name ? (tab.projectName ? tab.projectName + " · " : "") + name : tab.title;

              return (
                <div
                  className={`terminal-tab ${isActive ? "active" : ""}`}
                  key={tab.id}
                  ref={(element) => {
                    terminalTabElementsRef.current[tab.id] = element;
                  }}
                >
                  <button
                    className={"terminal-tab-main" + (name ? " has-session-name" : "")}
                    role="tab"
                    aria-selected={isActive}
                    aria-label={title}
                    title={title + "\n" + (runtime?.session?.cwd || tab.projectPath || "")}
                    onClick={() => focusTerminal(tab.id)}
                  >
                    <span className={`terminal-tab-dot ${status}`} />
                    <SessionTitle project={tab.projectName} name={name} fallback={tab.title} />
                  </button>
                  <button
                    className="terminal-tab-close"
                    title="关闭终端"
                    onClick={(event) => {
                      event.stopPropagation();
                      closeTerminalTab(tab.id);
                    }}
                  >
                    <X size={12} />
                  </button>
                </div>
              );
            })}
          </div>
          <button className="terminal-tab-add" title="新建终端" onClick={addTerminalTab}>
            <Plus size={14} />
          </button>
        </div>

        {headerActions}
        <div className="terminal-mobile-action">{mobileHeaderEnd}</div>
      </header>

      <div
        className={`terminal-surface ${isResizingLayout ? "resizing" : ""} ${isDraggingTile ? "tile-dragging" : ""}`}
        ref={terminalSurfaceRef}
        style={{
          gridTemplateColumns: formatGridWeights(renderColumnWeights),
          gridTemplateRows: formatGridWeights(renderRowWeights),
        } as CSSProperties}
      >
        {terminalTabs.tabs.map((tab) => {
          const runtime = tabRuntime[tab.id];
          const { status, label } = getTerminalRuntimeStatus(runtime);
          const cwd = runtime?.session?.cwd || tab.projectPath;
          const tabDockTarget = dockTarget?.tabId === tab.id ? dockTarget : null;
          const shouldShowDockCue = Boolean(tabDockTarget && tabDockTarget.zone !== "center");
          const name = tab.customName || tab.automaticName;
          const title = name ? (tab.projectName ? tab.projectName + " · " : "") + name : tab.title;

          return (
            <div
              className={`terminal-cell ${tab.id === terminalTabs.activeTabId ? "active" : ""} ${
                visibleTabIds.has(tab.id) ? "visible" : ""
              } ${tileDragRef.current?.tabId === tab.id ? "dragging" : ""} ${
                shouldShowDockCue ? `dock-target dock-${tabDockTarget?.zone}` : ""
              }`}
              data-tab-id={tab.id}
              key={tab.id}
              style={getGridCellStyle(tab.id, visibleTabs, activeLayout)}
              onPointerDown={(event) => {
                // Let xterm retain pointer capture while dragging its scrollbar.
                // Refocusing the input here can trigger a TUI focus redraw.
                if (event.target instanceof Element && event.target.closest(".terminal-cell-header")) return;
                const preserveFocus = event.pointerType === "touch" ||
                  (event.target instanceof Element && Boolean(event.target.closest("button, .scrollbar, .terminal-quick-scroll")));
                focusTerminal(tab.id, preserveFocus ? "none" : "terminal");
              }}
            >
              <div
                className="terminal-cell-header"
                title="拖动调整瓦片位置"
                onMouseDown={(event) => event.stopPropagation()}
                onPointerCancel={finishTileDrag}
                onPointerDown={(event) => startTileDrag(tab.id, event)}
                onPointerMove={updateTileDrag}
                onPointerUp={finishTileDrag}
              >
                <span className="terminal-cell-meta">
                  <span className="terminal-cell-title" title={title}>
                    <span className={`terminal-cell-status ${status}`} />
                    <SessionTitle project={tab.projectName} name={name} fallback={tab.title} />
                  </span>
                  {status !== "stopped" && (
                    <span className={`terminal-cell-state ${status}`}>{label}</span>
                  )}
                </span>
                <span className="terminal-cell-path" title={cwd || "未绑定项目目录"}>
                  {formatTerminalPath(cwd)}
                </span>
                <button
                  className="terminal-cell-close"
                  title="关闭此终端"
                  onClick={(event) => {
                    event.stopPropagation();
                    closeTerminalTab(tab.id);
                  }}
                  onPointerDown={(event) => event.stopPropagation()}
                >
                  <X size={12} />
                </button>
                {shouldShowDockCue && tabDockTarget && (
                  <span className="terminal-dock-hint">{dockZoneLabels[tabDockTarget.zone]}</span>
                )}
              </div>
              <TerminalSessionView
                ref={(handle) => {
                  if (handle) {
                    terminalHandlesRef.current[tab.id] = handle;
                  } else {
                    delete terminalHandlesRef.current[tab.id];
                  }
                }}
                tabId={tab.id}
                isActive={tab.id === terminalTabs.activeTabId}
                isVisible={visibleTabIds.has(tab.id)}
                activeProjectId={tab.projectId || null}
                attachSessionId={tab.attachSessionId}
                initialHistorySessionId={tab.historySessionId}
                onHistorySessionEnd={clearHistorySession}
                appearance={appearance}
                commandRequest={routedCommand?.tabId === tab.id ? routedCommand.request : null}
                onError={onError}
                onRuntimeChange={updateRuntime}
                onPasteSelection={text => {
                  focusTerminal(tab.id, "none");
                  setIsComposerExpanded(true);
                  insertComposerText(text);
                }}
              />
            </div>
          );
        })}
        {dockTarget?.tabId === surfaceDockTargetId && (
          <div className={`terminal-surface-dock-preview ${dockTarget.zone}`}>
            {dockZoneLabels[dockTarget.zone]}
          </div>
        )}
        {activeLayout.columns > 1 &&
          renderColumnWeights.slice(0, -1).map((_, index) => (
            <div
              aria-label="调整终端列宽"
              aria-orientation="vertical"
              className="terminal-resize-handle column"
              key={`column-${index}`}
              role="separator"
              style={{
                left: `calc(10px + (100% - 20px) * ${getResizeBoundaryPercent(renderColumnWeights, index) / 100})`,
              }}
              title="拖动调整列宽，双击重置"
              onDoubleClick={resetLayoutWeights}
              onPointerCancel={finishLayoutResize}
              onPointerDown={(event) => startLayoutResize("column", index, event)}
              onPointerMove={updateLayoutResize}
              onPointerUp={finishLayoutResize}
            />
          ))}
        {activeLayout.rows > 1 &&
          renderRowWeights.slice(0, -1).map((_, index) => (
            <div
              aria-label="调整终端行高"
              aria-orientation="horizontal"
              className="terminal-resize-handle row"
              key={`row-${index}`}
              role="separator"
              style={{
                top: `calc(10px + (100% - 20px) * ${getResizeBoundaryPercent(renderRowWeights, index) / 100})`,
              }}
              title="拖动调整行高，双击重置"
              onDoubleClick={resetLayoutWeights}
              onPointerCancel={finishLayoutResize}
              onPointerDown={(event) => startLayoutResize("row", index, event)}
              onPointerMove={updateLayoutResize}
              onPointerUp={finishLayoutResize}
            />
          ))}
      </div>

      <div className={`terminal-composer-area ${isComposerExpanded ? "expanded" : ""}`}>
        <div className="terminal-composer-heading">
        <button
          aria-controls="terminal-composer-form"
          aria-expanded={isComposerExpanded}
          className="terminal-composer-toggle"
          onClick={() => setIsComposerExpanded((expanded) => !expanded)}
          title={isComposerExpanded ? "收起辅助输入区" : "展开辅助输入区"}
          type="button"
        >
          <span>辅助输入</span>
          {isComposerExpanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
        </button>
        <button type="button" className="terminal-attachment-button" aria-label="添加文件或图片"
          title="选择文件或图片，单个不超过 25 MB" disabled={isUploading}
          onClick={() => attachmentInputRef.current?.click()}>
          <Paperclip size={16} /><span>添加文件</span>
        </button>
        <input ref={attachmentInputRef} type="file" multiple hidden aria-label="选择附件"
          onChange={event => { const files = Array.from(event.target.files ?? []); event.target.value = ''; void addAttachments(files); }} />
        </div>
        {uploadStatus && <div className="terminal-upload-status" role="status" aria-live="polite">{uploadStatus}</div>}
        {draftAttachments.length > 0 && <>
          <div className="terminal-upload-status terminal-attachment-count" role="status" aria-live="polite">
            待发送 {draftAttachments.length} 个附件
          </div>
          <ul className="terminal-draft-attachments" aria-label="待发送附件">
            {draftAttachments.map(file => <li className="terminal-draft-attachment" key={file.path}>
              <span className="terminal-draft-attachment-name" title={file.name}>{file.name}</span>
              <button type="button" aria-label={'移除附件：' + file.name} title="从本次消息移除"
                onClick={() => removeDraftAttachment(file.path)}><X size={16} aria-hidden="true" /></button>
            </li>)}
          </ul>
        </>}
        <form
          aria-label="对话输入"
          className="terminal-composer"
          hidden={!isComposerExpanded}
          id="terminal-composer-form"
          aria-busy={isUploading}
          onDragOver={event => { if (Array.from(event.dataTransfer.types).includes('Files')) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; } }}
          onDrop={event => {
            const files = Array.from(event.dataTransfer.files);
            if (!files.length) return;
            event.preventDefault(); event.stopPropagation(); void addAttachments(files);
          }}
          onSubmit={(event) => {
            event.preventDefault();
            if (hasComposerText) submitComposerInput();
            else if (!composerComposingRef.current) sendComposerEnterToTerminal();
          }}
        >
          <textarea
            ref={composerInputRef}
            className="terminal-composer-input"
            aria-label="输入内容"
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            enterKeyHint="send"
            placeholder="输入给当前会话"
            rows={1}
            spellCheck={false}
            value={composerInputValue}
            onChange={(event) => setComposerInputValue(event.target.value)}
            onCompositionStart={() => { composerComposingRef.current = true; }}
            onCompositionEnd={() => { composerComposingRef.current = false; }}
            onKeyUp={(event) => {
              if (event.key === "Enter") allowNextComposerLineBreakRef.current = false;
            }}
            onBlur={() => {
              composerComposingRef.current = false;
              allowNextComposerLineBreakRef.current = false;
            }}
            onKeyDownCapture={handleComposerInputKeyDown}
            onKeyDown={handleComposerInputKeyDown}
            onPaste={handleComposerPaste}
          />
          <button
            className="terminal-composer-send"
            disabled={isUploading}
            aria-label={hasComposerText ? "发送" : "回车确认"}
            title={hasComposerText ? "发送" : "回车确认"}
            onPointerDown={(event) => event.preventDefault()}
            type="submit"
          >
            <ArrowUp size={18} />
          </button>
          <div className="terminal-composer-keys" role="group" aria-label="终端快捷键">
            <button type="button" className="terminal-keyboard-attachment"
              aria-label="添加文件或图片" title="选择文件或图片，单个不超过 25 MB" disabled={isUploading}
              onPointerDown={event => event.preventDefault()}
              onClick={() => attachmentInputRef.current?.click()}>
              <Paperclip size={16} aria-hidden="true" />
            </button>
            {[
              ["Tab", "\t", "补全命令"],
              ["Esc", "\x1b", "退出或取消"],
              ["↑", "\x1b[A", "上方向键"],
              ["↓", "\x1b[B", "下方向键"],
              ["←", "\x1b[D", "左方向键"],
              ["→", "\x1b[C", "右方向键"],
              ["PgUp", "\x1b[5~", "向上翻页"],
              ["PgDn", "\x1b[6~", "向下翻页"],
              ["Ctrl+C", "\x03", "中断当前命令"],
            ].map(([label, input, title]) => (
              <button key={label} type="button" title={title} aria-label={title}
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => sendComposerShortcut(input)}>
                {label}
              </button>
            ))}
          </div>
        </form>
      </div>
    </section>
  );
}
