import { useEffect, useRef, useState } from "react";
import { api } from "../../api";
import Avatar from "../Avatar";
import { timeShort } from "../../format";
import { makeSnippet, splitHighlight } from "../../lib/highlight.js";
import { displayText } from "../../lib/search-filters.mjs";
import { searchErrorText, searchWarningText } from "../../lib/search-i18n.mjs";
import { useI18n } from "../../i18n-react.js";

function dedupeResults(list) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (!item?.room?.id || !item?.message?.id || item.message.redacted) continue;
    const key = `${item.room.id}|${item.message.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function renderSnippet(snippet, query) {
  return splitHighlight(snippet, query).map((part, index) =>
    part.hit ? (
      <mark key={index} className="search-hit">
        {part.text}
      </mark>
    ) : (
      <span key={index}>{part.text}</span>
    ),
  );
}

export default function RoomSearchPanel({
  roomId = null,
  roomName = "",
  active = true,
  focusNonce = 0,
  onJumpResult,
  onOpenDetail,
  jumpNotice = null,
  onRetryJump,
}) {
  const { t, language } = useI18n();
  const [query, setQuery] = useState("");
  const [submittedQuery, setSubmittedQuery] = useState("");
  const [results, setResults] = useState([]);
  const [nextCursor, setNextCursor] = useState(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [warnings, setWarnings] = useState([]);
  const [activeId, setActiveId] = useState(null);
  const [retryKey, setRetryKey] = useState(0);
  const inputRef = useRef(null);
  const lastNonceRef = useRef(focusNonce);
  const requestSeq = useRef(0);

  useEffect(() => {
    setQuery("");
    setSubmittedQuery("");
    setResults([]);
    setNextCursor(null);
    setHasMore(false);
    setLoading(false);
    setLoadingMore(false);
    setError("");
    setWarnings([]);
    setActiveId(null);
    requestSeq.current += 1;
  }, [roomId]);

  useEffect(() => {
    if (!active) return;
    if (focusNonce === lastNonceRef.current) return;
    lastNonceRef.current = focusNonce;
    inputRef.current?.focus();
  }, [active, focusNonce]);

  useEffect(() => {
    if (!active || !roomId || !submittedQuery) {
      if (!submittedQuery) {
        setResults([]);
        setNextCursor(null);
        setHasMore(false);
        setWarnings([]);
        setError("");
        setLoading(false);
      }
      return undefined;
    }
    const seq = ++requestSeq.current;
    const controller = new AbortController();
    let alive = true;
    setLoading(true);
    setError("");
    api
      .search(submittedQuery, {
        roomId,
        limit: 20,
        pages: 5,
        signal: controller.signal,
      })
      .then((res) => {
        if (!alive || seq !== requestSeq.current) return;
        setResults(dedupeResults(res?.results ?? []));
        setNextCursor(res?.nextCursor ?? null);
        setHasMore(Boolean(res?.hasMore));
        setWarnings(Array.isArray(res?.warnings) ? res.warnings : []);
      })
      .catch((err) => {
        if (!alive || seq !== requestSeq.current || err?.name === "AbortError") return;
        setError(searchErrorText(err, t));
        setResults([]);
        setNextCursor(null);
        setHasMore(false);
        setWarnings([]);
      })
      .finally(() => {
        if (alive && seq === requestSeq.current) setLoading(false);
      });
    return () => {
      alive = false;
      controller.abort();
    };
  }, [active, roomId, submittedQuery, retryKey]);

  function submitSearch(raw) {
    const term = String(raw ?? "").trim();
    if (!term) {
      setSubmittedQuery("");
      setResults([]);
      setNextCursor(null);
      setHasMore(false);
      setError("");
      setWarnings([]);
      return;
    }
    setActiveId(null);
    if (term === submittedQuery) setRetryKey((value) => value + 1);
    else setSubmittedQuery(term);
  }

  function clearSearch() {
    setQuery("");
    setSubmittedQuery("");
    setResults([]);
    setNextCursor(null);
    setHasMore(false);
    setError("");
    setWarnings([]);
    setActiveId(null);
    requestSeq.current += 1;
    inputRef.current?.focus();
  }

  async function loadMore() {
    if (!roomId || !submittedQuery || !nextCursor || loadingMore) return;
    const seq = requestSeq.current;
    setLoadingMore(true);
    try {
      const res = await api.search(submittedQuery, {
        roomId,
        cursor: nextCursor,
        limit: 20,
        pages: 5,
      });
      if (seq !== requestSeq.current) return;
      setResults((prev) => dedupeResults([...prev, ...(res?.results ?? [])]));
      setNextCursor(res?.nextCursor ?? null);
      setHasMore(Boolean(res?.hasMore));
      setWarnings((prev) => [...new Set([...prev, ...(Array.isArray(res?.warnings) ? res.warnings : [])])]);
    } catch (err) {
      if (err?.name !== "AbortError") setError(searchErrorText(err, t));
    } finally {
      setLoadingMore(false);
    }
  }

  const trimmedInput = query.trim();
  const notice = searchWarningText(warnings, t, language);

  return (
    <div className="rp-search" data-room-id={roomId ?? undefined}>
      <form
        className="rp-search-bar rp-search-form"
        onSubmit={(event) => {
          event.preventDefault();
          submitSearch(query);
        }}
      >
        <input
          ref={inputRef}
          data-rp-search-input
          type="search"
          name="room-panel-search"
          aria-label={t("roomSearch.aria")}
          placeholder={t("roomSearch.placeholder")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || !query) return;
            event.preventDefault();
            event.stopPropagation();
            setQuery("");
          }}
        />
        <button type="submit" className="ghost small" disabled={!trimmedInput}>
          {t("roomSearch.search")}
        </button>
        <button
          type="button"
          className="ghost small"
          onClick={clearSearch}
          disabled={!query && !submittedQuery}
          aria-label={t("roomSearch.clearAria")}
        >
          {t("roomSearch.clear")}
        </button>
      </form>
      <p className="muted rp-search-hint">{t("roomSearch.hint")}</p>

      {notice ? (
        <p className="rp-search-warning" role="status">
          {notice}
        </p>
      ) : null}

      {jumpNotice ? (
        <div
          className={`rp-search-jump-notice ${jumpNotice.tone || "info"}`}
          role={jumpNotice.tone === "error" ? "alert" : "status"}
        >
          <span>{jumpNotice.text}</span>
          {jumpNotice.canRetry && onRetryJump ? (
            <button type="button" className="ghost small" onClick={onRetryJump}>
              {t("common.retry")}
            </button>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <div className="inline-error rp-search-error" role="alert">
          <span className="form-error">{error}</span>
          <button type="button" className="ghost small" onClick={() => setRetryKey((value) => value + 1)}>
            {t("common.retry")}
          </button>
        </div>
      ) : null}

      {loading ? (
        <p className="muted rp-search-empty" role="status">
          {t("roomSearch.searching")}
        </p>
      ) : null}

      {!loading && submittedQuery && !results.length && !error ? (
        <p className="muted rp-search-empty" role="status">
          {t("roomSearch.empty", { q: submittedQuery })}
        </p>
      ) : null}

      {!loading && !submittedQuery ? (
        <p className="muted rp-search-empty" role="status">
          {t("roomSearch.idle", { room: roomName || "current conversation" })}
        </p>
      ) : null}

      {results.length ? (
        <div className="rp-search-results" role="list" aria-label={t("roomSearch.resultsAria")}>
          {results.map((result) => {
            const message = result.message;
            const key = `${result.room.id}|${message.id}`;
            const snippet = makeSnippet(displayText(message), submittedQuery);
            const badges = [
              result.category && result.category !== "text" ? t(`search.type.${result.category}`) : "",
              message.threadId && message.threadId !== "main" ? t("search.thread") : "",
            ].filter(Boolean);
            return (
              <div
                role="listitem"
                key={key}
                className={`rp-search-result-row${activeId === key ? " active" : ""}`}
              >
                <button
                  type="button"
                  className={`rp-search-result${activeId === key ? " active" : ""}`}
                  aria-current={activeId === key ? "true" : undefined}
                  onClick={() => {
                    setActiveId(key);
                    onJumpResult?.(result);
                  }}
                >
                  <Avatar
                    name={message.senderName}
                    src={message.avatarUrl ?? null}
                    alt={message.displayName || message.senderName || t("roomSearch.senderFallback")}
                    size={28}
                  />
                  <span className="rp-search-result-body">
                    <span className="rp-search-result-meta">
                      <strong>{message.displayName || message.senderName || message.sender}</strong>
                      <span className="rp-search-result-right">
                        {badges.map((badge) => (
                          <span key={badge} className="search-badge">
                            {badge}
                          </span>
                        ))}
                        <span>{timeShort(message.createdAt)}</span>
                      </span>
                    </span>
                    <span className="rp-search-result-text">{renderSnippet(snippet, submittedQuery)}</span>
                  </span>
                </button>
                {onOpenDetail ? (
                  <button
                    type="button"
                    className="ghost small rp-search-detail-btn"
                    aria-label={t("roomSearch.detailAria")}
                    title={t("roomSearch.detailAria")}
                    onClick={() => onOpenDetail(message)}
                  >
                    {t("roomSearch.detail")}
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {submittedQuery && results.length ? (
        <p className="muted rp-search-hint rp-search-count" role="status">
          {t("roomSearch.shown", { n: results.length, more: hasMore ? t("roomSearch.more") : "" })}
        </p>
      ) : null}

      {hasMore ? (
        <div className="rp-search-more">
          <button type="button" className="ghost small" disabled={loadingMore} onClick={loadMore}>
            {loadingMore ? t("common.loading") : t("roomSearch.loadMore")}
          </button>
        </div>
      ) : submittedQuery && results.length && !loading ? (
        <p className="muted rp-search-hint">{t("roomSearch.noMore", { n: results.length })}</p>
      ) : null}
    </div>
  );
}
