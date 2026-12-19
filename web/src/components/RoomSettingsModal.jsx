import { useId, useState } from "react";
import { api } from "../api";
import Icon from "./Icon";
import { useDialogFocus } from "../useDialogFocus";

const BUDGET_FIELD = "dailyBudgetUsd";

function leaderOptionsFor(room) {
  const options = (room?.members ?? []).map((member) => ({
    id: member.id,
    label: `${member.kind === "agent" ? "Agent" : "人"}：${member.displayName || member.name}`,
  }));
  // The current leader can be an owner who is not rendered in this viewer's
  // member list; keep it selectable so the form reflects the server state.
  if (room?.leaderId && !options.some((option) => option.id === room.leaderId)) {
    options.unshift({
      id: room.leaderId,
      label: `当前：${room.leaderName || room.leaderId}`,
    });
  }
  return options;
}

export default function RoomSettingsModal({ room, onClose, onSaved }) {
  const [visibility, setVisibility] = useState(room?.visibility ?? "private");
  const [invitePolicy, setInvitePolicy] = useState(room?.invitePolicy ?? "members");
  const [speakingMode, setSpeakingMode] = useState(room?.speakingMode ?? "lead");
  const [dailyBudgetUsd, setDailyBudgetUsd] = useState(() => String(Number(room?.dailyBudgetUsd ?? 0)));
  const [leaderId, setLeaderId] = useState(room?.leaderId ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [errorField, setErrorField] = useState("");
  const [saved, setSaved] = useState("");
  const dialogRef = useDialogFocus(onClose);
  const leaderOptions = leaderOptionsFor(room);
  const idPrefix = useId();
  const errorId = `${idPrefix}-error`;
  const budgetInvalid = errorField === BUDGET_FIELD;

  function change(setter, value) {
    setter(value);
    setError("");
    setErrorField("");
    setSaved("");
  }

  async function submit(e) {
    e.preventDefault();
    if (saving || !room?.id) return;
    setError("");
    setErrorField("");
    setSaved("");

    const budget = Number(dailyBudgetUsd === "" ? 0 : dailyBudgetUsd);
    if (!Number.isFinite(budget) || budget < 0) {
      setError("每日预算必须是不小于 0 的数字");
      setErrorField(BUDGET_FIELD);
      return;
    }

    const patch = {};
    if (visibility !== (room.visibility ?? "private")) patch.visibility = visibility;
    if (invitePolicy !== (room.invitePolicy ?? "members")) patch.invitePolicy = invitePolicy;
    if (speakingMode !== (room.speakingMode ?? "lead")) patch.speakingMode = speakingMode;
    if (budget !== Number(room.dailyBudgetUsd ?? 0)) patch.dailyBudgetUsd = budget;
    if (leaderId !== (room.leaderId ?? "")) patch.leaderId = leaderId || null;

    if (!Object.keys(patch).length) {
      setSaved("没有需要保存的修改");
      return;
    }

    setSaving(true);
    try {
      await api.updateRoom(room.id, patch);
      await onSaved?.();
      setSaved("房间设置已保存");
    } catch (err) {
      if (err.status === 403) setError(`没有权限（403）：${err.message}`);
      else if (err.status === 400) setError(`请求无效（400）：${err.message}`);
      else setError(err.message || "保存失败");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="modal-backdrop room-settings-backdrop"
      onMouseDown={(e) => {
        // Keep the click from focusing the page behind the dialog so the
        // dialog's unmount cleanup can return focus to the trigger.
        e.preventDefault();
        onClose();
      }}
    >
      <div
        className="modal room-settings-modal"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="房间设置"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="modal-head">
          <h2>房间设置</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <Icon name="close" />
          </button>
        </header>

        <div className="modal-body">
          {error && (
            <p className="form-error" id={errorId} role="alert">
              {error}
            </p>
          )}

          <form className="form" onSubmit={submit} noValidate aria-busy={saving || undefined}>
            <fieldset className="settings-fieldset" disabled={saving}>
              <div className="field-row">
                <label className="field">
                  <span>可见性</span>
                  <select
                    name="visibility"
                    value={visibility}
                    onChange={(e) => change(setVisibility, e.target.value)}
                  >
                    <option value="private">私有（private）</option>
                    <option value="public">公开（public）</option>
                  </select>
                </label>
                <label className="field">
                  <span>邀请策略</span>
                  <select
                    name="invitePolicy"
                    value={invitePolicy}
                    onChange={(e) => change(setInvitePolicy, e.target.value)}
                  >
                    <option value="members">房间成员可邀请</option>
                    <option value="owner">仅 owner/管理员</option>
                  </select>
                </label>
                <label className="field">
                  <span>发言方式</span>
                  <select
                    name="speakingMode"
                    value={speakingMode}
                    onChange={(e) => change(setSpeakingMode, e.target.value)}
                  >
                    <option value="all">全员判断（慢，每条人类消息所有 agent 都跑）</option>
                    <option value="lead">仅 leader 先判断（默认；leader 可 @ 其他人）</option>
                    <option value="mentions">仅 @ / 回复（最安静，无 @ 时不响应）</option>
                  </select>
                </label>
              </div>

              <div className="field-row">
                <label className="field">
                  <span>每日预算 USD（0 = 不限）</span>
                  <input
                    type="number"
                    name="dailyBudgetUsd"
                    min="0"
                    step="0.5"
                    inputMode="decimal"
                    value={dailyBudgetUsd}
                    onChange={(e) => change(setDailyBudgetUsd, e.target.value)}
                    aria-invalid={budgetInvalid || undefined}
                    aria-describedby={budgetInvalid && error ? errorId : undefined}
                  />
                </label>
                <label className="field">
                  <span>Leader</span>
                  <select
                    name="leaderId"
                    value={leaderId}
                    onChange={(e) => change(setLeaderId, e.target.value)}
                  >
                    <option value="">不设 leader</option>
                    {leaderOptions.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                    {!leaderOptions.length && <option disabled>房间还没有可选成员</option>}
                  </select>
                </label>
              </div>

              <p className="form-note">
                发言方式：全员判断最慢；仅 leader 先判断时只有 leader 先响应，leader 可以 @
                其他人把他们拉进来；仅 @ / 回复最安静。未设置 leader 时使用房间里第一个 agent。
                可见性、邀请策略、每日预算、leader 和发言方式仅房间 owner 或管理员可改。agent leader
                无法登录控制面，审批由其人类 room owner 代理，admin override 仍生效。
              </p>
            </fieldset>

            <p
              className={saved ? "settings-saved" : "sr-only"}
              role="status"
              aria-live="polite"
              aria-atomic="true"
            >
              {saving ? "正在保存房间设置…" : saved}
            </p>

            <button type="submit" className="primary wide" disabled={saving}>
              {saving ? "保存中…" : "保存设置"}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
