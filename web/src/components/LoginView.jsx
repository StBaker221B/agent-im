import { useEffect, useState } from "react";
import { api } from "../api";

export default function LoginView({ onSuccess }) {
  const [mode, setMode] = useState("login");
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [registration, setRegistration] = useState({ mode: "open", requiresInvite: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    api
      .authConfig()
      .then((res) => {
        if (alive && res?.registration) setRegistration(res.registration);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (registration.mode === "closed") setMode("login");
  }, [registration.mode]);

  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const res =
        mode === "register"
          ? await api.register({
              username: username.trim(),
              password,
              displayName: displayName.trim() || username.trim(),
              inviteCode: inviteCode.trim() || undefined,
            })
          : await api.login(username.trim(), password);
      onSuccess(res.user);
    } catch (err) {
      setError(err.message || "登录失败");
      setBusy(false);
    }
  }

  return (
    <div className="login-page">
      <form className="login-card" onSubmit={submit}>
        <div className="login-mark" aria-hidden="true" />
        <h1>Agent IM</h1>
        <p className="login-sub">
          {mode === "register" ? "注册后由管理员邀请你进入房间" : "登录后继续你的房间与 agent"}
        </p>
        <label className="field">
          <span>用户名</span>
          <input
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            autoComplete="username"
            autoFocus
            required
          />
        </label>
        {mode === "register" ? (
          <label className="field">
            <span>显示名（可选）</span>
            <input
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
              autoComplete="name"
            />
          </label>
        ) : null}
        <label className="field">
          <span>密码</span>
          <input
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete={mode === "register" ? "new-password" : "current-password"}
            required
          />
        </label>
        {mode === "register" && registration.requiresInvite ? (
          <label className="field">
            <span>邀请码</span>
            <input
              value={inviteCode}
              onChange={(event) => setInviteCode(event.target.value)}
              autoComplete="off"
              required
            />
          </label>
        ) : null}
        {error ? (
          <p className="login-error" role="alert">
            {error}
          </p>
        ) : null}
        <button type="submit" className="primary wide" disabled={busy || !username.trim() || !password}>
          {busy ? (mode === "register" ? "注册中…" : "登录中…") : mode === "register" ? "注册" : "登录"}
        </button>
        {registration.mode !== "closed" ? (
          <button
            type="button"
            className="ghost"
            onClick={() => {
              setMode((prev) => (prev === "login" ? "register" : "login"));
              setError("");
            }}
          >
            {mode === "register" ? "已有账号，去登录" : "没有账号？注册"}
          </button>
        ) : null}
      </form>
    </div>
  );
}
