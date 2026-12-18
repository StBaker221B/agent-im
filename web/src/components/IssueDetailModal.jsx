import { useEffect, useState } from "react";
import Icon from "./Icon";
import { api } from "../api";
import { useDialogFocus } from "../useDialogFocus";

const SEVERITY = { critical: "严重", high: "高", medium: "中", low: "低" };
const STATUS = { open: "待处理", triaged: "已分诊", fixed: "已处理", dismissed: "已忽略" };

function timeOf(ts) {
  if (!ts) return "—";
  const date = new Date(ts);
  return Number.isNaN(date.getTime()) ? String(ts) : date.toLocaleString("zh-CN", { hour12: false });
}

function explanationFor(issue) {
  const source = String(issue?.source ?? "");
  if (source === "audit:send_error") {
    return "含义：向 Matrix 房间发送消息失败（send_error）。常见原因：Agent/房间对应 Matrix 服务不可用、跨主机联邦不可达、token/客户端异常或发送超时；下方列出最近关联审计事件，可结合服务日志排查。";
  }
  if (source === "audit:turn_error") {
    return "含义：Agent 的一次 turn 执行失败。常见原因：CLI/runtime 启动失败、参数/工作目录错误、模型调用失败或超时；可结合关联审计事件与 Agent 运行日志排查。";
  }
  if (source === "audit:turn_timeout") {
    return "含义：Agent turn 超时。可查看对应 Agent/房间日志，确认是模型响应慢、工具卡住还是任务过大。";
  }
  if (source === "audit:session_error") {
    return "含义：Agent 会话/进程异常。请检查对应 runtime 进程与日志。";
  }
  if (source.startsWith("audit:")) {
    return `含义：来自审计事件的系统问题（${source.slice(6)}）。下方列出该类型最近关联审计事件，便于定位触发原因。`;
  }
  if (source === "client") {
    return "含义：来自用户反馈或前端错误上报（/api/feedback）。详情包含上报页面、上下文、用户与错误栈（如有）。";
  }
  if (source === "log_patrol") {
    return "含义：日志巡检自动发现的问题，可结合 server.log / agent 日志排查。";
  }
  return "含义：系统或巡检上报的问题；详情与关联信息如下。";
}

function fieldsOf(details) {
  if (!details || typeof details !== "object" || Array.isArray(details)) return [];
  return Object.entries(details).filter(([, value]) => value !== undefined && value !== null && value !== "");
}

export default function IssueDetailModal({ issue, onClose, onStatusChange }) {
  const dialogRef = useDialogFocus(onClose);
  const [current, setCurrent] = useState(issue);
  const [events, setEvents] = useState([]);
  const [eventsLoading, setEventsLoading] = useState(false);
  const [eventsError, setEventsError] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  useEffect(() => setCurrent(issue), [issue]);

  useEffect(() => {
    const source = String(current?.source ?? "");
    if (!source.startsWith("audit:")) {
      setEvents([]);
      setEventsError("");
      return;
    }
    let alive = true;
    setEventsLoading(true);
    setEventsError("");
    api
      .audit({ kind: source.slice("audit:".length), limit: 12 })
      .then((res) => {
        if (alive) setEvents(res.events ?? []);
      })
      .catch((err) => {
        if (alive) setEventsError(err.message);
      })
      .finally(() => {
        if (alive) setEventsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [current?.id, current?.source]);

  async function changeStatus(status) {
    if (busy || !current) return;
    setBusy(true);
    setMessage("");
    setError("");
    try {
      const res = await api.updateIssue(current.id, { status });
      setCurrent(res.issue ?? { ...current, status });
      setMessage(`已更新为：${STATUS[status] ?? status}`);
      await onStatusChange?.(res.issue ?? { ...current, status });
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  if (!current) return null;
  const fields = fieldsOf(current.details);

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal issue-detail-modal"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="系统问题详情"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="modal-head">
          <h2>系统问题详情</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <Icon name="close" />
          </button>
        </header>
        <div className="modal-body">
          <div className="issue-detail-head">
            <span className={`alert-severity ${current.severity}`}>
              {SEVERITY[current.severity] ?? current.severity} · {current.severity}
            </span>
            <span className="chip-role">{STATUS[current.status] ?? current.status}</span>
            <span className="chip-role">出现 {current.count} 次</span>
          </div>
          <p className="issue-detail-message">{current.message}</p>
          <p className="settings-note issue-explain">{explanationFor(current)}</p>

          <dl className="settings-facts issue-detail-facts">
            <div>
              <dt>来源</dt>
              <dd>{current.source}</dd>
            </div>
            <div>
              <dt>首次出现</dt>
              <dd>{timeOf(current.createdAt)}</dd>
            </div>
            <div>
              <dt>最近出现</dt>
              <dd>{timeOf(current.lastSeen)}</dd>
            </div>
            <div>
              <dt>状态</dt>
              <dd>{STATUS[current.status] ?? current.status}</dd>
            </div>
            <div>
              <dt>处理人</dt>
              <dd>{current.assignee || "未分配"}</dd>
            </div>
            <div>
              <dt>问题 ID</dt>
              <dd>{current.id}</dd>
            </div>
            {current.fingerprint ? (
              <div>
                <dt>指纹</dt>
                <dd>{current.fingerprint}</dd>
              </div>
            ) : null}
            {current.note ? (
              <div>
                <dt>备注</dt>
                <dd>{current.note}</dd>
              </div>
            ) : null}
          </dl>

          <h4 className="settings-subhead">附加信息（details）</h4>
          {fields.length ? (
            <dl className="settings-facts issue-detail-facts">
              {fields.map(([key, value]) => (
                <div key={key}>
                  <dt>{key}</dt>
                  <dd>{typeof value === "object" ? JSON.stringify(value) : String(value)}</dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="settings-note">该问题没有附加 details 字段。</p>
          )}

          {String(current.source).startsWith("audit:") ? (
            <>
              <h4 className="settings-subhead">最近关联审计事件（{String(current.source).slice(6)}）</h4>
              {eventsLoading ? <p className="settings-note">加载中…</p> : null}
              {eventsError ? <p className="form-error">{eventsError}</p> : null}
              {!eventsLoading && !eventsError && events.length === 0 ? (
                <p className="settings-note">
                  最近审计记录中未找到该类型事件（可能已被审计窗口滚动清理，仅保留聚合计数）。
                </p>
              ) : null}
              <div className="issue-events">
                {events.map((event, index) => (
                  <div className="issue-event" key={`${event.ts}:${index}`}>
                    <div className="issue-event-top">
                      <strong>{event.kind}</strong>
                      <time>{timeOf(event.ts)}</time>
                    </div>
                    <div className="issue-event-meta">
                      {[
                        event.agentId ? `Agent ${event.agentId}` : null,
                        event.roomId ? `房间 ${event.roomId}` : null,
                        event.reason ? `reason ${event.reason}` : null,
                      ]
                        .filter(Boolean)
                        .join(" · ") || "—"}
                    </div>
                    {event.detail ? <p className="issue-event-detail">{event.detail}</p> : null}
                  </div>
                ))}
              </div>
            </>
          ) : null}

          {message ? <p className="settings-saved">{message}</p> : null}
          {error ? <p className="form-error">{error}</p> : null}

          <div className="settings-actions">
            {current.status === "open" || current.status === "triaged" ? (
              <>
                <button
                  type="button"
                  className="primary small"
                  disabled={busy}
                  onClick={() => changeStatus("fixed")}
                >
                  标记已处理
                </button>
                <button
                  type="button"
                  className="ghost"
                  disabled={busy}
                  onClick={() => changeStatus("dismissed")}
                >
                  忽略
                </button>
              </>
            ) : (
              <button type="button" className="ghost" disabled={busy} onClick={() => changeStatus("open")}>
                重新打开
              </button>
            )}
            <button type="button" className="ghost" onClick={onClose}>
              关闭
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
