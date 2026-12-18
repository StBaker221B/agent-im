import { useEffect, useState } from "react";
import Avatar from "./Avatar";
import Icon from "./Icon";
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
  notifications = false,
  peers = [],
  orgHosts = [],
  onToggleNotifications,
  onUpdateProfile,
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

  if (!profile) return null;
  const isAgent = profile.kind === "agent";
  const selfIds = [auth?.user?.id, auth?.user?.matrixId].filter(Boolean);
  const isSelf = !isAgent && (!auth?.enabled || selfIds.includes(profile.id));
  const user = isSelf ? { ...profile, ...(auth?.user ?? {}) } : profile;
  const title = user.displayName || user.name;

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
            <Avatar name={title || user.name} size={64} />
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
