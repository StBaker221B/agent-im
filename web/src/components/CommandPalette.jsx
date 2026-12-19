import { useEffect, useMemo, useRef, useState } from "react";
import { commandShortcutFooter } from "../platform.mjs";
import Icon from "./Icon";
import { useDialogFocus } from "../useDialogFocus";
import { buildPaletteItems } from "../command-palette-model.mjs";

export default function CommandPalette({ open, rooms = [], commands = [], onClose, onOpenRoom, onSearch }) {
  const dialogRef = useDialogFocus(onClose);
  const inputRef = useRef(null);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const items = useMemo(() => buildPaletteItems({ rooms, commands, query }), [rooms, commands, query]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActive(0);
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open]);

  useEffect(() => {
    setActive(0);
  }, [query]);

  if (!open) return null;

  const runItem = (item) => {
    if (!item) return;
    onClose?.();
    if (item.kind === "search") onSearch?.(item.query);
    else if (item.kind === "room") onOpenRoom?.(item.id);
    else if (item.kind === "command") item.run?.();
  };

  const handleKeyDown = (event) => {
    if (event.isComposing) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (items.length) setActive((index) => (index + 1) % items.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (items.length) setActive((index) => (index - 1 + items.length) % items.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      runItem(items[active]);
    }
  };

  return (
    <div
      className="command-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose?.();
      }}
    >
      <div ref={dialogRef} className="command-palette" role="dialog" aria-modal="true" aria-label="命令栏">
        <div className="command-input-row">
          <Icon name="search" size={17} />
          <input
            ref={inputRef}
            name="command-search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="搜索房间、消息或命令…"
            aria-label="搜索房间、消息或命令"
            autoComplete="off"
            spellCheck={false}
          />
          <kbd>Esc</kbd>
        </div>
        <div className="command-results" role="listbox" aria-label="命令结果">
          {items.map((item, index) => (
            <button
              key={item.key}
              type="button"
              role="option"
              aria-selected={index === active}
              className={`command-item${index === active ? " active" : ""}`}
              data-kind={item.kind}
              onMouseEnter={() => setActive(index)}
              onClick={() => runItem(item)}
            >
              <span className="command-item-icon">
                <Icon name={item.icon} size={16} />
              </span>
              <span className="command-item-main">
                <strong>{item.label}</strong>
                {item.hint ? <span>{item.hint}</span> : null}
              </span>
              <span className="command-item-kind">
                {item.kind === "search" ? "搜索消息" : item.kind === "room" ? "会话" : "命令"}
              </span>
            </button>
          ))}
          {!items.length ? <div className="command-empty">没有匹配的房间或命令</div> : null}
        </div>
        <footer className="command-foot">↑↓ 选择 · Enter 打开 · Esc 关闭 · {commandShortcutFooter()}</footer>
      </div>
    </div>
  );
}
