import { useEffect, useState } from "react";
import { api } from "../api";

const STATUS = {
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

function acceptanceText(task) {
  const value = task?.acceptance;
  if (!value) return "";
  if (typeof value === "string") return value;
  return value.text ?? "";
}

export default function WorkItemPanel({
  task,
  workspace,
  agentsById,
  roomsById,
  onOpenRoom,
  now = 0,
  actions = null,
  busy = false,
  actionError = "",
  refreshSignal = 0,
}) {
  const [detail, setDetail] = useState(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [verdict, setVerdict] = useState("pass");
  const [evidence, setEvidence] = useState("");

  useEffect(() => {
    setDetail(null);
    setError("");
    if (!task?.id) return undefined;
    let alive = true;
    setLoading(true);
    api
      .taskEvents(task.id)
      .then((res) => {
        if (alive) setDetail(res);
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
  }, [task?.id, refreshSignal]);

  if (!task) {
    return <p className="muted">从左侧选择一个工作项</p>;
  }

  const ownerName = task.ownerName ?? agentsById?.get(task.owner)?.displayName ?? task.owner ?? "未分配";
  const room = task.roomId ? roomsById?.get(task.roomId) : null;
  const claim = task.claim;
  const claimAgent = claim?.agentId ? (agentsById?.get(claim.agentId)?.displayName ?? claim.agentId) : null;
  const claimExpired = Boolean(claim?.leaseUntil) && Number(claim.leaseUntil) <= now;
  const acceptance = acceptanceText(task);
  const artifacts = detail?.artifacts ?? [];
  const events = detail?.events ?? [];
  const verification = task.verification;
  const openQuestions = (task.questions ?? []).filter(
    (question) => !question.answeredAt && !question.resolvedAt,
  );

  return (
    <div className="workbench-item-panel">
      <header className="workbench-item-head">
        <div>
          <h3>{task.title || task.id}</h3>
          <p className="muted">
            {STATUS[task.status] ?? task.status} · {ownerName}
            {task.goalTitle ? ` · Goal ${task.goalTitle}` : ""}
            {task.needsAttention ? " · 需要关注" : ""}
          </p>
        </div>
        {onOpenRoom && task.roomId ? (
          <button type="button" className="ghost" onClick={() => onOpenRoom(task.roomId)}>
            打开房间
          </button>
        ) : null}
      </header>

      {actions && !["done", "cancelled"].includes(task.status) ? (
        <div className="workbench-actions">
          <label className="workbench-owner">
            <span>负责人</span>
            <select
              value={task.owner ?? ""}
              disabled={busy}
              onChange={(e) => {
                const next = e.target.value || null;
                if (task.claim?.agentId && next !== task.claim.agentId) {
                  if (!window.confirm("改派会释放当前租约，继续？")) return;
                }
                actions.onAssign(next);
              }}
            >
              <option value="" disabled={Boolean(task.owner)}>
                未分配
              </option>
              {[...(agentsById?.values() ?? [])]
                .filter((agent) => agent.status !== "deleted")
                .map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.displayName ?? agent.name ?? agent.id}
                  </option>
                ))}
            </select>
          </label>
          {task.status === "pending" && task.owner ? (
            <button type="button" className="ghost" disabled={busy} onClick={actions.onDispatch}>
              派发
            </button>
          ) : null}
          {claim?.agentId ? (
            <button
              type="button"
              className="ghost"
              disabled={busy}
              onClick={() => {
                if (window.confirm("释放当前租约？")) actions.onRelease(claim.agentId);
              }}
            >
              释放租约
            </button>
          ) : null}
          {claim?.agentId ? (
            agentsById?.get(claim.agentId)?.status === "paused" ? (
              <button
                type="button"
                className="ghost"
                disabled={busy}
                onClick={() => actions.onPauseAgent(claim.agentId, false)}
              >
                继续 agent
              </button>
            ) : (
              <button
                type="button"
                className="ghost"
                disabled={busy}
                onClick={() => actions.onPauseAgent(claim.agentId, true)}
              >
                暂停 agent
              </button>
            )
          ) : null}
          {["blocked", "failed"].includes(task.status) ? (
            <button type="button" className="ghost" disabled={busy} onClick={actions.onRetry}>
              重试
            </button>
          ) : null}
          {!task.acceptance || task.verifiedAt ? (
            <button
              type="button"
              className="ghost"
              disabled={busy}
              onClick={() => {
                if (window.confirm("标记完成？")) actions.onDone();
              }}
            >
              标记完成
            </button>
          ) : null}
          <button
            type="button"
            className="ghost danger"
            disabled={busy}
            onClick={() => {
              if (window.confirm("取消这个工作项？")) actions.onCancel();
            }}
          >
            取消
          </button>
        </div>
      ) : null}
      {actionError ? <p className="form-error">{actionError}</p> : null}

      <section className="workbench-item-section" aria-label="工作区">
        <h4>工作区</h4>
        {!task.workspaceId ? (
          <p className="muted">未绑定工作区（沿用 agent cwd）</p>
        ) : !workspace ? (
          <p className="workbench-warn">工作区缺失</p>
        ) : (
          <div className="workbench-workspace">
            <p>
              <strong>{workspace.name}</strong>{" "}
              <span className="muted">{workspace.provider ?? "folder"}</span>
            </p>
            <p className="workbench-path">{workspace.path}</p>
            {workspace.branch ? <p>分支：{workspace.branch}</p> : null}
            {workspace.base ? <p>基线：{workspace.base}</p> : null}
            <p>模式：{task.workspaceMode === "ro" ? "只读" : "可写"}</p>
            {claim?.agentId ? (
              <p className={claimExpired ? "workbench-warn" : ""}>
                租约：{claimAgent} · {claimExpired ? "已过期" : timeOf(claim.leaseUntil)}
                {Number.isInteger(claim.epoch) ? ` · epoch ${claim.epoch}` : ""}
              </p>
            ) : (
              <p className="muted">未认领</p>
            )}
            {actions?.onSnapshot ? (
              <button type="button" className="ghost" disabled={busy} onClick={actions.onSnapshot}>
                快照并登记产物
              </button>
            ) : null}
          </div>
        )}
      </section>

      {actions?.onDelete && ["done", "cancelled"].includes(task.status) ? (
        <div className="workbench-actions">
          <button
            type="button"
            className="ghost"
            disabled={busy}
            onClick={() => {
              if (window.confirm("删除这个工作项？任务会从台账移除，审计保留。")) actions.onDelete();
            }}
          >
            删除
          </button>
        </div>
      ) : null}

      <section className="workbench-item-section" aria-label="排期">
        <h4>排期</h4>
        <p className="muted">
          {task.dueAt
            ? `到期：${timeOf(task.dueAt)}${task.status === "pending" ? "（到期自动派发）" : ""}`
            : "未排期"}
        </p>
      </section>

      <section className="workbench-item-section" aria-label="验收">
        <h4>验收</h4>
        {acceptance ? <p>{acceptance}</p> : <p className="muted">没有验收标准</p>}
        {verification ? (
          <p className="muted">
            验证：
            {String(verification.verdict ?? verification.result ?? verification.status ?? "已记录")}
            {task.verifiedAt ? ` · ${timeOf(task.verifiedAt)}` : ""}
          </p>
        ) : null}
        {actions?.onVerify && task.status === "awaiting" ? (
          <form
            className="workbench-verify"
            onSubmit={(event) => {
              event.preventDefault();
              actions.onVerify({ verdict, evidence: evidence.trim() });
            }}
          >
            <div className="field-row">
              <label className="field">
                <span>结论</span>
                <select value={verdict} onChange={(e) => setVerdict(e.target.value)}>
                  <option value="pass">通过</option>
                  <option value="fail">不通过</option>
                </select>
              </label>
              <label className="field">
                <span>证据</span>
                <input
                  value={evidence}
                  onChange={(e) => setEvidence(e.target.value)}
                  placeholder="测试结果、文件或说明"
                />
              </label>
            </div>
            <button type="submit" className="ghost" disabled={busy}>
              提交验证
            </button>
          </form>
        ) : null}
        {detail?.verificationHistory?.length ? (
          <ul className="workbench-events">
            {detail.verificationHistory.slice(-5).map((entry, index) => (
              <li key={`${entry.at ?? "verify"}-${index}`}>
                <span className="muted">{timeOf(entry.at)}</span>{" "}
                <span>{entry.verdict ?? entry.action ?? "verify"}</span>
                {entry.by ? <span className="muted"> · {entry.by}</span> : null}
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      {openQuestions.length ? (
        <section className="workbench-item-section" aria-label="待回答">
          <h4>待回答</h4>
          <ul className="workbench-events">
            {openQuestions.map((question, index) => (
              <li key={`${question.at ?? "q"}-${index}`}>
                <span className="muted">{timeOf(question.at)}</span>{" "}
                {question.text ?? question.question ?? "等待回答"}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="workbench-item-section" aria-label="产物">
        <h4>产物</h4>
        {artifacts.length ? (
          <ul className="workbench-artifacts">
            {artifacts.map((artifact) => (
              <li key={artifact.id}>
                <span className="badge">{artifact.kind}</span> {artifact.title || artifact.ref || artifact.id}
              </li>
            ))}
          </ul>
        ) : null}
        {!artifacts.length && !loading ? <p className="muted">还没有产物</p> : null}
        {loading ? <p className="muted">载入中…</p> : null}
        {error ? <p className="workbench-warn">{error}</p> : null}
      </section>

      <section className="workbench-item-section" aria-label="最近事件">
        <h4>最近事件</h4>
        {events.length ? (
          <ul className="workbench-events">
            {events.slice(-10).map((event, index) => (
              <li key={`${event.ts ?? "event"}-${index}`}>
                <span className="muted">{timeOf(event.ts)}</span>{" "}
                <span>{event.kind ?? event.type ?? "event"}</span>
                {event.detail ? <span className="muted"> · {event.detail}</span> : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">还没有事件</p>
        )}
        {room ? <p className="muted">房间：{room.name}</p> : null}
      </section>
    </div>
  );
}
