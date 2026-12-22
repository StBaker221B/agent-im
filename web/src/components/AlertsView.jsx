import { useEffect, useState } from "react";
import { api } from "../api";
import Icon from "./Icon";
import IssueDetailModal from "./IssueDetailModal";

const USD = new Intl.NumberFormat("zh-CN", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 4,
});

function localpartOf(id) {
  return (
    String(id ?? "")
      .replace(/^@/, "")
      .split(":")[0] || "agent"
  );
}

function timeOf(ts) {
  if (!ts) return "—";
  const date = new Date(ts);
  return Number.isNaN(date.getTime()) ? ts : date.toLocaleString("zh-CN", { hour12: false });
}

export default function AlertsView({
  onOpenRoom,
  onTasks,
  onApproveTool,
  onApproveRoom,
  onDenyTool,
  onDenyRoom,
  onUpdateTask,
  onBack,
}) {
  const [alerts, setAlerts] = useState(null);
  const [error, setError] = useState("");
  const [approvalChoices, setApprovalChoices] = useState({});
  const [grants, setGrants] = useState([]);
  const [issueDetail, setIssueDetail] = useState(null);

  const load = async () => {
    try {
      const data = await api.alerts();
      setAlerts(data);
      const grantRes = await api.approvalGrants().catch(() => ({ grants: [] }));
      setGrants(grantRes.grants ?? []);
      setError("");
    } catch (err) {
      setError(err.message);
    }
  };

  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const data = await api.alerts();
        const grantRes = await api.approvalGrants().catch(() => ({ grants: [] }));
        if (alive) {
          setAlerts(data);
          setGrants(grantRes.grants ?? []);
          setError("");
        }
      } catch (err) {
        if (alive) setError(err.message);
      }
    };
    tick();
    const timer = setInterval(tick, 5000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);

  const approvals = alerts?.approvals ?? [];
  const pendingApprovals = alerts?.pendingApprovals ?? [];
  const pausedApprovals = alerts?.pausedApprovals ?? [];
  const tasks = alerts?.tasks ?? [];
  const turns = alerts?.turns ?? [];
  const revisions = alerts?.revisions ?? [];
  const inbox = alerts?.inbox ?? [];
  const context = alerts?.context ?? [];
  const contextWarn = alerts?.contextWarn ?? [];
  const budget = alerts?.budget ?? [];
  const issues = alerts?.issues ?? [];
  const system = alerts?.system ?? null;
  const contextRows = [...context, ...contextWarn];
  const replayInboxItem = async (item) => {
    try {
      await api.inboxReplay(item.agentId, item.eventId);
      await load();
    } catch (err) {
      setError(err.message);
    }
  };
  const approvalCount = pendingApprovals.length + pausedApprovals.length;
  const actionCount = approvalCount + approvals.length + tasks.length + turns.length + inbox.length;
  const healthCount = contextRows.length + budget.length;
  const hasContent = actionCount + healthCount + issues.length + grants.length > 0;
  const kpis = [
    { key: "action", label: "待你处理", value: actionCount, tone: actionCount ? "warn" : "ok" },
    { key: "approval", label: "执行前审批", value: approvalCount },
    { key: "turns", label: "未知轮次", value: turns.length },
    { key: "revisions", label: "过期上下文", value: revisions.length },
    { key: "tasks", label: "任务", value: tasks.length },
    { key: "context", label: "上下文", value: contextRows.length },
    { key: "budget", label: "预算", value: budget.length },
    ...(system ? [{ key: "issues", label: "系统问题", value: issues.length }] : []),
  ];

  return (
    <section className="alerts-view">
      <header className="view-head">
        <button type="button" className="icon-btn only-mobile" onClick={onBack} aria-label="返回会话列表">
          <Icon name="back" />
        </button>
        <div className="view-title">
          <h2>待办 / 告警</h2>
          <p>24h 内的工具/房间请求、需关注任务、超预算与系统状态</p>
        </div>
      </header>

      {error && <p className="form-error">{error}</p>}

      <div className="alert-kpis">
        {kpis.map((kpi) => (
          <div className={`alert-kpi${kpi.tone ? ` ${kpi.tone}` : ""}`} key={kpi.key}>
            <strong>{kpi.value}</strong>
            <span>{kpi.label}</span>
          </div>
        ))}
      </div>

      {system && (
        <div className="alert-runtime">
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
      )}

      {!hasContent && (
        <div className="alert-empty">
          <strong>现在没有需要你处理的事项</strong>
          <span>新的审批、阻塞任务、上下文或系统问题会出现在这里。</span>
        </div>
      )}

      <div className="alert-grid">
        {inbox.length > 0 && (
          <section className="settings-section alert-section alert-scroll">
            <h3>
              未投递 / 待重放 <span className="alert-count">{inbox.length}</span>
            </h3>
            {inbox.map((item) => (
              <div className="alert-card" key={`${item.agentId}:${item.eventId}`}>
                <div className="alert-card-top">
                  <strong>{item.agentName || localpartOf(item.agentId)}</strong>
                  <time>{timeOf(item.updatedAt ?? item.createdAt)}</time>
                </div>
                <p>
                  {item.status} · {item.reason ?? "—"} · {item.eventId}
                </p>
                <button type="button" className="ghost" onClick={() => replayInboxItem(item)}>
                  重放
                </button>
              </div>
            ))}
          </section>
        )}
        {revisions.length > 0 && (
          <section className="settings-section alert-section alert-scroll">
            <h3>
              编辑后上下文过期 <span className="alert-count">{revisions.length}</span>
            </h3>
            {revisions.map((turn) => (
              <div className="alert-card" key={turn.id}>
                <div className="alert-card-top">
                  <strong>{turn.agentName || turn.agentId}</strong>
                  <time>{timeOf(turn.updatedAt)}</time>
                </div>
                <p>
                  {turn.roomName || turn.roomId} · {turn.status} · {turn.revisionKind || "revision"}
                  {turn.revisedTargetId ? ` · ${turn.revisedTargetId}` : ""}
                </p>
                {turn.roomId ? (
                  <div className="alert-actions">
                    <button type="button" className="primary small" onClick={() => onOpenRoom?.(turn.roomId)}>
                      打开房间
                    </button>
                  </div>
                ) : null}
              </div>
            ))}
          </section>
        )}
        {turns.length > 0 && (
          <section className="settings-section alert-section alert-scroll">
            <h3>
              未知轮次 <span className="alert-count">{turns.length}</span>
            </h3>
            {turns.map((turn) => (
              <div className="alert-card" key={turn.id}>
                <div className="alert-card-top">
                  <strong>{turn.agentName || turn.agentId}</strong>
                  <time>{timeOf(turn.updatedAt)}</time>
                </div>
                <p>
                  {turn.roomName || turn.roomId} · {turn.threadId} · {turn.error || turn.status}
                </p>
                <div className="alert-actions">
                  <button
                    type="button"
                    className="primary small"
                    onClick={async () => {
                      try {
                        await api.retryTurn(turn.id);
                        await load();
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
                      await api.discardTurn(turn.id);
                      await load();
                    }}
                  >
                    丢弃
                  </button>
                </div>
              </div>
            ))}
          </section>
        )}

        {contextRows.length > 0 && (
          <section className="settings-section alert-section">
            <h3>
              上下文接近上限 <span className="alert-count">{contextRows.length}</span>
            </h3>
            {contextRows.map((row) => (
              <div className="alert-card" key={row.id}>
                <div className="alert-card-top">
                  <strong>{row.displayName || row.name}</strong>
                  <time>{Math.round((row.contextPercent ?? 0) * 100)}%</time>
                </div>
                <p>
                  上次输入 {row.lastInputTokens} / 窗口 {row.contextWindow} tokens · 到 Agent 设置页重置会话
                </p>
              </div>
            ))}
          </section>
        )}

        {system && issues.length > 0 && (
          <section className="settings-section alert-section alert-scroll">
            <h3>
              系统问题 <span className="alert-count">{issues.length}</span>
            </h3>
            {issues.map((issue) => (
              <div
                className="alert-card alert-card-clickable"
                key={issue.id}
                role="button"
                tabIndex={0}
                title="点击查看系统问题详情"
                onClick={() => setIssueDetail(issue)}
                onKeyDown={(event) => {
                  if (event.target !== event.currentTarget) return;
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    setIssueDetail(issue);
                  }
                }}
              >
                <div className="alert-card-top">
                  <span className={`alert-severity ${issue.severity}`}>{issue.severity}</span>
                  <time>{timeOf(issue.lastSeen)}</time>
                </div>
                <p>
                  {issue.message}
                  <span className="alert-meta">
                    出现 {issue.count} 次 · 来源 {issue.source} · {issue.id}
                  </span>
                </p>
                <div className="alert-actions" onClick={(event) => event.stopPropagation()}>
                  <button type="button" className="ghost" onClick={() => setIssueDetail(issue)}>
                    查看详情
                  </button>
                  <button
                    type="button"
                    className="primary small"
                    onClick={async () => {
                      try {
                        await api.updateIssue(issue.id, { status: "fixed" });
                        await load();
                      } catch (err) {
                        setError(err.message);
                      }
                    }}
                  >
                    标记已处理
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    onClick={async () => {
                      try {
                        await api.updateIssue(issue.id, { status: "dismissed" });
                        await load();
                      } catch (err) {
                        setError(err.message);
                      }
                    }}
                  >
                    忽略
                  </button>
                </div>
              </div>
            ))}
          </section>
        )}

        {approvalCount > 0 && (
          <section className="settings-section alert-section">
            <h3>
              执行前审批 <span className="alert-count">{approvalCount}</span>
            </h3>
            {pendingApprovals.map((approval) => (
              <div className="alert-card" key={approval.id}>
                <div className="alert-card-top">
                  <strong>{localpartOf(approval.agentId)}</strong>
                  <time>{timeOf(approval.createdAt)}</time>
                </div>
                <p>
                  {approval.tool} · 风险 {approval.risk}
                </p>
                {approval.options?.length ? (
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
                                  ? current.filter((item) => item !== option)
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
                    onClick={async () => {
                      try {
                        await api.decideApproval(approval.id, {
                          action: "allow",
                          choice: approvalChoices[approval.id] ?? null,
                        });
                        await load();
                      } catch (err) {
                        setError(err.message);
                      }
                    }}
                  >
                    允许
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    disabled={approval.decidable === false}
                    onClick={async () => {
                      try {
                        await api.decideApproval(approval.id, {
                          action: "allow",
                          alwaysAllow: true,
                          choice: approvalChoices[approval.id] ?? null,
                        });
                        await load();
                      } catch (err) {
                        setError(err.message);
                      }
                    }}
                  >
                    本次房间内总是允许
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    onClick={async () => {
                      try {
                        await api.decideApproval(approval.id, { action: "pause" });
                        await load();
                      } catch (err) {
                        setError(err.message);
                      }
                    }}
                  >
                    暂停
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    onClick={async () => {
                      try {
                        await api.decideApproval(approval.id, { action: "deny" });
                        await load();
                      } catch (err) {
                        setError(err.message);
                      }
                    }}
                  >
                    拒绝
                  </button>
                </div>
              </div>
            ))}
            {pausedApprovals.map((approval) => (
              <div className="alert-card" key={`paused-${approval.id}`}>
                <div className="alert-card-top">
                  <strong>{localpartOf(approval.agentId)}</strong>
                  <time>{timeOf(approval.createdAt)}</time>
                </div>
                <p>
                  {approval.tool} · 风险 {approval.risk} · 已暂停（超时），仍需人工决定
                </p>
                <div className="alert-actions">
                  <button
                    type="button"
                    className="primary small"
                    onClick={async () => {
                      try {
                        await api.decideApproval(approval.id, { action: "allow" });
                        await load();
                      } catch (err) {
                        setError(err.message);
                      }
                    }}
                  >
                    允许
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    onClick={async () => {
                      try {
                        await api.decideApproval(approval.id, { action: "deny" });
                        await load();
                      } catch (err) {
                        setError(err.message);
                      }
                    }}
                  >
                    拒绝
                  </button>
                </div>
              </div>
            ))}
          </section>
        )}

        {grants.length > 0 && (
          <section className="settings-section alert-section">
            <h3>
              房间内 always-allow <span className="alert-count">{grants.length}</span>
            </h3>
            {grants.map((grant) => (
              <div className="alert-card" key={`${grant.agentId}:${grant.roomId}:${grant.tool}`}>
                <div className="alert-card-top">
                  <strong>{localpartOf(grant.agentId)}</strong>
                  <time>{timeOf(grant.createdAt)}</time>
                </div>
                <p>
                  {grant.tool} · 房间 {grant.roomId ?? "—"} · 到期 {timeOf(grant.expiresAt)}
                </p>
                <div className="alert-actions">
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
                        await load();
                      } catch (err) {
                        setError(err.message);
                      }
                    }}
                  >
                    撤销
                  </button>
                </div>
              </div>
            ))}
          </section>
        )}

        {approvals.length > 0 && (
          <section className="settings-section alert-section">
            <h3>
              审批 / 请求 <span className="alert-count">{approvals.length}</span>
            </h3>
            {approvals.map((item) => (
              <div className="alert-card" key={item.message.id}>
                <div className="alert-card-top">
                  <strong>{item.message.displayName || item.message.senderName}</strong>
                  <time>{timeOf(item.message.createdAt)}</time>
                </div>
                <p>{String(item.message.text ?? "").slice(0, 220)}</p>
                <div className="alert-actions">
                  <span className="alert-room">{item.room.name}</span>
                  {item.message.intent === "tool_request" && onApproveTool && !item.message.decision && (
                    <button
                      type="button"
                      className="primary small"
                      onClick={async () => {
                        await onApproveTool(
                          item.message.sender,
                          item.message.tool ?? "工具",
                          item.room.id,
                          item.message.id,
                        );
                        await load();
                      }}
                    >
                      批准工具
                    </button>
                  )}
                  {item.message.intent === "room_request" && onApproveRoom && (
                    <button
                      type="button"
                      className="primary small"
                      onClick={async () => {
                        await onApproveRoom(item.message);
                        await load();
                      }}
                    >
                      创建房间
                    </button>
                  )}
                  {item.message.intent === "room_request" && onDenyRoom && (
                    <button
                      type="button"
                      className="ghost"
                      onClick={async () => {
                        await onDenyRoom(item.message, item.room.id);
                        await load();
                      }}
                    >
                      拒绝
                    </button>
                  )}
                  {item.message.intent === "tool_request" && onDenyTool && (
                    <button
                      type="button"
                      className="ghost"
                      onClick={async () => {
                        await onDenyTool(item.message, item.room.id);
                        await load();
                      }}
                    >
                      拒绝
                    </button>
                  )}
                  <button type="button" className="ghost" onClick={() => onOpenRoom(item.room.id)}>
                    打开房间
                  </button>
                </div>
              </div>
            ))}
          </section>
        )}

        {tasks.length > 0 && (
          <section className="settings-section alert-section">
            <h3>
              任务需关注 <span className="alert-count">{tasks.length}</span>
            </h3>
            {tasks.map((task) => (
              <div className="alert-card" key={task.id}>
                <div className="alert-card-top">
                  <strong>{task.title}</strong>
                  <time>{task.status}</time>
                </div>
                <p>
                  {task.lastError || (task.needsAttention ? "可能中断/需人工处理" : "阻塞")}
                  {task.retryCount > 0 ? ` · 重试 ${task.retryCount}/${task.maxRetries}` : ""}
                </p>
                <div className="alert-actions">
                  {onUpdateTask && ["failed", "blocked", "awaiting"].includes(task.status) && (
                    <button
                      type="button"
                      className="primary small"
                      onClick={async () => {
                        await onUpdateTask(task.id, "pending");
                        await load();
                      }}
                    >
                      重开
                    </button>
                  )}
                  {onUpdateTask && task.status === "active" && (
                    <button
                      type="button"
                      className="primary small"
                      onClick={async () => {
                        await onUpdateTask(task.id, "done");
                        await load();
                      }}
                    >
                      标记完成
                    </button>
                  )}
                  <button type="button" className="ghost" onClick={onTasks}>
                    打开任务
                  </button>
                  {task.roomExists && (
                    <button type="button" className="ghost" onClick={() => onOpenRoom(task.roomId)}>
                      打开房间
                    </button>
                  )}
                </div>
              </div>
            ))}
          </section>
        )}

        {budget.length > 0 && (
          <section className="settings-section alert-section">
            <h3>
              超预算 <span className="alert-count">{budget.length}</span>
            </h3>
            {budget.map((row) => (
              <div className="alert-card" key={row.id}>
                <div className="alert-card-top">
                  <strong>{row.displayName}</strong>
                  <time>
                    {USD.format(row.todayCost)} / {USD.format(row.dailyBudgetUsd)}
                  </time>
                </div>
                <p>今天 {row.todayTurns} turns；达到/超过每日预算。</p>
              </div>
            ))}
          </section>
        )}
      </div>
      {issueDetail ? (
        <IssueDetailModal
          issue={issueDetail}
          onClose={() => setIssueDetail(null)}
          onStatusChange={async () => {
            await load();
            setIssueDetail(null);
          }}
        />
      ) : null}
    </section>
  );
}
