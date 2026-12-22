import { useEffect, useState } from "react";
import { api } from "../api";

export default function SetupView({ onSuccess }) {
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [defaults, setDefaults] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [phase, setPhase] = useState("form");

  useEffect(() => {
    let alive = true;
    api
      .setupStatus()
      .then((res) => {
        if (!alive || !res) return;
        setDefaults(res);
        setUsername((prev) => prev || res.defaultUsername || "master");
        setDisplayName((prev) => prev || res.defaultDisplayName || "");
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (phase !== "restarting") return undefined;
    let cancelled = false;
    const started = Date.now();
    let timer = null;
    const poll = async () => {
      if (cancelled) return;
      try {
        const me = await api.authMe();
        if (me?.user) {
          onSuccess(me.user);
          return;
        }
      } catch {
        // server is restarting; retry
      }
      if (Date.now() - started > 60_000) {
        setPhase("form");
        setBusy(false);
        setError("服务启动超时，请刷新页面后重试");
        return;
      }
      timer = setTimeout(poll, 600);
    };
    timer = setTimeout(poll, 400);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [phase, onSuccess]);

  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    if (password !== confirm) {
      setError("两次输入的密码不一致");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await api.setup({
        username: username.trim(),
        displayName: displayName.trim(),
        password,
      });
      setPhase("restarting");
    } catch (err) {
      setError(err.message || "设置失败");
      setBusy(false);
    }
  }

  if (phase === "restarting") {
    return (
      <div className="login-page">
        <div className="login-card login-loading" role="status" aria-busy="true">
          <div className="login-mark" aria-hidden="true" />
          <h1>Agent IM</h1>
          <p className="login-sub">主机 Master 已创建，正在启动 Agent IM…</p>
          <div className="skeleton skeleton-line" aria-hidden="true" />
        </div>
      </div>
    );
  }

  return (
    <div className="login-page">
      <form className="login-card" onSubmit={submit}>
        <div className="login-mark" aria-hidden="true" />
        <h1>Agent IM</h1>
        <p className="login-sub">
          首次启动：创建这台主机的 <strong>Master</strong> 账号（主机拥有者）。 组织里的 <code>admin</code>{" "}
          是组织管理员，属于另一类角色。
        </p>
        <label className="field">
          <span>用户名（登录名，同时作为 Matrix localpart）</span>
          <input
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            autoComplete="username"
            autoFocus
            required
            pattern="[a-z0-9][a-z0-9._=-]{1,63}"
            title="2–64 位小写字母、数字或 . _ = -，以字母或数字开头"
          />
        </label>
        <label className="field">
          <span>显示名</span>
          <input
            value={displayName}
            onChange={(event) => setDisplayName(event.target.value)}
            autoComplete="name"
            maxLength={64}
            placeholder="其他成员看到的名字"
          />
        </label>
        <label className="field">
          <span>密码（至少 8 位）</span>
          <input
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="new-password"
            minLength={8}
            required
          />
        </label>
        <label className="field">
          <span>确认密码</span>
          <input
            type="password"
            value={confirm}
            onChange={(event) => setConfirm(event.target.value)}
            autoComplete="new-password"
            minLength={8}
            required
          />
        </label>
        {error ? (
          <p className="login-error" role="alert">
            {error}
          </p>
        ) : null}
        <button
          type="submit"
          className="primary wide"
          disabled={busy || !username.trim() || password.length < 8}
        >
          {busy ? "正在创建主机 Master…" : "创建主机 Master 并启动"}
        </button>
        {defaults?.serverName ? (
          <p className="login-sub" style={{ marginTop: 10 }}>
            主机 Matrix server_name：<code>{defaults.serverName}</code>
          </p>
        ) : null}
      </form>
    </div>
  );
}
