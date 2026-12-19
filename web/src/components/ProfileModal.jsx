import { useEffect, useRef, useState } from "react";
import Avatar from "./Avatar";
import Icon from "./Icon";
import AppearanceControls from "./AppearanceControls";
import { api } from "../api";
import { runtimeLabel } from "../runtime";
import { agentLocationLabel, visibilityLabel } from "../agent-meta";
import { useDialogFocus } from "../useDialogFocus";

const STATUS = { idle: "空闲", working: "思考中", paused: "已暂停", offline: "离线", remote: "远端" };
const WAKE = {
  human_all: "每条人类消息都会判断",
  mention_only: "只被 @ 时回复",
  all: "所有消息都判断",
  mention_or_reply: "被 @ 或回复时判断",
  digest: "只收摘要",
};
const ROLE = { admin: "管理员", member: "成员" };

function dateOf(value) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString("zh-CN", { hour12: false });
}

// Role cards are not uniform: some fields are arrays, some are strings
// (thinkingStyle/communicationStyle) and handoff is an object. Normalize here
// so one field cannot blank the whole app.
function asItems(value) {
  if (Array.isArray(value)) return value.map((item) => String(item));
  if (value === null || value === undefined || value === "") return [];
  if (typeof value === "object") {
    return Object.entries(value).map(([key, item]) => `${key}: ${item}`);
  }
  return [String(value)];
}

export default function ProfileModal({
  profile,
  auth,
  appearance = null,
  prefersDark = false,
  onAppearanceChange = null,
  notifications = false,
  peers = [],
  orgHosts = [],
  onToggleNotifications,
  onUpdateProfile,
  onAvatarUpload,
  onAvatarRemove,
  onOpenSettings,
  onSessions,
  onLogout,
  onClose,
  onDm,
  onConfigure,
  onResetSession,
}) {
  const dialogRef = useDialogFocus(onClose);
  const [card, setCard] = useState(null);
  const [nameDraft, setNameDraft] = useState("");
  const [savingName, setSavingName] = useState(false);
  const [nameMessage, setNameMessage] = useState("");
  const [nameError, setNameError] = useState("");
  const [avatarBusy, setAvatarBusy] = useState(null); // null | "upload" | "remove"
  const [avatarError, setAvatarError] = useState("");
  const [avatarMessage, setAvatarMessage] = useState("");
  const [avatarPending, setAvatarPending] = useState(null);
  const [avatarOverride, setAvatarOverride] = useState(undefined);
  const avatarInputRef = useRef(null);
  const AVATAR_MAX_BYTES = 1024 * 1024;
  const AVATAR_TYPES = ["image/png", "image/jpeg", "image/webp"];

  useEffect(() => {
    let alive = true;
    setCard(null);
    if (!profile?.id || profile.kind !== "agent" || profile.remote) return () => {};
    api
      .agentCard(profile.id)
      .then((res) => {
        if (alive) setCard(res.card);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [profile?.id, profile?.kind, profile?.remote]);

  useEffect(() => {
    setNameDraft(profile?.displayName || profile?.name || "");
    setNameMessage("");
    setNameError("");
  }, [profile?.id, profile?.displayName, profile?.name]);

  useEffect(() => {
    setAvatarBusy(null);
    setAvatarError("");
    setAvatarMessage("");
    setAvatarPending(null);
    setAvatarOverride(undefined);
  }, [profile?.id]);

  if (!profile) return null;
  const isAgent = profile.kind === "agent";
  const selfIds = [auth?.user?.id, auth?.user?.matrixId].filter(Boolean);
  const isSelf = !isAgent && (!auth?.enabled || selfIds.includes(profile.id));
  const user = isSelf ? { ...profile, ...(auth?.user ?? {}) } : profile;
  const title = user.displayName || user.name || user.username || "?";
  const avatarSrc = avatarOverride !== undefined ? avatarOverride : (user.avatarUrl ?? null);
  const avatarBusyBool = Boolean(avatarBusy);

  async function uploadAvatarFile(file) {
    if (!file || !onAvatarUpload) return;
    setAvatarBusy("upload");
    setAvatarError("");
    setAvatarMessage("");
    try {
      const res = await onAvatarUpload(file);
      const nextUrl = res?.avatarUrl ?? res?.user?.avatarUrl ?? null;
      setAvatarOverride(nextUrl);
      setAvatarPending(null);
      setAvatarMessage("头像已更新");
    } catch (err) {
      setAvatarError(err.message || "头像上传失败，请重试");
      setAvatarPending(file);
    } finally {
      setAvatarBusy(null);
    }
  }

  function chooseAvatarFile(file) {
    setAvatarError("");
    setAvatarMessage("");
    if (!file) return;
    const type = String(file.type || "").toLowerCase();
    if (!AVATAR_TYPES.includes(type)) {
      setAvatarPending(null);
      setAvatarError(`仅支持 PNG、JPEG 或 WebP 图片（当前：${type || "未知类型"}）`);
      return;
    }
    if (file.size > AVATAR_MAX_BYTES) {
      setAvatarPending(null);
      setAvatarError(`头像大小不能超过 1MB（当前 ${(file.size / 1024 / 1024).toFixed(2)} MB）`);
      return;
    }
    setAvatarPending(file);
    void uploadAvatarFile(file);
  }

  async function removeAvatar() {
    if (!onAvatarRemove || avatarBusyBool) return;
    setAvatarBusy("remove");
    setAvatarError("");
    setAvatarMessage("");
    try {
      await onAvatarRemove();
      setAvatarOverride(null);
      setAvatarPending(null);
      setAvatarMessage("头像已移除，已回退为姓名首字母");
    } catch (err) {
      setAvatarError(err.message || "移除头像失败，请重试");
    } finally {
      setAvatarBusy(null);
    }
  }

  async function saveName(event) {
    event.preventDefault();
    if (!onUpdateProfile || savingName) return;
    const clean = nameDraft.trim();
    if (!clean) {
      setNameError("显示名不能为空");
      return;
    }
    setSavingName(true);
    setNameMessage("");
    setNameError("");
    try {
      const updated = await onUpdateProfile(clean);
      setNameDraft(updated?.displayName ?? clean);
      setNameMessage("已保存");
    } catch (err) {
      setNameError(err.message);
    } finally {
      setSavingName(false);
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal profile-modal"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="资料"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="modal-head">
          <h2>{isSelf ? "我的资料" : "资料"}</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <Icon name="close" />
          </button>
        </header>

        <div className="profile-body">
          <div className="profile-identity">
            <Avatar name={title || user.name} src={avatarSrc} alt={title} size={64} />
            <h3>{title}</h3>
            <p className="profile-handle">@{user.username || user.name}</p>
            {isSelf && auth?.enabled && user.role ? (
              <span className={`badge-role badge-${user.role}`}>{ROLE[user.role] ?? user.role}</span>
            ) : null}
          </div>

          {isAgent ? (
            <>
              <div className="profile-section">
                <h4>Agent</h4>
                <dl className="profile-facts">
                  <div>
                    <dt>类型</dt>
                    <dd>Agent</dd>
                  </div>
                  <div>
                    <dt>Runtime</dt>
                    <dd>{runtimeLabel(profile.runtime)}</dd>
                  </div>
                  <div>
                    <dt>角色模板</dt>
                    <dd>{profile.templateName ?? profile.role ?? "通用"}</dd>
                  </div>
                  <div>
                    <dt>状态</dt>
                    <dd>{STATUS[profile.status] ?? profile.status ?? "未知"}</dd>
                  </div>
                  <div>
                    <dt>运行位置</dt>
                    <dd>{agentLocationLabel(profile, peers, orgHosts)}</dd>
                  </div>
                  {profile.visibility && (
                    <div>
                      <dt>可见性</dt>
                      <dd>{visibilityLabel(profile)}</dd>
                    </div>
                  )}
                  {profile.remote && profile.orgName && (
                    <div>
                      <dt>所属组织</dt>
                      <dd>{profile.orgName}</dd>
                    </div>
                  )}
                  <div>
                    <dt>唤醒</dt>
                    <dd>{WAKE[profile.wakePolicy] ?? profile.wakePolicy ?? "—"}</dd>
                  </div>
                  <div>
                    <dt>角色</dt>
                    <dd>
                      {(profile.roles ?? []).filter((r) => r !== profile.templateId).join("、") || "通用"}
                    </dd>
                  </div>
                  {profile.domains?.length > 0 && (
                    <div>
                      <dt>领域</dt>
                      <dd>{profile.domains.join("、")}</dd>
                    </div>
                  )}
                </dl>
                {profile.mission && <p className="profile-note">{profile.mission}</p>}
                {profile.remote && (
                  <p className="profile-note">
                    这是来自组织目录的远端 Agent；设置/暂停/会话管理请在所属主机（
                    {profile.remoteHostName || profile.remoteHostId || profile.orgName || "远端节点"}）进行。
                  </p>
                )}
                <p className="profile-note">
                  这个 agent 在群聊和私聊共享同一份记忆，但会把私聊内容留在私聊。
                </p>
              </div>

              {card && (
                <div className="profile-card">
                  {[
                    ["职责", card.responsibilities],
                    ["边界", card.boundaries],
                    ["决策权", card.decisionRights],
                    ["思维风格", card.thinkingStyle],
                    ["沟通风格", card.communicationStyle],
                    ["交接", card.handoff],
                    ["成功标准", card.successCriteria],
                  ]
                    .map(([label, value]) => [label, asItems(value)])
                    .filter(([, items]) => items.length > 0)
                    .map(([label, items]) => (
                      <div className="profile-card-section" key={label}>
                        <strong>{label}</strong>
                        <ul>
                          {items.slice(0, 5).map((item, index) => (
                            <li key={`${item}-${index}`}>{item}</li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  {card.tools?.allow?.length > 0 && (
                    <div className="profile-card-section">
                      <strong>工具</strong>
                      <p>{card.tools.allow.join(" / ")}</p>
                    </div>
                  )}
                  {card.capabilities && (
                    <div className="profile-card-section">
                      <strong>Runtime capabilities</strong>
                      <p>
                        {Object.entries(card.capabilities)
                          .map(([key, value]) => `${key}=${value}`)
                          .join(" · ")}
                      </p>
                    </div>
                  )}
                </div>
              )}

              {(onDm || (!profile.remote && (onConfigure || onResetSession))) && (
                <div className="profile-actions">
                  {onConfigure && !profile.remote && (
                    <button type="button" className="ghost" onClick={() => onConfigure(profile.id)}>
                      设置
                    </button>
                  )}
                  {onResetSession && !profile.remote && (
                    <button
                      type="button"
                      className="ghost"
                      onClick={async () => {
                        const ok = await onResetSession(profile.id);
                        if (ok) onClose();
                      }}
                    >
                      重启会话
                    </button>
                  )}
                  {onDm && (
                    <button type="button" className="primary" onClick={() => onDm(profile.id)}>
                      私聊
                    </button>
                  )}
                </div>
              )}
            </>
          ) : (
            <>
              {isSelf && onAvatarUpload && onAvatarRemove ? (
                <div className="profile-section profile-avatar-section" aria-busy={avatarBusyBool}>
                  <h4>头像</h4>
                  <div className="profile-avatar-row">
                    <div className="profile-avatar-preview">
                      <Avatar name={title || user.name} src={avatarSrc} alt={title} size={64} />
                    </div>
                    <div className="profile-avatar-actions">
                      <input
                        ref={avatarInputRef}
                        type="file"
                        className="sr-only"
                        accept="image/png,image/jpeg,image/webp"
                        tabIndex={-1}
                        disabled={avatarBusyBool}
                        aria-label="选择头像图片"
                        onChange={(event) => {
                          const file = event.target.files?.[0] ?? null;
                          event.target.value = "";
                          chooseAvatarFile(file);
                        }}
                      />
                      <button
                        type="button"
                        className="ghost small"
                        disabled={avatarBusyBool}
                        aria-label={avatarSrc ? "更换头像" : "上传头像"}
                        onClick={() => avatarInputRef.current?.click()}
                      >
                        {avatarBusy === "upload" ? "上传中…" : avatarSrc ? "更换头像" : "上传头像"}
                      </button>
                      {avatarSrc ? (
                        <button
                          type="button"
                          className="ghost small danger"
                          disabled={avatarBusyBool}
                          aria-label="移除头像"
                          onClick={removeAvatar}
                        >
                          {avatarBusy === "remove" ? "移除中…" : "移除头像"}
                        </button>
                      ) : null}
                    </div>
                  </div>
                  <p className="profile-note">支持 PNG / JPEG / WebP，最大 1MB；未设置时显示姓名首字母。</p>
                  {avatarError ? (
                    <div className="profile-avatar-error" role="alert">
                      <span className="form-error">{avatarError}</span>
                      {avatarPending ? (
                        <button
                          type="button"
                          className="ghost small"
                          disabled={avatarBusyBool}
                          onClick={() => uploadAvatarFile(avatarPending)}
                        >
                          重试
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                  {avatarMessage ? (
                    <p className="settings-saved profile-saved" role="status">
                      {avatarMessage}
                    </p>
                  ) : null}
                </div>
              ) : null}

              {isSelf && auth?.enabled && onUpdateProfile ? (
                <form className="profile-section" onSubmit={saveName}>
                  <h4>显示名</h4>
                  <div className="profile-inline-edit">
                    <input
                      value={nameDraft}
                      onChange={(event) => {
                        setNameDraft(event.target.value);
                        setNameMessage("");
                        setNameError("");
                      }}
                      maxLength={64}
                      aria-label="显示名"
                      required
                    />
                    <button type="submit" className="primary small" disabled={savingName}>
                      {savingName ? "保存中…" : "保存"}
                    </button>
                  </div>
                  {nameMessage ? <p className="settings-saved profile-saved">{nameMessage}</p> : null}
                  {nameError ? <p className="form-error">{nameError}</p> : null}
                </form>
              ) : null}

              <div className="profile-section">
                <h4>账号</h4>
                <dl className="profile-facts">
                  <div>
                    <dt>类型</dt>
                    <dd>人类</dd>
                  </div>
                  <div>
                    <dt>用户名</dt>
                    <dd>@{user.username || user.name || "—"}</dd>
                  </div>
                  {user.role ? (
                    <div>
                      <dt>角色</dt>
                      <dd>{ROLE[user.role] ?? user.role}</dd>
                    </div>
                  ) : null}
                  <div>
                    <dt>Matrix ID</dt>
                    <dd>{user.matrixId || user.id}</dd>
                  </div>
                  {user.createdAt ? (
                    <div>
                      <dt>加入时间</dt>
                      <dd>{dateOf(user.createdAt)}</dd>
                    </div>
                  ) : null}
                </dl>
                {!isSelf && <p className="profile-note">这是同一房间里的其他人类成员。</p>}
              </div>

              {isSelf && appearance && onAppearanceChange ? (
                <div className="profile-section">
                  <h4>外观快捷切换</h4>
                  <AppearanceControls
                    appearance={appearance}
                    onChange={onAppearanceChange}
                    prefersDark={prefersDark}
                    compact
                    idPrefix="profile"
                  />
                </div>
              ) : null}

              {isSelf && auth?.enabled ? (
                <>
                  <div className="profile-section">
                    <h4>通知</h4>
                    <label className="check-inline">
                      <input
                        type="checkbox"
                        checked={Boolean(notifications)}
                        onChange={onToggleNotifications}
                      />
                      <span>桌面通知：页面在后台时提醒未读和待办</span>
                    </label>
                  </div>

                  <div className="profile-section">
                    <h4>账号与设置</h4>
                    <div className="profile-actions">
                      {onSessions && (
                        <button type="button" className="ghost" onClick={onSessions}>
                          登录会话
                        </button>
                      )}
                      {onOpenSettings && (
                        <button type="button" className="ghost" onClick={onOpenSettings}>
                          全部设置
                        </button>
                      )}
                      {onLogout && (
                        <button type="button" className="danger" onClick={onLogout}>
                          退出登录
                        </button>
                      )}
                    </div>
                  </div>
                </>
              ) : null}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
