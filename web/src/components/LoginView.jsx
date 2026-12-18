import { useEffect, useState } from "react";
import { api } from "../api";

async function guestRequest(path, { method = "GET", body, token } = {}) {
  const res = await fetch(path, {
    method,
    headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `请求失败 (${res.status})`);
  return data;
}

export default function LoginView({ onSuccess }) {
  const [mode, setMode] = useState("login");
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [registration, setRegistration] = useState({ mode: "open", requiresInvite: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [guestId, setGuestId] = useState("");
  const [guestNonce, setGuestNonce] = useState("");
  const [guestSignature, setGuestSignature] = useState("");
  const [guestSession, setGuestSession] = useState(null);
  const [guestError, setGuestError] = useState("");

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
    if (registration.mode === "closed" && mode === "register") setMode("login");
  }, [registration.mode, mode]);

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

  async function requestGuestChallenge() {
    setGuestError("");
    try {
      const res = await guestRequest("/api/dec/guest/challenge", { method: "POST", body: {} });
      setGuestNonce(res.nonce || "");
    } catch (err) {
      setGuestError(err.message || "获取挑战失败");
    }
  }

  async function submitGuestLogin(event) {
    event.preventDefault();
    setGuestError("");
    try {
      const res = await guestRequest("/api/dec/guest/login", {
        method: "POST",
        body: { userId: guestId.trim(), nonce: guestNonce, signature: guestSignature.trim() },
      });
      setGuestSession(res.session || null);
      setGuestSignature("");
    } catch (err) {
      setGuestError(err.message || "访客登录失败");
    }
  }

  async function refreshGuestSession() {
    if (!guestSession?.token) return;
    setGuestError("");
    try {
      const res = await guestRequest("/api/dec/guest/me", { token: guestSession.token });
      setGuestSession({ ...guestSession, ...(res.session || {}) });
    } catch (err) {
      setGuestError(err.message || "会话已失效");
      setGuestSession(null);
    }
  }

  const guestPayload = guestNonce ? `agentim-guest-login-v1\n${guestNonce}\n${guestId.trim()}` : "";

  return (
    <div className="login-page">
      <form className="login-card" onSubmit={mode === "guest" ? submitGuestLogin : submit}>
        <div className="login-mark" aria-hidden="true" />
        <h1>Agent IM</h1>
        {mode === "guest" ? (
          <>
            <p className="login-sub">
              实名访客登录：使用本机管理员已授权的组织身份（<code>user_…</code>
              ）对挑战签名后登录；访客会话不占用本机 master/admin 身份。
            </p>
            {guestSession ? (
              <div className="settings-section" style={{ textAlign: "left" }}>
                <h3>访客会话已建立</h3>
                <div className="user-list">
                  <div className="user-row">
                    <div className="user-meta">
                      <strong>{guestSession.displayName || guestSession.userId}</strong>
                      <span>{guestSession.userId}</span>
                      <span style={{ wordBreak: "break-all" }}>
                        权限范围：{JSON.stringify(guestSession.scope || {})} · 到期：
                        {guestSession.expiresAt ? new Date(guestSession.expiresAt).toLocaleString() : "—"}
                      </span>
                    </div>
                  </div>
                </div>
                {guestError ? (
                  <p className="login-error" role="alert">
                    {guestError}
                  </p>
                ) : null}
                <div className="row-actions">
                  <button type="button" className="ghost small" onClick={refreshGuestSession}>
                    刷新会话
                  </button>
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() => {
                      setGuestSession(null);
                      setGuestNonce("");
                    }}
                  >
                    退出访客
                  </button>
                </div>
              </div>
            ) : (
              <>
                <label className="field">
                  <span>组织身份 ID（userId）</span>
                  <input
                    value={guestId}
                    onChange={(event) => setGuestId(event.target.value)}
                    placeholder="user_…"
                    autoComplete="off"
                    required
                  />
                </label>
                <div className="field">
                  <span>挑战 nonce</span>
                  <div className="row-actions">
                    <button type="button" className="ghost small" onClick={requestGuestChallenge}>
                      获取挑战
                    </button>
                    <code>{guestNonce || "—"}</code>
                  </div>
                </div>
                {guestPayload ? (
                  <label className="field">
                    <span>待签名内容（由 guest 私钥签名，可用 scripts/guest-sign.mjs 生成签名）</span>
                    <textarea readOnly rows={4} value={guestPayload} />
                  </label>
                ) : null}
                <label className="field">
                  <span>签名（signature）</span>
                  <textarea
                    rows={3}
                    value={guestSignature}
                    onChange={(event) => setGuestSignature(event.target.value)}
                    required
                  />
                </label>
                {guestError ? (
                  <p className="login-error" role="alert">
                    {guestError}
                  </p>
                ) : null}
                <button
                  type="submit"
                  className="primary wide"
                  disabled={!guestId.trim() || !guestNonce || !guestSignature.trim()}
                >
                  访客登录
                </button>
              </>
            )}
          </>
        ) : (
          <>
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
          </>
        )}
        <button
          type="button"
          className="ghost"
          onClick={() => {
            setMode((prev) => (prev === "guest" ? "login" : "guest"));
            setError("");
            setGuestError("");
          }}
        >
          {mode === "guest" ? "返回账号登录" : "实名访客登录（Guest）"}
        </button>
      </form>
    </div>
  );
}
