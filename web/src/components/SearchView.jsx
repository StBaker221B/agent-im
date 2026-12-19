import { useEffect, useState } from "react";
import { api } from "../api";
import Avatar from "./Avatar";
import Icon from "./Icon";
import EmptyState from "./EmptyState";
import LoadingState from "./LoadingState";
import { timeShort } from "../format";

function highlight(text, query) {
  if (!query) return text;
  const lower = text.toLowerCase();
  const q = query.toLowerCase();
  const parts = [];
  let last = 0;
  let index = lower.indexOf(q);
  while (index >= 0) {
    if (index > last) parts.push(text.slice(last, index));
    parts.push(
      <mark key={index} className="search-hit">
        {text.slice(index, index + query.length)}
      </mark>,
    );
    last = index + query.length;
    index = lower.indexOf(q, last);
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

export default function SearchView({ query, onSearch, onOpenResult, onOpenRoom, onBack }) {
  const [value, setValue] = useState(query);
  const [results, setResults] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [deep, setDeep] = useState(false);
  const [nextCursor, setNextCursor] = useState(null);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [rooms, setRooms] = useState([]);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    setValue(query);
  }, [query]);

  useEffect(() => {
    if (!query) {
      setResults([]);
      setTotal(0);
      setHasMore(false);
      return;
    }
    let alive = true;
    setLoading(true);
    setError("");
    api
      .roomDirectory(query)
      .then((res) => {
        if (alive) setRooms(res.rooms ?? []);
      })
      .catch(() => {});
    api
      .search(query, { limit: deep ? 50 : 20 })
      .then((res) => {
        if (alive) {
          setResults(res.results ?? []);
          setNextCursor(res.nextCursor ?? null);
          setTotal(res.total ?? res.results?.length ?? 0);
          setHasMore(Boolean(res.hasMore));
        }
      })
      .catch((err) => {
        if (alive) setError(err.message);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [query, deep, reloadKey]);

  async function loadMore() {
    if (!query || !hasMore || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await api.search(query, { cursor: nextCursor, limit: deep ? 50 : 20 });
      setResults((prev) => {
        const seen = new Set(prev.map((item) => `${item.room.id}-${item.message.id}`));
        return [
          ...prev,
          ...(res.results ?? []).filter((item) => !seen.has(`${item.room.id}-${item.message.id}`)),
        ];
      });
      setNextCursor(res.nextCursor ?? null);
      setTotal(res.total ?? total);
      setHasMore(Boolean(res.hasMore));
    } catch (err) {
      setError(err.message);
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <section className="search-view">
      <header className="view-head">
        <button type="button" className="icon-btn only-mobile" onClick={onBack} aria-label="返回会话列表">
          <Icon name="back" />
        </button>
        <div className="view-title">
          <h2>搜索消息</h2>
          <p>在最近的房间历史里查找</p>
        </div>
      </header>

      <form
        className="search-bar"
        onSubmit={(e) => {
          e.preventDefault();
          onSearch(value.trim());
        }}
      >
        <Icon name="search" size={17} />
        <input
          name="message-search"
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="输入关键词，回车搜索"
          autoFocus
          aria-label="搜索消息"
        />
        <label className="search-depth">
          <input type="checkbox" checked={deep} onChange={(e) => setDeep(e.target.checked)} />
          深搜历史
        </label>
        <button type="submit" className="primary" disabled={!value.trim()}>
          搜索
        </button>
      </form>
      <p className="muted search-state">
        Matrix 全文搜索；{deep ? "每次加载 50 条" : "每次加载 20 条"}，勾选深搜可加大每次结果数。
        {query && ` 服务端命中 ${total} 条，已显示 ${results.length} 条。`}
      </p>

      {error ? (
        <div className="inline-error" role="alert">
          <span className="inline-error-title">搜索失败</span>
          <span className="form-error">{error}</span>
          <button type="button" className="ghost small" onClick={() => setReloadKey((value) => value + 1)}>
            重试
          </button>
        </div>
      ) : null}
      {rooms.length ? (
        <div className="settings-section room-directory">
          <h3>房间</h3>
          {rooms.map((room) => (
            <div className="room-row" key={room.id}>
              <div className="user-meta">
                <strong>
                  {room.name}
                  <span className="badge-role">{room.visibility}</span>
                </strong>
                <span>
                  {room.kind} · {room.memberCount} 人 · {room.id}
                </span>
              </div>
              <div className="row-actions">
                {room.isMember && onOpenRoom ? (
                  <button type="button" onClick={() => onOpenRoom(room.id)}>
                    打开
                  </button>
                ) : (
                  <span className="muted">需邀请</span>
                )}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {loading ? <LoadingState label="搜索中…" rows={3} cards /> : null}
      {!loading && query && !results.length && !error ? (
        <EmptyState
          icon="search"
          title={`没有找到包含「${query}」的消息`}
          description="试试更短的关键词、勾选深搜历史，或清空搜索返回。"
          actionLabel="清空搜索"
          onAction={() => {
            setValue("");
            onSearch("");
          }}
        />
      ) : null}

      <div className="search-results">
        {results.map((result) => (
          <button
            type="button"
            className="search-result"
            key={`${result.room.id}-${result.message.id}`}
            onClick={() => onOpenResult(result.room.id, result.message.id)}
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
                <span>
                  {result.message.displayName || result.message.senderName} ·{" "}
                  {timeShort(result.message.createdAt)}
                </span>
              </span>
              <span className="search-text">{highlight(result.message.text, query)}</span>
            </span>
          </button>
        ))}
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
