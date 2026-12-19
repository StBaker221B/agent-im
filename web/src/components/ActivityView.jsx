import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import Icon from "./Icon";
import EmptyState from "./EmptyState";
import LoadingState from "./LoadingState";

const KINDS = [
  { value: "", label: "全部事件" },
  { value: "outbound", label: "消息" },
  { value: "tool_use", label: "工具调用" },
  { value: "tool_result", label: "工具结果" },
  { value: "usage", label: "成本" },
  { value: "triage_skip", label: "triage 跳过" },
  { value: "budget_skip", label: "预算跳过" },
  { value: "paused_skip", label: "暂停跳过" },
  { value: "turn_error", label: "错误" },
];

const USD = new Intl.NumberFormat("zh-CN", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 4,
});

function timeOf(ts) {
  if (!ts) return "—";
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return ts;
  return date.toLocaleString("zh-CN", { hour12: false });
}

function kindLabel(kind) {
  return KINDS.find((item) => item.value === kind)?.label ?? kind;
}

export default function ActivityView({ data, onBack }) {
  const [events, setEvents] = useState([]);
  const [kind, setKind] = useState("");
  const [agentId, setAgentId] = useState("");
  const [turnId, setTurnId] = useState("");
  const [taskId, setTaskId] = useState("");
  const [roomId, setRoomId] = useState("");
  const [asc, setAsc] = useState(false);
  const [error, setError] = useState("");
  const [updatedAt, setUpdatedAt] = useState(null);
  const [reloadKey, setReloadKey] = useState(0);

  const agents = useMemo(() => data?.agents ?? [], [data?.agents]);
  const names = useMemo(() => new Map(agents.map((agent) => [agent.id, agent.displayName])), [agents]);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const res = await api.audit({
          limit: 250,
          kind,
          agentId,
          turnId,
          taskId,
          roomId,
          order: asc ? "asc" : "",
        });
        if (!alive) return;
        setEvents(res.events ?? []);
        setError("");
        setUpdatedAt(Date.now());
      } catch (err) {
        if (alive) setError(err.message);
      }
    };
    load();
    const timer = setInterval(load, 3000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [kind, agentId, turnId, taskId, roomId, asc, reloadKey]);

  return (
    <section className="activity-view">
      <header className="view-head">
        <button type="button" className="icon-btn only-mobile" onClick={onBack} aria-label="返回会话列表">
          <Icon name="back" />
        </button>
        <div className="view-title">
          <h2>活动 / 审计</h2>
          <p>最近 250 条服务事件；管理员只读视图</p>
        </div>
      </header>

      <div className="activity-filters">
        <label className="field compact">
          <span>类型</span>
          <select value={kind} onChange={(e) => setKind(e.target.value)}>
            {KINDS.map((item) => (
              <option key={item.value || "all"} value={item.value}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
        <label className="field compact">
          <span>轮次 ID</span>
          <input value={turnId} onChange={(e) => setTurnId(e.target.value)} placeholder="轮次 ID…" />
        </label>
        <label className="field compact">
          <span>任务 ID</span>
          <input value={taskId} onChange={(e) => setTaskId(e.target.value)} placeholder="任务 ID…" />
        </label>
        <label className="field compact">
          <span>房间 ID</span>
          <input value={roomId} onChange={(e) => setRoomId(e.target.value)} placeholder="房间 ID…" />
        </label>
        <label className="field compact">
          <span>Agent</span>
          <select value={agentId} onChange={(e) => setAgentId(e.target.value)}>
            <option value="">全部 agent</option>
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.displayName}
              </option>
            ))}
          </select>
        </label>
        <label className="check-inline">
          <input type="checkbox" checked={asc} onChange={(e) => setAsc(e.target.checked)} />
          <span>正序回放</span>
        </label>
        <span className="activity-updated">
          {updatedAt
            ? `刷新于 ${new Date(updatedAt).toLocaleTimeString("zh-CN", { hour12: false })}`
            : "加载中…"}
        </span>
        <a className="ghost activity-export" href="/api/audit/export" download>
          导出 JSONL
        </a>
      </div>

      {error ? (
        <div className="inline-error" role="alert">
          <span className="inline-error-title">载入失败</span>
          <span className="form-error">{error}</span>
          <button type="button" className="ghost small" onClick={() => setReloadKey((value) => value + 1)}>
            重试
          </button>
        </div>
      ) : null}
      {!updatedAt && !error ? <LoadingState label="正在加载审计事件…" rows={3} cards /> : null}

      <div className="activity-list">
        <div className="activity-row activity-head-row" aria-hidden="true">
          <span>时间</span>
          <span>类型</span>
          <span>Agent</span>
          <span>详情</span>
          <span className="activity-cost">成本</span>
        </div>
        {events.map((event, index) => (
          <div className="activity-row" key={`${event.ts}:${event.kind}:${index}`}>
            <time className="activity-time">{timeOf(event.ts)}</time>
            <span className={`activity-kind kind-${event.kind}`}>{kindLabel(event.kind)}</span>
            <span className="activity-agent">{names.get(event.agentId) ?? event.agentId ?? "—"}</span>
            <span className="activity-detail">{event.detail || event.name || event.type || "—"}</span>
            <span className="activity-cost">{event.costUsd != null ? USD.format(event.costUsd) : ""}</span>
          </div>
        ))}
        {!events.length && !error && updatedAt ? (
          <EmptyState
            icon="activity"
            title="暂时没有事件"
            description="调整筛选条件或清除筛选后查看全部审计事件。"
            actionLabel="清空筛选"
            onAction={() => {
              setKind("");
              setAgentId("");
              setTurnId("");
              setTaskId("");
              setRoomId("");
              setAsc(false);
            }}
          />
        ) : null}
      </div>
    </section>
  );
}
