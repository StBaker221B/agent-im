import { useEffect, useRef, useState } from "react";

// S1 shell for the in-room search tab: owns the input/focus/Esc semantics so
// the panel host, header button and Ctrl/Cmd+Shift+F shortcut are complete.
// Search execution over GET /api/search?roomId=... lands in S3 on the same
// component/state contract.
export default function RoomSearchPanel({ roomId = null, roomName = "", active = true, focusNonce = 0 }) {
  const [query, setQuery] = useState("");
  const inputRef = useRef(null);
  const lastNonceRef = useRef(focusNonce);

  useEffect(() => {
    if (!active) return;
    if (focusNonce === lastNonceRef.current) return;
    lastNonceRef.current = focusNonce;
    inputRef.current?.focus();
  }, [active, focusNonce]);

  const trimmed = query.trim();

  return (
    <div className="rp-search" data-room-id={roomId ?? undefined}>
      <div className="rp-search-bar">
        <input
          ref={inputRef}
          data-rp-search-input
          type="search"
          name="room-search"
          aria-label="在会话内搜索"
          placeholder="在会话内搜索…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || !query) return;
            event.preventDefault();
            event.stopPropagation();
            setQuery("");
          }}
        />
        <button
          type="button"
          className="ghost small"
          onClick={() => setQuery("")}
          disabled={!query}
          aria-label="清空搜索"
        >
          清空
        </button>
      </div>
      <p className="muted rp-search-hint">仅搜索当前会话的可见历史（最多每次 20 条）</p>
      {trimmed ? (
        <p className="muted rp-search-empty" role="status">
          会话内搜索将在后续迭代接入；当前输入「{trimmed.slice(0, 60)}」。
        </p>
      ) : (
        <p className="muted rp-search-empty" role="status">
          输入关键词开始搜索「{roomName || "当前会话"}」。
        </p>
      )}
    </div>
  );
}
