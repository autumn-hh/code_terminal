import { useEffect, useRef, useState, type HTMLAttributes } from "react";
import { Paperclip, X } from "lucide-react";
import { ChatImage } from "./ChatMessages";
import { uploadAttachment } from "./tauriRuntime";
import "./roomImages.css";

type DraftFile = { path: string; name: string; size: number; image: boolean };
const maxBytes = 25 * 1024 * 1024;
const maxFiles = 10;

export function useRoomImages() {
  const input = useRef<HTMLInputElement>(null);
  const active = useRef<AbortController>();
  const [files, setFiles] = useState<DraftFile[]>([]);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  useEffect(() => () => active.current?.abort(), []);

  function clear() {
    active.current?.abort();
    active.current = undefined;
    setFiles([]);
    setStatus("");
    setError("");
  }

  async function attach(batch: File[]) {
    if (!batch.length) return;
    if (active.current) return setError("请等当前附件上传完成后再添加。");
    if (batch.length + files.length > maxFiles) return setError("每条消息最多添加 10 个附件。");
    if ([...files, ...batch].reduce((sum, file) => sum + file.size, 0) > maxBytes) {
      return setError("每条消息的附件合计不能超过 25 MB。");
    }
    const controller = new AbortController();
    active.current = controller;
    setError("");
    const failures: string[] = [];
    for (const [i, file] of batch.entries()) {
      setStatus("上传附件 " + (i + 1) + "/" + batch.length);
      try {
        const supported = file.type ? /^image\/(png|jpeg|gif|webp)$/i.test(file.type) : /\.(png|jpe?g|gif|webp)$/i.test(file.name);
        if (!file.size) throw new Error("文件为空或无法读取");
        const path = await uploadAttachment(file, undefined, controller.signal);
        if (controller.signal.aborted) return;
        setFiles(prev => [...prev, { path, name: file.name, size: file.size, image: supported }]);
      } catch (reason) {
        if (controller.signal.aborted) return;
        failures.push(file.name + " · " + (reason instanceof Error ? reason.message : String(reason)));
      }
    }
    active.current = undefined;
    setStatus("");
    if (failures.length) setError(failures.join("；"));
  }

  const handlers: HTMLAttributes<HTMLElement> = {
    onPaste(event) {
      if (!event.clipboardData.files.length) return;
      event.preventDefault();
      void attach(Array.from(event.clipboardData.files));
    },
    onDragOver(event) {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    },
    onDrop(event) {
      if (!event.dataTransfer.files.length) return;
      event.preventDefault();
      void attach(Array.from(event.dataTransfer.files));
    },
  };

  function picker(projectId: string) {
    return <>
      <input hidden ref={input} type="file" multiple
        aria-label="选择聊天室文件或图片" onChange={event => {
          void attach(Array.from(event.currentTarget.files ?? []));
          event.currentTarget.value = "";
        }}/>
      <button type="button" disabled={!!status || files.length >= maxFiles} onClick={() => input.current?.click()}
        title="添加文件或图片，也可粘贴或拖入。最多 10 个，合计 25 MB。"><Paperclip size={16}/>附件</button>
      {status && <small role="status">{status}</small>}
      {error && <small role="alert">{error}</small>}
      {!!files.length && <div className="room-image-drafts" role="group" aria-label="待发送附件">
        {files.map(({ path, name, image }, index) => <div key={path} title={name}>
          {image ? <ChatImage path={path} projectId={projectId} alt={name} zoomable/> : <span className="room-file-name">{name}</span>}
          <button type="button" aria-label={"移除第 " + (index + 1) + " 个附件 " + name} onClick={() => {
            setFiles(prev => prev.filter(file => file.path !== path));
            setError("");
          }}><X size={14}/></button>
        </div>)}
      </div>}
    </>;
  }

  return { images: files.filter(file => file.image).map(file => file.path),
    documents: files.filter(file => !file.image).map(file => file.path), busy: !!status, clear, handlers, picker };
}
