import { TerminalQuickScroll, type ScrollPosition } from "./TerminalQuickScroll";
import { copyTerminalText } from "./terminalClipboard";
import { TerminalSelection } from "./TerminalSelection";
import { sessionNameFromTitle, stableTerminalTitle } from "./terminalTitle";
import { isEmptyShellPrompt } from "./terminalTabFocus";
import { TerminalProgramScroll, usesProgramScroll } from "./terminalProgramScroll";
import { terminalPerformance } from "./terminalPerformance";
import { FitAddon } from "@xterm/addon-fit";
import { TerminalCursorController } from "./terminalCursorController";
import { TerminalCursorOutputFilter } from "./terminalCursorOutputFilter";
import { TerminalImeAnchor } from "./terminalImeAnchor";
import { takeTerminalOutputBatch, terminalOutputChunkSize } from "./terminalOutputBatch";
import { Terminal as XTerm } from "@xterm/xterm";
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import "@xterm/xterm/css/xterm.css";
import { formatPastedImagePath, getClipboardImageItem, saveClipboardImage } from "./clipboardImages";
import { createClientId } from "./ids";
import { invoke, isTauriRuntime, listen, releaseServerSession } from "./tauriRuntime";
import { defaultTerminalFontFamily, getXtermTheme } from "./terminalThemes";
import type {
  TerminalAppearanceSettings,
  TerminalCommandRequest,
  TerminalExit,
  TerminalOutput,
  TerminalStarted,
} from "./types";

const outputChunkSize = terminalOutputChunkSize;
const outputCursorRevealDelayMs = 2400;
const tuiOutputCursorRevealDelayMs = 8000;
const resizeDebounceMs = 40;
const resizeSettleDelays = [80, 180, 360];
const terminalHostSizeEpsilon = 1;
const browserPreviewMessage =
  "Browser preview mode: native terminal sessions run only inside the Tauri app.";
const conversationOutputMergeWindowMs = 1200;
const maxConversationMessages = 160;
const maxConversationMessageChars = 12000;
const liveTuiSnapshotDebounceMs = 180;
const maxLiveTuiSnapshotChars = 6000;
const maxLiveTuiTranscriptChars = 32000;
const bracketedPasteSubmitDelayMs = 180;
const terminalTuiImeStabilizeHoldMs = 900;
const codexStatusWords = ["Working", "Thinking", "Reading", "Editing", "Running", "Inspecting"];
const tuiRenderDebugStorageKey = "code-terminal.tui-render-debug";
const lightTuiBackgroundAnsi = ["48", "2", "230", "237", "243"];
const ansi256ColorLevels = [0, 95, 135, 175, 215, 255];
const tuiRenderDebugEnabled = readTuiRenderDebugEnabled();
const tuiDebugFlushDelayMs = 120;
const tuiDebugTextPreviewChars = 220;

let tuiDebugLogReady: Promise<void> | null = null;
let tuiDebugLogPath: string | null = null;

function readTuiRenderDebugEnabled() {
  try {
    return window.localStorage.getItem(tuiRenderDebugStorageKey) === "1";
  } catch {
    return false;
  }
}

function ensureTuiDebugLogReady() {
  if (!tuiRenderDebugEnabled || !isTauriRuntime()) return Promise.resolve();
  if (!tuiDebugLogReady) {
    tuiDebugLogReady = invoke<string>("clear_tui_debug_log")
      .then((path) => {
        tuiDebugLogPath = path || null;
      })
      .catch(() => undefined);
  }

  return tuiDebugLogReady;
}

type ConversationRole = "user" | "terminal";
type ConversationMessageKind = "normal" | "tui";
type TerminalViewMode = "dialog" | "terminal";

interface TerminalTouchScrollState {
  touchId: number;
  startClientX: number;
  startClientY: number;
  lastClientY: number;
  accumulatedDelta: number;
  scrolling: boolean;
}

interface ConversationLine {
  text: string;
  muted?: boolean;
  role?: ConversationRole;
}

interface TerminalBufferCellSnapshot {
  getChars(): string;
  getWidth(): number;
  getFgColor(): number;
  isDim(): number;
  isFgPalette(): boolean;
  isFgRGB(): boolean;
}

interface TerminalBufferLineSnapshot {
  readonly length: number;
  getCell(x: number): TerminalBufferCellSnapshot | undefined;
}

interface ConversationMessage {
  id: string;
  role: ConversationRole;
  kind?: ConversationMessageKind;
  text: string;
  lines?: ConversationLine[];
  tuiGroupId?: string;
  createdAt: number;
  updatedAt: number;
}

interface TuiContextUsage {
  percent: number;
  mode: "left" | "used";
}

function getHexColorLuminance(value: string) {
  const match = value.match(/^#([0-9a-fA-F]{6})$/);
  if (!match) return 0;

  const color = Number.parseInt(match[1], 16);
  const red = (color >> 16) & 0xff;
  const green = (color >> 8) & 0xff;
  const blue = color & 0xff;
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function getAnsi256Color(index: number) {
  if (index < 0 || index > 255) return null;
  if (index === 0) return { red: 0, green: 0, blue: 0 };
  if (index === 8) return { red: 128, green: 128, blue: 128 };
  if (index < 16) return null;

  if (index < 232) {
    const colorIndex = index - 16;
    return {
      red: ansi256ColorLevels[Math.floor(colorIndex / 36)],
      green: ansi256ColorLevels[Math.floor((colorIndex % 36) / 6)],
      blue: ansi256ColorLevels[colorIndex % 6],
    };
  }

  const gray = 8 + (index - 232) * 10;
  return { red: gray, green: gray, blue: gray };
}

function isDarkBackgroundColor(red: number, green: number, blue: number) {
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  return luminance < 96 && (max - min <= 28 || max < 72);
}

function shouldUseLightTuiBackground(appearance: TerminalAppearanceSettings) {
  return appearance.preset === "daylight" || getHexColorLuminance(appearance.background) >= 210;
}

function mapLightThemeTuiBackgrounds(data: string, appearance: TerminalAppearanceSettings) {
  if (!shouldUseLightTuiBackground(appearance)) return data;

  return data.replace(/\x1b\[([0-9;:]*)m/g, (sequence, rawParams: string) => {
    const params = (rawParams || "0").split(/[;:]/);
    const nextParams: string[] = [];
    let changed = false;

    for (let index = 0; index < params.length; index += 1) {
      const param = Number(params[index] || 0);
      const mode = Number(params[index + 1]);

      if (param === 48 && mode === 5 && index + 2 < params.length) {
        const colorIndex = Number(params[index + 2]);
        const color = getAnsi256Color(colorIndex);
        if (color && isDarkBackgroundColor(color.red, color.green, color.blue)) {
          nextParams.push(...lightTuiBackgroundAnsi);
          index += 2;
          changed = true;
          continue;
        }
      }

      if (param === 48 && mode === 2 && index + 4 < params.length) {
        const red = Number(params[index + 2]);
        const green = Number(params[index + 3]);
        const blue = Number(params[index + 4]);
        if (isDarkBackgroundColor(red, green, blue)) {
          nextParams.push(...lightTuiBackgroundAnsi);
          index += 4;
          changed = true;
          continue;
        }
      }

      nextParams.push(params[index] || "0");
    }

    return changed ? `\x1b[${nextParams.join(";")}m` : sequence;
  });
}

export interface TerminalSessionRuntime {
  session: TerminalStarted | null;
  isStarting: boolean;
  backgroundBusy: boolean;
  windowTitle: string | null;
}

export interface TerminalSessionHandle {
  canResumeInShell: () => boolean;
  resumeInShell: (historyId: string) => void;
  setBackground: (keepAlive: boolean) => Promise<void>;
  restartSession: () => Promise<void>;
  stopSession: () => Promise<void>;
  focus: () => void;
  fit: () => void;
  interrupt: () => void;
  sendRawInput: (input: string) => void;
  sendComposerInput: (input: string, suffix?: string) => void;
}

interface TerminalSessionViewProps {
  tabId: string;
  isActive: boolean;
  isVisible: boolean;
  activeProjectId?: string | null;
  attachSessionId?: string;
  initialHistorySessionId?: string;
  onHistorySessionEnd: (tabId: string) => void;
  appearance: TerminalAppearanceSettings & { fontFamily?: string; fontWeight?: number };
  commandRequest?: TerminalCommandRequest | null;
  onError: (message: string) => void;
  onRuntimeChange: (tabId: string, runtime: TerminalSessionRuntime) => void;
  onPasteSelection: (text: string) => void;
}

export const TerminalSessionView = forwardRef<TerminalSessionHandle, TerminalSessionViewProps>(
  function TerminalSessionView(
    {
      tabId,
      isActive,
      isVisible,
      activeProjectId,
      attachSessionId,
      initialHistorySessionId,
      onHistorySessionEnd,
      appearance,
      commandRequest,
      onError,
      onRuntimeChange,
      onPasteSelection,
    },
    ref,
  ) {
    const hostRef = useRef<HTMLDivElement | null>(null);
    const terminalRef = useRef<XTerm | null>(null);
    const [selectionTerminal, setSelectionTerminal] = useState<XTerm | null>(null);
    const [windowTitle, setWindowTitle] = useState<string | null>(null);
    const fitRef = useRef<FitAddon | null>(null);
    const sessionIdRef = useRef<string | null>(null);
    const initialAttachSessionRef = useRef(attachSessionId);
    const pendingHistoryRef = useRef(initialHistorySessionId);
    const historyCommandRef = useRef<"sent" | "running" | null>(null);
    const shellInputRef = useRef<"untouched" | "awaiting-output" | "used">("untouched");
    const attachingSessionRef = useRef<string | null>(null);
    const attachOutputRef = useRef<TerminalOutput[]>([]);
    const attachOutputCharsRef = useRef(0);
    const attachOutputOverflowRef = useRef(false);
    const lastOutputSequenceRef = useRef(0);
    const outputRecoveryAgainRef = useRef(false);
    const [backgroundBusy, setBackgroundBusy] = useState(false);
    const activeProjectIdRef = useRef(activeProjectId);
    const conversationLogRef = useRef<HTMLDivElement | null>(null);
    const dialogFollowOutputRef = useRef(true);
    const dialogScrollTopRef = useRef(0);
    const [showLatest, setShowLatest] = useState(false);
    const [dialogScroll, setDialogScroll] = useState<ScrollPosition>({ position: 0, max: 0, viewport: 0 });
    const programScrollRef = useRef<TerminalProgramScroll | null>(null);
    const [terminalScroll, setTerminalScroll] = useState<ScrollPosition>({ position: 0, max: 0, viewport: 0 });
    const startingSessionIdRef = useRef<string | null>(null);
    const pendingStartSessionRef = useRef(false);
    const resizeTimerRef = useRef<number | null>(null);
    const resizeFrameRef = useRef<number | null>(null);
    const resizeSettleTimersRef = useRef<number[]>([]);
    const isStartingRef = useRef(false);
    const isActiveRef = useRef(isActive);
    const isVisibleRef = useRef(isVisible);
    const pendingRawInputRef = useRef<string | null>(null);
    const lastCommandIdRef = useRef<number | null>(null);
    const isLifecycleStoppingRef = useRef(false);
    const outputQueueRef = useRef<(string | (() => void))[]>([]);
    const queuedOutputSizeRef = useRef<{ cols: number; rows: number } | null>(null);
    const replayViewportRef = useRef<{ cols: number; rows: number } | null>(null);
    const outputWriterActiveRef = useRef(false);
    const outputSettleFrameRef = useRef<number | null>(null);
    const outputCursorSuppressedRef = useRef(false);
    const outputCursorControllerRef = useRef<TerminalCursorController | null>(null);
    const terminalCursorOutputFilterRef = useRef(new TerminalCursorOutputFilter());
    const terminalTuiImeStableRef = useRef(false);
    const terminalImeCompositionActiveRef = useRef(false);
    const terminalImeAnchorRef = useRef(new TerminalImeAnchor());
    const terminalImeStabilizeHoldRef = useRef(false);
    const terminalImeStabilizeHoldTimerRef = useRef<number | null>(null);
    const lastResizeRef = useRef<{ cols: number; rows: number } | null>(null);
    const lastFitHostSizeRef = useRef<{ width: number; height: number } | null>(null);
    const recentUserInputsRef = useRef<string[]>([]);
    const pendingEchoInputsRef = useRef<string[]>([]);
    const liveTuiMessageIdRef = useRef<string | null>(null);
    const liveTuiSnapshotTimerRef = useRef<number | null>(null);
    const liveTuiOutputQueuedRef = useRef(false);
    const liveTuiSnapshotStartRowRef = useRef<number | null>(null);
    const liveTuiTranscriptRowsRef = useRef<ConversationLine[]>([]);
    const directTerminalInputDraftRef = useRef("");
    const directTerminalBracketedPasteRef = useRef(false);
    const codexWelcomeMessageIdRef = useRef<string | null>(null);

    if (!outputCursorControllerRef.current) {
      outputCursorControllerRef.current = new TerminalCursorController((suppressed) => {
        outputCursorSuppressedRef.current = suppressed;
        syncCursorSuppressionClass();
        writeTuiDebugLog("cursor-suppressed-change", { suppressed });
      });
    }
    const dialogConversationStartedRef = useRef(false);
    const pendingSubmitTimerRef = useRef<number | null>(null);
    const tuiDebugLinesRef = useRef<string[]>([]);
    const tuiDebugFlushTimerRef = useRef<number | null>(null);
    const tuiDebugSequenceRef = useRef(0);
    const lastFocusDebugTargetRef = useRef<string | null>(null);
    const lastCursorDebugSignatureRef = useRef<string | null>(null);
    const lastSnapshotDebugSignatureRef = useRef<string | null>(null);
    const terminalTouchScrollRef = useRef<TerminalTouchScrollState | null>(null);
    const viewModeRef = useRef<TerminalViewMode>("terminal");
    const [session, setSession] = useState<TerminalStarted | null>(null);
    const [isStarting, setIsStarting] = useState(false);
    const conversationMessagesRef = useRef<ConversationMessage[]>([]);
    const [conversationMessages, publishConversationMessages] = useState<ConversationMessage[]>([]);
    const [tuiContextUsage, setTuiContextUsage] = useState<TuiContextUsage | null>(null);
    // Terminal is the only view; ignore legacy saved dialog preferences.
    const viewMode = viewModeRef.current;
    activeProjectIdRef.current = activeProjectId;

    // Keep recording the transcript while xterm is visible, but do not rebuild
    // the hidden dialog DOM (or run its scroll/layout effect) at stream end.
    function setConversationMessages(
      update: ConversationMessage[] | ((current: ConversationMessage[]) => ConversationMessage[]),
    ) {
      const current = conversationMessagesRef.current;
      const next = typeof update === "function" ? update(current) : update;
      if (next === current) return;
      conversationMessagesRef.current = next;
      if (viewModeRef.current === "dialog") publishConversationMessages(next);
    }

    function shouldSuppressTerminalError(err: unknown) {
      const message = String(err);
      return (
        isLifecycleStoppingRef.current ||
        message.includes("终端会话不存在") ||
        message.includes("terminal session") ||
        message.includes("channel closed")
      );
    }

    function reportTerminalError(err: unknown) {
      if (shouldSuppressTerminalError(err)) return;
      onError(String(err));
    }

    function safeDebugText(value: string, maxLength = tuiDebugTextPreviewChars) {
      return stripAnsiSequences(value)
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, maxLength);
    }

    function getElementDebugTarget(element: Element | null) {
      if (!element) return "none";
      if (element === terminalRef.current?.textarea) return "xterm-textarea";
      if (element === hostRef.current) return "terminal-host";
      if (hostRef.current?.contains(element)) return `${element.tagName.toLowerCase()}.inside-terminal-host`;
      if (conversationLogRef.current?.contains(element)) return `${element.tagName.toLowerCase()}.inside-dialog-log`;
      if (element instanceof HTMLElement) {
        const className = String(element.className || "").trim().replace(/\s+/g, ".");
        return `${element.tagName.toLowerCase()}${className ? `.${className}` : ""}`;
      }

      return element.tagName.toLowerCase();
    }

    function getTerminalDebugState() {
      const terminal = terminalRef.current;
      const buffer = terminal?.buffer.active;
      const host = hostRef.current;
      const textarea = terminal?.textarea ?? null;
      const activeElement = document.activeElement;
      const context = tuiContextUsage;

      return {
        tabId,
        sessionId: sessionIdRef.current,
        viewMode: viewModeRef.current,
        active: isActiveRef.current,
        visible: isVisibleRef.current,
        activeElement: getElementDebugTarget(activeElement),
        textareaFocused: Boolean(textarea && activeElement === textarea),
        hostVisible: host ? window.getComputedStyle(host).visibility : null,
        hostOpacity: host ? window.getComputedStyle(host).opacity : null,
        hostClasses: host ? Array.from(host.classList).sort().join(" ") : null,
        outputWriterActive: outputWriterActiveRef.current,
        outputQueueLength: outputQueueRef.current.length,
        outputCursorSuppressed: outputCursorSuppressedRef.current,
        terminalTuiImeStable: terminalTuiImeStableRef.current,
        terminalImeCompositionActive: terminalImeCompositionActiveRef.current,
        terminalImeStabilizeHold: terminalImeStabilizeHoldRef.current,
        liveTuiOutputQueued: liveTuiOutputQueuedRef.current,
        liveTuiMessageId: liveTuiMessageIdRef.current,
        liveTuiSnapshotStartRow: liveTuiSnapshotStartRowRef.current,
        liveTuiTranscriptRows: liveTuiTranscriptRowsRef.current.length,
        dialogConversationStarted: dialogConversationStartedRef.current,
        contextUsage: context ? `${context.percent}:${context.mode}` : null,
        terminal: terminal
          ? {
              cols: terminal.cols,
              rows: terminal.rows,
              bufferType: buffer?.type,
              baseY: buffer?.baseY,
              cursorX: buffer?.cursorX,
              cursorY: buffer?.cursorY,
              length: buffer?.length,
            }
          : null,
      };
    }

    function summarizeDebugRows(rows: ConversationLine[]) {
      const texts = rows.map((row) => row.text);
      const nonEmptyTexts = texts.filter((text) => text.trim());
      const tail = nonEmptyTexts.slice(-4).map((text) => safeDebugText(text, 120));

      return {
        count: rows.length,
        nonEmptyCount: nonEmptyTexts.length,
        tail,
        hasFooter: texts.some(isCodexTuiFooterLine),
        hasActivePrompt: texts.some(isCodexTuiActivePromptLine),
        hasContext: texts.some((text) => /\bContext\s+\d{1,3}%\s+(?:left|used)\b/i.test(text)),
      };
    }

    function flushTuiDebugLog() {
      if (!tuiRenderDebugEnabled || !isTauriRuntime()) return;
      if (tuiDebugFlushTimerRef.current) {
        window.clearTimeout(tuiDebugFlushTimerRef.current);
        tuiDebugFlushTimerRef.current = null;
      }

      const lines = tuiDebugLinesRef.current.splice(0, tuiDebugLinesRef.current.length);
      if (lines.length === 0) return;

      void ensureTuiDebugLogReady()
        .then(() => invoke("append_tui_debug_log", { lines }))
        .catch(() => undefined);
    }

    function writeTuiDebugLog(event: string, data: Record<string, unknown> = {}) {
      if (!tuiRenderDebugEnabled || !isTauriRuntime()) return;

      tuiDebugSequenceRef.current += 1;
      const payload = {
        seq: tuiDebugSequenceRef.current,
        time: new Date().toISOString(),
        event,
        logPath: tuiDebugLogPath,
        ...getTerminalDebugState(),
        ...data,
      };

      try {
        tuiDebugLinesRef.current.push(JSON.stringify(payload));
      } catch {
        tuiDebugLinesRef.current.push(
          JSON.stringify({
            seq: tuiDebugSequenceRef.current,
            time: new Date().toISOString(),
            event,
            serializationError: true,
          }),
        );
      }

      if (!tuiDebugFlushTimerRef.current) {
        tuiDebugFlushTimerRef.current = window.setTimeout(flushTuiDebugLog, tuiDebugFlushDelayMs);
      }
    }

    function logFocusDebug(event: string) {
      const activeElement = getElementDebugTarget(document.activeElement);
      const signature = `${event}:${activeElement}:${viewModeRef.current}`;
      if (signature === lastFocusDebugTargetRef.current) return;
      lastFocusDebugTargetRef.current = signature;
      writeTuiDebugLog(event, { activeElement });
    }

    function logCursorDebug(event: string) {
      const terminal = terminalRef.current;
      const buffer = terminal?.buffer.active;
      const signature = [
        event,
        viewModeRef.current,
        buffer?.type,
        buffer?.baseY,
        buffer?.cursorX,
        buffer?.cursorY,
        outputCursorSuppressedRef.current,
        liveTuiOutputQueuedRef.current,
      ].join(":");
      if (signature === lastCursorDebugSignatureRef.current) return;
      lastCursorDebugSignatureRef.current = signature;
      writeTuiDebugLog(event);
    }

    function createConversationId() {
      return createClientId();
    }

    function parseTuiContextUsage(value: string) {
      const text = stripAnsiSequences(value).replace(/\s+/g, " ");
      const match = text.match(/\bContext\s+(\d{1,3})%\s+(left|used)\b/i);
      if (!match) return null;

      return {
        percent: Math.min(Math.max(Number(match[1]), 0), 100),
        mode: match[2].toLowerCase() === "used" ? "used" : "left",
      } satisfies TuiContextUsage;
    }

    function updateTuiContextUsageFromText(value: string) {
      const usage = parseTuiContextUsage(value);
      if (!usage) return;

      setTuiContextUsage((current) => {
        if (current?.percent === usage.percent && current.mode === usage.mode) {
          return current;
        }

        writeTuiDebugLog("context-usage-update", {
          from: current ? `${current.percent}:${current.mode}` : null,
          to: `${usage.percent}:${usage.mode}`,
          text: safeDebugText(value),
        });
        return usage;
      });
    }

    function getTuiContextUsedPercent(usage: TuiContextUsage) {
      return usage.mode === "used" ? usage.percent : 100 - usage.percent;
    }

    function getTuiContextLabel(usage: TuiContextUsage) {
      const usedPercent = getTuiContextUsedPercent(usage);
      return `上下文 ${usedPercent}%`;
    }

    function getTuiContextTitle(usage: TuiContextUsage) {
      const usedPercent = getTuiContextUsedPercent(usage);
      const leftPercent = 100 - usedPercent;
      return `上下文占用 ${usedPercent}%，剩余 ${leftPercent}%`;
    }

    function stripAnsiSequences(value: string) {
      const text = value
        .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, "")
        .replace(/\x1b[P^_][\s\S]*?\x1b\\/g, "")
        .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
        .replace(/\x1b[@-Z\\-_]/g, "")
        .replace(/\r\n/g, "\n")
        .replace(/\r/g, "\n");

      const chars: string[] = [];
      for (const character of text) {
        if (character === "\b") {
          chars.pop();
        } else {
          chars.push(character);
        }
      }

      return chars
        .join("")
        .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{4,}/g, "\n\n\n");
    }

    function hasStandaloneCarriageReturn(value: string) {
      return /\r(?!\n)/.test(value);
    }

    function hasDynamicTerminalControl(value: string) {
      return (
        hasStandaloneCarriageReturn(value) ||
        /\x1b\[[0-?]*[ -/]*[ABCDHSTfHLsu]/.test(value) ||
        hasInteractivePrivateModeEnable(value) ||
        /\x1b[78=>]/.test(value)
      );
    }

    function hasInteractivePrivateModeEnable(value: string) {
      const interactivePrivateModes = new Set(["47", "1000", "1002", "1003", "1005", "1006", "1015", "1047", "1048", "1049"]);
      const matches = value.matchAll(/\x1b\[\?([0-9;]*)h/g);

      for (const match of matches) {
        const modes = match[1].split(";").filter(Boolean);
        if (modes.some((mode) => interactivePrivateModes.has(mode))) {
          return true;
        }
      }

      return false;
    }

    function hasAlternateBufferDisable(value: string) {
      return /\x1b\[\?(?:47|1047|1049)l/.test(value);
    }

    function hasSnapshotVisibleText(value: string) {
      return Boolean(stripAnsiSequences(value).trim());
    }

    function looksLikeCodexStatusFrame(value: string) {
      const text = stripAnsiSequences(value).replace(/\s+/g, " ").trim();
      if (!text) return false;

      return (
        /\besc to interrupt\b/i.test(text) ||
        /\bContext\s+\d+%/i.test(text) ||
        /^[•●◦○]?\s*(Working|Thinking|Reading|Editing|Running)\b/i.test(text)
      );
    }

    function shouldUseLiveTerminalOutput(value: string) {
      return hasDynamicTerminalControl(value) || looksLikeCodexStatusFrame(value);
    }

    function stripPromptPrefix(line: string) {
      const powerShellPrompt = line.match(/^PS\s.+?>\s*(.*)$/);
      if (powerShellPrompt) return powerShellPrompt[1].trim();

      const shellPrompt = line.match(/^[\w.-]+@[\w.-]+:.*[#$]\s*(.*)$/);
      if (shellPrompt) return shellPrompt[1].trim();

      const simpleShellPrompt = line.match(/^[#$]\s+(.*)$/);
      if (simpleShellPrompt) return simpleShellPrompt[1].trim();

      return line.trim();
    }

    function formatTerminalConversationText(value: string) {
      const recentUserInputs = new Set(recentUserInputsRef.current.map((input) => input.trim()).filter(Boolean));
      const lines = stripAnsiSequences(value)
        .split("\n")
        .map(stripPromptPrefix)
        .filter((line) => {
          const trimmedLine = line.trim();
          return trimmedLine && !recentUserInputs.has(trimmedLine) && !consumePendingEchoLine(trimmedLine);
        });

      return lines.join("\n").replace(/\n{4,}/g, "\n\n\n").trim();
    }

    function stripPromptPrefixForSnapshot(line: string) {
      const powerShellPrompt = line.match(/^PS\s.+?>\s*(.*)$/);
      if (powerShellPrompt) return powerShellPrompt[1].trimEnd();

      const shellPrompt = line.match(/^[\w.-]+@[\w.-]+:.*[#$]\s*(.*)$/);
      if (shellPrompt) return shellPrompt[1].trimEnd();

      const simpleShellPrompt = line.match(/^[#$]\s+(.*)$/);
      if (simpleShellPrompt) return simpleShellPrompt[1].trimEnd();

      return line.trimEnd();
    }

    function stripPromptPrefixForSnapshotRow(row: ConversationLine): ConversationLine {
      const strippedText = stripPromptPrefixForSnapshot(row.text);
      return strippedText === row.text ? row : { ...row, text: strippedText };
    }

    function normalizeEchoComparison(value: string) {
      return value.replace(/\s+/g, " ").trim();
    }

    function isRecentInputSnapshotEchoFragment(line: string, allowShortFragments: boolean) {
      const normalizedLine = normalizeEchoComparison(line);
      if (!normalizedLine) return false;

      return recentUserInputsRef.current.some((input) => {
        const normalizedInput = normalizeEchoComparison(input);
        if (!normalizedInput) return false;
        if (normalizedInput === normalizedLine) return true;
        return allowShortFragments && normalizedLine.length >= 3 && normalizedInput.includes(normalizedLine);
      });
    }

    function hasCodexTuiChrome(lines: string[]) {
      return lines.some((line) => {
        const normalizedLine = normalizeEchoComparison(line);
        return (
          isCodexTuiWelcomeOrPromptChromeLine(normalizedLine) ||
          isCodexTuiFooterLine(normalizedLine) ||
          isCodexTuiActivePromptLine(normalizedLine) ||
          /^╭|^╰|^│/.test(normalizedLine) ||
          /\bOpenAI Codex\b/i.test(normalizedLine) ||
          /\b(model|directory|permissions):/i.test(normalizedLine) ||
          /\bTip:\b/i.test(normalizedLine) ||
          /\besc to interrupt\b/i.test(normalizedLine) ||
          /\bContext\s+\d+%\s+(?:left|used)\b/i.test(normalizedLine) ||
          /\bgpt-[\w.-]+/i.test(normalizedLine) ||
          /[>›]\s*Improve\b/i.test(normalizedLine) ||
          /@filename/i.test(normalizedLine)
        );
      });
    }

    function getCodexStatusWord(line: string) {
      const normalizedLine = normalizeEchoComparison(line.replace(/^[•●◦○?]\s*/, ""));
      if (!normalizedLine) return null;

      for (const statusWord of codexStatusWords) {
        const normalizedStatusWord = statusWord.toLowerCase();
        const normalizedCandidate = normalizedLine.toLowerCase();
        if (
          normalizedCandidate === normalizedStatusWord ||
          normalizedStatusWord.startsWith(normalizedCandidate) ||
          normalizedStatusWord.endsWith(normalizedCandidate)
        ) {
          return statusWord;
        }
      }

      return null;
    }

    function getCodexStatusFragmentWord(value: string) {
      const normalizedValue = normalizeEchoComparison(value.replace(/[•●◦○·?]/g, " "));
      if (!normalizedValue) return null;

      const fragments = normalizedValue.split(/\s+/);
      let matchedStatusWord: string | null = null;

      for (const fragment of fragments) {
        const normalizedFragment = fragment.toLowerCase();
        const statusWord = codexStatusWords.find((candidate) => {
          const normalizedCandidate = candidate.toLowerCase();
          return (
            normalizedCandidate === normalizedFragment ||
            normalizedCandidate.startsWith(normalizedFragment) ||
            normalizedCandidate.endsWith(normalizedFragment)
          );
        });

        if (!statusWord) return null;
        matchedStatusWord = statusWord;
      }

      return matchedStatusWord;
    }

    function isCodexTuiFooterLine(line: string) {
      const text = normalizeEchoComparison(line);
      if (!text) return false;

      return (
        /\bContext\s+\d{1,3}%\s+(?:left|used)\b/i.test(text) ||
        /\btab\s+to\s+queue\s+message\b/i.test(text) ||
        /\besc\s+to\s+interrupt\b/i.test(text) ||
        /\benter\s+to\s+send\b/i.test(text) ||
        /\bctrl\+j\s+for\s+new\s+line\b/i.test(text) ||
        /\bshift\+enter\s+for\s+new\s+line\b/i.test(text)
      );
    }

    function isCodexTuiActivePromptLine(line: string) {
      const text = normalizeEchoComparison(line);
      if (!text) return false;

      return /^[>›]\s*(?:$|[_▌█|]\s*$)/.test(text);
    }

    function isCodexTuiPromptInputLine(line: string) {
      const text = normalizeEchoComparison(line);
      if (!text || /[>›]\s*Improve\b/i.test(text)) return false;

      return isCodexTuiActivePromptLine(text) || /^[>›]\s+\S/.test(text);
    }

    function getCodexCurrentPromptRowIndexes(lines: string[]) {
      const promptRowIndexes = new Set<number>();
      let lastContentIndex = -1;
      let hasFooterTail = false;

      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const text = lines[index].trim();
        if (!text) continue;

        if (isCodexTuiFooterLine(text) || isCodexTuiNoiseLine(text, true)) {
          hasFooterTail = true;
          continue;
        }

        lastContentIndex = index;
        break;
      }

      if (lastContentIndex < 0) return promptRowIndexes;

      const promptSearchStart = Math.max(0, lastContentIndex - 6);
      for (let index = lastContentIndex; index >= promptSearchStart; index -= 1) {
        if (!isCodexTuiPromptInputLine(lines[index])) continue;

        if (hasFooterTail || isCodexTuiActivePromptLine(lines[index])) {
          for (let promptIndex = index; promptIndex <= lastContentIndex; promptIndex += 1) {
            promptRowIndexes.add(promptIndex);
          }
        }
        break;
      }

      return promptRowIndexes;
    }

    function isCodexTuiNoiseLine(line: string, shouldCleanCodexChrome: boolean) {
      if (!shouldCleanCodexChrome) return false;

      const text = line.trim();
      if (!text) return false;
      if (isCodexTuiFooterLine(text) || isCodexTuiActivePromptLine(text)) return true;
      if (/^[•●◦○·?\s\d]+$/.test(text)) return true;
      if (getCodexStatusFragmentWord(text)) return false;

      return false;
    }

    function isCodexTuiWelcomeOrPromptChromeLine(line: string) {
      const text = normalizeEchoComparison(line);
      if (!text) return false;

      return (
        /\bOpenAI Codex\b/i.test(text) ||
        /\bBuild faster with Codex\b/i.test(text) ||
        /\bUse \/skills\b/i.test(text) ||
        /\bUse \/status\b/i.test(text) ||
        /\bcurrent model,\s*approvals,\s*and token usage\b/i.test(text) ||
        /\bapprovals,\s*and token usage\b/i.test(text) ||
        /\bYou can resume a previous conversation\b/i.test(text) ||
        /^Tip:?\b/i.test(text) ||
        /^by running\b/i.test(text) ||
        /^codex resume$/i.test(text) ||
        /^code$/i.test(text) ||
        /^Implement\s+\{feature\}$/i.test(text) ||
        /\bSummarize recent commits\b/i.test(text) ||
        /\bFind and fix a bug in @filename\b/i.test(text) ||
        /\bImprove documentation in @filename\b/i.test(text)
      );
    }

    function getCodexHistoricalUserLineText(line: string) {
      const text = line.trimEnd();
      const match = text.match(/^\s*[>›]\s+(.+)$/);
      if (!match || /[>›]\s*Improve\b/i.test(text)) return null;

      return match[1].trimEnd();
    }

    function cleanCodexTuiChromeLine(line: string, shouldCleanCodexChrome: boolean) {
      if (!shouldCleanCodexChrome) return line;

      let text = line.trimEnd();
      const historicalUserLineText = getCodexHistoricalUserLineText(text);
      if (historicalUserLineText !== null) {
        return historicalUserLineText;
      }

      if (/^[╭╰─│\s>_OpenAI Codex().v0-9]+$/.test(text)) return "";
      if (/^\s*│/.test(text)) return "";
      if (/^\s*╭/.test(text) || /^\s*╰/.test(text)) return "";
      if (isCodexTuiWelcomeOrPromptChromeLine(text)) return "";
      if (isCodexTuiFooterLine(text) || isCodexTuiActivePromptLine(text)) return "";
      if (/\bOpenAI Codex\b/i.test(text)) return "";
      if (/\b(model|directory|permissions):/i.test(text)) return "";
      if (/\bTip:\b/i.test(text)) return "";
      text = text.replace(/[>›]\s*Improve.*$/i, "").trimEnd();
      text = text.replace(/\([^)]*\besc to interrupt\b[^)]*\)/gi, "").trimEnd();

      if (/\bContext\s+\d+%\s+(?:left|used)\b/i.test(text)) {
        return "";
      }

      if (/^\s*>/.test(text)) return "";
      if (/\besc to interrupt\b/i.test(text)) return "";
      if (isCodexTuiNoiseLine(text, shouldCleanCodexChrome)) return "";
      text = text.replace(/^\s*[•●◦○]\s+/, "").trimEnd();

      return text;
    }

    function isCodexTuiChromeLine(line: string) {
      const text = normalizeEchoComparison(line);
      if (!text) return false;
      if (/^[>›]\s+\S/.test(text) && !/[>›]\s*Improve\b/i.test(text)) return false;

      return (
        isCodexTuiWelcomeOrPromptChromeLine(text) ||
        isCodexTuiFooterLine(text) ||
        isCodexTuiActivePromptLine(text) ||
        /^╭|^╰|^│/.test(text) ||
        /\bOpenAI Codex\b/i.test(text) ||
        /\b(model|directory|permissions):/i.test(text) ||
        /\bTip:\b/i.test(text) ||
        /^[>›]/.test(text) ||
        /\besc to interrupt\b/i.test(text) ||
        /\bContext\s+\d+%\s+(?:left|used)\b/i.test(text) ||
        /\bgpt-[\w.-]+/i.test(text) ||
        /[>›]\s*Improve\b/i.test(text) ||
        /@filename/i.test(text)
      );
    }

    function cleanCodexSnapshotLines(lines: string[], shouldCleanCodexChrome: boolean) {
      if (!shouldCleanCodexChrome) return lines;

      const contentLines: string[] = [];
      for (const line of lines) {
        const statusWord = getCodexStatusWord(line) ?? getCodexStatusFragmentWord(line);
        if (statusWord) {
          continue;
        }

        if (isCodexTuiChromeLine(line) || isCodexTuiNoiseLine(line, true)) {
          continue;
        }

        contentLines.push(line);
      }

      while (contentLines.length > 0 && !contentLines[0].trim()) {
        contentLines.shift();
      }
      while (contentLines.length > 0 && !contentLines[contentLines.length - 1].trim()) {
        contentLines.pop();
      }

      return contentLines;
    }

    function dropWrappedEchoPrefix(lines: string[]) {
      const recentInputs = recentUserInputsRef.current
        .map(normalizeEchoComparison)
        .filter(Boolean)
        .sort((first, second) => second.length - first.length);

      for (const input of recentInputs) {
        let joinedLines = "";

        for (let index = 0; index < Math.min(lines.length, 8); index += 1) {
          joinedLines += lines[index].trimEnd();
          const normalizedJoinedLines = normalizeEchoComparison(joinedLines);
          if (!normalizedJoinedLines) continue;

          if (normalizedJoinedLines === input) {
            return lines.slice(index + 1);
          }

          if (!input.startsWith(normalizedJoinedLines)) {
            break;
          }
        }
      }

      return lines;
    }

    function trimConversationRows(rows: ConversationLine[]) {
      const nextRows = [...rows];
      while (nextRows.length > 0 && !nextRows[0].text.trim()) {
        nextRows.shift();
      }
      while (nextRows.length > 0 && !nextRows[nextRows.length - 1].text.trim()) {
        nextRows.pop();
      }
      return nextRows;
    }

    function compactConversationRows(rows: ConversationLine[]) {
      const compactRows: ConversationLine[] = [];
      let blankLineCount = 0;

      for (const row of rows) {
        if (!row.text.trim()) {
          blankLineCount += 1;
          if (blankLineCount <= 2) {
            compactRows.push({ text: "" });
          }
          continue;
        }

        blankLineCount = 0;
        compactRows.push(row);
      }

      return compactRows;
    }

    function stripCodexWelcomeBoxLine(line: string) {
      return line
        .trim()
        .replace(/^[│|]\s*/, "")
        .replace(/\s*[│|]$/, "")
        .replace(/^>_\s*/, "")
        .replace(/\s{2,}/g, " ")
        .trim();
    }

    function extractCodexWelcomeRows(rows: ConversationLine[]) {
      const lines = rows.map((row) => stripCodexWelcomeBoxLine(row.text)).filter(Boolean);
      if (!lines.some((line) => /\bOpenAI Codex\b/i.test(line))) return [];

      const titleLine = lines.find((line) => /\bOpenAI Codex\b/i.test(line));
      const titleMatch = titleLine?.match(/\bOpenAI Codex\s*(\([^)]*\))?/i);
      const title = titleMatch ? `OpenAI Codex ${titleMatch[1] ?? ""}`.trim() : "OpenAI Codex";
      const model = lines
        .find((line) => /^model:/i.test(line))
        ?.replace(/^model:\s*/i, "")
        .replace(/\s+\/model\b.*$/i, "")
        .trim();
      const directory = lines
        .find((line) => /^directory:/i.test(line))
        ?.replace(/^directory:\s*/i, "")
        .trim();
      const permissions = lines
        .find((line) => /^permissions:/i.test(line))
        ?.replace(/^permissions:\s*/i, "")
        .trim();
      const tipIndex = lines.findIndex((line) => /^Tip:?\b/i.test(line));
      const tip =
        tipIndex >= 0
          ? lines[tipIndex].replace(/^Tip:?\s*/i, "").trim() || lines[tipIndex + 1]?.replace(/^[›>]\s*/, "").trim()
          : "";
      const welcomeRows: ConversationLine[] = [{ text: title }];

      if (model) welcomeRows.push({ text: `model: ${model}`, muted: true });
      if (directory) welcomeRows.push({ text: `directory: ${directory}`, muted: true });
      if (permissions) welcomeRows.push({ text: `permissions: ${permissions}`, muted: true });
      if (tip) welcomeRows.push({ text: `Tip: ${tip}`, muted: true });

      return welcomeRows;
    }

    function upsertCodexWelcomeMessage(rows: ConversationLine[]) {
      const welcomeRows = extractCodexWelcomeRows(rows);
      const welcomeText = buildTextFromRows(welcomeRows);
      if (!welcomeText.trim()) return false;

      const now = Date.now();
      const messageId = codexWelcomeMessageIdRef.current ?? createConversationId();
      codexWelcomeMessageIdRef.current = messageId;

      setConversationMessages((current) => {
        const existingIndex = current.findIndex((message) => message.id === messageId);
        if (existingIndex >= 0) {
          const existing = current[existingIndex];
          if (existing.text === welcomeText && areConversationLinesEqual(existing.lines, welcomeRows)) {
            return current;
          }

          const nextMessages = [...current];
          nextMessages[existingIndex] = {
            ...existing,
            text: welcomeText,
            lines: welcomeRows,
            updatedAt: now,
          };
          return nextMessages;
        }

        const nextMessage: ConversationMessage = {
          id: messageId,
          role: "terminal",
          kind: "tui",
          text: welcomeText,
          lines: welcomeRows,
          createdAt: now,
          updatedAt: now,
        };

        return [...current, nextMessage].slice(-maxConversationMessages);
      });

      return true;
    }

    function countLeadingWhitespaceColumns(text: string) {
      let columns = 0;

      for (const character of text) {
        if (character === " ") {
          columns += 1;
        } else if (character === "\t") {
          columns += 4;
        } else {
          break;
        }
      }

      return columns;
    }

    function stripLeadingWhitespaceColumns(text: string, columns: number) {
      let remainingColumns = columns;
      let index = 0;

      while (index < text.length && remainingColumns > 0) {
        const character = text[index];
        if (character === " ") {
          remainingColumns -= 1;
          index += 1;
        } else if (character === "\t") {
          remainingColumns -= 4;
          index += 1;
        } else {
          break;
        }
      }

      return text.slice(index);
    }

    function isTuiStatusRow(row: ConversationLine) {
      return Boolean(getCodexStatusWord(row.text) ?? getCodexStatusFragmentWord(row.text));
    }

    function getTuiContentRowIndexes(rows: ConversationLine[]) {
      return rows.flatMap((row, index) => (row.text.trim() && !isTuiStatusRow(row) ? [index] : []));
    }

    function looksLikeIntentionalLeadingIndent(text: string, hasFollowingContent: boolean) {
      const trimmedText = text.trimStart();
      if (!trimmedText) return false;

      if (/^(?:[-*+]\s|\d+[.)]\s|>\s|\|)/.test(trimmedText)) return true;
      if (/^[}\])]/.test(trimmedText)) return true;

      return (
        !hasFollowingContent &&
        /^(?:const|let|var|function|class|import|export|return|if|else|for|while|switch|case|try|catch|finally|def|from|SELECT|UPDATE|INSERT|DELETE|CREATE)\b/i.test(
          trimmedText,
        )
      );
    }

    function normalizeTuiDialogIndentation(rows: ConversationLine[]) {
      const contentRowIndexes = getTuiContentRowIndexes(rows);
      if (contentRowIndexes.length === 0) return rows;

      let nextRows = rows;
      const commonIndent = Math.min(
        ...contentRowIndexes.map((index) => countLeadingWhitespaceColumns(nextRows[index].text)),
      );

      if (commonIndent > 0 && Number.isFinite(commonIndent)) {
        nextRows = nextRows.map((row, index) =>
          contentRowIndexes.includes(index)
            ? { ...row, text: stripLeadingWhitespaceColumns(row.text, commonIndent) }
            : row,
        );
      }

      const firstContentIndex = contentRowIndexes[0];
      const firstContentRow = nextRows[firstContentIndex];
      const firstLineIndent = countLeadingWhitespaceColumns(firstContentRow.text);
      if (
        firstLineIndent > 0 &&
        firstLineIndent <= 6 &&
        !looksLikeIntentionalLeadingIndent(firstContentRow.text, contentRowIndexes.length > 1)
      ) {
        const adjustedRows = [...nextRows];
        adjustedRows[firstContentIndex] = { ...firstContentRow, text: firstContentRow.text.trimStart() };
        return adjustedRows;
      }

      return nextRows;
    }

    function truncateConversationRows(rows: ConversationLine[]) {
      let remainingChars = maxLiveTuiSnapshotChars;
      const truncatedRows: ConversationLine[] = [];

      for (const row of rows) {
        const separatorLength = truncatedRows.length > 0 ? 1 : 0;
        const availableChars = remainingChars - separatorLength;
        if (availableChars <= 0) break;

        if (row.text.length <= availableChars) {
          truncatedRows.push(row);
          remainingChars -= row.text.length + separatorLength;
          continue;
        }

        const truncatedText = row.text.slice(0, availableChars).trimEnd();
        if (truncatedText) {
          truncatedRows.push({ ...row, text: truncatedText });
        }
        break;
      }

      const text = truncatedRows.map((row) => row.text).join("\n");
      if (text.length <= maxLiveTuiSnapshotChars) return truncatedRows;

      return truncatedRows;
    }

    function truncateLiveTuiTranscriptRows(rows: ConversationLine[]) {
      let remainingChars = maxLiveTuiTranscriptChars;
      const truncatedRows: ConversationLine[] = [];

      for (let index = rows.length - 1; index >= 0; index -= 1) {
        const row = rows[index];
        const separatorLength = truncatedRows.length > 0 ? 1 : 0;
        const availableChars = remainingChars - separatorLength;
        if (availableChars <= 0) break;

        if (row.text.length <= availableChars) {
          truncatedRows.unshift(row);
          remainingChars -= row.text.length + separatorLength;
          continue;
        }

        const truncatedText = row.text.slice(-availableChars).trimStart();
        if (truncatedText) {
          truncatedRows.unshift({ ...row, text: truncatedText });
        }
        break;
      }

      return truncatedRows;
    }

    function buildTextFromRows(rows: ConversationLine[]) {
      return rows.map((row) => row.text).join("\n").replace(/\n{4,}/g, "\n\n\n").trimEnd();
    }

    function truncateConversationText(text: string) {
      if (text.length <= maxConversationMessageChars) return text;

      const tail = text.slice(-maxConversationMessageChars).trimStart();
      return `... 已省略前面的长输出 ...\n${tail}`;
    }

    function splitTuiConversationRows(rows: ConversationLine[]) {
      const groups: Array<{ role: ConversationRole; lines: ConversationLine[] }> = [];

      for (const row of rows) {
        const role: ConversationRole = row.role === "user" ? "user" : "terminal";
        const lastGroup = groups[groups.length - 1];
        const groupRow = row.role ? { ...row, role: undefined } : row;

        if (lastGroup?.role === role) {
          lastGroup.lines.push(groupRow);
        } else {
          groups.push({ role, lines: [groupRow] });
        }
      }

      return groups
        .map((group) => ({
          ...group,
          lines: trimConversationRows(compactConversationRows(group.lines)),
        }))
        .filter((group) => buildTextFromRows(group.lines).trim());
    }

    function normalizeTranscriptComparison(row: ConversationLine) {
      return `${row.role ?? "terminal"}:${normalizeEchoComparison(row.text)}`;
    }

    function removeSnapshotPrefixAlreadyInTranscript(
      previousRows: ConversationLine[],
      nextRows: ConversationLine[],
      previousNormalized: string[],
      nextNormalized: string[],
    ) {
      const normalizedNextRows = trimConversationRows(nextRows);
      const nonEmptyNextRows = nextNormalized.filter(Boolean).length;
      if (nonEmptyNextRows === 0 || previousRows.length === 0) return null;

      const searchStart = Math.max(0, previousRows.length - nextRows.length - 12);
      let bestStart = -1;
      let bestPrefixLength = 0;
      let bestMatches = 0;

      for (let start = previousRows.length - 1; start >= searchStart; start -= 1) {
        const comparableRows = Math.min(nextRows.length, previousRows.length - start);
        let matches = 0;
        let prefixLength = 0;

        for (let index = 0; index < comparableRows; index += 1) {
          const previousLine = previousNormalized[start + index];
          const nextLine = nextNormalized[index];
          if (!previousLine && !nextLine) {
            prefixLength = index + 1;
            continue;
          }
          if (previousLine !== nextLine) {
            break;
          }

          matches += 1;
          prefixLength = index + 1;
        }

        if (matches > bestMatches || (matches === bestMatches && prefixLength > bestPrefixLength)) {
          bestStart = start;
          bestMatches = matches;
          bestPrefixLength = prefixLength;
        }
      }

      const minimumMatches = Math.min(2, nonEmptyNextRows);
      if (bestStart >= 0 && bestMatches >= minimumMatches && bestPrefixLength < normalizedNextRows.length) {
        return truncateLiveTuiTranscriptRows([...previousRows, ...normalizedNextRows.slice(bestPrefixLength)]);
      }

      return null;
    }

    function replaceMatchingTranscriptTail(
      previousRows: ConversationLine[],
      nextRows: ConversationLine[],
      previousNormalized: string[],
      nextNormalized: string[],
    ) {
      const nonEmptyNextRows = nextNormalized.filter(Boolean).length;
      if (nonEmptyNextRows === 0) return null;

      const minimumMatches = Math.min(2, nonEmptyNextRows);
      const searchStart = Math.max(0, previousRows.length - nextRows.length - 6);
      let bestStart = -1;
      let bestMatches = 0;

      for (let start = previousRows.length - 1; start >= searchStart; start -= 1) {
        let matches = 0;
        const comparableRows = Math.min(nextRows.length, previousRows.length - start);
        for (let index = 0; index < comparableRows; index += 1) {
          const previousLine = previousNormalized[start + index];
          const nextLine = nextNormalized[index];
          if (previousLine && previousLine === nextLine) {
            matches += 1;
          }
        }

        if (matches > bestMatches) {
          bestStart = start;
          bestMatches = matches;
        }
      }

      const matchedRatio = bestMatches / Math.max(1, Math.min(nonEmptyNextRows, nextRows.length));
      if (bestStart >= 0 && bestMatches >= minimumMatches && matchedRatio >= 0.45) {
        return truncateLiveTuiTranscriptRows([...previousRows.slice(0, bestStart), ...nextRows]);
      }

      return null;
    }

    function mergeTuiTranscriptRows(previousRows: ConversationLine[], nextRows: ConversationLine[]) {
      const normalizedNextRows = trimConversationRows(nextRows);
      if (normalizedNextRows.length === 0) return previousRows;
      if (previousRows.length === 0) return truncateLiveTuiTranscriptRows(normalizedNextRows);

      const previousNormalized = previousRows.map(normalizeTranscriptComparison);
      const nextNormalized = normalizedNextRows.map(normalizeTranscriptComparison);
      const maxOverlap = Math.min(previousRows.length, normalizedNextRows.length);

      const dedupedRows = removeSnapshotPrefixAlreadyInTranscript(
        previousRows,
        normalizedNextRows,
        previousNormalized,
        nextNormalized,
      );
      if (dedupedRows) return dedupedRows;

      for (let overlap = maxOverlap; overlap > 0; overlap -= 1) {
        let matches = true;
        let hasTextMatch = false;
        for (let index = 0; index < overlap; index += 1) {
          const previousLine = previousNormalized[previousRows.length - overlap + index];
          const nextLine = nextNormalized[index];
          if (previousLine !== nextLine) {
            matches = false;
            break;
          }
          if (previousLine || nextLine) {
            hasTextMatch = true;
          }
        }

        if (matches && hasTextMatch) {
          return truncateLiveTuiTranscriptRows([...previousRows, ...normalizedNextRows.slice(overlap)]);
        }
      }

      const replacedRows = replaceMatchingTranscriptTail(
        previousRows,
        normalizedNextRows,
        previousNormalized,
        nextNormalized,
      );
      if (replacedRows) return replacedRows;

      return truncateLiveTuiTranscriptRows([...previousRows, ...normalizedNextRows]);
    }

    function normalizeSnapshotRows(rawRows: ConversationLine[]) {
      return formatTerminalSnapshotRows(rawRows);
    }

    function areConversationLinesEqual(first?: ConversationLine[], second?: ConversationLine[]) {
      if (!first || !second || first.length !== second.length) return false;

      return first.every(
        (line, index) =>
          line.text === second[index].text &&
          Boolean(line.muted) === Boolean(second[index].muted) &&
          line.role === second[index].role,
      );
    }

    function isMutedTerminalCell(cell: TerminalBufferCellSnapshot) {
      if (cell.isDim()) return true;
      if (cell.isFgPalette()) {
        const color = cell.getFgColor();
        return [8, 240, 241, 242, 243, 244, 245].includes(color);
      }
      if (cell.isFgRGB()) {
        const color = cell.getFgColor();
        const red = (color >> 16) & 0xff;
        const green = (color >> 8) & 0xff;
        const blue = color & 0xff;
        const max = Math.max(red, green, blue);
        const min = Math.min(red, green, blue);
        return max - min <= 18 && max >= 72 && max <= 188;
      }

      return false;
    }

    function getStyledBufferLine(line: TerminalBufferLineSnapshot, columns: number): ConversationLine {
      const maxColumns = Math.min(line.length, columns);
      let text = "";
      let lastTextIndex = 0;
      let visibleCellCount = 0;
      let mutedCellCount = 0;

      for (let column = 0; column < maxColumns; column += 1) {
        const cell = line.getCell(column);
        if (cell?.getWidth() === 0) continue;

        const chars = cell?.getChars() ?? "";
        text += chars || " ";

        if (chars) {
          visibleCellCount += 1;
          lastTextIndex = text.length;
          if (cell && isMutedTerminalCell(cell)) {
            mutedCellCount += 1;
          }
        }
      }

      const trimmedText = text.slice(0, lastTextIndex);
      const muted = visibleCellCount > 0 && mutedCellCount / visibleCellCount >= 0.55;
      return muted ? { text: trimmedText, muted: true } : { text: trimmedText };
    }

    function formatTerminalSnapshotRows(rawRows: ConversationLine[]) {
      const rawSummary = summarizeDebugRows(rawRows);
      const recentUserInputs = new Set(recentUserInputsRef.current.map((input) => input.trim()).filter(Boolean));
      let rows = rawRows
        .map((row) => ({
          ...row,
          text: row.text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ""),
        }))
        .map(stripPromptPrefixForSnapshotRow);
      const shouldCleanCodexChrome = hasCodexTuiChrome(rows.map((row) => row.text));
      const currentPromptRowIndexes = shouldCleanCodexChrome
        ? getCodexCurrentPromptRowIndexes(rows.map((row) => row.text))
        : new Set<number>();

      rows = rows
        .map((row, index) => {
          if (currentPromptRowIndexes.has(index)) {
            return { ...row, role: undefined, text: "" };
          }

          return {
            ...row,
            role:
              shouldCleanCodexChrome && getCodexHistoricalUserLineText(row.text) !== null
                ? ("user" as const)
                : row.role,
            text: cleanCodexTuiChromeLine(row.text, shouldCleanCodexChrome),
          };
        })
        .filter((row) => {
          const trimmedLine = row.text.trim();
          return (
            !trimmedLine ||
            (!recentUserInputs.has(trimmedLine) &&
              (getCodexStatusFragmentWord(trimmedLine) ||
                !isRecentInputSnapshotEchoFragment(row.text, shouldCleanCodexChrome)))
          );
        });

      const droppedEchoPrefixLines = dropWrappedEchoPrefix(rows.map((row) => row.text));
      if (droppedEchoPrefixLines.length !== rows.length) {
        rows = rows.slice(rows.length - droppedEchoPrefixLines.length);
      }

      const cleanedLines = cleanCodexSnapshotLines(
        rows.map((row) => row.text),
        shouldCleanCodexChrome,
      );
      if (cleanedLines.length !== rows.length || cleanedLines.some((line, index) => line !== rows[index]?.text)) {
        const nextRows: ConversationLine[] = [];
        let searchIndex = 0;

        for (const cleanedLine of cleanedLines) {
          const foundIndex = rows.findIndex((row, index) => index >= searchIndex && row.text === cleanedLine);
          if (foundIndex >= 0) {
            nextRows.push(rows[foundIndex]);
            searchIndex = foundIndex + 1;
          } else {
            const statusIndex = rows.findIndex(
              (row, index) =>
                index >= searchIndex &&
                (getCodexStatusWord(row.text) ?? getCodexStatusFragmentWord(row.text)) === cleanedLine,
            );
            if (statusIndex >= 0) {
              nextRows.push({ ...rows[statusIndex], text: cleanedLine });
              searchIndex = statusIndex + 1;
            } else {
              nextRows.push({ text: cleanedLine });
            }
          }
        }

        rows = nextRows;
      }

      rows = compactConversationRows(normalizeTuiDialogIndentation(trimConversationRows(rows)));
      const cleanedSummary = summarizeDebugRows(rows);
      const snapshotSignature = JSON.stringify({
        raw: rawSummary,
        cleaned: cleanedSummary,
        shouldCleanCodexChrome,
        currentPromptRows: currentPromptRowIndexes.size,
      });
      if (snapshotSignature !== lastSnapshotDebugSignatureRef.current) {
        lastSnapshotDebugSignatureRef.current = snapshotSignature;
        writeTuiDebugLog("snapshot-normalized", {
          shouldCleanCodexChrome,
          currentPromptRows: currentPromptRowIndexes.size,
          raw: rawSummary,
          cleaned: cleanedSummary,
        });
      }
      const text = buildTextFromRows(rows);
      if (text.length <= maxLiveTuiSnapshotChars) return rows;

      return [...truncateConversationRows(rows), { text: "...", muted: true }];
    }

    function formatTerminalSnapshotText(value: string) {
      const rows = normalizeSnapshotRows(value.split("\n").map((text) => ({ text })));
      const text = buildTextFromRows(rows);
      if (text.length <= maxLiveTuiSnapshotChars) return text;

      return `${text.slice(0, maxLiveTuiSnapshotChars).trimEnd()}\n...`;
    }

    function getTerminalScreenRows() {
      const terminal = terminalRef.current;
      if (!terminal) return [];

      const buffer = terminal.buffer.active;
      const visibleRows = Math.max(terminal.rows || 24, 1);
      const viewportStart = Math.max(0, Math.min(buffer.baseY, buffer.length - visibleRows));
      const snapshotStart =
        buffer.type === "alternate"
          ? 0
          : Math.max(viewportStart, liveTuiSnapshotStartRowRef.current ?? viewportStart);
      const start = Math.min(snapshotStart, Math.max(buffer.length - 1, 0));
      const end = Math.min(buffer.length, start + visibleRows);
      const rows: ConversationLine[] = [];

      for (let row = start; row < end; row += 1) {
        const line = buffer.getLine(row);
        if (line) {
          rows.push(getStyledBufferLine(line, terminal.cols || line.length));
        }
      }

      const screenText = buildTextFromRows(rows);
      updateTuiContextUsageFromText(screenText);
      logCursorDebug("screen-rows-read");
      return rows;
    }

    function clearLiveTuiSnapshotTimer() {
      if (!liveTuiSnapshotTimerRef.current) return;

      window.clearTimeout(liveTuiSnapshotTimerRef.current);
      liveTuiSnapshotTimerRef.current = null;
    }

    function resetLiveTuiSnapshotState() {
      clearLiveTuiSnapshotTimer();
      liveTuiMessageIdRef.current = null;
      liveTuiOutputQueuedRef.current = false;
      liveTuiSnapshotStartRowRef.current = null;
      liveTuiTranscriptRowsRef.current = [];
      clearTerminalImeStabilizeHold();
    }

    function clearPendingSubmitTimer() {
      if (!pendingSubmitTimerRef.current) return;

      window.clearTimeout(pendingSubmitTimerRef.current);
      pendingSubmitTimerRef.current = null;
    }

    function markLiveTuiSnapshotStart() {
      if (liveTuiSnapshotStartRowRef.current !== null) return;

      const terminal = terminalRef.current;
      if (!terminal) return;

      const buffer = terminal.buffer.active;
      liveTuiSnapshotStartRowRef.current =
        buffer.type === "alternate" ? 0 : Math.max(0, Math.min(buffer.baseY + buffer.cursorY, buffer.length - 1));
      syncTerminalTuiImeStableClass();
    }

    function upsertLiveTuiMessage(rows: ConversationLine[]) {
      const hasCodexWelcome = upsertCodexWelcomeMessage(rows);
      if (!dialogConversationStartedRef.current && !hasCodexWelcome) {
        writeTuiDebugLog("live-tui-skip-before-conversation", {
          hasCodexWelcome,
          rows: summarizeDebugRows(rows),
        });
        return;
      }

      const normalizedRows = normalizeSnapshotRows(rows);
      if (normalizedRows.length === 0) {
        writeTuiDebugLog("live-tui-skip-empty-normalized", {
          raw: summarizeDebugRows(rows),
          normalized: summarizeDebugRows(normalizedRows),
        });
        return;
      }

      const nextTranscriptRows = compactConversationRows(
        mergeTuiTranscriptRows(liveTuiTranscriptRowsRef.current, normalizedRows),
      );
      const nextTranscriptText = buildTextFromRows(nextTranscriptRows);
      if (!nextTranscriptText.trim()) {
        writeTuiDebugLog("live-tui-skip-empty-normalized", {
          raw: summarizeDebugRows(rows),
          normalized: summarizeDebugRows(normalizedRows),
        });
        return;
      }

      liveTuiTranscriptRowsRef.current = nextTranscriptRows;
      writeTuiDebugLog("live-tui-upsert", {
        raw: summarizeDebugRows(rows),
        normalized: summarizeDebugRows(normalizedRows),
        transcript: summarizeDebugRows(nextTranscriptRows),
      });

      const now = Date.now();
      const messageId = liveTuiMessageIdRef.current ?? createConversationId();
      liveTuiMessageIdRef.current = messageId;
      const messageGroups = splitTuiConversationRows(nextTranscriptRows);

      setConversationMessages((current) => {
        const firstExistingIndex = current.findIndex((message) => message.tuiGroupId === messageId);
        const nextGroupedMessages: ConversationMessage[] = messageGroups.map((group, index) => {
          const existing = current.find(
            (message) => message.tuiGroupId === messageId && message.id === `${messageId}-${index}`,
          );
          const text = buildTextFromRows(group.lines);

          return {
            id: `${messageId}-${index}`,
            role: group.role,
            kind: group.role === "user" ? "normal" : "tui",
            text,
            lines: group.lines,
            tuiGroupId: messageId,
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
          };
        });

        if (firstExistingIndex >= 0) {
          const existingGroup = current.filter((message) => message.tuiGroupId === messageId);
          if (
            existingGroup.length === nextGroupedMessages.length &&
            existingGroup.every((message, index) => {
              const next = nextGroupedMessages[index];
              return message.id === next.id && message.role === next.role &&
                message.text === next.text && areConversationLinesEqual(message.lines, next.lines);
            })
          ) return current;
          const nextMessages = current.filter((message) => message.tuiGroupId !== messageId);
          nextMessages.splice(firstExistingIndex, 0, ...nextGroupedMessages);
          return nextMessages.slice(-maxConversationMessages);
        }

        return [...current, ...nextGroupedMessages].slice(-maxConversationMessages);
      });
    }

    function captureLiveTuiSnapshot() {
      const perfStart = terminalPerformance.now();
      const snapshotRows = getTerminalScreenRows();
      if (buildTextFromRows(snapshotRows).trim()) {
        writeTuiDebugLog("snapshot-capture", {
          rows: summarizeDebugRows(snapshotRows),
        });
        upsertLiveTuiMessage(snapshotRows);
      } else {
        writeTuiDebugLog("snapshot-capture-empty");
      }
      if (perfStart) terminalPerformance.sample('snapshotMs', terminalPerformance.now() - perfStart);
    }

    function hasLiveTuiSnapshotContext() {
      const terminal = terminalRef.current;
      return (
        terminal?.buffer.active.type === "alternate" ||
        liveTuiMessageIdRef.current !== null ||
        liveTuiSnapshotStartRowRef.current !== null ||
        liveTuiOutputQueuedRef.current
      );
    }

    function shouldStabilizeTerminalTuiIme() {
      return (
        viewModeRef.current === "terminal" &&
        hasLiveTuiSnapshotContext() &&
        (terminalImeCompositionActiveRef.current || terminalImeStabilizeHoldRef.current)
      );
    }

    function syncTerminalTuiImeStableClass() {
      const stable = shouldStabilizeTerminalTuiIme();
      if (stable === terminalTuiImeStableRef.current) return;

      terminalTuiImeStableRef.current = stable;
      hostRef.current?.classList.toggle("terminal-tui-ime-stable", stable);
      writeTuiDebugLog("terminal-tui-ime-stable-change", { stable });
    }

    function clearTerminalImeStabilizeHold() {
      if (terminalImeStabilizeHoldTimerRef.current) {
        window.clearTimeout(terminalImeStabilizeHoldTimerRef.current);
        terminalImeStabilizeHoldTimerRef.current = null;
      }
      terminalImeStabilizeHoldRef.current = false;
      syncTerminalTuiImeStableClass();
    }

    function resetTerminalTuiImeStabilization() {
      terminalImeAnchorRef.current.release();
      if (terminalImeStabilizeHoldTimerRef.current) {
        window.clearTimeout(terminalImeStabilizeHoldTimerRef.current);
        terminalImeStabilizeHoldTimerRef.current = null;
      }
      terminalImeCompositionActiveRef.current = false;
      terminalImeStabilizeHoldRef.current = false;
      terminalTuiImeStableRef.current = false;
      hostRef.current?.classList.remove("terminal-tui-ime-stable");
    }

    function scheduleTerminalImeStabilizeHold() {
      terminalImeStabilizeHoldRef.current = true;
      syncTerminalTuiImeStableClass();

      if (terminalImeStabilizeHoldTimerRef.current) {
        window.clearTimeout(terminalImeStabilizeHoldTimerRef.current);
      }
      terminalImeStabilizeHoldTimerRef.current = window.setTimeout(() => {
        terminalImeStabilizeHoldTimerRef.current = null;
        terminalImeStabilizeHoldRef.current = false;
        syncTerminalTuiImeStableClass();
      }, terminalTuiImeStabilizeHoldMs);
    }

    function setTerminalImeCompositionActive(active: boolean) {
      if (terminalImeCompositionActiveRef.current === active) {
        syncTerminalTuiImeStableClass();
        return;
      }

      terminalImeCompositionActiveRef.current = active;
      if (active) {
        const host = hostRef.current;
        const textarea = terminalRef.current?.textarea;
        if (host && textarea) terminalImeAnchorRef.current.start(host, textarea);
      } else {
        terminalImeAnchorRef.current.release();
        // A resize may have arrived while composing. Measure the latest size
        // after xterm finishes committing the text, even without another RO event.
        scheduleFitAndResize();
      }
      writeTuiDebugLog(active ? "terminal-ime-composition-start" : "terminal-ime-composition-end");
      if (!active) {
        scheduleTerminalImeStabilizeHold();
      } else {
        syncTerminalTuiImeStableClass();
      }
    }

    function hasNonAsciiInput(data: string) {
      return /[^\x00-\x7f]/.test(data);
    }

    function stabilizeTerminalTuiImeForInput(data: string) {
      syncTerminalTuiImeStableClass();
      if (hasNonAsciiInput(data)) {
        scheduleTerminalImeStabilizeHold();
      }
    }

    function scheduleLiveTuiSnapshot() {
      clearLiveTuiSnapshotTimer();
      liveTuiSnapshotTimerRef.current = window.setTimeout(() => {
        liveTuiSnapshotTimerRef.current = null;
        captureLiveTuiSnapshot();
      }, liveTuiSnapshotDebounceMs);
    }

    function blurTerminalInput() {
      terminalRef.current?.textarea?.blur();
    }

    function getTerminalLinePixelHeight() {
      return Math.max(8, appearance.fontSize * appearance.lineHeight);
    }

    function resetTerminalTouchScroll() {
      terminalTouchScrollRef.current = null;
    }

    function handleTerminalTouchStart(event: TouchEvent) {
      if (viewModeRef.current !== "terminal") return;
      if (event.touches.length !== 1) {
        resetTerminalTouchScroll();
        return;
      }

      const touch = event.touches[0];
      terminalTouchScrollRef.current = {
        touchId: touch.identifier,
        startClientX: touch.clientX,
        startClientY: touch.clientY,
        lastClientY: touch.clientY,
        accumulatedDelta: 0,
        scrolling: false,
      };
    }

    function handleTerminalTouchMove(event: TouchEvent) {
      if (hostRef.current?.dataset.selecting) return;
      if (viewModeRef.current !== "terminal") return;

      const scroll = terminalTouchScrollRef.current;
      const terminal = terminalRef.current;
      if (!scroll || !terminal) return;

      const touch = Array.from(event.touches).find((item) => item.identifier === scroll.touchId);
      if (!touch) return;
      if (event.touches.length !== 1) {
        resetTerminalTouchScroll();
        return;
      }
      if (!scroll.scrolling) {
        const distanceY = Math.abs(touch.clientY - scroll.startClientY);
        if (distanceY < 8 || distanceY <= Math.abs(touch.clientX - scroll.startClientX)) return;
        scroll.scrolling = true;
      }

      const deltaY = scroll.lastClientY - touch.clientY;
      scroll.lastClientY = touch.clientY;
      scroll.accumulatedDelta += deltaY;
      if (event.cancelable) {
        event.preventDefault();
      }
      event.stopPropagation();

      const lineHeight = getTerminalLinePixelHeight();
      const lines = Math.trunc(scroll.accumulatedDelta / lineHeight);
      if (lines === 0) return;

      // Let xterm encode wheel input for full-screen TUIs and mouse protocols.
      // Normal shell history stays local and never receives arrow-key input.
      if (usesProgramScroll(terminal.buffer.active.type, terminal.modes.mouseTrackingMode)) {
        terminal.element?.dispatchEvent(new WheelEvent("wheel", {
          deltaY: lines,
          deltaMode: WheelEvent.DOM_DELTA_LINE,
          clientX: touch.clientX,
          clientY: touch.clientY,
          bubbles: true,
          cancelable: true,
        }));
      } else {
        terminal.scrollLines(lines);
      }
      scroll.accumulatedDelta -= lines * lineHeight;
    }

    function handleTerminalTouchEnd(event: TouchEvent) {
      const scroll = terminalTouchScrollRef.current;
      if (!scroll) return;

      const stillActive = Array.from(event.touches).some((touch) => touch.identifier === scroll.touchId);
      if (!stillActive) {
        if (scroll.scrolling && event.cancelable) event.preventDefault();
        resetTerminalTouchScroll();
      }
    }

    function syncDialogReadingPosition() {
      const log = conversationLogRef.current;
      if (!log || viewModeRef.current !== "dialog") return;
      dialogScrollTopRef.current = log.scrollTop;
      dialogFollowOutputRef.current = log.scrollHeight - log.clientHeight - log.scrollTop < 32;
      setShowLatest(!dialogFollowOutputRef.current);
      syncDialogQuickScroll();
    }

    function scrollToLatest() {
      if (viewModeRef.current === "dialog") {
        dialogFollowOutputRef.current = true;
        const log = conversationLogRef.current;
        if (log) log.scrollTop = log.scrollHeight;
        syncDialogReadingPosition();
      } else {
        terminalRef.current?.scrollToBottom();
      }
      setShowLatest(false);
    }

    function syncDialogQuickScroll() {
      const log = conversationLogRef.current;
      if (!log || viewModeRef.current !== "dialog") return;
      const next = { position: log.scrollTop, max: Math.max(0, log.scrollHeight - log.clientHeight), viewport: log.clientHeight };
      setDialogScroll(current => current.position === next.position && current.max === next.max && current.viewport === next.viewport ? current : next);
    }

    function syncTerminalQuickScroll() {
      const terminal = terminalRef.current;
      if (!terminal) return;
      const perfStart = terminalPerformance.now();
      const buffer = terminal.buffer.active;
      const program = usesProgramScroll(buffer.type, terminal.modes.mouseTrackingMode);
      if (program) {
        const tracker = programScrollRef.current ??= new TerminalProgramScroll(terminal.rows);
        tracker.observe(Array.from({ length: terminal.rows }, (_, row) =>
          buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? ""), terminal.cols, performance.now());
      } else {
        programScrollRef.current = null;
      }
      const tracker = programScrollRef.current;
      const next = { position: tracker ? tracker.range - tracker.distance : buffer.viewportY,
        max: tracker ? tracker.range : buffer.baseY, viewport: terminal.rows, program };
      setTerminalScroll(current => current.position === next.position && current.max === next.max && current.viewport === next.viewport && current.program === next.program ? current : next);
      if (perfStart) terminalPerformance.sample('scrollSyncMs', terminalPerformance.now() - perfStart);
    }

    function scrollDialogTo(position: number) {
      const log = conversationLogRef.current;
      if (!log) return;
      log.scrollTop = position;
      syncDialogReadingPosition();
    }

    function stepTerminalScroll(lines: number) {
      const terminal = terminalRef.current;
      if (!terminal) return;
      if (usesProgramScroll(terminal.buffer.active.type, terminal.modes.mouseTrackingMode)) {
        const screen = terminal.element?.querySelector('.xterm-screen')?.getBoundingClientRect();
        if (!screen) return;
        // Target the TUI canvas, not the external rail. xterm's fallback emits one key per event.
        const count = Math.min(40, Math.max(1, Math.abs(Math.round(lines))));
        for (let index = 0; index < count; index += 1) {
          terminal.element?.dispatchEvent(new WheelEvent('wheel', {
            deltaY: Math.sign(lines), deltaMode: WheelEvent.DOM_DELTA_LINE,
            clientX: screen.left + screen.width / 2, clientY: screen.top + screen.height / 2,
            bubbles: true, cancelable: true,
          }));
        }
      } else {
        terminal.scrollLines(Math.round(lines));
      }
      syncTerminalQuickScroll();
    }

    function consumePendingEchoLine(line: string) {
      const normalizedLine = line.trim();
      if (!normalizedLine) return false;

      for (const [index, pendingInput] of pendingEchoInputsRef.current.entries()) {
        if (pendingInput === normalizedLine) {
          pendingEchoInputsRef.current.splice(index, 1);
          return true;
        }

        if (pendingInput.startsWith(normalizedLine)) {
          pendingEchoInputsRef.current[index] = pendingInput.slice(normalizedLine.length).trimStart();
          return true;
        }
      }

      return false;
    }

    function rememberUserConversationInput(text: string) {
      const normalizedText = normalizeInput(text).trim();
      if (!normalizedText) return;

      dialogConversationStartedRef.current = true;
      recentUserInputsRef.current = [...recentUserInputsRef.current, normalizedText].slice(-12);
      pendingEchoInputsRef.current = [...pendingEchoInputsRef.current, normalizedText].slice(-6);
    }

    function appendConversationMessage(role: ConversationRole, text: string) {
      const normalizedText = role === "terminal" ? formatTerminalConversationText(text) : normalizeInput(text).trimEnd();
      if (!normalizedText.trim()) return;

      if (role === "user") {
        resetLiveTuiSnapshotState();
        rememberUserConversationInput(normalizedText);
      }

      const displayText = role === "terminal" ? truncateConversationText(normalizedText) : normalizedText;
      const now = Date.now();
      setConversationMessages((current) => {
        const last = current[current.length - 1];
        if (
          role === "terminal" &&
          last?.role === "terminal" &&
          (last.kind ?? "normal") !== "tui" &&
          now - last.updatedAt <= conversationOutputMergeWindowMs
        ) {
          const nextText = truncateConversationText(`${last.text}\n${displayText}`.replace(/\n{4,}/g, "\n\n\n"));
          return [
            ...current.slice(0, -1),
            {
              ...last,
              text: nextText,
              lines: undefined,
              updatedAt: now,
            },
          ].slice(-maxConversationMessages);
        }

        const nextMessage: ConversationMessage = {
          id: createConversationId(),
          role,
          kind: "normal",
          text: displayText,
          lines: undefined,
          createdAt: now,
          updatedAt: now,
        };

        return [...current, nextMessage].slice(-maxConversationMessages);
      });
    }

    function restoreReplayViewport() {
      queuedOutputSizeRef.current = null;
      const viewport = replayViewportRef.current;
      if (!viewport) return;
      replayViewportRef.current = null;
      terminalRef.current?.resize(viewport.cols, viewport.rows);
      scheduleFitAndResize({ force: true });
    }

    function clearOutputQueue() {
      restoreReplayViewport();
      if (outputSettleFrameRef.current !== null) {
        window.cancelAnimationFrame(outputSettleFrameRef.current);
        outputSettleFrameRef.current = null;
      }
      outputQueueRef.current = [];
      outputWriterActiveRef.current = false;
      terminalCursorOutputFilterRef.current.reset();
      resetLiveTuiSnapshotState();
      if (codexWelcomeMessageIdRef.current) {
        const messageId = codexWelcomeMessageIdRef.current;
        codexWelcomeMessageIdRef.current = null;
        setConversationMessages((current) => current.filter((message) => message.id !== messageId));
      }
      setTuiContextUsage(null);
      outputCursorControllerRef.current?.revealNow();
      hostRef.current?.classList.remove("terminal-tui-active");
      resetTerminalTuiImeStabilization();
      writeTuiDebugLog("output-queue-clear");
    }

    function discardQueuedOutput() {
      restoreReplayViewport();
      outputQueueRef.current = [];
      outputWriterActiveRef.current = false;
      liveTuiOutputQueuedRef.current = false;
      clearLiveTuiSnapshotTimer();
      revealCursorForInput();
      writeTuiDebugLog("output-queue-discard");
    }

    function setOutputCursorSuppressed(suppressed: boolean) {
      if (suppressed) {
        outputCursorControllerRef.current?.suppress();
      } else {
        outputCursorControllerRef.current?.revealNow();
      }
    }

    function syncCursorSuppressionClass() {
      hostRef.current?.classList.toggle("terminal-output-streaming", outputCursorSuppressedRef.current);
      syncTerminalTuiImeStableClass();
    }

    function suppressCursorDuringOutput() {
      outputCursorControllerRef.current?.suppress();
    }

    function revealCursorAfterOutputSettles(isTuiOutput = false) {
      writeTuiDebugLog("cursor-reveal-scheduled", { isTuiOutput });
      outputCursorControllerRef.current?.revealAfter(
        isTuiOutput ? tuiOutputCursorRevealDelayMs : outputCursorRevealDelayMs,
        () => !outputWriterActiveRef.current && outputQueueRef.current.length === 0,
        () => logCursorDebug("cursor-revealed-after-output"),
      );
    }

    function revealCursorForInput(options: { keepSuppressedForTuiIme?: boolean } = {}) {
      if (options.keepSuppressedForTuiIme) {
        stabilizeTerminalTuiImeForInput("");
        if (shouldStabilizeTerminalTuiIme()) {
          if (outputCursorSuppressedRef.current) {
            syncCursorSuppressionClass();
          } else {
            setOutputCursorSuppressed(true);
          }
          logCursorDebug("cursor-kept-suppressed-for-tui-ime-input");
          return;
        }
      }

      setOutputCursorSuppressed(false);
      logCursorDebug("cursor-revealed-for-input");
    }

    function pumpTerminalOutput() {
      const terminal = terminalRef.current;
      const queue = outputQueueRef.current;
      const next = takeTerminalOutputBatch(queue);

      if (!terminal || !next) {
        restoreReplayViewport();
        outputWriterActiveRef.current = false;
        writeTuiDebugLog("output-pump-drained", {
          hadTerminal: Boolean(terminal),
          liveTuiOutputQueued: liveTuiOutputQueuedRef.current,
        });
        // xterm may still be flushing synchronized output (DEC 2026) from the
        // final write callback. Give its renderer two frames to present that
        // batch before changing React state or the cursor layer. Doing both in
        // the same frame can repaint the whole terminal at stream end.
        if (outputSettleFrameRef.current !== null) {
          window.cancelAnimationFrame(outputSettleFrameRef.current);
        }
        outputSettleFrameRef.current = window.requestAnimationFrame(() => {
          outputSettleFrameRef.current = window.requestAnimationFrame(() => {
            outputSettleFrameRef.current = null;
            if (outputWriterActiveRef.current || outputQueueRef.current.length > 0) return;
            if (terminal && liveTuiOutputQueuedRef.current) {
              liveTuiOutputQueuedRef.current = false;
              scheduleLiveTuiSnapshot();
            } else {
              liveTuiOutputQueuedRef.current = false;
            }
            revealCursorAfterOutputSettles(
              hostRef.current?.classList.contains("terminal-tui-active") ?? false,
            );
          });
        });
        return;
      }

      terminal.write(next, () => {
        if (queue !== outputQueueRef.current) return;
        logCursorDebug("terminal-write-complete");
        if (liveTuiOutputQueuedRef.current) {
          scheduleLiveTuiSnapshot();
        }
        pumpTerminalOutput();
      });
    }

    function enqueueSnapshot(snapshot: TerminalStarted) {
      if (snapshot.outputSegments) {
        for (const segment of snapshot.outputSegments) enqueueTerminalOutput(segment.data, segment);
      } else if (snapshot.output) {
        enqueueTerminalOutput(snapshot.output);
      }
    }

    function enqueueTerminalOutput(data: string, size?: { cols?: number; rows?: number }) {
      if (!data) return;
      terminalPerformance.output(tabId);

      const normalizedData = terminalCursorOutputFilterRef.current.write(data);
      if (!normalizedData) return;

      const displayData = mapLightThemeTuiBackgrounds(normalizedData, appearance);
      updateTuiContextUsageFromText(displayData);
      const terminal = terminalRef.current;
      const activeAlternateBuffer = terminal?.buffer.active.type === "alternate";
      const isAlternateBufferExitOnly =
        Boolean(activeAlternateBuffer) && hasAlternateBufferDisable(displayData) && !hasSnapshotVisibleText(displayData);
      const useLiveTerminalOutput =
        !isAlternateBufferExitOnly && (shouldUseLiveTerminalOutput(displayData) || activeAlternateBuffer);

      writeTuiDebugLog("terminal-output-enqueue", {
        dataLength: data.length,
        displayLength: displayData.length,
        activeAlternateBuffer,
        isAlternateBufferExitOnly,
        useLiveTerminalOutput,
        preview: safeDebugText(displayData),
      });
      if (useLiveTerminalOutput) {
        markLiveTuiSnapshotStart();
        liveTuiOutputQueuedRef.current = true;
      } else {
        appendConversationMessage("terminal", displayData);
      }
      suppressCursorDuringOutput();
      const cols = size?.cols;
      const rows = size?.rows;
      const queuedSize = queuedOutputSizeRef.current;
      if (terminal && cols && rows && (queuedSize?.cols !== cols || queuedSize.rows !== rows)) {
        queuedOutputSizeRef.current = { cols, rows };
        outputQueueRef.current.push(() => {
          if (terminal.cols === cols && terminal.rows === rows) return;
          replayViewportRef.current ??= { cols: terminal.cols, rows: terminal.rows };
          terminal.resize(cols, rows);
        });
      }
      for (let index = 0; index < displayData.length; index += outputChunkSize) {
        outputQueueRef.current.push(displayData.slice(index, index + outputChunkSize));
      }

      if (!outputWriterActiveRef.current) {
        outputWriterActiveRef.current = true;
        pumpTerminalOutput();
      }
    }

    function writeRawTerminalInput(data: string) {
      const sessionId = sessionIdRef.current;
      if (!sessionId || !data) return;
      shellInputRef.current = "awaiting-output";

      if (/^\x1b(?:\[[ABHF]|O[ABHF]|\[[56]~)/.test(data)) programScrollRef.current?.request(performance.now());
      stabilizeTerminalTuiImeForInput(data);
      revealCursorForInput({ keepSuppressedForTuiIme: true });
      invoke("terminal_write", {
        sessionId,
        data,
      }).catch(error => {
        clearPendingSubmitTimer();
        reportTerminalError(error);
      });
    }

    function normalizeInput(input: string) {
      return input.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    }

    function formatCommandInput(input: string) {
      const normalizedInput = normalizeInput(input).trimEnd();
      if (!normalizedInput) return "";

      return `${normalizedInput.replace(/\n/g, "\r")}\r`;
    }

    function sendRawOrQueueInput(data: string) {
      if (!data) return;

      if (sessionIdRef.current) {
        writeRawTerminalInput(data);
        return;
      }

      pendingRawInputRef.current = `${pendingRawInputRef.current ?? ""}${data}`;
      void startSession();
    }

    function submitRawOrQueueInput(data: string, delayMs = 0) {
      clearPendingSubmitTimer();

      if (sessionIdRef.current) {
        pendingSubmitTimerRef.current = window.setTimeout(() => {
          pendingSubmitTimerRef.current = null;
          writeRawTerminalInput(data);
        }, delayMs);
        return;
      }

      pendingRawInputRef.current = `${pendingRawInputRef.current ?? ""}${data}`;
      void startSession();
    }

    function sendComposerInputToTerminal(input: string, suffix = "\r") {
      const terminal = terminalRef.current;
      const normalizedInput = normalizeInput(input);
      if (!normalizedInput.trim()) return;

      if (terminal?.modes.bracketedPasteMode) {
        sendRawOrQueueInput(`\x1b[200~${normalizedInput}\x1b[201~`);
        submitRawOrQueueInput(suffix, bracketedPasteSubmitDelayMs);
        return;
      }

      const data = normalizedInput.includes("\n")
        ? `${normalizedInput.replace(/\n/g, "\r")}${suffix}`
        : `${normalizedInput}${suffix}`;
      sendRawOrQueueInput(data);
    }

    function markDialogConversationStartedFromTerminalInput(data: string) {
      if (dialogConversationStartedRef.current || !isDirectTerminalConversationInputContext()) return;

      const printableInput = data
        .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
        .replace(/\x1b[@-Z\\-_]/g, "")
        .replace(/[\x00-\x1f\x7f]/g, "")
        .trim();
      if (printableInput || /[\r\n]/.test(data)) {
        dialogConversationStartedRef.current = true;
      }
    }

    function isDirectTerminalConversationInputContext() {
      return hasLiveTuiSnapshotContext() || codexWelcomeMessageIdRef.current !== null;
    }

    function getTerminalInputEscapeSequenceLength(value: string, index: number) {
      if (value[index] !== "\x1b") return 1;

      const next = value[index + 1];
      if (!next) return 1;

      if (next === "[") {
        for (let cursor = index + 2; cursor < value.length; cursor += 1) {
          const code = value.charCodeAt(cursor);
          if (code >= 0x40 && code <= 0x7e) {
            return cursor - index + 1;
          }
        }
        return value.length - index;
      }

      if (next === "O") {
        return Math.min(3, value.length - index);
      }

      return 2;
    }

    function removeLastInputCharacter(value: string) {
      return Array.from(value).slice(0, -1).join("");
    }

    function trackDirectTerminalConversationInput(data: string) {
      if (!isDirectTerminalConversationInputContext()) {
        directTerminalInputDraftRef.current = "";
        directTerminalBracketedPasteRef.current = false;
        return;
      }

      let draft = directTerminalInputDraftRef.current;
      let isBracketedPaste = directTerminalBracketedPasteRef.current;
      const submittedInputs: string[] = [];

      for (let index = 0; index < data.length;) {
        if (data.startsWith("\x1b[200~", index)) {
          isBracketedPaste = true;
          index += "\x1b[200~".length;
          continue;
        }

        if (data.startsWith("\x1b[201~", index)) {
          isBracketedPaste = false;
          index += "\x1b[201~".length;
          continue;
        }

        const character = data[index];
        if (isBracketedPaste) {
          draft += character;
          index += 1;
          continue;
        }

        if (character === "\x1b") {
          index += getTerminalInputEscapeSequenceLength(data, index);
          continue;
        }

        if (character === "\r" || character === "\n") {
          const submittedInput = normalizeInput(draft).trimEnd();
          if (submittedInput.trim()) {
            submittedInputs.push(submittedInput);
          }
          draft = "";
          index += character === "\r" && data[index + 1] === "\n" ? 2 : 1;
          continue;
        }

        if (character === "\x7f" || character === "\b") {
          draft = removeLastInputCharacter(draft);
          index += 1;
          continue;
        }

        if (character === "\x03" || character === "\x04" || character === "\x15" || character === "\x18") {
          draft = "";
          index += 1;
          continue;
        }

        if (character === "\x17") {
          draft = draft.replace(/\S+\s*$/, "");
          index += 1;
          continue;
        }

        if (character >= " " || character > "\x7f") {
          draft += character;
        }

        index += 1;
      }

      directTerminalInputDraftRef.current = draft;
      directTerminalBracketedPasteRef.current = isBracketedPaste;
      submittedInputs.forEach((input) => appendConversationMessage("user", input));
    }

    function isPasteShortcut(event: KeyboardEvent) {
      const key = event.key.toLowerCase();
      return (
        event.type === "keydown" &&
        (((event.ctrlKey || event.metaKey) && !event.altKey && key === "v") ||
          (event.shiftKey && !event.ctrlKey && !event.metaKey && key === "insert"))
      );
    }

    async function stopSession() {
      const sessionId = sessionIdRef.current;
      attachingSessionRef.current = null;
      attachOutputRef.current = [];
      outputRecoveryAgainRef.current = false;
      startingSessionIdRef.current = null;
      sessionIdRef.current = null;
      pendingStartSessionRef.current = false;
      pendingRawInputRef.current = null;
      lastResizeRef.current = null;
      lastFitHostSizeRef.current = null;
      directTerminalInputDraftRef.current = "";
      directTerminalBracketedPasteRef.current = false;
      isLifecycleStoppingRef.current = true;
      dialogConversationStartedRef.current = false;
      clearPendingSubmitTimer();
      setSession(null);
      clearOutputQueue();
      if (sessionId) {
        await invoke("terminal_stop", { sessionId }).catch(error => onError(`停止会话失败：${String(error)}。后台保留的会话可在设置列表中重试。`));
      }
    }

    async function flushPendingRawInput(sessionId: string) {
      if (sessionIdRef.current !== sessionId || isLifecycleStoppingRef.current) return;
      const data = pendingRawInputRef.current;
      if (!data) return;

      pendingRawInputRef.current = null;
      writeRawTerminalInput(data);
    }

    function applyWindowsPtyOptions(started: TerminalStarted) {
      const terminal = terminalRef.current;
      if (!terminal || typeof started.windowsBuildNumber !== "number") return;

      terminal.options.windowsPty = {
        backend: "conpty",
        buildNumber: started.windowsBuildNumber,
      };
    }

    function getTerminalHostSize() {
      const host = hostRef.current;
      if (!host) return null;

      const rect = host.getBoundingClientRect();
      return {
        width: rect.width,
        height: rect.height,
      };
    }

    function hasTerminalHostSizeChanged(nextSize: { width: number; height: number } | null) {
      if (!nextSize || nextSize.width <= 0 || nextSize.height <= 0) return false;

      const previousSize = lastFitHostSizeRef.current;
      if (!previousSize) return true;

      return (
        Math.abs(previousSize.width - nextSize.width) >= terminalHostSizeEpsilon ||
        Math.abs(previousSize.height - nextSize.height) >= terminalHostSizeEpsilon
      );
    }

    function fitTerminal(options: { force?: boolean } = {}) {
      const terminal = terminalRef.current;
      const fit = fitRef.current;
      if (!terminal || !fit) return null;

      // Do not move the IME origin mid-composition. End/blur replays the fit;
      // the post-input cursor suppression hold must NOT postpone layout fitting.
      if (terminalImeCompositionActiveRef.current) return null;

      // Measure the phone for the PTY without reflowing an unfinished history write.
      if (replayViewportRef.current) return fit.proposeDimensions() ?? replayViewportRef.current;

      const hostSize = getTerminalHostSize();
      if (!hostSize || hostSize.width <= 0 || hostSize.height <= 0 ||
          (!options.force && !hasTerminalHostSizeChanged(hostSize))) {
        return {
          cols: terminal.cols || 100,
          rows: terminal.rows || 28,
        };
      }

      fit.fit();
      queuedOutputSizeRef.current = null;
      lastFitHostSizeRef.current = hostSize;
      return {
        cols: terminal.cols || 100,
        rows: terminal.rows || 28,
      };
    }

    function fitAndResize(options: { force?: boolean } = {}) {
      // Startup synchronizes its own resize before launching a pending TUI.
      // Do not let a debounced resize overtake that acknowledged size.
      if (!isVisibleRef.current || isStartingRef.current) return;

      const size = fitTerminal(options);
      const sessionId = sessionIdRef.current;
      if (!size || !sessionId) return;

      const lastResize = lastResizeRef.current;
      if (lastResize && lastResize.cols === size.cols && lastResize.rows === size.rows) {
        return;
      }

      lastResizeRef.current = size;
      invoke("terminal_resize", {
        sessionId,
        cols: size.cols,
        rows: size.rows,
      }).catch(() => {
        if (sessionIdRef.current === sessionId && lastResizeRef.current === size) lastResizeRef.current = null;
      });
    }

    async function synchronizeStartupSize(sessionId: string) {
      // terminal_start may resolve after React has changed the visible layout.
      // Let that layout commit, then start the TUI only after the PTY has the
      // same dimensions as xterm. No focus or synthetic input is needed.
      await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()));
      while (isVisibleRef.current && sessionIdRef.current === sessionId && !isLifecycleStoppingRef.current) {
        const size = fitTerminal({ force: true });
        if (!size) return;
        const previous = lastResizeRef.current;
        if (previous?.cols === size.cols && previous.rows === size.rows) return;
        await invoke("terminal_resize", { sessionId, cols: size.cols, rows: size.rows });
        if (sessionIdRef.current !== sessionId || isLifecycleStoppingRef.current) return;
        lastResizeRef.current = size;
        // A keyboard or panel can move again while the request is in flight.
      }
    }

    function clearScheduledResize() {
      if (resizeTimerRef.current) {
        window.clearTimeout(resizeTimerRef.current);
        resizeTimerRef.current = null;
      }
      if (resizeFrameRef.current) {
        window.cancelAnimationFrame(resizeFrameRef.current);
        resizeFrameRef.current = null;
      }
      resizeSettleTimersRef.current.forEach((timer) => window.clearTimeout(timer));
      resizeSettleTimersRef.current = [];
    }

    function scheduleFitAndResize(options: { force?: boolean; settle?: boolean } = {}) {
      if (!isVisibleRef.current) return;

      clearScheduledResize();
      resizeTimerRef.current = window.setTimeout(() => {
        resizeTimerRef.current = null;
        fitAndResize({ force: options.force });

        resizeFrameRef.current = window.requestAnimationFrame(() => {
          resizeFrameRef.current = null;
          fitAndResize({ force: options.force });
        });

        if (options.force || options.settle) {
          resizeSettleTimersRef.current = resizeSettleDelays.map((delay) =>
            window.setTimeout(() => fitAndResize({ force: options.force }), delay),
          );
        }
      }, resizeDebounceMs);
    }

    async function startSession(options: { restartIfStarting?: boolean } = {}) {
      const terminal = terminalRef.current;
      if (!terminal) return;
      if (isStartingRef.current) {
        if (options.restartIfStarting) {
          pendingStartSessionRef.current = true;
          isLifecycleStoppingRef.current = false;
        }
        return;
      }

      pendingStartSessionRef.current = false;
      isStartingRef.current = true;
      shellInputRef.current = initialAttachSessionRef.current ? "used" : "untouched";
      isLifecycleStoppingRef.current = false;
      setIsStarting(true);
      clearOutputQueue();
      lastResizeRef.current = null;
      lastFitHostSizeRef.current = null;
      terminal.reset();
      setWindowTitle(null);
      writeTuiDebugLog("session-start-request");

      try {
        const size = isVisibleRef.current ? fitTerminal({ force: true }) ?? { cols: 100, rows: 28 } : { cols: 100, rows: 28 };
        const attaching = initialAttachSessionRef.current;
        const sessionId = attaching || createClientId();
        const requestedProjectId = activeProjectIdRef.current || null;
        startingSessionIdRef.current = sessionId;
        attachingSessionRef.current = attaching || null;
        attachOutputRef.current = [];
        attachOutputCharsRef.current = 0;
        attachOutputOverflowRef.current = false;
        lastOutputSequenceRef.current = 0;
        lastResizeRef.current = attaching ? null : size;

        const started = await invoke<TerminalStarted>(attaching ? "terminal_attach" : "terminal_start", {
          ...(attaching ? { includeOutputSizes: true } : {}),
          sessionId,
          projectId: requestedProjectId,
          cols: size.cols,
          rows: size.rows,
        });
        writeTuiDebugLog("session-started", {
          sessionId: started.sessionId,
          shell: started.shell,
          cwd: started.cwd,
          size,
        });
        const projectChangedWhileStarting = (activeProjectIdRef.current || null) !== requestedProjectId;
        if (
          startingSessionIdRef.current !== started.sessionId ||
          isLifecycleStoppingRef.current ||
          projectChangedWhileStarting
        ) {
          if (startingSessionIdRef.current === started.sessionId) {
            startingSessionIdRef.current = null;
          }
          lastResizeRef.current = null;
          lastFitHostSizeRef.current = null;
          if (attaching) releaseServerSession(started.sessionId);
          else await invoke("terminal_stop", { sessionId: started.sessionId }).catch(() => undefined);
          if (projectChangedWhileStarting && !isLifecycleStoppingRef.current) {
            pendingStartSessionRef.current = true;
          }
          return;
        }

        applyWindowsPtyOptions(started);
        initialAttachSessionRef.current = undefined;
        startingSessionIdRef.current = null;
        sessionIdRef.current = started.sessionId;
        setSession(started);
        appendConversationMessage("terminal", `${started.shell}\n${started.cwd}`);
        terminal.clear();
        if (attaching) {
          if (started.outputTruncated) terminal.writeln("\x1b[38;5;245m已恢复最近输出；较早内容已超出服务器缓存。\x1b[0m");
          lastOutputSequenceRef.current = started.outputSequence ?? 0;
          enqueueSnapshot(started);
          for (const output of attachOutputOverflowRef.current ? [] : attachOutputRef.current) {
            if (output.sequence !== undefined && output.sequence <= lastOutputSequenceRef.current) continue;
            if (output.sequence !== undefined) lastOutputSequenceRef.current = output.sequence;
            enqueueTerminalOutput(output.data, output);
          }
          if (attachOutputOverflowRef.current) outputRecoveryAgainRef.current = true;
        } else {
          terminal.writeln(`\x1b[38;5;113m${started.shell}\x1b[0m  \x1b[38;5;245m${started.cwd}\x1b[0m`);
        }
        attachingSessionRef.current = null;
        attachOutputRef.current = [];
        if (outputRecoveryAgainRef.current) void recoverSessionOutput();
        if (!isTauriRuntime() && started.shell === "Browser preview") {
          terminal.writeln(`\x1b[38;5;245m${browserPreviewMessage}\x1b[0m`);
        }
        const historyId = pendingHistoryRef.current;
        if (historyId || pendingRawInputRef.current) {
          try {
            await synchronizeStartupSize(started.sessionId);
          } catch (error) {
            // The PTY already exists. Keep its stop/restart controls usable;
            // a failed resize must neither orphan it nor launch at a stale size.
            if (sessionIdRef.current === started.sessionId && !isLifecycleStoppingRef.current) {
              pendingRawInputRef.current = null;
              if (historyId) clearHistorySession();
              onError(`终端尺寸同步失败，待执行命令未发送，请重试：${String(error)}`);
              scheduleFitAndResize({ force: true, settle: true });
            }
            return;
          }
        }
        if (historyId && pendingHistoryRef.current === historyId && sessionIdRef.current === started.sessionId) {
          await sendHistoryCommand(started.sessionId, historyId);
        }
        await flushPendingRawInput(started.sessionId);
        if (sessionIdRef.current === started.sessionId && !isLifecycleStoppingRef.current) {
          scheduleFitAndResize({ force: true, settle: true });
        }
      } catch (err) {
        attachingSessionRef.current = null;
        attachOutputRef.current = [];
        startingSessionIdRef.current = null;
        sessionIdRef.current = null;
        lastResizeRef.current = null;
        lastFitHostSizeRef.current = null;
        const message = String(err);
        if (!pendingStartSessionRef.current) clearHistorySession();
        writeTuiDebugLog("session-start-error", { message });
        terminal.writeln(`\x1b[31m${message}\x1b[0m`);
        onError(message);
      } finally {
        isStartingRef.current = false;
        setIsStarting(false);
        if (
          pendingStartSessionRef.current &&
          terminalRef.current &&
          !isLifecycleStoppingRef.current
        ) {
          pendingStartSessionRef.current = false;
          void startSession(options);
        }
      }
    }

    async function restartSession() {
      clearHistorySession();
      initialAttachSessionRef.current = undefined;
      await stopSession();
      await startSession();
    }

    async function recoverSessionOutput() {
      const id = sessionIdRef.current;
      if (!id || isTauriRuntime()) return;
      if (attachingSessionRef.current) {
        outputRecoveryAgainRef.current = true;
        return;
      }
      outputRecoveryAgainRef.current = false;
      attachingSessionRef.current = id;
      attachOutputRef.current = [];
      attachOutputCharsRef.current = 0;
      attachOutputOverflowRef.current = false;
      try {
        const recovered = await invoke<TerminalStarted>("terminal_attach", {
          sessionId: id, afterSequence: lastOutputSequenceRef.current, includeOutputSizes: true,
        });
        if (sessionIdRef.current !== id) {
          releaseServerSession(id);
          return;
        }
        if (recovered.outputTruncated) {
          clearOutputQueue();
          terminalRef.current?.reset();
          terminalRef.current?.writeln("\x1b[38;5;245m断线期间输出超出缓存，已恢复最近内容。\x1b[0m");
        }
        enqueueSnapshot(recovered);
        lastOutputSequenceRef.current = recovered.outputSequence ?? lastOutputSequenceRef.current;
        for (const output of attachOutputOverflowRef.current ? [] : attachOutputRef.current) {
          if (output.sequence !== undefined && output.sequence <= lastOutputSequenceRef.current) continue;
          if (output.sequence !== undefined) lastOutputSequenceRef.current = output.sequence;
          enqueueTerminalOutput(output.data, output);
        }
        if (attachOutputOverflowRef.current) outputRecoveryAgainRef.current = true;
        setSession(current => current?.sessionId === id ? { ...current, keepAlive: recovered.keepAlive } : current);
      } catch (error) {
        if (sessionIdRef.current === id) {
          for (const output of attachOutputRef.current) {
            if (output.sequence !== undefined && output.sequence <= lastOutputSequenceRef.current) continue;
            if (output.sequence !== undefined) lastOutputSequenceRef.current = output.sequence;
            enqueueTerminalOutput(output.data, output);
          }
          onError(`恢复断线输出失败：${String(error)}`);
        }
      } finally {
        if (attachingSessionRef.current === id) {
          attachingSessionRef.current = null;
          attachOutputRef.current = [];
          lastResizeRef.current = null;
          scheduleFitAndResize({ force: true, settle: true });
          if (outputRecoveryAgainRef.current && sessionIdRef.current === id) void recoverSessionOutput();
        }
      }
    }

    function clearHistorySession() {
      pendingHistoryRef.current = undefined;
      historyCommandRef.current = null;
      onHistorySessionEnd(tabId);
    }

    function shellPromptLine() {
      const terminal = terminalRef.current;
      if (!terminal || terminal.buffer.active.type !== "normal" || terminal.modes.mouseTrackingMode !== "none") return null;
      const buffer = terminal.buffer.active;
      let row = buffer.baseY + buffer.cursorY;
      let line = buffer.getLine(row);
      if (!line) return null;
      let text = line.translateToString(true);
      while (line.isWrapped && row > 0) {
        line = buffer.getLine(--row);
        if (!line) return null;
        text = line.translateToString(false) + text;
      }
      return text;
    }

    function canResumeInShell() {
      if (!terminalRef.current || pendingHistoryRef.current || historyCommandRef.current || attachingSessionRef.current ||
          initialAttachSessionRef.current || pendingRawInputRef.current || pendingSubmitTimerRef.current) return false;
      if (!sessionIdRef.current) return true;
      if (shellInputRef.current === "awaiting-output" || outputWriterActiveRef.current) return false;
      const line = shellPromptLine();
      if (line === null) return false;
      if (isEmptyShellPrompt(line)) return true;
      return shellInputRef.current === "untouched" && !hasLiveTuiSnapshotContext() &&
        (!windowTitle || sessionNameFromTitle(windowTitle) === null) && !isCodexTuiActivePromptLine(line);
    }

    async function sendHistoryCommand(sessionId: string, historyId: string) {
      pendingHistoryRef.current = undefined;
      historyCommandRef.current = "sent";
      shellInputRef.current = "awaiting-output";
      try {
        await invoke("terminal_write", { sessionId, data: formatCommandInput(`codex resume ${historyId}`) });
      } catch (error) {
        if (sessionIdRef.current === sessionId) clearHistorySession();
        reportTerminalError(error);
      }
    }

    useImperativeHandle(ref, () => ({
      canResumeInShell,
      resumeInShell(historyId) {
        const id = sessionIdRef.current;
        if (id) void sendHistoryCommand(id, historyId);
        else {
          pendingHistoryRef.current = historyId;
          void startSession();
        }
      },
      async setBackground(keepAlive) {
        const id = sessionIdRef.current;
        if (!id || isTauriRuntime() || backgroundBusy) return;
        setBackgroundBusy(true);
        try {
          await invoke("terminal_background", { sessionId: id, keepAlive });
          if (sessionIdRef.current === id) setSession(current => current ? { ...current, keepAlive } : null);
        } catch (error) {
          onError(String(error));
        } finally {
          setBackgroundBusy(false);
        }
      },
      restartSession,
      async stopSession() {
        clearHistorySession();
        await stopSession();
      },
      focus() {
        if (viewMode === "terminal" && !window.matchMedia("(pointer: coarse)").matches) {
          terminalRef.current?.focus();
        } else {
          blurTerminalInput();
        }
      },
      fit() {
        scheduleFitAndResize();
      },
      interrupt() {
        const sessionId = sessionIdRef.current;
        if (!sessionId) return;

        discardQueuedOutput();
        writeRawTerminalInput("\x03");
      },
      sendRawInput(input: string) {
        const data = terminalRef.current?.modes.applicationCursorKeysMode
          ? input.replace(/^\x1b\[([ABCDHF])$/, "\x1bO$1")
          : input;
        sendRawOrQueueInput(data);
      },
      sendComposerInput(input: string, suffix = "\r") {
        if (suffix === "\r") appendConversationMessage("user", input);
        sendComposerInputToTerminal(input, suffix);
      },
    }));

    useEffect(() => {
      const log = conversationLogRef.current;
      if (!log || viewModeRef.current !== "dialog") return;

      log.scrollTop = dialogFollowOutputRef.current ? log.scrollHeight : dialogScrollTopRef.current;
      setShowLatest(!dialogFollowOutputRef.current);
      syncDialogQuickScroll();
    }, [conversationMessages]);

    useEffect(() => {
      const log = conversationLogRef.current;
      if (!log) return;

      const sync = () => {
        if (viewModeRef.current === "dialog" && dialogFollowOutputRef.current) {
          log.scrollTop = log.scrollHeight;
        }
        syncDialogQuickScroll();
      };
      const observer = new ResizeObserver(sync);
      observer.observe(log);
      const frame = window.requestAnimationFrame(sync);
      log.addEventListener("scroll", syncDialogReadingPosition, { passive: true });
      window.addEventListener("resize", sync);
      window.visualViewport?.addEventListener("resize", sync);

      return () => {
        observer.disconnect();
        window.cancelAnimationFrame(frame);
        log.removeEventListener("scroll", syncDialogReadingPosition);
        window.removeEventListener("resize", sync);
        window.visualViewport?.removeEventListener("resize", sync);
      };
    }, [isVisible, viewMode, tuiContextUsage]);

    useEffect(() => {
      const host = hostRef.current;
      if (!host) return;

      const handleTouchCancel = () => resetTerminalTouchScroll();
      host.addEventListener("touchstart", handleTerminalTouchStart, { passive: true });
      host.addEventListener("touchmove", handleTerminalTouchMove, { passive: false, capture: true });
      host.addEventListener("touchend", handleTerminalTouchEnd, { passive: false });
      host.addEventListener("touchcancel", handleTouchCancel, { passive: true });

      return () => {
        host.removeEventListener("touchstart", handleTerminalTouchStart);
        host.removeEventListener("touchmove", handleTerminalTouchMove, true);
        host.removeEventListener("touchend", handleTerminalTouchEnd);
        host.removeEventListener("touchcancel", handleTouchCancel);
      };
    }, [appearance.fontSize, appearance.lineHeight]);

    useEffect(() => {
      onRuntimeChange(tabId, { session, isStarting, backgroundBusy, windowTitle });
    }, [isStarting, onRuntimeChange, session, tabId, backgroundBusy, windowTitle]);

    useEffect(() => {
      isActiveRef.current = isActive;
    }, [isActive]);

    useEffect(() => {
      isVisibleRef.current = isVisible;
      if (!isVisible) return;

      scheduleFitAndResize();
    }, [isVisible]);

    useEffect(() => {
      const host = hostRef.current;
      if (!host) return;

      void ensureTuiDebugLogReady().then(() => {
        writeTuiDebugLog("debug-log-ready", { path: tuiDebugLogPath });
      });
      setConversationMessages([]);
      const terminal = new XTerm({
        allowProposedApi: false,
        convertEol: false,
        cursorBlink: false,
        cursorInactiveStyle: "none",
        cursorStyle: "bar",
        cursorWidth: 2,
        fontWeight: appearance.fontWeight ?? 400,
        fontFamily: appearance.fontFamily || defaultTerminalFontFamily,
        fontSize: appearance.fontSize,
        lineHeight: appearance.lineHeight,
        minimumContrastRatio: 4.5,
        smoothScrollDuration: 0,
        scrollback: 4000,
        theme: getXtermTheme(appearance),
      });
      const fit = new FitAddon();

      terminal.loadAddon(fit);
      terminal.open(host);
      const titleDisposable = terminal.onTitleChange(title => setWindowTitle(stableTerminalTitle(title)));
      terminalRef.current = terminal;
      setSelectionTerminal(terminal);
      programScrollRef.current = null;
      const recordScrollIntent = (event: WheelEvent) => {
        if (event.deltaY && !event.ctrlKey && !event.shiftKey) {
          programScrollRef.current?.request(performance.now());
          terminalPerformance.wheel(tabId);
        }
      };
      host.addEventListener("wheel", recordScrollIntent, { capture: true, passive: true });
      fitRef.current = fit;
      const syncScrollbackAvailability = () => {
        syncTerminalQuickScroll();
        const buffer = terminal.buffer.active;
        const canScroll = buffer.baseY > 0;
        host.classList.toggle("terminal-has-scrollback", canScroll);
        const scrollbar = host.querySelector<HTMLElement>(".scrollbar.vertical");
        if (scrollbar) {
          scrollbar.title = canScroll ? "拖动查看终端历史输出" :
            buffer.type === "alternate" ? "当前全屏程序管理滚动，请使用程序内的翻页操作" : "暂无可滚动的历史输出";
        }
      };
      syncScrollbackAvailability();
      const scrollbackRenderDisposable = terminal.onRender(() => {
        terminalPerformance.rendered(tabId);
        syncScrollbackAvailability();
      });
      const scrollbackBufferDisposable = terminal.buffer.onBufferChange(syncScrollbackAvailability);
      const scrollModeDisposable = terminal.onWriteParsed(() => {
        if (shellInputRef.current === "awaiting-output") shellInputRef.current = "used";
        if (historyCommandRef.current) {
          const line = shellPromptLine();
          if (line === null || !isEmptyShellPrompt(line)) historyCommandRef.current = "running";
          else if (historyCommandRef.current === "running") clearHistorySession();
        }
        // Mode-only escape sequences need not trigger a render or buffer change.
        // Only synchronize on ownership changes; ordinary output stays onRender.
        if (usesProgramScroll(terminal.buffer.active.type, terminal.modes.mouseTrackingMode) !== Boolean(programScrollRef.current)) {
          syncTerminalQuickScroll();
        }
      });
      const scrollPositionDisposable = terminal.onScroll(() => {
        syncTerminalQuickScroll();
        if (viewModeRef.current === "terminal") {
          setShowLatest(terminal.buffer.active.viewportY < terminal.buffer.active.baseY);
        }
      });
      writeTuiDebugLog("xterm-opened", {
        fontSize: appearance.fontSize,
        lineHeight: appearance.lineHeight,
      });
      scheduleFitAndResize({ force: true, settle: true });

      const bufferDisposable = terminal.buffer.onBufferChange((buffer) => {
        const isAlternateBuffer = buffer.type === "alternate";
        host.classList.toggle("terminal-tui-active", isAlternateBuffer);
        syncTerminalTuiImeStableClass();
        writeTuiDebugLog("buffer-change", {
          bufferType: buffer.type,
          isAlternateBuffer,
          cursorX: buffer.cursorX,
          cursorY: buffer.cursorY,
          baseY: buffer.baseY,
        });
        if (!isAlternateBuffer) {
          directTerminalInputDraftRef.current = "";
          directTerminalBracketedPasteRef.current = false;
          resetTerminalTuiImeStabilization();
        }
        if (isAlternateBuffer) {
          liveTuiSnapshotStartRowRef.current = 0;
          liveTuiOutputQueuedRef.current = true;
          scheduleLiveTuiSnapshot();
        }
      });

      const dataDisposable = terminal.onData((data) => {
        const sessionId = sessionIdRef.current;
        if (!sessionId) return;
        shellInputRef.current = "awaiting-output";
        if (/^\x1b(?:\[[ABHF]|O[ABHF]|\[[56]~)/.test(data)) programScrollRef.current?.request(performance.now());
        writeTuiDebugLog("xterm-data", {
          length: data.length,
          hasReturn: /[\r\n]/.test(data),
          preview: safeDebugText(data, 80),
        });
        trackDirectTerminalConversationInput(data);
        markDialogConversationStartedFromTerminalInput(data);
        stabilizeTerminalTuiImeForInput(data);
        revealCursorForInput({ keepSuppressedForTuiIme: true });
        invoke("terminal_write", { sessionId, data }).catch(reportTerminalError);
      });

      const compositionStartListener = () => {
        setTerminalImeCompositionActive(true);
      };
      const compositionEndListener = () => {
        setTerminalImeCompositionActive(false);
      };
      terminal.textarea?.addEventListener("compositionstart", compositionStartListener);
      terminal.textarea?.addEventListener("compositionend", compositionEndListener);
      terminal.textarea?.addEventListener("blur", compositionEndListener);

      const focusInListener = () => {
        logFocusDebug("focusin");
      };
      const focusOutListener = () => {
        window.setTimeout(() => logFocusDebug("focusout"), 0);
      };
      document.addEventListener("focusin", focusInListener);
      document.addEventListener("focusout", focusOutListener);
      terminal.attachCustomKeyEventHandler((event) => {
        if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "c" && terminal.hasSelection()) {
          if (event.type === "keydown") {
            event.preventDefault();
            void copyTerminalText(terminal.getSelection()).catch(() => onError("复制未成功，请重试选区旁的「复制」或使用系统复制菜单。"));
          }
          return false;
        }
        if (isPasteShortcut(event)) return false;
        return true;
      });

      const pasteListener = (event: ClipboardEvent) => {
        const imageItem = getClipboardImageItem(event.clipboardData);
        if (!imageItem) return;

        event.preventDefault();
        event.stopPropagation();
        const pasteSessionId = sessionIdRef.current;
        void saveClipboardImage(imageItem)
          .then((path) => {
            if (path && terminalRef.current === terminal && sessionIdRef.current === pasteSessionId) terminal.paste(formatPastedImagePath(path));
          })
          .catch(reportTerminalError);
      };
      host.addEventListener("paste", pasteListener, { capture: true });

      const resizeObserver = new ResizeObserver(() => {
        scheduleFitAndResize();
      });
      const handleViewportResize = () => {
        lastFitHostSizeRef.current = null;
        scheduleFitAndResize({ force: true, settle: true });
      };
      resizeObserver.observe(host);
      window.addEventListener("resize", handleViewportResize);
      document.addEventListener("fullscreenchange", handleViewportResize);
      window.visualViewport?.addEventListener("resize", handleViewportResize);

      const unlistenOutput = listen<TerminalOutput>("terminal-output", (event) => {
        if (event.payload.sessionId === attachingSessionRef.current) {
          attachOutputRef.current.push(event.payload);
          attachOutputCharsRef.current += event.payload.data.length;
          while (attachOutputCharsRef.current > 128 * 1024 || attachOutputRef.current.length > 1024) {
            attachOutputCharsRef.current -= attachOutputRef.current.shift()!.data.length;
            attachOutputOverflowRef.current = true;
          }
          return;
        }
        if (event.payload.sessionId === sessionIdRef.current) {
          if (event.payload.sequence !== undefined) {
            if (event.payload.sequence <= lastOutputSequenceRef.current) return;
            lastOutputSequenceRef.current = event.payload.sequence;
          }
          enqueueTerminalOutput(event.payload.data, event.payload);
        }
      });
      const unlistenReconnect = listen<TerminalExit>("terminal-reconnect", event => {
        if (event.payload.sessionId === sessionIdRef.current) void recoverSessionOutput();
      });

      const unlistenExit = listen<TerminalExit>("terminal-exit", (event) => {
        if (event.payload.sessionId !== sessionIdRef.current) return;
        const incompleteOutput = terminalCursorOutputFilterRef.current.flush();
        clearHistorySession();
        if (incompleteOutput) enqueueTerminalOutput(incompleteOutput);
        sessionIdRef.current = null;
        dialogConversationStartedRef.current = false;
        setSession(null);
        appendConversationMessage("terminal", "会话已结束");
        terminal.writeln("\r\n\x1b[38;5;245m会话已结束，可在设置中重新启动。\x1b[0m");
      });

      startSession({ restartIfStarting: true });

      return () => {
        clearScheduledResize();
        clearPendingSubmitTimer();
        resizeObserver.disconnect();
        window.removeEventListener("resize", handleViewportResize);
        document.removeEventListener("fullscreenchange", handleViewportResize);
        document.removeEventListener("focusin", focusInListener);
        document.removeEventListener("focusout", focusOutListener);
        window.visualViewport?.removeEventListener("resize", handleViewportResize);
        host.removeEventListener("paste", pasteListener, { capture: true });
        terminal.textarea?.removeEventListener("compositionstart", compositionStartListener);
        terminal.textarea?.removeEventListener("compositionend", compositionEndListener);
        terminal.textarea?.removeEventListener("blur", compositionEndListener);
        terminal.attachCustomKeyEventHandler(() => true);
        bufferDisposable.dispose();
        host.removeEventListener("wheel", recordScrollIntent, true);
        terminalPerformance.forget(tabId);
        scrollbackRenderDisposable.dispose();
        scrollbackBufferDisposable.dispose();
        scrollModeDisposable.dispose();
        scrollPositionDisposable.dispose();
        dataDisposable.dispose();
        titleDisposable.dispose();
        unlistenOutput.then((unlisten) => unlisten());
        unlistenReconnect.then((unlisten) => unlisten());
        unlistenExit.then((unlisten) => unlisten());
        isLifecycleStoppingRef.current = true;
        dialogConversationStartedRef.current = false;
        clearOutputQueue();
        resetTerminalTuiImeStabilization();
        flushTuiDebugLog();
        void stopSession();
        terminal.dispose();
        terminalRef.current = null;
        setSelectionTerminal(null);
        fitRef.current = null;
      };
    }, [activeProjectId]);

    useEffect(() => {
      const terminal = terminalRef.current;
      if (!terminal) return;

      terminal.options.theme = getXtermTheme(appearance);
      terminal.options.fontWeight = appearance.fontWeight ?? 400;
      terminal.options.fontFamily = appearance.fontFamily || defaultTerminalFontFamily;
      terminal.options.fontSize = appearance.fontSize;
      terminal.options.lineHeight = appearance.lineHeight;
      if (terminal.rows > 0) {
        terminal.refresh(0, terminal.rows - 1);
      }
      lastFitHostSizeRef.current = null;
      scheduleFitAndResize({ force: true, settle: true });
    }, [appearance]);

    useEffect(() => {
      if (!commandRequest || lastCommandIdRef.current === commandRequest.id) return;

      lastCommandIdRef.current = commandRequest.id;
      pendingRawInputRef.current = formatCommandInput(commandRequest.command);
      appendConversationMessage("user", commandRequest.command);

      const sessionId = sessionIdRef.current;
      if (sessionId) {
        void flushPendingRawInput(sessionId);
      } else {
        void startSession();
      }
    }, [commandRequest?.id]);

    function renderConversationText(message: ConversationMessage) {
      if (!message.lines?.length) return message.text;

      return (
        <span className="terminal-dialog-lines">
          {message.lines.map((line, index) => (
            <span
              className={`terminal-dialog-line ${line.muted ? "muted" : ""}`}
              key={`${message.id}-${index}`}
            >
              {line.text || "\u00a0"}
            </span>
          ))}
        </span>
      );
    }

    return (
      <div
        className={`terminal-session ${isVisible ? "visible" : ""} ${isActive ? "active" : ""} ${
          tuiContextUsage ? "has-context" : ""
        } mode-${viewMode}`}
      >
        <div className="terminal-session-content">
          <div className="terminal-dialog-split" aria-hidden={viewMode !== "dialog"}>
            <div
              className="terminal-dialog-log"
              ref={conversationLogRef}
              aria-label="对话记录"
            >
              {conversationMessages
                .filter((message) => viewMode !== "dialog" || message.role === "user" || message.kind === "tui")
                .map((message) => (
                  <div className={`terminal-dialog-row ${message.role} ${message.kind ?? "normal"}`} key={message.id}>
                    <div className="terminal-dialog-bubble">{renderConversationText(message)}</div>
                  </div>
                ))}
            </div>
          </div>
          <div
            className={`terminal-host ${isVisible ? "visible" : ""} ${isActive ? "active" : ""}`}
            ref={hostRef}
          />
          <TerminalQuickScroll
            key={viewMode + (viewMode === 'terminal' && terminalScroll.program ? '-program' : '-history')}
            value={viewMode === "dialog" ? dialogScroll : terminalScroll}
            label={viewMode === "dialog" ? "对话记录" : terminalScroll.program ? "TUI 滚动" : "终端历史"}
            onPosition={position => {
              if (viewMode === "dialog") scrollDialogTo(position);
              else { terminalRef.current?.scrollToLine(Math.round(position)); syncTerminalQuickScroll(); }
            }}
            onStep={step => {
              if (viewMode === "dialog") scrollDialogTo((conversationLogRef.current?.scrollTop ?? 0) + step);
              else stepTerminalScroll(step);
            }}
          />
          {showLatest && (
            <button type="button" className="terminal-scroll-latest" onClick={scrollToLatest}>
              ↓ 回到最新
            </button>
          )}
          <TerminalSelection terminal={selectionTerminal} hostRef={hostRef} logRef={conversationLogRef}
            mode={viewMode} visible={isVisible} onPaste={onPasteSelection} />
        </div>
      </div>
    );
  },
);
