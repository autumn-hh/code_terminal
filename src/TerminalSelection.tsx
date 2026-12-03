import { useEffect, useRef, useState, type RefObject } from "react";
import type { Terminal } from "@xterm/xterm";
import { Check } from "lucide-react";
import { copyTerminalText } from "./terminalClipboard";
import { usesProgramScroll } from "./terminalProgramScroll";
import { SelectionRows, type SelectionRow } from "./terminalSelectionRows";

type Point = { x: number; y: number };
type Selection = { text: string; x: number; y: number; start?: Point; end?: Point };

export function TerminalSelection({ terminal, hostRef, logRef, mode, visible, onPaste }: {
  terminal: Terminal | null;
  hostRef: RefObject<HTMLDivElement>;
  logRef: RefObject<HTMLDivElement>;
  mode: "terminal" | "dialog";
  visible: boolean;
  onPaste: (text: string) => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
  const [touchSelection, setTouchSelection] = useState(false);
  const controllerRef = useRef<{
    adjust: (edge: "start" | "end", x: number, y: number) => void;
    stopDrag: () => void;
    clear: () => void;
  } | null>(null);

  async function copySelection(text: string) {
    try {
      await copyTerminalText(text);
      setStatus("copied");
    } catch {
      setStatus("failed");
    }
  }

  useEffect(() => {
    if (status !== "copied") return;
    const timer = window.setTimeout(() => setStatus("idle"), 2800);
    return () => window.clearTimeout(timer);
  }, [status]);

  useEffect(() => {
    const host = hostRef.current, log = logRef.current, root = rootRef.current;
    if (!terminal || !host || !log || !root || !visible) { setSelection(null); return; }
    let touch: { id: number; x: number; y: number; anchor: number; selecting: boolean } | null = null;
    let timer: number | undefined;
    let usingTouch = false;
    let lastText = "";
    let snapshot: Selection | null = null;
    let detached = false;
    let clearing = false;
    let nativeRange: Range | null = null;
    let replaying = false;
    let pointerSelecting = false;
    let disposed = false;
    let mouse: { event: MouseEvent; target: EventTarget; anchor: number; dragging: boolean } | null = null;
    const cancelTimer = () => { window.clearTimeout(timer); timer = undefined; };
    const geometry = () => {
      const screen = host.querySelector('.xterm-screen')?.getBoundingClientRect();
      return screen && screen.width && screen.height ? { screen, cw: screen.width / terminal.cols, ch: screen.height / terminal.rows } : null;
    };
    let edgeTimer: number | undefined;
    let edgeStep: (() => void) | undefined;
    let programRows: SelectionRows | null = null;
    let logicalRange: { start: number; end: number } | null = null;
    let scrollRequest: { direction: number; time: number; extend: () => void } | null = null;
    let visibleSelectionText: string | null = null;
    const readFrame = (): SelectionRow[] => Array.from({ length: terminal.rows }, (_, i) => {
      const line = terminal.buffer.active.getLine(terminal.buffer.active.viewportY + i);
      const offsets = [0];
      for (let x = 0; x < terminal.cols; x++) {
        const cell = line?.getCell(x);
        offsets.push(offsets[x] + (cell?.getWidth() === 0 ? 0 : cell?.getChars().length || 1));
      }
      return { text: line?.translateToString(true) ?? '', wrapped: Boolean(line?.isWrapped), offsets };
    });
    const stopDrag = () => {
      window.clearInterval(edgeTimer);
      edgeTimer = undefined;
      edgeStep = undefined;
      scrollRequest = null;
    };
    function trackEdge(y: number, extend: () => void) {
      const screen = geometry()?.screen;
      if (!screen) { stopDrag(); return; }
      const zone = Math.min(28, screen.height / 5);
      const direction = y < screen.top + zone ? -1 : y > screen.bottom - zone ? 1 : 0;
      if (!direction) {
        stopDrag(); return;
      }
      edgeStep = () => {
        const buffer = terminal!.buffer.active;
        if (usesProgramScroll(buffer.type, terminal!.modes.mouseTrackingMode)) {
          if (detached || !logicalRange || (scrollRequest && performance.now() - scrollRequest.time < 400)) return;
          programRows ??= new SelectionRows(readFrame(), buffer.viewportY, terminal!.cols);
          scrollRequest = { direction, time: performance.now(), extend };
          terminal!.element?.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true,
            clientX: screen.left + screen.width / 2, clientY: screen.top + screen.height / 2,
            deltaY: direction, deltaMode: WheelEvent.DOM_DELTA_LINE }));
          return;
        }
        if (direction < 0 ? buffer.viewportY === 0 : buffer.viewportY === buffer.baseY) return;
        terminal!.scrollLines(direction);
        extend();
      };
      if (edgeTimer === undefined) edgeTimer = window.setInterval(() => edgeStep?.(), 60);
    }
    const cellAt = (x: number, y: number) => {
      const g = geometry();
      if (!g) return 0;
      const screenRow = Math.max(programRows?.first ?? 0, Math.min(programRows?.last ?? terminal.rows - 1, Math.floor((y - g.screen.top) / g.ch)));
      const row = screenRow + terminal.buffer.active.viewportY;
      let col = Math.max(0, Math.min(terminal.cols - 1, Math.floor((x - g.screen.left) / g.cw)));
      if (col && terminal.buffer.active.getLine(row)?.getCell(col)?.getWidth() === 0) col--;
      return ((programRows?.offset ?? terminal.buffer.active.viewportY) + screenRow) * terminal.cols + col;
    };
    const cellEnd = (cell: number) => {
      const row = Math.floor(cell / terminal.cols);
      const screenRow = programRows ? row - programRows.offset + terminal.buffer.active.viewportY : row;
      return cell + Math.max(1, terminal.buffer.active.getLine(screenRow)?.getCell(cell - row * terminal.cols)?.getWidth() ?? 1);
    };
    const select = (start: number, end: number) => {
      if (detached || scrollRequest) return;
      logicalRange = { start, end };
      if (programRows) {
        const origin = programRows.offset * terminal.cols;
        start = Math.max(programRows.first * terminal.cols, start - origin) + terminal.buffer.active.viewportY * terminal.cols;
        end = Math.min((programRows.last + 1) * terminal.cols, end - origin) + terminal.buffer.active.viewportY * terminal.cols;
        if (end <= start) return;
      }
      snapshot = null; detached = false;
      terminal.select(start % terminal.cols, Math.floor(start / terminal.cols), Math.max(1, end - start));
      sync();
    };
    const locate = (x: number, y: number): Point => {
      const g = geometry()!, bounds = root.getBoundingClientRect();
      const scale = bounds.width / root.clientWidth || 1;
      return { x: Math.max(8, Math.min(root.clientWidth - 8, (g.screen.left - bounds.left + x * g.cw) / scale)),
        y: Math.max(4, Math.min(root.clientHeight - 16, (g.screen.top - bounds.top + (y - terminal.buffer.active.viewportY + 1) * g.ch) / scale)) };
    };
    function publish(next: Selection | null) {
      if (next && snapshot && next.text === snapshot.text && next.x === snapshot.x && next.y === snapshot.y &&
        next.start?.x === snapshot.start?.x && next.start?.y === snapshot.start?.y &&
        next.end?.x === snapshot.end?.x && next.end?.y === snapshot.end?.y) return;
      snapshot = next;
      if ((next?.text ?? "") !== lastText) { lastText = next?.text ?? ""; setStatus("idle"); }
      setSelection(next);
    }
    function sync() {
      if (disposed || scrollRequest || (pointerSelecting && !mouse?.dragging) || clearing) return;
      const bounds = root!.getBoundingClientRect();
      const scale = bounds.width / root!.clientWidth || 1;
      const width = Math.min(root!.clientWidth, (window.innerWidth - bounds.left) / scale);
      const viewportBottom = window.visualViewport ? window.visualViewport.offsetTop + window.visualViewport.height : window.innerHeight;
      const height = Math.min(root!.clientHeight, (viewportBottom - bounds.top) / scale);
      // Output may rewrite/erase xterm's live range. Keep the user's chosen text,
      // but drop handles/highlights that would now point at different content.
      const preserve = () => {
        if (!snapshot) return;
        const saved = snapshot;
        stopDrag();
        detached = true;
        setTouchSelection(false);
        publish({text:saved.text,
          x:Math.max(4, Math.min(width - Math.min(280, width - 8) - 4, saved.x)),
          y:Math.max(4, Math.min(height - 84, saved.y))});
        if (mode === 'terminal' && terminal!.hasSelection()) terminal!.clearSelection();
      };
      if (mode === 'terminal' && detached && snapshot) { preserve(); return; }
      if (mode === "dialog") {
        const native = window.getSelection();
        if (!native || native.isCollapsed || !log!.contains(native.anchorNode) || !log!.contains(native.focusNode)) { preserve(); return; }
        const range = native.getRangeAt(0);
        if (snapshot && nativeRange && native.toString() !== snapshot.text &&
          range.startContainer === nativeRange.startContainer && range.startOffset === nativeRange.startOffset &&
          range.endContainer === nativeRange.endContainer && range.endOffset === nativeRange.endOffset) { preserve(); return; }
        // Native selection handles may change the range without page pointer events.
        detached = false;
        nativeRange = range.cloneRange();
        const rect = range.getBoundingClientRect();
        const top = (rect.top - bounds.top) / scale, bottom = (rect.bottom - bounds.top) / scale;
        publish({ text: native.toString(), x: Math.max(4, Math.min(width - Math.min(280, width - 8) - 4, (rect.left - bounds.left) / scale)),
          y: Math.max(4, Math.min(height - 84, top >= 52 ? top - 52 : bottom + 8)) });
        return;
      }
      const range = terminal!.getSelectionPosition(), visibleText = terminal!.getSelection();
      if (!range || !visibleText || !geometry() || (snapshot && visibleText !== visibleSelectionText)) { preserve(); return; }
      visibleSelectionText = visibleText;
      const text = programRows && logicalRange ? programRows.text(logicalRange.start, logicalRange.end,
        /Win/.test(navigator.platform) ? '\r\n' : '\n') : visibleText;
      if (text === null) { preserve(); return; }
      const start = locate(range.start.x, range.start.y), end = locate(range.end.x, range.end.y);
      publish({ text, start, end, x: Math.max(4, Math.min(width - Math.min(280, width - 8) - 4, start.x)),
        y: Math.max(4, Math.min(height - 84, start.y >= 80 ? start.y - geometry()!.ch / scale - 52 : end.y + 20)) });
    }
    const clear = () => {
      stopDrag(); cancelTimer(); mouse = null; touch = null; usingTouch = false; delete host.dataset.selecting;
      programRows = null; logicalRange = null; visibleSelectionText = null;
      clearing = true; detached = false; nativeRange = null;
      setTouchSelection(false); terminal.clearSelection(); publish(null);
      clearing = false;
    };
    controllerRef.current = {
      clear,
      stopDrag,
      adjust(edge, x, y) {
        const range = terminal.getSelectionPosition();
        if (!range) return;
        const start = logicalRange?.start ?? range.start.y * terminal.cols + range.start.x;
        const end = logicalRange?.end ?? range.end.y * terminal.cols + range.end.x;
        const extend = () => {
          const cell = cellAt(x, y);
          if (edge === "start") select(Math.min(cell, end - 1), end);
          else select(start, Math.max(start + 1, cellEnd(cell)));
        };
        extend();
        trackEdge(y, extend);
      },
    };
    const touchStart = (event: TouchEvent) => {
      if (mode !== "terminal") return;
      cancelTimer();
      if (event.touches.length !== 1) { stopDrag(); touch = null; return; }
      clear();
      const point = event.touches[0];
      touch = { id: point.identifier, x: point.clientX, y: point.clientY, anchor: cellAt(point.clientX, point.clientY), selecting: false };
      timer = window.setTimeout(() => {
        if (!touch) return;
        touch.selecting = true; usingTouch = true; host.dataset.selecting = "true";
        setTouchSelection(true);
        const row = Math.floor(touch.anchor / terminal.cols), line = terminal.buffer.active.getLine(row);
        let start = touch.anchor % terminal.cols, end = start + 1;
        // Long-press starts with a word; handles can then select arbitrary cells.
        const word = (column: number) => /[\p{L}\p{N}_./:-]/u.test(line?.getCell(column)?.getChars() ?? "");
        if (word(start)) {
          while (start > 0 && word(start - 1)) start--;
          while (end < terminal.cols && word(end)) end++;
        }
        touch.anchor = row * terminal.cols + start;
        select(touch.anchor, cellEnd(row * terminal.cols + end - 1));
      }, 450);
    };
    const touchMove = (event: TouchEvent) => {
      if (!touch) return;
      if (event.touches.length !== 1) { stopDrag(); cancelTimer(); touch = null; return; }
      const point = Array.from(event.touches).find(t => t.identifier === touch!.id);
      if (!point) return;
      if (!touch.selecting) {
        if (Math.hypot(point.clientX - touch.x, point.clientY - touch.y) > 8) { cancelTimer(); touch = null; }
        return;
      }
      event.preventDefault(); event.stopImmediatePropagation();
      const anchor = touch.anchor;
      const extend = () => {
        const cell = cellAt(point.clientX, point.clientY);
        select(Math.min(anchor, cell), cellEnd(Math.max(anchor, cell)));
      };
      extend();
      trackEdge(point.clientY, extend);
    };
    const touchEnd = (event: TouchEvent) => {
      stopDrag();
      cancelTimer();
      if (touch?.selecting) { event.preventDefault(); event.stopImmediatePropagation(); }
      touch = null;
    };
    const contextMenu = (event: Event) => { if (usingTouch || timer !== undefined) event.preventDefault(); };
    const mouseDown = (event: MouseEvent) => {
      if (replaying || mode !== "terminal" || event.button !== 0 || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
      if ((terminal.modes.mouseTrackingMode === "none" && (terminal.buffer.active.type !== "alternate" || event.detail > 1)) ||
          !(event.target instanceof Element) || !event.target.closest('.xterm-screen')) return;
      // Delay only the click while distinguishing a text drag from a TUI click.
      event.preventDefault(); event.stopImmediatePropagation();
      mouse = { event, target: event.target, anchor: cellAt(event.clientX, event.clientY), dragging: false };
    };
    const mouseMove = (event: MouseEvent) => {
      if (!mouse && pointerSelecting && event.buttons === 1 && event.isTrusted && mode === 'terminal') {
        const screen = geometry()?.screen;
        // xterm handles native dragging outside the screen. Extend inside the
        // edge band too, using its own selection anchor and click semantics.
        if (screen && event.clientY >= screen.top && event.clientY < screen.bottom) {
          trackEdge(event.clientY, () => document.dispatchEvent(new MouseEvent('mousemove', {
            bubbles: true, buttons: 1, clientX: event.clientX, clientY: event.clientY,
          })));
        } else stopDrag();
      }
      if (!mouse) return;
      event.preventDefault(); event.stopImmediatePropagation();
      if (!mouse.dragging && Math.hypot(event.clientX - mouse.event.clientX, event.clientY - mouse.event.clientY) < 4) return;
      mouse.dragging = true;
      const anchor = mouse.anchor;
      const extend = () => {
        const cell = cellAt(event.clientX, event.clientY);
        select(Math.min(anchor, cell), cellEnd(Math.max(anchor, cell)));
      };
      extend();
      trackEdge(event.clientY, extend);
    };
    const mouseUp = (event: MouseEvent) => {
      if (!mouse || replaying) return;
      event.preventDefault(); event.stopImmediatePropagation();
      const pending = mouse; mouse = null;
      if (!pending.dragging) {
        terminal.clearSelection();
        replaying = true;
        pending.target.dispatchEvent(new MouseEvent('mousedown', { bubbles:true, cancelable:true, clientX:pending.event.clientX, clientY:pending.event.clientY, button:0, buttons:1, detail:pending.event.detail }));
        pending.target.dispatchEvent(new MouseEvent('mouseup', { bubbles:true, cancelable:true, clientX:event.clientX, clientY:event.clientY, button:0, buttons:0, detail:event.detail }));
        replaying = false;
      }
      sync();
    };
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && lastText) { event.preventDefault(); event.stopPropagation(); clear(); window.getSelection()?.removeAllRanges(); }
      if (lastText && event.target instanceof Node && root.parentElement?.contains(event.target) &&
        (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'c') {
        event.preventDefault(); event.stopPropagation();
        void copySelection(lastText);
      }
    };
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.parentElement?.contains(event.target)) clear();
      else if (event.pointerType === 'mouse' && event.button === 0 && event.target instanceof Node &&
        (host.contains(event.target) || log.contains(event.target))) {
        pointerSelecting = true;
        clear();
      }
    };
    const pointerUp = () => { stopDrag(); pointerSelecting = false; window.setTimeout(sync, 0); };
    const cancelGesture = () => { mouse = null; touch = null; cancelTimer(); pointerUp(); };
    const selected = terminal.onSelectionChange(sync);
    const scrolled = terminal.onScroll(sync);
    const resized = terminal.onResize(() => { stopDrag(); if (mode === 'terminal' && snapshot) detached = true; sync(); });
    const parsed = terminal.onWriteParsed(() => {
      const request = scrollRequest;
      if (request && programRows?.cols === terminal.cols && programRows.advance(readFrame(), request.direction)) {
        scrollRequest = null;
        request.extend();
      } else if (request && snapshot && visibleSelectionText !== terminal.getSelection()) {
        stopDrag();
        sync();
      } else if (snapshot) sync();
    });
    const observer = new ResizeObserver(sync); observer.observe(root);
    document.addEventListener('selectionchange', sync);
    document.addEventListener('keydown', keydown, true);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('pointerup', pointerUp, true);
    document.addEventListener('pointercancel', cancelGesture, true);
    window.addEventListener('blur', cancelGesture);
    log.addEventListener('scroll', sync, {passive:true});
    host.addEventListener('touchstart', touchStart, {capture:true,passive:true});
    host.addEventListener('touchmove', touchMove, {capture:true,passive:false});
    host.addEventListener('touchend', touchEnd, {capture:true,passive:false});
    host.addEventListener('touchcancel', clear);
    host.addEventListener('contextmenu', contextMenu, true);
    host.addEventListener('mousedown', mouseDown, true);
    document.addEventListener('mousemove', mouseMove, true);
    document.addEventListener('mouseup', mouseUp, true);
    sync();
    return () => {
      disposed = true;
      stopDrag(); cancelTimer(); delete host.dataset.selecting; controllerRef.current = null;
      setTouchSelection(false); setSelection(null);
      selected.dispose(); scrolled.dispose(); resized.dispose(); parsed.dispose(); observer.disconnect();
      document.removeEventListener('selectionchange', sync);
      document.removeEventListener('keydown', keydown, true);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('pointerup', pointerUp, true);
      document.removeEventListener('pointercancel', cancelGesture, true);
      window.removeEventListener('blur', cancelGesture);
      log.removeEventListener('scroll', sync);
      host.removeEventListener('touchstart', touchStart, true);
      host.removeEventListener('touchmove', touchMove, true);
      host.removeEventListener('touchend', touchEnd, true);
      host.removeEventListener('touchcancel', clear);
      host.removeEventListener('contextmenu', contextMenu, true);
      host.removeEventListener('mousedown', mouseDown, true);
      document.removeEventListener('mousemove', mouseMove, true);
      document.removeEventListener('mouseup', mouseUp, true);
    };
  }, [terminal, hostRef, logRef, mode, visible]);

  return <div ref={rootRef} className="terminal-selection-layer">
    {selection && <>
      <div className="terminal-selection-actions" role="group" aria-label="选中文字操作"
        style={{left:selection.x,top:selection.y}} onPointerDown={event => { event.preventDefault(); event.stopPropagation(); }}>
        <button type="button" className="copy-feedback-button" onClick={() => void copySelection(selection.text)}>
          复制到剪贴板
          {status === "copied" && <Check className="copy-corner-check" size={12} aria-hidden="true" />}
        </button>
        <button type="button" onClick={() => { onPaste(selection.text); controllerRef.current?.clear(); window.getSelection()?.removeAllRanges(); }}>粘贴到输入栏</button>
        <span role="status" className={status === "failed" ? "terminal-copy-error" : "visually-hidden"}>
          {status === "failed" ? "复制未成功，请重试或使用系统复制菜单。" : status === "copied" ? "已复制" : ""}
        </span>
      </div>
      {touchSelection && (['start','end'] as const).map(edge => selection[edge] && <button
        key={edge} type="button" className={'terminal-selection-handle '+edge} aria-label={edge==='start'?'调整选区起点':'调整选区终点'}
        style={{left:selection[edge]!.x,top:selection[edge]!.y}}
        onPointerDown={event => { event.preventDefault(); event.stopPropagation(); event.currentTarget.setPointerCapture(event.pointerId); }}
        onPointerMove={event => { if(event.currentTarget.hasPointerCapture(event.pointerId)) { event.preventDefault(); controllerRef.current?.adjust(edge,event.clientX,event.clientY - 12); } }}
        onPointerUp={event => { event.preventDefault(); if(event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }}
        onLostPointerCapture={() => controllerRef.current?.stopDrag()}
      />)}
    </>}
  </div>;
}
