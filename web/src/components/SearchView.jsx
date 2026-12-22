import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import Avatar from "./Avatar";
import Icon from "./Icon";
import EmptyState from "./EmptyState";
import LoadingState from "./LoadingState";
import { timeShort } from "../format";
import { makeSnippet, splitHighlight } from "../lib/highlight.js";
import {
  TYPE_CHOICES,
  TIME_PRESETS,
  addSearchHistory,
  clearSearchHistory,
  dateRangeFromInputs,
  displayText,
  emptyFilters,
  hasActiveFilters,
  localDateInputValue,
  normalizeFilters,
  presetForFilters,
  readSearchHistory,
  senderCandidates,
  timePresetRange,
} from "../lib/search-filters.mjs";
import { searchErrorText, searchFilterSummary, searchWarningText } from "../lib/search-i18n.mjs";
import { useI18n } from "../i18n-react.js";

function dedupeResults(list) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (!item?.room?.id || !item?.message?.id || item.message.redacted) continue;
    const key = `${item.room.id}-${item.message.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function renderHighlighted(snippet, query) {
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

export default function SearchView({
  query = "",
  filters = emptyFilters(),
  rooms = [],
  humans = [],
  agents = [],
  onSearch,
  onOpenResult,
  onBack,
}) {
  const { t, language } = useI18n();
  const [value, setValue] = useState(query);
  const [localFilters, setLocalFilters] = useState(() => normalizeFilters(filters));
  const activeFilters = useMemo(() => normalizeFilters(filters), [filters]);
  const [preset, setPreset] = useState(() => presetForFilters(activeFilters));
  const [customFrom, setCustomFrom] = useState(() => localDateInputValue(activeFilters.from));
  const [customTo, setCustomTo] = useState(() => localDateInputValue(activeFilters.to));
  const [history, setHistory] = useState(() => readSearchHistory());
  const [results, setResults] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [deep, setDeep] = useState(false);
  const [nextCursor, setNextCursor] = useState(null);
  const [total, setTotal] = useState(0);
  const [totalExact, setTotalExact] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [warnings, setWarnings] = useState([]);
  const [degraded, setDegraded] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const requestSeq = useRef(0);
  const debounceRef = useRef(null);

  useEffect(() => {
    setValue(query);
  }, [query]);

  useEffect(() => {
    setLocalFilters(activeFilters);
    setPreset(presetForFilters(activeFilters));
    setCustomFrom(localDateInputValue(activeFilters.from));
    setCustomTo(localDateInputValue(activeFilters.to));
  }, [activeFilters]);

  useEffect(
    () => () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    },
    [],
  );

  useEffect(() => {
    const term = String(query ?? "").trim();
    if (!term) {
      requestSeq.current += 1;
      setResults([]);
      setTotal(0);
      setTotalExact(false);
      setNextCursor(null);
      setHasMore(false);
      setWarnings([]);
      setDegraded(false);
      setLoading(false);
      setError("");
      return;
    }
    const seq = ++requestSeq.current;
    const controller = new AbortController();
    let alive = true;
    setLoading(true);
    setError("");
    api
      .search(term, {
        ...activeFilters,
        limit: deep ? 50 : 20,
        signal: controller.signal,
      })
      .then((res) => {
        if (!alive || seq !== requestSeq.current) return;
        const items = dedupeResults(res?.results ?? []);
        setResults(items);
        setTotal(Number(res?.total ?? items.length) || 0);
        setTotalExact(Boolean(res?.totalExact));
        setNextCursor(res?.nextCursor ?? null);
        setHasMore(Boolean(res?.hasMore));
        setWarnings(Array.isArray(res?.warnings) ? res.warnings : []);
        setDegraded(Boolean(res?.degraded));
      })
      .catch((err) => {
        if (!alive || seq !== requestSeq.current || err?.name === "AbortError") return;
        setError(searchErrorText(err, t));
        setResults([]);
        setTotal(0);
        setTotalExact(false);
        setNextCursor(null);
        setHasMore(false);
        setWarnings([]);
        setDegraded(false);
      })
      .finally(() => {
        if (alive && seq === requestSeq.current) setLoading(false);
      });
    return () => {
      alive = false;
      controller.abort();
    };
  }, [query, activeFilters, deep, reloadKey]);

  function pushFilters(next, { immediate = false } = {}) {
    const normalized = normalizeFilters(next);
    setLocalFilters(normalized);
    const term = String(query ?? "").trim();
    if (!term) return;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    const fire = () => {
      debounceRef.current = null;
      onSearch?.(term, normalized);
    };
    if (immediate) fire();
    else debounceRef.current = setTimeout(fire, 300);
  }

  function clearFilters() {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    const next = emptyFilters();
    setLocalFilters(next);
    setPreset("all");
    setCustomFrom("");
    setCustomTo("");
    onSearch?.(String(query ?? "").trim(), next);
  }

  function submitSearch(rawTerm) {
    const term = String(rawTerm ?? "").trim();
    setValue(term);
    if (!term) {
      onSearch?.("", localFilters);
      return;
    }
    setHistory(addSearchHistory(term));
    onSearch?.(term, localFilters);
  }

  function applyPreset(nextPreset) {
    setPreset(nextPreset);
    if (nextPreset === "custom") {
      if (customFrom || customTo) {
        const range = dateRangeFromInputs(customFrom, customTo);
        pushFilters({ ...localFilters, from: range.from, to: range.to });
      }
      return;
    }
    const range = timePresetRange(nextPreset);
    if (nextPreset !== "all") {
      setCustomFrom(localDateInputValue(range.from));
      setCustomTo(localDateInputValue(range.to));
    } else {
      setCustomFrom("");
      setCustomTo("");
    }
    pushFilters({ ...localFilters, from: range.from, to: range.to });
  }

  function changeCustomRange(nextFrom, nextTo) {
    setCustomFrom(nextFrom);
    setCustomTo(nextTo);
    const range = dateRangeFromInputs(nextFrom, nextTo);
    pushFilters({ ...localFilters, from: range.from, to: range.to });
  }

  function changeRoom(nextRoomId) {
    const roomId = nextRoomId || null;
    let sender = localFilters.sender;
    if (roomId && sender) {
      const room = rooms.find((item) => item.id === roomId);
      const allowed = new Set((room?.members ?? []).map((member) => member.id));
      if (allowed.size && !allowed.has(sender)) sender = null;
    }
    pushFilters({ ...localFilters, roomId, sender });
  }

  async function loadMore() {
    const term = String(query ?? "").trim();
    if (!term || !hasMore || loadingMore) return;
    const seq = requestSeq.current;
    setLoadingMore(true);
    try {
      const res = await api.search(term, {
        ...activeFilters,
        cursor: nextCursor,
        limit: deep ? 50 : 20,
      });
      if (seq !== requestSeq.current) return;
      setResults((prev) => dedupeResults([...prev, ...(res?.results ?? [])]));
      setTotal(Number(res?.total ?? 0) || 0);
      setNextCursor(res?.nextCursor ?? null);
      setHasMore(Boolean(res?.hasMore));
      setWarnings((prev) => [...new Set([...prev, ...(Array.isArray(res?.warnings) ? res.warnings : [])])]);
      setDegraded((prev) => prev || Boolean(res?.degraded));
    } catch (err) {
      if (err?.name !== "AbortError") setError(searchErrorText(err, t));
    } finally {
      setLoadingMore(false);
    }
  }

  const trimmedQuery = String(query ?? "").trim();
  const candidates = useMemo(
    () => senderCandidates({ rooms, humans, agents, roomId: localFilters.roomId }),
    [rooms, humans, agents, localFilters.roomId],
  );
  const selectedSenderMissing =
    localFilters.sender && !candidates.some((item) => item.id === localFilters.sender);
  const summaryText = (() => {
    if (!trimmedQuery) {
      return t("search.summaryIdle", {
        mode: t(deep ? "search.summary50" : "search.summary20"),
      });
    }
    if (loading) return t("search.searching");
    const countText = totalExact
      ? t("search.shownExact", { n: results.length, total })
      : t("search.shown", { n: results.length });
    return `${countText}${hasMore ? t("search.moreAvailable") : ""}`;
  })();
  const notice = searchWarningText(warnings, t, language) || (degraded ? t("search.resultsIncomplete") : "");
  const filterSummaryText = searchFilterSummary(localFilters, rooms, t);
  const activeFilterCount =
    (localFilters.roomId ? 1 : 0) +
    (localFilters.sender ? 1 : 0) +
    (localFilters.from !== null || localFilters.to !== null ? 1 : 0) +
    (localFilters.type.length ? 1 : 0);

  return (
    <section className="search-view">
      <header className="view-head">
        <button
          type="button"
          className="icon-btn only-mobile"
          onClick={onBack}
          aria-label={t("common.backToSessions")}
        >
          <Icon name="back" />
        </button>
        <div className="view-title">
          <h2>{t("search.title")}</h2>
          <p>{t("search.subtitle")}</p>
        </div>
      </header>

      <form
        className="search-bar"
        onSubmit={(event) => {
          event.preventDefault();
          submitSearch(value);
        }}
      >
        <Icon name="search" size={17} />
        <input
          name="message-search"
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder={t("search.placeholder")}
          autoFocus
          aria-label={t("search.inputAria")}
        />
        <label className="search-depth">
          <input type="checkbox" checked={deep} onChange={(event) => setDeep(event.target.checked)} />
          {t("search.deep")}
        </label>
        <button type="submit" className="primary" disabled={!value.trim()}>
          {t("search.button")}
        </button>
      </form>

      <div className="search-filter-bar">
        <button
          type="button"
          className="ghost small search-filters-toggle"
          aria-expanded={filtersOpen}
          aria-controls="search-filters"
          onClick={() => setFiltersOpen((open) => !open)}
        >
          {t("search.filters")}
          {activeFilterCount ? ` (${activeFilterCount})` : ""}
        </button>
        <div
          id="search-filters"
          className={`search-filters${filtersOpen ? " open" : ""}`}
          data-active={hasActiveFilters(localFilters) ? "true" : "false"}
        >
          <label className="search-filter">
            <span>{t("search.room")}</span>
            <select
              aria-label={t("search.roomAria")}
              value={localFilters.roomId ?? ""}
              onChange={(event) => changeRoom(event.target.value)}
            >
              <option value="">{t("search.allRooms")}</option>
              {rooms.map((room) => (
                <option key={room.id} value={room.id}>
                  {room.name || room.id}
                </option>
              ))}
            </select>
          </label>

          <label className="search-filter">
            <span>{t("search.sender")}</span>
            <select
              aria-label={t("search.senderAria")}
              value={localFilters.sender ?? ""}
              onChange={(event) => pushFilters({ ...localFilters, sender: event.target.value || null })}
            >
              <option value="">{t("search.allSenders")}</option>
              {selectedSenderMissing ? (
                <option value={localFilters.sender}>{localFilters.sender}</option>
              ) : null}
              {candidates.map((item) => (
                <option key={item.id} value={item.id}>
                  {t(`search.preset.${item.value}`)}
                </option>
              ))}
            </select>
          </label>

          <label className="search-filter">
            <span>{t("search.time")}</span>
            <select
              aria-label={t("search.timeAria")}
              value={preset}
              onChange={(event) => applyPreset(event.target.value)}
            >
              {TIME_PRESETS.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>

          {preset === "custom" ? (
            <div className="search-custom-range">
              <input
                type="date"
                aria-label={t("search.startDate")}
                value={customFrom}
                onChange={(event) => changeCustomRange(event.target.value, customTo)}
              />
              <span aria-hidden="true">{t("search.to")}</span>
              <input
                type="date"
                aria-label={t("search.endDate")}
                value={customTo}
                onChange={(event) => changeCustomRange(customFrom, event.target.value)}
              />
            </div>
          ) : null}

          <fieldset className="search-type-group">
            <legend>{t("search.type")}</legend>
            <div className="search-type-chips">
              {TYPE_CHOICES.map((choice) => {
                const active =
                  choice.value === "all"
                    ? localFilters.type.length === 0
                    : localFilters.type.includes(choice.value);
                return (
                  <button
                    key={choice.value}
                    type="button"
                    className={`search-type-chip${active ? " active" : ""}`}
                    aria-pressed={active}
                    onClick={() =>
                      pushFilters({
                        ...localFilters,
                        type: choice.value === "all" ? [] : [choice.value],
                      })
                    }
                  >
                    {t(`search.type.${choice.value}`)}
                  </button>
                );
              })}
            </div>
          </fieldset>

          <button
            type="button"
            className="ghost small search-clear-filters"
            onClick={clearFilters}
            disabled={!hasActiveFilters(localFilters)}
          >
            {t("search.clearFilters")}
          </button>
        </div>
      </div>

      <p className="muted search-state">{summaryText}</p>

      {error ? (
        <div className="inline-error" role="alert">
          <span className="inline-error-title">{t("search.errorTitle")}</span>
          <span className="form-error">{error}</span>
          <button type="button" className="ghost small" onClick={() => setReloadKey((value) => value + 1)}>
            {t("common.retry")}
          </button>
        </div>
      ) : null}

      {notice && trimmedQuery ? (
        <div className="search-degraded" role="status">
          <span>{notice}</span>
        </div>
      ) : null}

      {!trimmedQuery ? (
        <div className="search-idle">
          {history.length ? (
            <div className="search-history">
              <div className="search-history-head">
                <h3>{t("search.recent")}</h3>
                <button
                  type="button"
                  className="ghost small"
                  onClick={() => {
                    clearSearchHistory();
                    setHistory([]);
                  }}
                >
                  {t("search.clearHistory")}
                </button>
              </div>
              <div className="search-history-list">
                {history.map((term) => (
                  <button
                    key={term}
                    type="button"
                    className="search-history-chip"
                    onClick={() => {
                      setValue(term);
                      setHistory(addSearchHistory(term));
                      onSearch?.(term, localFilters);
                    }}
                  >
                    {term}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <p className="muted search-idle-hint">{t("search.idleHint")}</p>
          )}
        </div>
      ) : null}

      {loading ? <LoadingState label={t("search.searching")} rows={3} cards /> : null}
      {!loading && trimmedQuery && !results.length && !error ? (
        <EmptyState
          icon="search"
          title={t("search.emptyTitle", { q: trimmedQuery })}
          description={
            filterSummaryText.length
              ? t("search.emptyFilterDesc", {
                  summary: filterSummaryText.join(language === "en" ? "; " : "；"),
                })
              : t("search.emptyDesc")
          }
          actionLabel={filterSummaryText.length ? t("search.clearFilters") : t("search.clearSearch")}
          onAction={() => {
            if (filterSummaryText.length) {
              clearFilters();
            } else {
              setValue("");
              setLocalFilters(emptyFilters());
              onSearch?.("", emptyFilters());
            }
          }}
        />
      ) : null}

      <div className="search-results">
        {results.map((result) => {
          const category =
            result.category && result.category !== "text" ? t(`search.type.${result.category}`) : "";
          const isThread = result.message.threadId && result.message.threadId !== "main";
          const snippet = makeSnippet(displayText(result.message), trimmedQuery);
          return (
            <button
              type="button"
              className="search-result"
              key={`${result.room.id}-${result.message.id}`}
              onClick={() => onOpenResult(result.room.id, result.message.id, result)}
            >
              <Avatar
                name={result.message.senderName}
                src={result.message.avatarUrl ?? null}
                alt={result.message.displayName || result.message.senderName || "发送者"}
                size={34}
              />
              <span className="search-body">
                <span className="search-meta">
                  <strong>{result.room.name}</strong>
                  <span className="search-meta-right">
                    {category ? <span className="search-badge">{category}</span> : null}
                    {isThread ? <span className="search-badge">{t("search.thread")}</span> : null}
                    <span>
                      {result.message.displayName || result.message.senderName} ·{" "}
                      {timeShort(result.message.createdAt)}
                    </span>
                  </span>
                </span>
                <span className="search-text">{renderHighlighted(snippet, trimmedQuery)}</span>
              </span>
            </button>
          );
        })}
      </div>

      {hasMore && (
        <div className="search-more">
          <button type="button" className="ghost" disabled={loadingMore} onClick={loadMore}>
            {loadingMore ? t("common.loading") : t("search.loadMore")}
          </button>
        </div>
      )}
    </section>
  );
}
