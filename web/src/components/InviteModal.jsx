import { useMemo, useState } from "react";
import Avatar from "./Avatar";
import Icon from "./Icon";
import { useDialogFocus } from "../useDialogFocus";
import { runtimeLabel } from "../runtime";

export default function InviteModal({
  room,
  agents,
  humans = [],
  humanId,
  busy,
  error,
  onClose,
  onInvite,
  onRemove,
}) {
  const [selected, setSelected] = useState(() => new Set());
  const [selectedUsers, setSelectedUsers] = useState(() => new Set());
  const dialogRef = useDialogFocus(onClose);

  const candidates = useMemo(() => {
    const members = new Set(room?.memberIds ?? []);
    return agents.filter((a) => !members.has(a.id));
  }, [agents, room]);
  const currentAgents = useMemo(() => {
    const members = new Set(room?.memberIds ?? []);
    return agents.filter((a) => members.has(a.id));
  }, [agents, room]);
  const currentHumans = useMemo(() => {
    return (room?.members ?? []).filter((member) => member.kind === "human");
  }, [room]);
  const humanCandidates = useMemo(() => {
    const members = new Set(room?.memberIds ?? []);
    return humans.filter((user) => user.id && !members.has(user.id));
  }, [humans, room]);

  function toggleUser(id) {
    setSelectedUsers((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggle(id) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="邀请成员"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="modal-head">
          <h2>「{room?.name}」成员与邀请</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <Icon name="close" />
          </button>
        </header>

        <div className="modal-body">
          {error && <p className="form-error">{error}</p>}
          <p className="form-note">
            可邀请 agent 和人类。Agent 加入后会看到历史并被唤醒；人类需要已有 Matrix 身份。
          </p>

          {room?.kind !== "dm" && currentHumans.length > 0 && (
            <div className="member-manage">
              <p className="form-note">当前人类成员</p>
              {currentHumans.map((user) => (
                <div className="member-row" key={user.id}>
                  <span className="check-name">
                    {user.displayName || user.name}
                    {user.id === humanId ? <span className="me-tag">你</span> : null}
                  </span>
                  <span className="check-sub">@{user.name}</span>
                  {user.id !== humanId ? (
                    <button
                      type="button"
                      className="ghost small"
                      disabled={busy}
                      onClick={() => onRemove?.(user.id)}
                    >
                      移除
                    </button>
                  ) : null}
                </div>
              ))}
            </div>
          )}

          {room?.kind !== "dm" && currentAgents.length > 0 && (
            <div className="member-manage">
              <p className="form-note">当前 agent 成员</p>
              {currentAgents.map((agent) => (
                <div className="member-row" key={agent.id}>
                  <Avatar name={agent.name} size={28} />
                  <span className="check-name">{agent.displayName}</span>
                  <span className="check-sub">@{agent.name}</span>
                  <button
                    type="button"
                    className="ghost small"
                    disabled={busy}
                    onClick={() => onRemove?.(agent.id)}
                  >
                    移除
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="checks invite-list">
            {candidates.map((agent) => (
              <label className="check" key={agent.id}>
                <input type="checkbox" checked={selected.has(agent.id)} onChange={() => toggle(agent.id)} />
                <Avatar name={agent.name} size={30} />
                <span className="check-name">{agent.displayName}</span>
                <span className="check-sub">
                  @{agent.name} · {runtimeLabel(agent.runtime)}
                </span>
              </label>
            ))}
            {!candidates.length && <p className="muted">所有 agent 都已经在这个房间里了。</p>}
          </div>

          {humanCandidates.length > 0 ? (
            <div className="checks invite-list">
              <p className="form-note">邀请人类</p>
              {humanCandidates.map((user) => (
                <label className="check" key={user.id}>
                  <input
                    type="checkbox"
                    checked={selectedUsers.has(user.id)}
                    onChange={() => toggleUser(user.id)}
                  />
                  <Avatar
                    name={user.displayName || user.username || user.name}
                    src={user.avatarUrl ?? null}
                    alt={user.displayName || user.username || user.name}
                    size={30}
                  />
                  <span className="check-name">{user.displayName || user.username || user.name}</span>
                  <span className="check-sub">
                    @{user.username || user.name} · {user.role}
                  </span>
                </label>
              ))}
            </div>
          ) : null}

          <button
            type="button"
            className="primary wide"
            disabled={(!selected.size && !selectedUsers.size) || busy}
            onClick={() => onInvite([...selected], [...selectedUsers])}
          >
            {busy ? "邀请中…" : `邀请 ${selected.size + selectedUsers.size || ""}`}
          </button>
        </div>
      </div>
    </div>
  );
}
