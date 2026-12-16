import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import Icon from "./Icon";

function timeOf(ts) {
  if (!ts) return "";
  const date = new Date(ts);
  return Number.isNaN(date.getTime())
    ? String(ts)
    : date.toLocaleString("zh-CN", {
        hour12: false,
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
}

export default function MentionsView({ onOpenMessage, onBack }) {
  const [items, setItems] = useState([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const res = await api.mentions(100);
        if (!alive) return;
        setItems(res.mentions ?? []);
        setError("");
      } catch (err) {
        if (alive) setError(err.message);
      } finally {
        if (alive) setLoading(false);
      }
    };
    load();
    const timer = setInterval(load, 10_000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);

  const unread = useMemo(() => items.filter((item) => item.unread).length, [items]);

  return (
    <section className="settings-view mentions-view">
      <header className="view-head">
        <div className="view-title">
          <h2>提到我</h2>
          <p>
            {unread > 0 ? `${unread} 条未读 @/请求` : "所有 @我 和需要我决定的请求"}
            {items.length > 0 ? ` · 最近 ${items.length} 条` : ""}
          </p>
        </div>
        <div className="view-actions">
          {onBack && (
            <button type="button" className="ghost" onClick={onBack}>
              返回会话
            </button>
          )}
        </div>
      </header>

      {error && <div className="view-note error">{error}</div>}
      {loading && !items.length && <div className="view-note">加载中…</div>}
      {!loading && !items.length && !error && <div className="view-note">最近没有 @你 的消息或请求。</div>}

      <div className="mentions-list">
        {items.map((item) => {
          const message = item.message;
          return (
            <article className={`mention-card${item.unread ? " unread" : ""}`} key={message.id}>
              <header className="mention-card-head">
                <span className="mention-room">
                  <Icon name={item.room.kind === "dm" ? "users" : "at"} size={14} />
                  {item.room.name}
                </span>
                <span className="mention-sender">{message.displayName || message.senderName}</span>
                <time>{timeOf(message.createdAt)}</time>
                {item.unread && <span className="mention-unread-dot" title="未读" />}
              </header>
              <div className="mention-text">{message.text}</div>
              {message.intent === "ask_human" && (message.options?.length ?? 0) > 0 && (
                <div className="mention-options">
                  {message.options.map((option) => (
                    <span key={option} className="mention-option">
                      {option}
                    </span>
                  ))}
                </div>
              )}
              <div className="mention-card-foot">
                <button
                  type="button"
                  className="ghost small"
                  onClick={() => onOpenMessage(item.room.id, message.id)}
                >
                  跳到消息
                </button>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
