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
  categoryLabel,
  clearSearchHistory,
  dateRangeFromInputs,
  degradedNotice,
  displayText,
  emptyFilters,
  filterSummary,
  hasActiveFilters,
  localDateInputValue,
  normalizeFilters,
  presetForFilters,
  readSearchHistory,
  searchErrorMessage,
  senderCandidates,
  timePresetRange,
} from "../lib/search-filters.mjs";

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
        setError(searchErrorMessage(err));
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
      if (err?.name !== "AbortError") setError(searchErrorMessage(err));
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
      return `Matrix 全文搜索与最近历史扫描；${deep ? "每次加载 50 条" : "每次加载 20 条"}。搜索覆盖当前可访问房间中已同步到本服务的历史消息；更早或未同步的远端历史可能不在结果中。`;
    }
    if (loading) return "搜索中…";
    const countText = totalExact
      ? `已显示 ${results.length} 条（共 ${total} 条）`
      : `已显示 ${results.length} 条`;
    return `${countText}${hasMore ? " · 还有更多" : ""}`;
  })();
  const notice = degradedNotice(warnings) || (degraded ? "搜索结果可能不完整" : "");
  const filterSummaryText = filterSummary(localFilters, rooms);
  const activeFilterCount =
    (localFilters.roomId ? 1 : 0) +
    (localFilters.sender ? 1 : 0) +
    (localFilters.from !== null || localFilters.to !== null ? 1 : 0) +
    (localFilters.type.length ? 1 : 0);

  return (
    <section className="search-view">
      <header className="view-head">
        <button type="button" className="icon-btn only-mobile" onClick={onBack} aria-label="返回会话列表">
          <Icon name="back" />
        </button>
        <div className="view-title">
          <h2>搜索消息</h2>
          <p>查找历史聊天记录，支持房间、发送者、时间与类型筛选</p>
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
          placeholder="输入关键词，回车搜索"
          autoFocus
          aria-label="搜索消息"
        />
        <label className="search-depth">
          <input type="checkbox" checked={deep} onChange={(event) => setDeep(event.target.checked)} />
          每次加载 50 条
        </label>
        <button type="submit" className="primary" disabled={!value.trim()}>
          搜索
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
          筛选{activeFilterCount ? ` (${activeFilterCount})` : ""}
        </button>
        <div
          id="search-filters"
          className={`search-filters${filtersOpen ? " open" : ""}`}
          data-active={hasActiveFilters(localFilters) ? "true" : "false"}
        >
          <label className="search-filter">
            <span>房间</span>
            <select
              aria-label="按房间筛选"
              value={localFilters.roomId ?? ""}
              onChange={(event) => changeRoom(event.target.value)}
            >
              <option value="">全部房间</option>
              {rooms.map((room) => (
                <option key={room.id} value={room.id}>
                  {room.name || room.id}
                </option>
              ))}
            </select>
          </label>

          <label className="search-filter">
            <span>发送者</span>
            <select
              aria-label="按发送者筛选"
              value={localFilters.sender ?? ""}
              onChange={(event) => pushFilters({ ...localFilters, sender: event.target.value || null })}
            >
              <option value="">全部发送者</option>
              {selectedSenderMissing ? (
                <option value={localFilters.sender}>{localFilters.sender}</option>
              ) : null}
              {candidates.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>

          <label className="search-filter">
            <span>时间</span>
            <select
              aria-label="时间范围"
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
                aria-label="开始日期"
                value={customFrom}
                onChange={(event) => changeCustomRange(event.target.value, customTo)}
              />
              <span aria-hidden="true">至</span>
              <input
                type="date"
                aria-label="结束日期"
                value={customTo}
                onChange={(event) => changeCustomRange(customFrom, event.target.value)}
              />
            </div>
          ) : null}

          <fieldset className="search-type-group">
            <legend>类型</legend>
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
                    {choice.label}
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
            清除筛选
          </button>
        </div>
      </div>

      <p className="muted search-state">{summaryText}</p>

      {error ? (
        <div className="inline-error" role="alert">
          <span className="inline-error-title">搜索失败</span>
          <span className="form-error">{error}</span>
          <button type="button" className="ghost small" onClick={() => setReloadKey((value) => value + 1)}>
            重试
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
                <h3>最近搜索</h3>
                <button
                  type="button"
                  className="ghost small"
                  onClick={() => {
                    clearSearchHistory();
                    setHistory([]);
                  }}
                >
                  清除搜索历史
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
            <p className="muted search-idle-hint">输入关键词开始搜索；最近搜索会保存在本机浏览器中。</p>
          )}
        </div>
      ) : null}

      {loading ? <LoadingState label="搜索中…" rows={3} cards /> : null}
      {!loading && trimmedQuery && !results.length && !error ? (
        <EmptyState
          icon="search"
          title={`没有找到包含「${trimmedQuery}」的消息`}
          description={
            filterSummaryText.length
              ? `当前筛选：${filterSummaryText.join("；")}。可以清除筛选或换一个关键词。`
              : "试试更短的关键词、调整筛选条件，或清空搜索返回。"
          }
          actionLabel={filterSummaryText.length ? "清除筛选" : "清空搜索"}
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
          const category = categoryLabel(result.category);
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
                    {isThread ? <span className="search-badge">讨论</span> : null}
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
            {loadingMore ? "加载中…" : "加载更多"}
          </button>
        </div>
      )}
    </section>
  );
}
