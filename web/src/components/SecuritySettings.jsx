import { useCallback, useEffect, useState } from "react";
import { api } from "../api";

const EMPTY_USER = {
  username: "",
  displayName: "",
  password: "",
  role: "member",
  tenantId: "default",
};

export default function SecuritySettings({ auth, onLogout }) {
  const [users, setUsers] = useState([]);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newUser, setNewUser] = useState(EMPTY_USER);
  const [resetTarget, setResetTarget] = useState(null);
  const [resetPassword, setResetPassword] = useState("");
  const [showDeleted, setShowDeleted] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const isAdmin = auth?.user?.role === "admin";

  const load = useCallback(async () => {
    if (isAdmin) {
      try {
        const res = await api.users();
        setUsers(res.users ?? []);
      } catch (err) {
        setError(err.message);
      }
    }
  }, [isAdmin]);

  useEffect(() => {
    load();
  }, [load]);

  async function run(action, okMessage) {
    setError("");
    setMessage("");
    try {
      await action();
      setMessage(okMessage);
      await load();
      return true;
    } catch (err) {
      setError(err.message);
      return false;
    }
  }

  async function changePassword(event) {
    event.preventDefault();
    const ok = await run(() => api.changePassword(currentPassword, newPassword), "密码已修改");
    if (ok) {
      setCurrentPassword("");
      setNewPassword("");
    }
  }

  async function createUser(event) {
    event.preventDefault();
    const ok = await run(() => api.createUser(newUser), "用户已创建");
    if (ok) setNewUser(EMPTY_USER);
  }

  async function setStatus(user, status) {
    await run(() => api.updateUser(user.id, { status }), status === "active" ? "用户已启用" : "用户已停用");
  }

  async function removeUser(user) {
    if (!window.confirm(`删除用户 ${user.username}？账号会软删除，审计保留。`)) return;
    await run(() => api.deleteUser(user.id), "用户已删除");
  }

  async function resetUserPassword(event) {
    event.preventDefault();
    const ok = await run(() => api.updateUser(resetTarget.id, { password: resetPassword }), "密码已重置");
    if (ok) {
      const self = resetTarget.id === auth?.user?.id;
      setResetTarget(null);
      setResetPassword("");
      if (self) onLogout?.();
    }
  }

  return (
    <div className="settings-section">
      <h3>账号安全</h3>
      <dl className="settings-facts">
        <div>
          <dt>用户名</dt>
          <dd>{auth?.user?.username ?? "—"}</dd>
        </div>
        <div>
          <dt>角色</dt>
          <dd>{auth?.user?.role ?? "—"}</dd>
        </div>
      </dl>

      <form className="inline-form" onSubmit={changePassword}>
        <label className="field compact">
          <span>当前密码</span>
          <input
            type="password"
            value={currentPassword}
            onChange={(event) => setCurrentPassword(event.target.value)}
            autoComplete="current-password"
            required
          />
        </label>
        <label className="field compact">
          <span>新密码（≥8）</span>
          <input
            type="password"
            value={newPassword}
            onChange={(event) => setNewPassword(event.target.value)}
            autoComplete="new-password"
            minLength={8}
            required
          />
        </label>
        <button type="submit" className="primary small">
          修改密码
        </button>
      </form>

      <p className="settings-note">
        登录会话与设备管理已移至「我的资料（左下角头像）→
        登录会话」，避免设置页被会话列表占满；账号安全后续会随设置页整体重新设计。
      </p>

      {isAdmin ? (
        <>
          <h4 className="settings-subhead">用户管理</h4>
          <label className="check-inline">
            <input
              type="checkbox"
              checked={showDeleted}
              onChange={(event) => setShowDeleted(event.target.checked)}
            />
            <span>显示已删除用户</span>
          </label>
          <div className="user-list">
            {users
              .filter((user) => showDeleted || user.status !== "deleted")
              .map((user) => (
                <div className="user-row" key={user.id}>
                  <div className="user-meta">
                    <strong>
                      {user.displayName || user.username}
                      <span className={`badge-role badge-${user.role}`}>{user.role}</span>
                      {user.status !== "active" ? <span className="badge-status">{user.status}</span> : null}
                    </strong>
                    <span>
                      @{user.username} · tenant {user.tenantId}
                    </span>
                  </div>
                  <div className="row-actions">
                    <button
                      type="button"
                      onClick={() => {
                        setResetTarget(user);
                        setResetPassword("");
                      }}
                    >
                      重置密码
                    </button>
                    {user.id !== auth?.user?.id ? (
                      <>
                        {user.status === "active" ? (
                          <button type="button" onClick={() => setStatus(user, "disabled")}>
                            停用
                          </button>
                        ) : (
                          <button type="button" onClick={() => setStatus(user, "active")}>
                            启用
                          </button>
                        )}
                        <button type="button" className="danger" onClick={() => removeUser(user)}>
                          删除
                        </button>
                      </>
                    ) : null}
                  </div>
                </div>
              ))}
          </div>

          {resetTarget ? (
            <form className="inline-form" onSubmit={resetUserPassword}>
              <label className="field compact">
                <span>为 {resetTarget.username} 设置新密码</span>
                <input
                  type="password"
                  value={resetPassword}
                  onChange={(event) => setResetPassword(event.target.value)}
                  minLength={8}
                  autoComplete="new-password"
                  required
                />
              </label>
              <button type="submit" className="primary small">
                确认重置
              </button>
              <button type="button" onClick={() => setResetTarget(null)}>
                取消
              </button>
            </form>
          ) : null}

          <form className="inline-form" onSubmit={createUser}>
            <label className="field compact">
              <span>用户名</span>
              <input
                value={newUser.username}
                onChange={(event) => setNewUser({ ...newUser, username: event.target.value })}
                required
              />
            </label>
            <label className="field compact">
              <span>显示名</span>
              <input
                value={newUser.displayName}
                onChange={(event) => setNewUser({ ...newUser, displayName: event.target.value })}
              />
            </label>
            <label className="field compact">
              <span>初始密码（≥8）</span>
              <input
                type="password"
                value={newUser.password}
                onChange={(event) => setNewUser({ ...newUser, password: event.target.value })}
                minLength={8}
                autoComplete="new-password"
                required
              />
            </label>
            <label className="field compact">
              <span>角色</span>
              <select
                value={newUser.role}
                onChange={(event) => setNewUser({ ...newUser, role: event.target.value })}
              >
                <option value="member">member</option>
                <option value="admin">admin</option>
              </select>
            </label>
            <label className="field compact">
              <span>tenant</span>
              <input
                value={newUser.tenantId}
                onChange={(event) => setNewUser({ ...newUser, tenantId: event.target.value })}
              />
            </label>
            <button type="submit" className="primary small">
              创建用户
            </button>
          </form>
        </>
      ) : null}

      {message ? <p className="settings-saved">{message}</p> : null}
      {error ? (
        <p className="login-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
