import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import Icon from "./Icon";
import { useDialogFocus } from "../useDialogFocus";

const TASK_STATUS = {
  pending: "待处理",
  active: "进行中",
  awaiting: "等待人类",
  blocked: "阻塞",
  failed: "失败",
  done: "完成",
  cancelled: "已取消",
};

function timeOf(ts) {
  if (!ts) return "—";
  const date = new Date(ts);
  return Number.isNaN(date.getTime()) ? String(ts) : date.toLocaleString("zh-CN", { hour12: false });
}

function memberKind(member) {
  if (member.kind === "human") return "人";
  if (member.kind === "agent") return "Agent";
  return "未知";
}

function memberDetail(member) {
  if (member.kind === "human") {
    return `${member.role || "member"} · ${member.status} · ${member.matrixId || member.id}`;
  }
  if (member.kind === "agent") {
    return `${member.templateId || "generic"} · ${member.status} · owner ${member.ownerId || "—"} · ${member.hostId || "local"}`;
  }
  return member.id;
}

function formFromSettings(settings) {
  return {
    visibility: settings?.visibility ?? "private",
    invitePolicy: settings?.invitePolicy ?? "members",
    speakingMode: settings?.speakingMode ?? "all",
    mode: settings?.mode ?? "brief",
    leaderId: settings?.leaderId ?? "",
    dailyBudgetUsd: String(Number(settings?.dailyBudgetUsd ?? 0)),
  };
}

const OVERSIGHT_REASONS = {
  dm_metadata_only: "私聊默认只暴露元数据；内容查看（break-glass）未实现，因此不提供 Oversight。",
  no_agent_participant: "该群聊没有未删除的 agent 成员，Oversight 不开放。",
};

function OversightPanel({ roomId, oversight }) {
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState([]);
  const [next, setNext] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [pageInfo, setPageInfo] = useState(null);
  const seenCursorsRef = useRef(new Set());

  useEffect(() => {
    setOpen(false);
    setMessages([]);
    setNext(null);
    setPageInfo(null);
    setError("");
    seenCursorsRef.current = new Set();
  }, [roomId]);

  if (!oversight) return null;

  if (!oversight.allowed) {
    return (
      <section className="admin-room-actions">
        <h3>Oversight（只读）</h3>
        <p className="form-note">
          {OVERSIGHT_REASONS[oversight.reason] ?? `Oversight 不可用：${oversight.reason || "unknown"}`}
        </p>
      </section>
    );
  }

  async function load(before = null) {
    if (loading) return;
    const cursor = before || null;
    // A cursor may reappear after A -> B -> A; remember every cursor the UI
    // has already fetched so a cycle cannot re-request it.
    if (cursor && seenCursorsRef.current.has(cursor)) return;
    setLoading(true);
    setError("");
    try {
      const res = await api.adminRoomMessages(roomId, { limit: 50, before: cursor });
      const page = res.messages ?? [];
      if (cursor) {
        setMessages((current) => {
          const seen = new Set(current.map((message) => message.id));
          return [...page.filter((message) => !seen.has(message.id)), ...current];
        });
        seenCursorsRef.current.add(cursor);
      } else {
        setMessages(page);
        // Reopening the latest page starts a fresh cursor history.
        seenCursorsRef.current = new Set();
      }
      setPageInfo(res.page ?? null);
      setNext(res.next ?? null);
      setOpen(true);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  const lastPage = pageInfo;
  // If the last page only contained filtered events (threads/reactions/edits),
  // there is nothing to prepend; do not offer a button that appears to no-op.
  const canLoadOlder = Boolean(next) && (!lastPage || Number(lastPage.visibleCount) > 0);

  return (
    <section className="admin-room-actions">
      <h3>Oversight（只读）</h3>
      <p className="form-note">
        审计式只读：打开会写审计（admin_room_messages_view）；不会加入房间、不会发送消息，也不产生通知或未读。仅对含
        agent 的群聊开放；仅显示主线程消息（thread 回复不在本视图）；不承诺解密 E2EE。
      </p>
      {error && <p className="form-error">{error}</p>}
      {!open ? (
        <button type="button" className="ghost" disabled={loading} onClick={() => load(null)}>
          {loading ? "读取中…" : "查看消息（审计）"}
        </button>
      ) : (
        <>
          <div className="admin-room-action-row">
            {canLoadOlder ? (
              <button type="button" className="ghost small" disabled={loading} onClick={() => load(next)}>
                {loading ? "加载中…" : "加载更早"}
              </button>
            ) : next ? (
              <span className="muted">
                {lastPage?.hasThreads
                  ? `本页没有主线程消息（${lastPage.threadCount} 条 thread 回复未显示），已停止继续加载。`
                  : "本页没有可显示的主线程消息，已停止继续加载。"}
              </span>
            ) : messages.length ? (
              <span className="muted">已到最早</span>
            ) : null}
            <button type="button" className="ghost small" onClick={() => setOpen(false)}>
              收起
            </button>
          </div>
          <div>
            {messages.map((message) => (
              <div className="task-timeline-item" key={message.id}>
                <time>{timeOf(message.createdAt)}</time>
                <p>
                  <strong>{message.displayName || message.senderName || message.sender}</strong>
                  {message.kind ? ` · ${message.kind}` : ""}
                </p>
                <p>{message.redacted ? "（消息已撤回）" : message.text}</p>
              </div>
            ))}
            {!messages.length && <p className="muted">没有可显示的消息。</p>}
            {lastPage?.hasThreads && messages.length > 0 && (
              <p className="muted">本页另有 {lastPage.threadCount} 条 thread 回复（本视图仅显示主线程）。</p>
            )}
          </div>
        </>
      )}
    </section>
  );
}

export default function AdminRoomDetailModal({ roomId, onClose, onOpenRoom, onChanged }) {
  const dialogRef = useDialogFocus(onClose);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const [form, setForm] = useState(() => formFromSettings(null));
  const [ownerUserId, setOwnerUserId] = useState("");
  const [addHumans, setAddHumans] = useState([]);
  const [addAgents, setAddAgents] = useState([]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError("");
    api
      .adminRoom(roomId)
      .then((res) => {
        if (!alive) return;
        setData(res);
        setForm(formFromSettings(res.settings));
      })
      .catch((err) => {
        if (alive) setError(err.message);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [roomId]);

  const room = data?.room ?? null;
  const settings = data?.settings ?? null;
  const viewer = data?.viewer ?? null;
  const members = data?.members ?? [];
  const tasks = data?.tasks ?? [];
  const activity = data?.activity?.events ?? [];
  const candidates = data?.candidates ?? { humans: [], agents: [] };

  function isSelf(member) {
    if (!viewer || member.kind !== "human") return false;
    return Boolean(
      (viewer.id && member.id === viewer.id) || (viewer.matrixId && member.matrixId === viewer.matrixId),
    );
  }

  async function refresh() {
    const res = await api.adminRoom(roomId);
    setData(res);
    setForm(formFromSettings(res.settings));
    onChanged?.();
  }

  async function run(action, fn, message) {
    if (busy) return false;
    setBusy(action);
    setActionError("");
    setNotice("");
    try {
      const result = await fn();
      await refresh();
      const notices = [];
      if (result?.partial) {
        const failures = (result.failed ?? [])
          .map((item) => item.matrixId || item.id)
          .filter(Boolean)
          .join("、");
        notices.push(
          `部分成功：已添加 ${(result.added?.length ?? 0) + (result.addedHumans?.length ?? 0)}，失败 ${result.failed.length}（${failures}）；失败详情见审计。`,
        );
      } else {
        notices.push(message);
      }
      if (result?.degraded) {
        notices.push(
          `gateway 同步失败：${result.syncError || "unknown"}；本地成员已提交，gateway 侧可能滞后。`,
        );
      }
      setNotice(notices.join(" "));
      return true;
    } catch (err) {
      setActionError(err.message);
      return false;
    } finally {
      setBusy("");
    }
  }

  function changeField(key, value) {
    setForm((prev) => ({ ...prev, [key]: value }));
    setActionError("");
    setNotice("");
  }

  function selectedValues(event) {
    return Array.from(event.target.selectedOptions, (option) => option.value);
  }

  async function saveSettings(event) {
    event.preventDefault();
    if (!settings) return;
    const budget = Number(form.dailyBudgetUsd === "" ? 0 : form.dailyBudgetUsd);
    if (!Number.isFinite(budget) || budget < 0) {
      setActionError("每日预算必须是不小于 0 的数字");
      return;
    }
    const patch = {};
    if (form.visibility !== settings.visibility) patch.visibility = form.visibility;
    if (form.invitePolicy !== (settings.invitePolicy ?? "members")) patch.invitePolicy = form.invitePolicy;
    if (form.speakingMode !== (settings.speakingMode ?? "all")) patch.speakingMode = form.speakingMode;
    if (form.mode !== (settings.mode ?? "brief")) patch.mode = form.mode;
    if ((form.leaderId || null) !== (settings.leaderId ?? null)) patch.leaderId = form.leaderId || null;
    if (budget !== Number(settings.dailyBudgetUsd ?? 0)) patch.dailyBudgetUsd = budget;
    if (!Object.keys(patch).length) {
      setNotice("没有需要保存的修改");
      return;
    }
    await run("settings", () => api.adminRoomUpdate(roomId, patch), "房间设置已保存");
  }

  async function transferOwner() {
    if (!ownerUserId) {
      setActionError("请选择新的 owner");
      return;
    }
    const target = members.find((member) => member.id === ownerUserId);
    const targetName = target?.displayName || target?.name || ownerUserId;
    const currentName = room?.ownerName || room?.ownerId || "—";
    if (
      !window.confirm(
        `将 owner 从「${currentName}」转给「${targetName}」？\n新 owner 将获得房间设置与成员管理权限。`,
      )
    ) {
      return;
    }
    const ok = await run("owner", () => api.adminRoomOwner(roomId, ownerUserId), "owner 已转移");
    if (ok) setOwnerUserId("");
  }

  async function addSelectedMembers() {
    if (!addHumans.length && !addAgents.length) {
      setActionError("请选择要添加的人类或 agent");
      return;
    }
    const ok = await run(
      "add",
      () => api.adminRoomAddMembers(roomId, { userIds: addHumans, agentIds: addAgents }),
      "成员已添加",
    );
    if (ok) {
      setAddHumans([]);
      setAddAgents([]);
    }
  }

  async function removeMember(member) {
    // Owner and self are not removable from this console.
    if (room?.kind === "dm" || member.isOwner || isSelf(member)) return;
    const memberId = member.kind === "human" ? member.matrixId : member.id;
    if (!memberId) return;
    const name = member.displayName || member.name || member.id;
    const impact =
      member.kind === "human"
        ? "该用户将失去房间访问；若是最后一位人类，房间会自动暂停。"
        : "该 agent 将失去房间访问与唤醒。";
    if (!window.confirm(`移除「${name}」？\n${impact}`)) return;
    await run(`remove:${member.id}`, () => api.adminRoomRemoveMember(roomId, memberId), `已移除 ${name}`);
  }

  async function joinRoom() {
    if (
      !window.confirm(
        "以管理员身份加入这个房间？\n你会出现在成员列表中，并开始收到房间消息；其他管理操作不会自动加入。",
      )
    ) {
      return;
    }
    await run("join", () => api.adminRoomJoin(roomId), "已加入房间");
  }

  const leaderOptions = members
    .filter((member) => member.kind === "human" || member.kind === "agent")
    .map((member) => ({
      id: member.id,
      label: `${member.kind === "agent" ? "Agent" : "人"}：${member.displayName || member.name || member.id}`,
    }));
  if (settings?.leaderId && !leaderOptions.some((option) => option.id === settings.leaderId)) {
    leaderOptions.unshift({ id: settings.leaderId, label: `当前：${settings.leaderId}` });
  }
  const ownerOptions = members.filter(
    (member) => member.kind === "human" && member.status === "active" && member.matrixId && !member.isOwner,
  );

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal admin-room-detail-modal"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="房间详情"
        tabIndex={-1}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="modal-head">
          <div>
            <h2>{room?.name ?? "房间详情"}</h2>
            <p className="muted">管理视角：查看房间不需要是成员，也不读取消息内容。</p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <Icon name="close" />
          </button>
        </header>

        <div className="modal-body">
          {error && <p className="form-error">{error}</p>}
          {loading && !data && <p className="muted">加载中…</p>}

          {data && (
            <>
              <section className="admin-room-summary">
                <h3>概览与设置</h3>
                <p className="task-meta">
                  {room.kind === "dm" ? "私聊" : "群聊"} · owner：{room.ownerName || room.ownerId || "—"} ·
                  成员 {settings.memberCount}（人类 {room.humanCount} / agent {room.agentCount}）
                </p>
                <p className="task-meta">
                  可见性：{settings.visibility} · 邀请：{settings.invitePolicy || "—"} · 发言：
                  {settings.speakingMode || "—"} · mode：{settings.mode || "—"} · leader：
                  {settings.leaderId || "—"}
                </p>
                <p className="task-meta">
                  组织：{settings.tenantId || "本机"} · 创建：{timeOf(settings.createdAt)} ·{" "}
                  {settings.paused ? `已暂停（${settings.pausedReason || "manual"}）` : "运行中"}
                </p>
              </section>

              <OversightPanel roomId={roomId} oversight={data.oversight} />

              <section className="admin-room-actions">
                <h3>管理操作</h3>
                {actionError && <p className="form-error">{actionError}</p>}
                {notice && <p className="settings-saved">{notice}</p>}

                <form className="admin-room-action" onSubmit={saveSettings}>
                  <p className="form-note">
                    设置变更只作用于房间元数据，不要求管理员是成员；不读取消息内容。
                  </p>
                  <div className="admin-room-action-row">
                    <label className="field">
                      <span>可见性</span>
                      <select
                        value={form.visibility}
                        onChange={(e) => changeField("visibility", e.target.value)}
                      >
                        <option value="private">私有（private）</option>
                        <option value="public">公开（public）</option>
                      </select>
                    </label>
                    <label className="field">
                      <span>邀请策略</span>
                      <select
                        value={form.invitePolicy}
                        onChange={(e) => changeField("invitePolicy", e.target.value)}
                      >
                        <option value="members">房间成员可邀请</option>
                        <option value="owner">仅 owner/管理员</option>
                      </select>
                    </label>
                    <label className="field">
                      <span>发言方式</span>
                      <select
                        value={form.speakingMode}
                        onChange={(e) => changeField("speakingMode", e.target.value)}
                      >
                        <option value="all">全员判断</option>
                        <option value="lead">仅 leader 先判断</option>
                        <option value="mentions">仅 @ / 回复</option>
                      </select>
                    </label>
                    <label className="field">
                      <span>模式</span>
                      <select value={form.mode} onChange={(e) => changeField("mode", e.target.value)}>
                        <option value="brief">brief</option>
                        <option value="discussion">discussion</option>
                      </select>
                    </label>
                    <label className="field">
                      <span>Leader</span>
                      <select value={form.leaderId} onChange={(e) => changeField("leaderId", e.target.value)}>
                        <option value="">不设 leader</option>
                        {leaderOptions.map((option) => (
                          <option key={option.id} value={option.id}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="field">
                      <span>每日预算 USD（0 = 不限）</span>
                      <input
                        type="number"
                        min="0"
                        step="0.5"
                        value={form.dailyBudgetUsd}
                        onChange={(e) => changeField("dailyBudgetUsd", e.target.value)}
                      />
                    </label>
                  </div>
                  <button type="submit" className="primary small" disabled={Boolean(busy)}>
                    {busy === "settings" ? "保存中…" : "保存设置"}
                  </button>
                </form>

                {room.kind !== "dm" && (
                  <div className="admin-room-action">
                    <p className="form-note">转移 owner：目标必须是本房间的活跃人类成员。</p>
                    <div className="admin-room-action-row">
                      <label className="field">
                        <span>新 owner</span>
                        <select
                          value={ownerUserId}
                          onChange={(e) => {
                            setOwnerUserId(e.target.value);
                            setActionError("");
                            setNotice("");
                          }}
                        >
                          <option value="">选择人类成员</option>
                          {ownerOptions.map((member) => (
                            <option key={member.id} value={member.id}>
                              {member.displayName || member.name || member.id}
                            </option>
                          ))}
                        </select>
                      </label>
                      <button
                        type="button"
                        className="ghost"
                        disabled={Boolean(busy) || !ownerUserId}
                        onClick={transferOwner}
                      >
                        {busy === "owner" ? "转移中…" : "转移 owner"}
                      </button>
                    </div>
                  </div>
                )}

                {room.kind !== "dm" && (
                  <div className="admin-room-action">
                    <p className="form-note">
                      添加成员：管理员不需要是成员；邀请 token 依次取管理员本人（若已在房间）、房间
                      owner、服务人类，都不可用时返回 409。
                    </p>
                    <div className="admin-room-action-row">
                      <label className="field">
                        <span>加人类</span>
                        <select
                          multiple
                          size={Math.min(4, Math.max(2, candidates.humans.length || 2))}
                          value={addHumans}
                          onChange={(e) => setAddHumans(selectedValues(e))}
                        >
                          {candidates.humans.map((user) => (
                            <option key={user.id} value={user.id}>
                              {user.displayName}（{user.role}）
                            </option>
                          ))}
                          {!candidates.humans.length && <option disabled>没有可加的人类</option>}
                        </select>
                      </label>
                      <label className="field">
                        <span>加 Agent</span>
                        <select
                          multiple
                          size={Math.min(4, Math.max(2, candidates.agents.length || 2))}
                          value={addAgents}
                          onChange={(e) => setAddAgents(selectedValues(e))}
                        >
                          {candidates.agents.map((agent) => (
                            <option key={agent.id} value={agent.id}>
                              {agent.displayName}（{agent.templateId || "generic"}）
                            </option>
                          ))}
                          {!candidates.agents.length && <option disabled>没有可加的 agent</option>}
                        </select>
                      </label>
                      <button
                        type="button"
                        className="ghost"
                        disabled={Boolean(busy) || (!addHumans.length && !addAgents.length)}
                        onClick={addSelectedMembers}
                      >
                        {busy === "add" ? "添加中…" : "添加选中成员"}
                      </button>
                    </div>
                  </div>
                )}

                {!room.isMember && room.kind !== "dm" && (
                  <div className="admin-room-action">
                    <p className="form-note">
                      显式加入会以当前管理员的人类身份出现在成员列表中，之后才会收到房间消息；其他管理操作不会自动加入。
                    </p>
                    <button
                      type="button"
                      className="primary small"
                      disabled={Boolean(busy)}
                      onClick={joinRoom}
                    >
                      {busy === "join" ? "加入中…" : "加入房间"}
                    </button>
                  </div>
                )}
              </section>

              <div className="task-detail-grid">
                <section>
                  <h3>成员 {members.length}</h3>
                  <ul className="admin-member-list">
                    {members.map((member) => (
                      <li key={`${member.kind}-${member.id}`}>
                        <p>
                          <strong>{member.displayName || member.name || member.id}</strong>
                          <span className="admin-member-kind">{memberKind(member)}</span>
                          {member.isOwner && <span className="task-attention">owner</span>}
                          {member.kind !== "unknown" && member.status !== "active" && (
                            <span className="task-attention">{member.status}</span>
                          )}
                          {room.kind !== "dm" &&
                            member.kind !== "unknown" &&
                            !member.isOwner &&
                            !isSelf(member) &&
                            (member.kind !== "human" || member.matrixId) && (
                              <button
                                type="button"
                                className="ghost small admin-member-remove"
                                disabled={Boolean(busy)}
                                onClick={() => removeMember(member)}
                              >
                                {busy === `remove:${member.id}` ? "移除中…" : "移除"}
                              </button>
                            )}
                        </p>
                        <span className="muted">{memberDetail(member)}</span>
                      </li>
                    ))}
                    {!members.length && <li className="muted">没有成员。</li>}
                  </ul>
                </section>

                <section>
                  <h3>房间任务 {tasks.length}</h3>
                  {tasks.map((task) => (
                    <div className="task-timeline-item" key={task.id}>
                      <time>{timeOf(task.updatedAt || task.createdAt)}</time>
                      <p>
                        <strong>{task.title}</strong> · {TASK_STATUS[task.status] ?? task.status}
                      </p>
                      <span className="muted">
                        owner：{task.ownerName || task.owner || "—"} · due：{timeOf(task.dueAt)}
                      </span>
                    </div>
                  ))}
                  {!tasks.length && <p className="muted">没有绑定到这个房间的任务。</p>}
                </section>

                <section>
                  <h3>最近活动</h3>
                  <p className="form-note">仅审计事件元数据；不含消息正文或工具输入。</p>
                  {activity.map((event, index) => (
                    <div className="task-timeline-item" key={`${event.ts}-${index}`}>
                      <time>{timeOf(event.ts)}</time>
                      <p>
                        <strong>{event.kind}</strong>
                        {event.type ? ` · ${event.type}` : ""}
                        {event.agentId ? ` · ${event.agentId}` : ""}
                      </p>
                    </div>
                  ))}
                  {!activity.length && <p className="muted">没有房间审计事件。</p>}
                </section>
              </div>
            </>
          )}
        </div>

        <div className="modal-actions">
          {room?.isMember && onOpenRoom && (
            <button type="button" className="ghost" onClick={() => onOpenRoom(room.id)}>
              打开房间
            </button>
          )}
          <button type="button" className="primary" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}
