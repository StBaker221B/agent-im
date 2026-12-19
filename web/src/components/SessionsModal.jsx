import { useEffect, useState } from "react";
import Icon from "./Icon";
import { api } from "../api";
import { useDialogFocus } from "../useDialogFocus";

function formatTime(value) {
  return value ? new Date(value).toLocaleString("zh-CN", { hour12: false }) : "长期";
}

export default function SessionsModal({ onClose, onLogout }) {
  const dialogRef = useDialogFocus(onClose);
  const [sessions, setSessions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  async function load() {
    try {
      const res = await api.authSessions();
      setSessions(res.sessions ?? []);
      setError("");
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
  }, []);

  async function revoke(session) {
    if (
      !window.confirm(
        session.current
          ? "登出当前会话？此设备需要重新登录才能继续使用。"
          : `撤销 ${formatTime(session.createdAt)} 的会话？该设备会被立即登出并需要重新登录。`,
      )
    ) {
      return;
    }
    setMessage("");
    setError("");
    try {
      await api.revokeAuthSession(session.id);
      setMessage(session.current ? "已登出当前会话" : `已撤销 ${formatTime(session.createdAt)} 的会话`);
      if (session.current) {
        onLogout?.();
        return;
      }
      await load();
    } catch (err) {
      setError(err.message);
    }
  }

  async function logoutAll() {
    setMessage("");
    setError("");
    try {
      await api.logoutAll();
      onLogout?.();
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal sessions-modal"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="登录会话"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="modal-head">
          <h2>登录会话</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <Icon name="close" />
          </button>
        </header>
        <div className="modal-body">
          <p className="settings-note">
            这里管理当前账号的有效登录设备；撤销后对应设备立即失效。当前会话可单独登出，也可登出所有设备。
          </p>
          {message ? <p className="settings-saved">{message}</p> : null}
          {error ? <p className="form-error">{error}</p> : null}
          {loading ? <p className="settings-note">加载中…</p> : null}
          <div className="session-list">
            {sessions.map((session) => (
              <div className="session-row" key={session.id}>
                <div className="session-meta">
                  <strong>
                    {formatTime(session.createdAt)} 登录
                    {session.current ? <span className="badge-current">当前</span> : null}
                  </strong>
                  <span>
                    最近活动：{formatTime(session.lastSeenAt)} · 到期：{formatTime(session.expiresAt)}
                  </span>
                  {session.userAgent || session.ip ? (
                    <span className="muted">
                      {session.ip ?? ""} {session.userAgent ? `· ${session.userAgent.slice(0, 80)}` : ""}
                    </span>
                  ) : null}
                </div>
                <div className="row-actions">
                  <button type="button" onClick={() => revoke(session)}>
                    {session.current ? "登出" : "撤销"}
                  </button>
                </div>
              </div>
            ))}
            {!loading && sessions.length === 0 ? <p className="settings-note">暂无有效会话。</p> : null}
          </div>
          <div className="settings-actions">
            <button type="button" onClick={logoutAll}>
              登出所有设备
            </button>
            <button type="button" className="ghost" onClick={onClose}>
              关闭
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
