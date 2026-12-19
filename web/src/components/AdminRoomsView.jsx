import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import Icon from "./Icon";
import AdminRoomDetailModal from "./AdminRoomDetailModal";
import EmptyState from "./EmptyState";
import LoadingState from "./LoadingState";

const FILTERS = [
  { id: "", label: "全部" },
  { id: "humanless", label: "无人类" },
  { id: "ownerless", label: "无 owner" },
  { id: "paused", label: "已暂停" },
];

function timeOf(ts) {
  if (!ts) return "—";
  const date = new Date(ts);
  return Number.isNaN(date.getTime()) ? String(ts) : date.toLocaleString("zh-CN", { hour12: false });
}

export default function AdminRoomsView({ onOpenRoom, onBack }) {
  const [rooms, setRooms] = useState([]);
  const [filter, setFilter] = useState("");
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState(null);
  const [loading, setLoading] = useState(true);
  const [detailId, setDetailId] = useState(null);

  const load = async (q = query) => {
    try {
      const res = await api.adminRooms(q);
      setRooms(res.rooms ?? []);
      setError("");
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load("");
    const timer = setInterval(() => load(), 5000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => load(query), 300);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  const visible = useMemo(
    () =>
      rooms.filter((room) => {
        if (filter === "humanless") return room.humanless;
        if (filter === "ownerless") return room.ownerless;
        if (filter === "paused") return room.paused;
        return true;
      }),
    [rooms, filter],
  );

  async function act(room, action) {
    if (action === "delete" && !window.confirm(`解散房间「${room.name}」？所有成员会失去这个房间。`)) {
      return;
    }
    setBusyId(room.id);
    setError("");
    try {
      if (action === "delete") await api.adminDeleteRoom(room.id);
      else if (action === "pause")
        await api.adminPauseRoom(room.id, true, room.humanless ? "humanless" : "manual");
      else await api.adminPauseRoom(room.id, false);
      await load(query);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="settings-view admin-rooms-view">
      <header className="view-head">
        {onBack && (
          <button type="button" className="icon-btn only-mobile" onClick={onBack} aria-label="返回">
            <Icon name="back" />
          </button>
        )}
        <div className="view-title">
          <h2>管理台 · 房间</h2>
          <p>全量房间元数据；管理不需要是成员，读内容走之后的 Oversight。</p>
        </div>
      </header>

      <div className="tasks-filters">
        <label className="field compact">
          <span>筛选</span>
          <select value={filter} onChange={(e) => setFilter(e.target.value)}>
            {FILTERS.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
        <label className="field compact">
          <span>搜索</span>
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="房间名"
            aria-label="搜索房间"
          />
        </label>
        <span className="tasks-count">{visible.length} 个房间</span>
      </div>

      {error ? (
        <div className="inline-error" role="alert">
          <span className="inline-error-title">载入失败</span>
          <span className="form-error">{error}</span>
          <button
            type="button"
            className="ghost small"
            onClick={() => {
              setLoading(true);
              load(query);
            }}
          >
            重试
          </button>
        </div>
      ) : null}
      {loading && !rooms.length ? <LoadingState label="正在加载管理台…" rows={3} cards /> : null}

      <div className="task-list">
        {visible.map((room) => {
          const busy = busyId === room.id;
          return (
            <article className="task-card" key={room.id}>
              <div className="task-top">
                <div className="task-title">
                  <span className="task-status">{room.kind === "dm" ? "私聊" : "群聊"}</span>
                  <h3>{room.name}</h3>
                  {room.humanless && <span className="task-attention">无人类</span>}
                  {room.ownerless && <span className="task-attention">无 owner</span>}
                  {room.paused && <span className="task-attention">已暂停</span>}
                </div>
                <time className="task-due">创建：{timeOf(room.createdAt)}</time>
              </div>
              <p className="task-meta">
                owner：{room.ownerName || "—"} · 人类 {room.humanCount} · agent {room.agentCount} ·{" "}
                {room.visibility} · {room.invitePolicy || "—"}
              </p>
              {room.pausedReason && <p className="task-checkpoint">暂停原因：{room.pausedReason}</p>}
              <div className="task-actions">
                <button type="button" className="ghost" onClick={() => setDetailId(room.id)}>
                  详情
                </button>
                {room.paused ? (
                  <button
                    type="button"
                    className="primary small"
                    disabled={busy}
                    onClick={() => act(room, "resume")}
                  >
                    恢复
                  </button>
                ) : (
                  <button type="button" className="ghost" disabled={busy} onClick={() => act(room, "pause")}>
                    暂停
                  </button>
                )}
                {room.isMember && onOpenRoom && (
                  <button type="button" className="ghost" onClick={() => onOpenRoom(room.id)}>
                    打开房间
                  </button>
                )}
                <button type="button" className="ghost" disabled={busy} onClick={() => act(room, "delete")}>
                  解散
                </button>
              </div>
            </article>
          );
        })}
        {!visible.length && !loading ? (
          <EmptyState
            icon="org"
            title={query || filter ? "没有匹配的房间" : "还没有房间"}
            description={
              query || filter
                ? "试试清空搜索或切换筛选条件；也可以刷新获取最新房间列表。"
                : "成员创建群聊或私聊后，房间会出现在这里。"
            }
            actionLabel={query || filter ? "清空筛选" : "刷新"}
            onAction={() => {
              if (query || filter) {
                setQuery("");
                setFilter("");
              } else {
                setLoading(true);
                load("");
              }
            }}
          />
        ) : null}
      </div>

      {detailId && (
        <AdminRoomDetailModal
          roomId={detailId}
          onClose={() => setDetailId(null)}
          onOpenRoom={onOpenRoom}
          onChanged={() => load(query)}
        />
      )}
    </section>
  );
}
