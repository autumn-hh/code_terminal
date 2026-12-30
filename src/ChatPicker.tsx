import { useId, useRef, useState, type ReactNode } from "react";
import {
  autoUpdate,
  flip,
  FloatingFocusManager,
  FloatingPortal,
  offset,
  shift,
  size,
  useClick,
  useDismiss,
  useFloating,
  useInteractions,
  useRole,
} from "@floating-ui/react";
import { Check, ChevronDown, Search } from "lucide-react";

type Choice = { value: string; label: string; icon?: ReactNode; detail?: string; disabled?: boolean };
type Props = {
  kind: string;
  label: string;
  value: string;
  caption: string;
  icon: ReactNode;
  choices: Choice[];
  disabled?: boolean;
  searchable?: boolean;
  loading?: boolean;
  hint?: string;
  onOpen?: () => void;
  onRefresh?: () => void;
  refreshing?: boolean;
  onChange: (value: string) => void;
};

export function ChatPicker({
  kind,
  label,
  value,
  caption,
  icon,
  choices,
  disabled,
  searchable,
  loading,
  hint,
  onOpen,
  onRefresh,
  refreshing,
  onChange,
}: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const project = kind === "project";
  const skill = kind === "skill";
  const searchLabel = project ? "搜索项目名或路径" : skill ? "搜索技能名称或描述" : "搜索模型";
  const titleId = useId();
  const search = useRef<HTMLInputElement>(null);
  const { refs, floatingStyles, context } = useFloating({
    open,
    onOpenChange(next) {
      setOpen(next);
      setQuery("");
      if (next) onOpen?.();
    },
    placement: project ? "bottom-start" : kind === "permission" ? "top-end" : "top-start",
    strategy: "fixed",
    whileElementsMounted: autoUpdate,
    middleware: [
      offset(9),
      flip({ padding: 10 }),
      shift({ padding: 10 }),
      size({
        padding: 10,
        apply({ availableHeight, elements }) {
          elements.floating.style.maxHeight = Math.max(0, Math.min(360, availableHeight)) + "px";
        },
      }),
    ],
  });
  const { getReferenceProps, getFloatingProps } = useInteractions([
    useClick(context, { enabled: !disabled }),
    useDismiss(context),
    useRole(context),
  ]);
  const keyword = query.trim().toLowerCase();
  const results = !open || !keyword ? choices : choices.filter(item => item.label.toLowerCase().includes(keyword) ||
    ((project || skill || kind === "model") && item.detail?.toLowerCase().includes(keyword)));
  function choose(option: Choice) {
    if (option.disabled || loading) return;
    onChange(option.value);
    setOpen(false);
  }
  return (
    <>
      <button
        type="button"
        className={"chat-picker chat-" + kind}
        ref={refs.setReference}
        disabled={disabled}
        aria-label={label + "，" + caption}
        title={hint || label + " · " + caption}
        {...getReferenceProps()}
      >
        {icon}
        <span>{caption}</span>
        {!disabled && <ChevronDown size={13} className="chat-caret" />}
      </button>
      {open && (
        <FloatingPortal root={refs.domReference.current?.closest<HTMLElement>(project ? ".shell" : ".codex-chat, .discussion-room")}>
          <FloatingFocusManager context={context} modal={false} initialFocus={searchable ? search : 0}>
            <div
              ref={refs.setFloating}
              className={project ? "chat-picker-panel chat-project-panel" : "chat-picker-panel"}
              style={floatingStyles}
              aria-labelledby={titleId}
              {...getFloatingProps({
                onKeyDown(event) {
                  if (event.nativeEvent.isComposing) return;
                  const rows = Array.from(
                    event.currentTarget.querySelectorAll<HTMLButtonElement>(".chat-picker-list button:enabled"),
                  );
                  if (!rows.length) return;
                  if (event.key === "Enter" && event.target === search.current) {
                    event.preventDefault();
                    rows[0].click();
                    return;
                  }
                  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                  event.preventDefault();
                  const at = rows.indexOf(document.activeElement as HTMLButtonElement);
                  if (at === 0 && event.key === "ArrowUp" && search.current) {
                    search.current.focus();
                    return;
                  }
                  const next = event.key === "ArrowDown" ? at + 1 : at <= 0 ? rows.length - 1 : at - 1;
                  rows[next % rows.length].focus();
                },
              })}
            >
              <div className="chat-picker-heading" id={titleId}>
                {label}
                {onRefresh && <button type="button" disabled={refreshing} onClick={onRefresh}>
                  {refreshing ? "刷新中…" : "刷新技能"}
                </button>}
              </div>
              {searchable && (
                <label className="chat-picker-search">
                  <Search size={15} />
                  <input
                    ref={search}
                    aria-label={searchLabel}
                    placeholder={searchLabel}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                </label>
              )}
              <div className="chat-picker-list">
                {loading || !results.length ? (
                  <div role="status">{project ? "没有匹配的项目" : loading ? (skill ? "正在加载技能…" : "正在加载模型…") : skill ? "没有匹配的技能" : "没有匹配的模型"}</div>
                ) : (
                  results.map((item) => (
                    <button
                      key={item.value}
                      title={project ? item.detail : undefined}
                      type="button"
                      disabled={item.disabled}
                      aria-pressed={item.value === value}
                      onClick={() => choose(item)}
                    >
                      {item.icon}
                      <span>
                        {item.label}
                        {item.detail && <small>{item.detail}</small>}
                      </span>
                      {item.value === value && <Check size={16} strokeWidth={2.3} />}
                    </button>
                  ))
                )}
              </div>
            </div>
          </FloatingFocusManager>
        </FloatingPortal>
      )}
    </>
  );
}
