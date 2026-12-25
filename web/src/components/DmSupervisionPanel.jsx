import { useEffect, useState } from "react";
import { api } from "../api";

const MODE_LABEL = {
  whitelist: "白名单（首次私聊需许可，批准后加入白名单）",
  open: "完全开放（无人值守，免许可、保留记录）",
  disabled: "关闭（拒绝所有新私聊）",
};
const NOTIFY_LABEL = {
  off: "不逐条通知（直接查看监督视图）",
  new: "新会话时通知",
  all: "每条消息简要通知",
};
const STATE_LABEL = { active: "进行中", paused: "已暂停", terminated: "已终止" };

function splitList(value) {
  return [
    ...new Set(
      String(value ?? "")
        .split(/[\n,，]/)
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}

function when(value) {
  if (!value) return "";
  const ts = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ts)) return String(value);
  return new Date(ts).toLocaleString("zh-CN", { hour12: false });
}

export default function DmSupervisionPanel({ agent }) {
  const initialPolicy = agent?.dmPolicy ?? { mode: "whitelist", allowlist: [], notify: "off" };
  const [mode, setMode] = useState(initialPolicy.mode ?? "whitelist");
  const [notify, setNotify] = useState(initialPolicy.notify ?? "off");
  const [allowlist, setAllowlist] = useState((initialPolicy.allowlist ?? []).join("\n"));
  const [blockedPeers, setBlockedPeers] = useState((agent?.blockedPeers ?? []).join("\n"));
  const [requests, setRequests] = useState([]);
  const [rooms, setRooms] = useState([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [viewing, setViewing] = useState(null);
  const [viewMessages, setViewMessages] = useState([]);
  const [viewBusy, setViewBusy] = useState(false);
  const [viewError, setViewError] = useState("");

  useEffect(() => {
    const policy = agent?.dmPolicy ?? { mode: "whitelist", allowlist: [], notify: "off" };
    setMode(policy.mode ?? "whitelist");
    setNotify(policy.notify ?? "off");
    setAllowlist((policy.allowlist ?? []).join("\n"));
    setBlockedPeers((agent?.blockedPeers ?? []).join("\n"));
    // bootstrap polls every 2.5s and gives fresh agent/dmPolicy objects; only reset on agent switch
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent?.id]);

  async function reload() {
    if (!agent?.id) return;
    try {
      const [reqRes, dmsRes] = await Promise.all([api.agentDmRequests(agent.id), api.agentDms(agent.id)]);
      setRequests(reqRes?.requests ?? []);
      setRooms(dmsRes?.rooms ?? []);
    } catch (err) {
      setError(err.message || String(err));
    }
  }

  useEffect(() => {
    void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent?.id]);

  async function run(fn, okText) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await fn();
      if (okText) setMessage(okText);
      await reload();
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  }

  const savePolicy = () =>
    run(
      () =>
        api.updateAgent(agent.id, {
          dmPolicy: { mode, notify, allowlist: splitList(allowlist) },
          blockedPeers: splitList(blockedPeers),
        }),
      "私聊策略已保存",
    );

  async function viewRoom(room) {
    setViewing(room);
    setViewMessages([]);
    setViewError("");
    setViewBusy(true);
    try {
      const res = await api.agentDmMessages(agent.id, room.id, { limit: 100 });
      setViewMessages(res?.messages ?? []);
    } catch (err) {
      setViewError(err.message || String(err));
    } finally {
      setViewBusy(false);
    }
  }

  if (!agent?.id) return null;

  return (
    <section className="dm-supervision-panel" aria-label="私聊与监督">
      <h3>私聊与监督</h3>
      <p className="form-note">
        每个 owner 只管理自己的 agent：可查看其私聊记录（只读）、暂停/恢复、中断、终止或拉黑对方。
        默认白名单：首次被私聊（人或 agent）都需要你许可，批准后自动加入白名单。
      </p>
      <div className="field-row">
        <label className="field">
          <span>私聊策略</span>
          <select value={mode} onChange={(e) => setMode(e.target.value)}>
            {Object.entries(MODE_LABEL).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>通知方式</span>
          <select value={notify} onChange={(e) => setNotify(e.target.value)}>
            {Object.entries(NOTIFY_LABEL).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>白名单（每行或逗号分隔的 agent / 用户 id）</span>
          <textarea rows={3} value={allowlist} onChange={(e) => setAllowlist(e.target.value)} />
        </label>
        <label className="field">
          <span>拉黑名单（每行或逗号分隔）</span>
          <textarea rows={3} value={blockedPeers} onChange={(e) => setBlockedPeers(e.target.value)} />
        </label>
      </div>
      <div className="row-actions">
        <button type="button" className="primary" disabled={busy} onClick={savePolicy}>
          保存私聊策略
        </button>
        <button type="button" disabled={busy} onClick={() => void reload()}>
          刷新
        </button>
        {message ? <span className="settings-saved">{message}</span> : null}
        {error ? <span className="field-error">{error}</span> : null}
      </div>

      <div className="dm-supervision-block">
        <h4>待处理私聊申请</h4>
        {!requests.length ? (
          <span className="muted">没有私聊申请</span>
        ) : (
          <ul className="dm-request-list">
            {requests.map((request) => (
              <li key={request.id} className="dm-request-row">
                <div>
                  <strong>{request.fromDisplayName || request.fromId}</strong>{" "}
                  <span className="muted">({request.fromKind === "agent" ? "agent" : "人类"})</span>
                  <div>{request.reason || "（未填写原因）"}</div>
                  <div className="muted">
                    {when(request.createdAt)} · {request.status}
                  </div>
                </div>
                {request.status === "pending" ? (
                  <div className="row-actions">
                    <button
                      type="button"
                      className="primary small"
                      disabled={busy}
                      onClick={() =>
                        run(() => api.decideDmRequest(agent.id, request.id, "approve"), "已批准并加入白名单")
                      }
                    >
                      批准
                    </button>
                    <button
                      type="button"
                      className="approve-tool deny"
                      disabled={busy}
                      onClick={() => run(() => api.decideDmRequest(agent.id, request.id, "deny"))}
                    >
                      拒绝
                    </button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="dm-supervision-block">
        <h4>私聊会话（只读监督）</h4>
        {!rooms.length ? (
          <span className="muted">该 agent 还没有私聊会话</span>
        ) : (
          <ul className="dm-request-list">
            {rooms.map((room) => {
              const state = room.dmStates?.[agent.id]?.state ?? room.agentState ?? "active";
              return (
                <li key={room.id} className="dm-request-row">
                  <div>
                    <strong>{room.peerName || room.name}</strong>{" "}
                    <span className="muted">
                      · {STATE_LABEL[state] ?? state} · {when(room.createdAt)}
                      {room.closedAt ? ` · 已终止 ${when(room.closedAt)}` : ""}
                    </span>
                  </div>
                  <div className="row-actions">
                    <button type="button" disabled={busy} onClick={() => void viewRoom(room)}>
                      查看记录
                    </button>
                    {!room.closedAt ? (
                      <>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            run(
                              () =>
                                api.superviseDm(agent.id, room.id, "pause", {
                                  paused: state !== "paused",
                                }),
                              state === "paused" ? "已恢复" : "已暂停",
                            )
                          }
                        >
                          {state === "paused" ? "恢复" : "暂停"}
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => run(() => api.superviseDm(agent.id, room.id, "interrupt"), "已中断")}
                        >
                          中断
                        </button>
                        <button
                          type="button"
                          className="approve-tool deny"
                          disabled={busy}
                          onClick={() => {
                            if (!window.confirm(`终止与 ${room.peerName || room.name} 的私聊？终止后只读。`))
                              return;
                            void run(
                              () =>
                                api.superviseDm(agent.id, room.id, "terminate", {
                                  reason: "owner terminated",
                                }),
                              "已终止",
                            );
                          }}
                        >
                          终止
                        </button>
                      </>
                    ) : null}
                    {room.peerIds?.map((peerId) => (
                      <button
                        key={peerId}
                        type="button"
                        disabled={busy}
                        onClick={() => run(() => api.setBlockedPeer(agent.id, peerId, true), "已拉黑对方")}
                      >
                        拉黑 {peerId}
                      </button>
                    ))}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {viewing ? (
        <div className="modal-backdrop" onMouseDown={() => setViewing(null)}>
          <div
            className="modal dm-supervision-view"
            role="dialog"
            aria-modal="true"
            aria-label="私聊记录只读监督"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <header className="modal-head">
              <strong>监督只读 · {viewing.peerName || viewing.name}</strong>
              <button type="button" onClick={() => setViewing(null)}>
                关闭
              </button>
            </header>
            <div className="dm-supervision-messages">
              {viewBusy ? <p>加载中…</p> : null}
              {viewError ? <p className="field-error">{viewError}</p> : null}
              {!viewBusy && !viewError && !viewMessages.length ? <p className="muted">暂无消息</p> : null}
              {viewMessages.map((entry) => (
                <div key={entry.id} className="dm-supervision-message">
                  <div className="muted">
                    {entry.displayName || entry.senderName || entry.sender} · {when(entry.createdAt)}
                  </div>
                  <div className="dm-supervision-message-text">{entry.text}</div>
                </div>
              ))}
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
