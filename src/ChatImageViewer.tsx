import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Minus, Plus, X } from "lucide-react";
import "./chatImageViewer.css";

type Props = { src: string; alt: string; onClose: () => void };
const origin = { x: 0, y: 0 };

export function ChatImageViewer({ src, alt, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const [offset, setOffset] = useState(origin);
  const [fit, setFit] = useState(1);
  const [zoom, setZoom] = useState<number | null>(null);
  const scale = zoom ?? fit;

  useEffect(() => {
    const modal = dialog.current!;
    const area = stage.current!;
    const img = image.current!;
    modal.showModal();
    function measure() {
      if (!img.naturalWidth || !area.clientWidth || !area.clientHeight) return;
      setFit(Math.min(1, area.clientWidth / img.naturalWidth, area.clientHeight / img.naturalHeight));
    }
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    img.addEventListener("load", measure);
    measure();
    return () => {
      observer.disconnect();
      img.removeEventListener("load", measure);
      modal.close();
    };
  }, [src]);

  function resize(factor: number) {
    const next = Math.min(16, Math.max(Math.min(0.1, fit), scale * factor));
    setZoom(next);
    setOffset({ x: offset.x * next / scale, y: offset.y * next / scale });
  }

  return createPortal(
    <dialog ref={dialog} className="chat-image-viewer" aria-label={alt || "图片预览"}
      onClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}
      onCancel={event => { event.preventDefault(); onClose(); }}>
      <div className="chat-image-controls">
        <button type="button" aria-label="缩小" onClick={() => resize(0.8)}><Minus size={17} /></button>
        <output>{Math.round(scale * 100)}%</output>
        <button type="button" aria-label="放大" onClick={() => resize(1.25)}><Plus size={17} /></button>
        <button type="button" onClick={() => { setZoom(1); setOffset(origin); }}>原始大小</button>
        <button type="button" onClick={() => { setZoom(null); setOffset(origin); }}>适应窗口</button>
        <button type="button" aria-label="关闭预览" onClick={onClose}><X size={18} /></button>
      </div>
      <div ref={stage} className="chat-image-stage"
        onWheel={event => { event.stopPropagation(); if (event.deltaY) resize(event.deltaY < 0 ? 1.1 : 1 / 1.1); }}
        onPointerDown={event => {
          if (!event.isPrimary || event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { id: event.pointerId, x: event.clientX - offset.x, y: event.clientY - offset.y };
        }}
        onPointerMove={event => {
          const start = drag.current;
          if (start?.id === event.pointerId) setOffset({ x: event.clientX - start.x, y: event.clientY - start.y });
        }}
        onLostPointerCapture={event => { if (drag.current?.id === event.pointerId) drag.current = null; }}>
        <img ref={image} src={src} alt={alt} referrerPolicy="no-referrer" draggable={false}
          style={{ transform: `translate(-50%, -50%) translate(${offset.x}px, ${offset.y}px) scale(${scale})` }} />
      </div>
    </dialog>, document.body,
  );
}
