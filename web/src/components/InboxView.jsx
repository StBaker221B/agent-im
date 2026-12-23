import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import Icon from "./Icon";
import IssueDetailModal from "./IssueDetailModal";
import EmptyState from "./EmptyState";
import LoadingState from "./LoadingState";
import {
  INBOX_TYPES,
  buildInboxItems,
  filterInboxItems,
  inboxTypeCounts,
  normalizeInboxFilter,
} from "../inbox-model.mjs";

const TYPE_ICON = {
  mention: "at",
  approval: "alert",
  request: "users",
  task_acceptance: "tasks",
  alert: "alert",
  system: "activity",
  need: "agent",
};

const TYPE_LABEL = {
  mention: "提及",
  approval: "审批",
  request: "请求",
  task_acceptance: "任务验收",
  alert: "告警",
  system: "系统问题",
  need: "需要我",
};

function timeOf(ts) {
  if (!ts) return "—";
  const date = new Date(ts);
  return Number.isNaN(date.getTime())
    ? String(ts)
    : date.toLocaleString("zh-CN", {
        hour12: false,
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
}

export default function InboxView({
  onOpenRoom,
  onOpenMessage,
  onOpenTask,
  onTasks,
  onApproveTool,
  onApproveRoom,
  onDenyTool,
  onDenyRoom,
  onUpdateTask,
  onBack,
  filter,
  onFilterChange,
}) {
  const [alerts, setAlerts] = useState(null);
  const [mentions, setMentions] = useState([]);
  const [grants, setGrants] = useState([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [approvalChoices, setApprovalChoices] = useState({});
  const [issueDetail, setIssueDetail] = useState(null);
  const [internalFilter, setInternalFilter] = useState("all");
  const activeFilter = normalizeInboxFilter(filter ?? internalFilter);

  async function refresh() {
    try {
      const [data, mentionsRes, grantRes] = await Promise.all([
        api.alerts(),
        api.mentions(100).catch(() => ({ mentions: [] })),
        api.approvalGrants().catch(() => ({ grants: [] })),
      ]);
      setAlerts(data);
      setMentions(mentionsRes.mentions ?? []);
      setGrants(grantRes.grants ?? []);
      setError("");
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const [data, mentionsRes, grantRes] = await Promise.all([
          api.alerts(),
          api.mentions(100).catch(() => ({ mentions: [] })),
          api.approvalGrants().catch(() => ({ grants: [] })),
        ]);
        if (!alive) return;
        setAlerts(data);
        setMentions(mentionsRes.mentions ?? []);
        setGrants(grantRes.grants ?? []);
        setError("");
      } catch (err) {
        if (alive) setError(err.message);
      } finally {
        if (alive) setLoading(false);
      }
    };
    tick();
    const timer = setInterval(tick, 5000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);

  const setFilter = (next) => {
    const normalized = normalizeInboxFilter(next);
    if (filter === undefined) setInternalFilter(normalized);
    onFilterChange?.(normalized);
  };

  const items = useMemo(
    () => buildInboxItems({ alerts: { ...(alerts ?? {}), grants }, mentions }),
    [alerts, grants, mentions],
  );
  const counts = useMemo(() => inboxTypeCounts(items), [items]);
  const visible = useMemo(() => filterInboxItems(items, activeFilter), [items, activeFilter]);

  const system = alerts?.system ?? null;
  const unreadMentions = mentions.filter((item) => item.unread).length;

  async function handleApproval(approval, payload) {
    try {
      await api.decideApproval(approval.id, payload);
      await refresh();
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleIssue(issue, status) {
    try {
      await api.updateIssue(issue.id, { status });
      await refresh();
    } catch (err) {
      setError(err.message);
    }
  }

  function renderActions(item) {
    const payload = item.payload ?? {};
    if (item.source === "mention") {
      const mention = payload.item ?? {};
      const message = mention.message ?? {};
      return (
        <div className="alert-actions">
          {mention.room?.name ? <span className="alert-room">{mention.room.name}</span> : null}
          {message.intent === "ask_human" && (message.options?.length ?? 0) > 0 ? (
            <span className="mention-options">
              {message.options.map((option) => (
                <span key={option} className="mention-option">
                  {option}
                </span>
              ))}
            </span>
          ) : null}
          <button
            type="button"
            className="ghost small"
            onClick={() => onOpenMessage?.(mention.room?.id, message.id, message)}
          >
            跳到消息
          </button>
        </div>
      );
    }
    if (item.source === "approval") {
      const approval = payload.approval;
      const paused = Boolean(payload.paused);
      return (
        <>
          {!paused && approval.options?.length ? (
            <div className="alert-actions">
              {approval.options.map((option) => {
                const selected = (approvalChoices[approval.id] ?? []).includes(option);
                return (
                  <button
                    key={option}
                    type="button"
                    className={selected ? "primary small" : "ghost"}
                    onClick={() =>
                      setApprovalChoices((prev) => {
                        const current = prev[approval.id] ?? [];
                        return {
                          ...prev,
                          [approval.id]: selected
                            ? current.filter((entry) => entry !== option)
                            : [...current, option],
                        };
                      })
                    }
                  >
                    {option}
                  </button>
                );
              })}
            </div>
          ) : null}
          <div className="alert-actions">
            {approval.roomId ? <span className="alert-room">{approval.roomId}</span> : null}
            <button
              type="button"
              className="primary small"
              disabled={approval.decidable === false}
              onClick={() =>
                handleApproval(approval, {
                  action: "allow",
                  ...(paused ? {} : { choice: approvalChoices[approval.id] ?? null }),
                })
              }
            >
              允许
            </button>
            {!paused ? (
              <>
                <button
                  type="button"
                  className="ghost"
                  disabled={approval.decidable === false}
                  onClick={() =>
                    handleApproval(approval, {
                      action: "allow",
                      alwaysAllow: true,
                      choice: approvalChoices[approval.id] ?? null,
                    })
                  }
                >
                  本次房间内总是允许
                </button>
                <button
                  type="button"
                  className="ghost"
                  onClick={() => handleApproval(approval, { action: "pause" })}
                >
                  暂停
                </button>
              </>
            ) : null}
            <button
              type="button"
              className="ghost"
              onClick={() => handleApproval(approval, { action: "deny" })}
            >
              拒绝
            </button>
          </div>
        </>
      );
    }
    if (item.source === "grant") {
      const grant = payload.grant ?? {};
      return (
        <div className="alert-actions">
          <span className="alert-room">{grant.roomId ?? "—"}</span>
          <button
            type="button"
            className="ghost"
            onClick={async () => {
              try {
                await api.revokeApprovalGrant({
                  agentId: grant.agentId,
                  roomId: grant.roomId,
                  tool: grant.tool,
                });
                await refresh();
              } catch (err) {
                setError(err.message);
              }
            }}
          >
            撤销
          </button>
        </div>
      );
    }
    if (item.source === "request") {
      const entry = payload.item ?? {};
      const message = entry.message ?? {};
      const roomId = entry.room?.id;
      return (
        <div className="alert-actions">
          {entry.room?.name ? <span className="alert-room">{entry.room.name}</span> : null}
          {message.intent === "tool_request" && onApproveTool && !message.decision ? (
            <button
              type="button"
              className="primary small"
              onClick={async () => {
                try {
                  await onApproveTool(message.sender, message.tool ?? "工具", roomId, message.id);
                  await refresh();
                } catch (err) {
                  setError(err.message);
                }
              }}
            >
              批准工具
            </button>
          ) : null}
          {message.intent === "room_request" && onApproveRoom ? (
            <button
              type="button"
              className="primary small"
              onClick={async () => {
                try {
                  await onApproveRoom(message);
                  await refresh();
                } catch (err) {
                  setError(err.message);
                }
              }}
            >
              创建房间
            </button>
          ) : null}
          {message.intent === "room_request" && onDenyRoom ? (
            <button
              type="button"
              className="ghost"
              onClick={async () => {
                try {
                  await onDenyRoom(message, roomId);
                  await refresh();
                } catch (err) {
                  setError(err.message);
                }
              }}
            >
              拒绝
            </button>
          ) : null}
          {message.intent === "tool_request" && onDenyTool ? (
            <button
              type="button"
              className="ghost"
              onClick={async () => {
                try {
                  await onDenyTool(message, roomId);
                  await refresh();
                } catch (err) {
                  setError(err.message);
                }
              }}
            >
              拒绝
            </button>
          ) : null}
          {roomId && onOpenRoom ? (
            <button type="button" className="ghost" onClick={() => onOpenRoom(roomId)}>
              打开房间
            </button>
          ) : null}
        </div>
      );
    }
    if (item.source === "task") {
      const task = payload.task ?? {};
      return (
        <div className="alert-actions">
          {onUpdateTask && ["failed", "blocked", "awaiting"].includes(task.status) ? (
            <button
              type="button"
              className="primary small"
              onClick={async () => {
                try {
                  await onUpdateTask(task.id, "pending");
                  await refresh();
                } catch (err) {
                  setError(err.message);
                }
              }}
            >
              重开
            </button>
          ) : null}
          {onUpdateTask && task.status === "active" ? (
            <button
              type="button"
              className="primary small"
              onClick={async () => {
                try {
                  await onUpdateTask(task.id, "done");
                  await refresh();
                } catch (err) {
                  setError(err.message);
                }
              }}
            >
              标记完成
            </button>
          ) : null}
          {onOpenTask ? (
            <button type="button" className="ghost" onClick={() => onOpenTask(task.id)}>
              {task.status === "awaiting" ? "去验收" : "打开任务"}
            </button>
          ) : (
            <button type="button" className="ghost" onClick={() => onTasks?.()}>
              打开任务
            </button>
          )}
          {task.roomId && onOpenRoom && task.roomExists !== false ? (
            <button type="button" className="ghost" onClick={() => onOpenRoom(task.roomId)}>
              打开房间
            </button>
          ) : null}
        </div>
      );
    }
    if (item.source === "turn") {
      const turn = payload.turn ?? {};
      return (
        <div className="alert-actions">
          <button
            type="button"
            className="primary small"
            onClick={async () => {
              try {
                await api.retryTurn(turn.id);
                await refresh();
              } catch (err) {
                setError(err.message);
              }
            }}
          >
            重试
          </button>
          <button
            type="button"
            className="primary small"
            onClick={async () => {
              try {
                await api.discardTurn(turn.id);
                await refresh();
              } catch (err) {
                setError(err.message);
              }
            }}
          >
            丢弃
          </button>
        </div>
      );
    }
    if (item.source === "revision") {
      const turn = payload.turn ?? {};
      return turn.roomId && onOpenRoom ? (
        <div className="alert-actions">
          <button type="button" className="primary small" onClick={() => onOpenRoom(turn.roomId)}>
            打开房间
          </button>
        </div>
      ) : null;
    }
    if (item.source === "inbox") {
      const entry = payload.item ?? {};
      return (
        <div className="alert-actions">
          <button
            type="button"
            className="ghost"
            onClick={async () => {
              try {
                await api.inboxReplay(entry.agentId, entry.eventId);
                await refresh();
              } catch (err) {
                setError(err.message);
              }
            }}
          >
            重放
          </button>
        </div>
      );
    }
    if (item.source === "issue") {
      const issue = payload.issue ?? {};
      return (
        <div className="alert-actions" onClick={(event) => event.stopPropagation()}>
          <button type="button" className="ghost" onClick={() => setIssueDetail(issue)}>
            查看详情
          </button>
          <button type="button" className="primary small" onClick={() => handleIssue(issue, "fixed")}>
            标记已处理
          </button>
          <button type="button" className="ghost" onClick={() => handleIssue(issue, "dismissed")}>
            忽略
          </button>
        </div>
      );
    }
    if (item.source === "need") {
      const need = payload.item ?? {};
      return (
        <div className="alert-actions">
          {need.taskId && onOpenTask ? (
            <button type="button" className="ghost" onClick={() => onOpenTask(need.taskId)}>
              工作项
            </button>
          ) : null}
          {need.roomId && onOpenRoom ? (
            <button type="button" className="ghost" onClick={() => onOpenRoom(need.roomId)}>
              房间
            </button>
          ) : null}
          {need.kind === "approval" ? (
            <button type="button" className="ghost" onClick={() => setFilter("approval")}>
              去审批
            </button>
          ) : null}
        </div>
      );
    }
    return null;
  }

  return (
    <section className="alerts-view inbox-view">
      <div className="inbox-shell">
        <header className="view-head inbox-head">
          <button type="button" className="icon-btn only-mobile" onClick={onBack} aria-label="返回会话列表">
            <Icon name="back" />
          </button>
          <div className="view-title">
            <h2>收件箱 · 待办</h2>
            <p>
              合并待办告警、需要我与 @ 提及 · 共 {counts.all ?? 0} 条
              {unreadMentions > 0 ? ` · ${unreadMentions} 条未读 @` : ""} · 按类型筛选
            </p>
          </div>
        </header>

        {error ? (
          <div className="inline-error" role="alert">
            <span className="inline-error-title">载入失败</span>
            <span className="form-error">{error}</span>
            <button type="button" className="ghost small" onClick={() => refresh()}>
              重试
            </button>
          </div>
        ) : null}

        <div className="inbox-kpis" role="group" aria-label="收件箱统计与筛选">
          {INBOX_TYPES.map((type) => {
            const value = counts[type.id] ?? 0;
            const active = activeFilter === type.id;
            return (
              <button
                key={type.id}
                type="button"
                data-inbox-kpi={type.id}
                aria-pressed={active}
                className={`inbox-kpi${active ? " active" : ""}${value > 0 ? " has-items" : ""}`}
                onClick={() => setFilter(type.id)}
              >
                <strong>{value > 99 ? "99+" : value}</strong>
                <span className="inbox-kpi-label">{type.label === "@" ? "@ 提及" : type.label}</span>
              </button>
            );
          })}
        </div>

        {system ? (
          <div className="alert-runtime inbox-runtime">
            <span className={`runtime-dot${system.killed || !system.gatewayRunning ? " bad" : ""}`} />
            <span>{system.killed ? "强制停止中" : system.gatewayRunning ? "服务运行中" : "服务已停止"}</span>
            <span className="runtime-sep">·</span>
            <span>{system.pausedAgents ?? 0} 个 agent 暂停</span>
            {system.logs
              ? Object.entries(system.logs).map(([file, info]) => (
                  <span className="runtime-log" key={file}>
                    {file} {info.errorLines}/{info.lines}
                  </span>
                ))
              : null}
          </div>
        ) : null}

        <div className="inbox-chips" role="group" aria-label="收件箱类型筛选">
          {INBOX_TYPES.map((type) => {
            const value = counts[type.id] ?? 0;
            return (
              <button
                key={type.id}
                type="button"
                data-inbox-type={type.id}
                aria-pressed={activeFilter === type.id}
                className={`inbox-chip${activeFilter === type.id ? " active" : ""}`}
                onClick={() => setFilter(type.id)}
              >
                <span>{type.label}</span>
                <span className="inbox-chip-count">{value > 99 ? "99+" : value}</span>
              </button>
            );
          })}
        </div>

        {loading && !alerts ? <LoadingState label="正在载入收件箱…" rows={3} cards /> : null}
        {!loading && !visible.length ? (
          <EmptyState
            className="alert-empty inbox-empty"
            icon="alert"
            title={activeFilter === "all" ? "现在没有需要你处理的事项" : "该类型暂无事项"}
            description={
              activeFilter === "all"
                ? "新的审批、房间请求、任务验收、告警、系统问题或 @ 提及会出现在这里。"
                : "可以切换其他类型查看；数据源始终保留。"
            }
            actionLabel={activeFilter === "all" ? "刷新" : "查看全部"}
            onAction={() => (activeFilter === "all" ? refresh() : setFilter("all"))}
          />
        ) : null}

        <div className="inbox-list">
          {visible.map((item) => {
            const issue = item.source === "issue" ? item.payload?.issue : null;
            return (
              <article
                key={item.key}
                className={`alert-card inbox-card${issue ? " inbox-card-clickable" : ""}${
                  item.source === "mention" && item.payload?.item?.unread ? " unread" : ""
                }`}
                data-inbox-type={item.type}
                data-inbox-source={item.source}
                {...(issue
                  ? {
                      role: "button",
                      tabIndex: 0,
                      title: "点击查看系统问题详情",
                      onClick: () => setIssueDetail(issue),
                      onKeyDown: (event) => {
                        if (event.target !== event.currentTarget) return;
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          setIssueDetail(issue);
                        }
                      },
                    }
                  : {})}
              >
                <div className="inbox-type-cell">
                  <span className={`inbox-type-badge type-${item.type}`}>
                    <Icon name={TYPE_ICON[item.type] ?? "alert"} size={14} />
                    {TYPE_LABEL[item.type] ?? item.type}
                  </span>
                </div>
                <div className="inbox-main">
                  <div className="inbox-card-title-row">
                    <strong className="inbox-card-title" title={item.title}>
                      {item.title}
                    </strong>
                    {item.source === "mention" && item.payload?.item?.unread ? (
                      <span className="mention-unread-dot" title="未读" />
                    ) : null}
                  </div>
                  {item.detail ? (
                    <p className="inbox-card-detail" title={item.detail}>
                      {item.detail}
                    </p>
                  ) : null}
                  {item.source === "context" || item.source === "budget" ? (
                    <p className="alert-meta">
                      {item.source === "context"
                        ? "请到对应 Agent 设置页检查上下文窗口或重置会话。"
                        : `今天 ${item.payload?.row?.todayCost ?? 0} USD / 预算 ${item.payload?.row?.dailyBudgetUsd ?? 0} USD`}
                    </p>
                  ) : null}
                </div>
                <time className="inbox-time">{timeOf(item.timestamp)}</time>
                <div className="inbox-actions">{renderActions(item)}</div>
              </article>
            );
          })}
        </div>

        {issueDetail ? (
          <IssueDetailModal
            issue={issueDetail}
            onClose={() => setIssueDetail(null)}
            onStatusChange={async () => {
              await refresh();
              setIssueDetail(null);
            }}
          />
        ) : null}
      </div>
    </section>
  );
}
