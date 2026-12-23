import { useCallback, useEffect, useRef, useState } from "react";

async function hubApi(path, { method = "GET", body } = {}) {
  const res = await fetch(`/api/hub${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(data?.error || `请求失败 (${res.status})`);
    err.code = data?.code || null;
    err.data = data;
    throw err;
  }
  return data;
}

const MODE_LABELS = {
  "mesh-only": "仅 mesh（未启用中枢）",
  shadow: "shadow（镜像对账，不切主路径）",
  primary: "primary（中枢主用）",
  degraded: "degraded（中枢异常，已回退 mesh）",
};

function emptyForm() {
  return {
    endpoint: "",
    hubId: "",
    publicKey: "",
    tlsCertFingerprint: "",
    serverName: "",
    attachMode: "F",
    inviteId: "",
    code: "",
  };
}

export default function HubSettingsSection({ canAdmin = false }) {
  const [status, setStatus] = useState(null);
  const [form, setForm] = useState(emptyForm);
  const [advanced, setAdvanced] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const initializedRef = useRef(false);

  const refresh = useCallback(async () => {
    try {
      const data = await hubApi("/status");
      setStatus(data);
      if (!initializedRef.current && data?.settings) {
        initializedRef.current = true;
        setForm((prev) => ({
          ...prev,
          endpoint: data.settings.endpoint ?? "",
          hubId: data.settings.hubId ?? "",
          publicKey: data.settings.publicKey ?? "",
          tlsCertFingerprint: data.settings.tlsCertFingerprint ?? "",
          serverName: data.settings.serverName ?? "",
          attachMode: data.settings.attachMode || "F",
          inviteId: data.settings.inviteId ?? "",
          code: "",
        }));
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, [refresh]);

  async function runAction(label, path, body, okMessage) {
    if (busy) return;
    setBusy(label);
    setError("");
    setMessage("");
    try {
      const data = await hubApi(path, { method: "POST", body: body ?? {} });
      setMessage(typeof okMessage === "function" ? okMessage(data) : okMessage);
      await refresh();
    } catch (err) {
      setError(err.message);
      await refresh();
    } finally {
      setBusy("");
    }
  }

  async function connect(event) {
    event.preventDefault();
    if (busy) return;
    setBusy("connect");
    setError("");
    setMessage("");
    try {
      const payload = {
        endpoint: form.endpoint.trim(),
        hubId: form.hubId.trim(),
        publicKey: form.publicKey.trim(),
        tlsCertFingerprint: form.tlsCertFingerprint.trim(),
        serverName: form.serverName.trim(),
        attachMode: form.attachMode,
        inviteId: form.inviteId.trim(),
        code: form.code.trim(),
      };
      const data = await hubApi("/connect", { method: "POST", body: payload });
      setForm((prev) => ({ ...prev, code: "" }));
      setMessage(
        data.attached
          ? "通信中枢配置已保存并附着成功（邀请码未落盘）。"
          : "通信中枢配置已保存；填写的邀请码已用于本次连接，未写入磁盘。",
      );
      await refresh();
    } catch (err) {
      setError(err.message);
      await refresh();
    } finally {
      setBusy("");
    }
  }

  if (loading && !status) {
    return (
      <div className="settings-section hub-settings-section">
        <div className="settings-subhead">通信中枢（Matrix Hub）</div>
        <p className="settings-note">正在读取通信中枢状态…</p>
      </div>
    );
  }

  const link = status?.link ?? null;
  const mode = status?.mode ?? "mesh-only";
  const head = status?.knownHead ?? {};
  const report = status?.shadowReport ?? null;
  const attached = Boolean(link);

  return (
    <div className="settings-section hub-settings-section" data-hub-settings>
      <div className="settings-subhead">通信中枢（Matrix Hub）</div>
      <p className="settings-note">
        通信中枢用于承接大型组织的控制面中继、目录/任务队列、离线队列与锚点。 默认 mesh
        自组网行为不变；配置后当前节点以 edge 身份接入 hub。 邀请码只用于本次连接，不会保存到磁盘、日志或
        localStorage。
      </p>

      {status?.error ? (
        <p className="settings-note" role="alert">
          最近错误：{status.error}
        </p>
      ) : null}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {message ? (
        <p className="settings-note" role="status">
          {message}
        </p>
      ) : null}

      <div className="hub-status-card">
        <div className="hub-status-row">
          <span>状态</span>
          <strong>
            {status?.enabled ? "已初始化" : "未配置"} · {MODE_LABELS[mode] ?? mode}
            {status?.trust ? ` · 信任=${status.trust}` : ""}
            {status?.pinning ? ` · 链路=${status.pinning}` : ""}
          </strong>
        </div>
        <div className="hub-status-row">
          <span>Hub</span>
          <strong>
            {status?.link?.hubId || status?.settings?.hubId || "—"} · epoch {link?.epoch ?? "—"}
          </strong>
        </div>
        <div className="hub-status-row">
          <span>Endpoint</span>
          <strong>{status?.link?.endpoint || status?.settings?.endpoint || "—"}</strong>
        </div>
        <div className="hub-status-row">
          <span>附着</span>
          <strong>
            {attached ? `${link.status} · ${link.attachId ?? ""}` : "未附着"}
            {status?.settings?.attachMode ? ` · 模式 ${status.settings.attachMode}` : ""}
          </strong>
        </div>
        <div className="hub-status-row">
          <span>同步头</span>
          <strong>
            hubSeq {head.hubSeq ?? 0} · {String(head.headHash ?? "").slice(0, 16) || "—"} · outbox{" "}
            {status?.outbox ?? 0}
            {typeof status?.failures === "number" ? ` · failures ${status.failures}` : ""}
          </strong>
        </div>
        {report ? (
          <div className="hub-status-row">
            <span>对账报告</span>
            <strong>
              local {report.counts?.local ?? 0} / hub {report.counts?.hub ?? 0} · missing_hub{" "}
              {report.counts?.missing_on_hub ?? 0} · missing_edge {report.counts?.missing_on_edge ?? 0} ·
              divergent {report.counts?.divergent_payload ?? 0} · unsupported{" "}
              {report.counts?.unsupported_event ?? 0}
              {report.blockers?.length ? ` · blockers: ${report.blockers.join(", ")}` : ""}
            </strong>
          </div>
        ) : null}
        {Array.isArray(status?.lastCheckpoints) && status.lastCheckpoints.length ? (
          <div className="hub-status-row">
            <span>锚点</span>
            <strong>{status.lastCheckpoints.length} 个 checkpoint</strong>
          </div>
        ) : null}
        {Array.isArray(status?.remotePresence) && status.remotePresence.length ? (
          <div className="hub-status-row">
            <span>在线 Edge</span>
            <strong>
              {status.remotePresence.filter((item) => item.online).length} / {status.remotePresence.length}
            </strong>
          </div>
        ) : null}
      </div>

      {canAdmin && status?.enabled ? (
        <div className="row-actions hub-actions">
          <button
            type="button"
            className="ghost small"
            disabled={Boolean(busy) || !attached}
            onClick={() => runAction("sync", "/sync", {}, "同步完成")}
          >
            {busy === "sync" ? "同步中…" : "立即同步"}
          </button>
          <button
            type="button"
            className="ghost small"
            disabled={Boolean(busy) || !attached}
            onClick={() =>
              runAction("reconcile", "/reconcile", {}, (data) =>
                data?.canCutover
                  ? "对账通过，可切主用"
                  : `对账存在阻断：${(data?.blockers ?? []).join(", ")}`,
              )
            }
          >
            {busy === "reconcile" ? "对账中…" : "对账"}
          </button>
          <button
            type="button"
            className="primary small"
            disabled={Boolean(busy) || !attached || mode === "primary"}
            onClick={() => runAction("cutover", "/cutover", { confirm: true }, "已切到 primary（中枢主用）")}
          >
            {busy === "cutover" ? "切换中…" : "切主用 primary"}
          </button>
          <button
            type="button"
            className="ghost small"
            disabled={Boolean(busy) || !attached || mode === "shadow"}
            onClick={() => runAction("shadow", "/mode", { mode: "shadow" }, "已切到 shadow")}
          >
            切回 shadow
          </button>
          <button
            type="button"
            className="ghost small"
            disabled={Boolean(busy) || !attached || mode === "mesh-only"}
            onClick={() => runAction("rollback", "/rollback", { reason: "admin_ui" }, "已回退 mesh-only")}
          >
            回退 mesh-only
          </button>
        </div>
      ) : null}

      {canAdmin ? (
        <form className="hub-connect-form" onSubmit={connect}>
          <div className="settings-subhead">接入配置（host admin）</div>
          <p className="settings-note">
            选择模式后点击「保存并连接」；如已有邀请，填写邀请 ID 与邀请码完成首次 attach。 更换 endpoint /
            hubId 会清理本地旧链路游标并重新附着。
          </p>
          <div className="hub-form-grid">
            <label className="field compact">
              <span>Hub endpoint</span>
              <input
                name="hub-endpoint"
                placeholder="http://127.0.0.1:8795"
                value={form.endpoint}
                onChange={(event) => setForm((prev) => ({ ...prev, endpoint: event.target.value }))}
                required
              />
            </label>
            <label className="field compact">
              <span>附着模式</span>
              <select
                name="hub-attach-mode"
                value={form.attachMode}
                onChange={(event) => setForm((prev) => ({ ...prev, attachMode: event.target.value }))}
              >
                <option value="F">F · 自有 homeserver（数据自治；已有节点/高敏感分支）</option>
                <option value="S">S · 共享 hub homeserver（房间与账号托管 hub，明文让渡）</option>
              </select>
            </label>
            <label className="field compact">
              <span>邀请 ID</span>
              <input
                name="hub-invite-id"
                placeholder="inv_..."
                value={form.inviteId}
                onChange={(event) => setForm((prev) => ({ ...prev, inviteId: event.target.value }))}
              />
            </label>
            <label className="field compact">
              <span>邀请码（仅本次使用，不落盘）</span>
              <input
                name="hub-invite-code"
                type="password"
                autoComplete="off"
                value={form.code}
                onChange={(event) => setForm((prev) => ({ ...prev, code: event.target.value }))}
              />
            </label>
            <label className="field compact">
              <span>Hub ID（可选）</span>
              <input
                name="hub-id"
                value={form.hubId}
                onChange={(event) => setForm((prev) => ({ ...prev, hubId: event.target.value }))}
              />
            </label>
            <label className="field compact">
              <span>本机 Edge serverName（可选）</span>
              <input
                name="hub-edge-server-name"
                value={form.serverName}
                onChange={(event) => setForm((prev) => ({ ...prev, serverName: event.target.value }))}
              />
            </label>
            <label className="field compact">
              <span>Hub TLS 指纹（可选，钉定）</span>
              <input
                name="hub-tls-fingerprint"
                value={form.tlsCertFingerprint}
                onChange={(event) => setForm((prev) => ({ ...prev, tlsCertFingerprint: event.target.value }))}
              />
            </label>
          </div>
          <p className="settings-note">
            {form.attachMode === "S"
              ? "S 模式将把 Matrix 房间数据与账号放到 hub 共享 homeserver，hub 可见房间明文；旧共享 HS 模式不能原地迁回自有 homeserver。"
              : "F 模式保留当前节点本地 homeserver 的 Matrix 身份与房间数据自治；hub 只承担控制面与联邦辅助。"}
          </p>
          <button type="button" className="ghost small" onClick={() => setAdvanced((value) => !value)}>
            {advanced ? "收起高级选项" : "高级选项（Hub 公钥）"}
          </button>
          {advanced ? (
            <label className="field compact hub-public-key">
              <span>Hub 公钥 PEM（可选；填写后严格匹配服务端身份）</span>
              <textarea
                name="hub-public-key"
                rows={4}
                value={form.publicKey}
                onChange={(event) => setForm((prev) => ({ ...prev, publicKey: event.target.value }))}
              />
            </label>
          ) : null}
          <div className="row-actions hub-form-actions">
            <button type="submit" className="primary small" disabled={Boolean(busy) || !form.endpoint.trim()}>
              {busy === "connect" ? "保存并连接中…" : "保存并连接"}
            </button>
            <button
              type="button"
              className="ghost small"
              disabled={busy === "refresh"}
              onClick={async () => {
                setBusy("refresh");
                setMessage("");
                setError("");
                await refresh();
                setBusy("");
              }}
            >
              刷新状态
            </button>
          </div>
        </form>
      ) : (
        <p className="settings-note">只有本机 host 管理员可以修改通信中枢配置与执行同步/切换操作。</p>
      )}
    </div>
  );
}
