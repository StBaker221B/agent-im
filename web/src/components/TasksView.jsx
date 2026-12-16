import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import Icon from "./Icon";
import TaskDetailModal from "./TaskDetailModal";

const STATUS = {
  pending: "待处理",
  active: "进行中",
  awaiting: "等待人类",
  blocked: "阻塞",
  failed: "失败",
  done: "完成",
  cancelled: "已取消",
};

const TERMINAL = new Set(["done", "cancelled"]);

function timeOf(ts) {
  if (!ts) return "—";
  const date = new Date(ts);
  return Number.isNaN(date.getTime()) ? ts : date.toLocaleString("zh-CN", { hour12: false });
}

function verificationFailed(task) {
  const verification = task?.verification;
  if (!verification) return false;
  if (Array.isArray(verification.failures) && verification.failures.length) return true;
  const verdict = String(verification.verdict ?? verification.result ?? verification.status ?? "")
    .trim()
    .toLowerCase();
  return ["fail", "failed", "reject", "rejected", "not_met", "unmet"].includes(verdict);
}

function acceptanceState(task) {
  if (verificationFailed(task)) return "验收失败";
  if (task.verifiedAt) return "已验收";
  if (task.acceptance && task.status === "awaiting") return "待验收";
  if (task.acceptance && task.status === "blocked") return "验收阻塞";
  if (task.acceptance) return "有验收标准";
  return "";
}

function sortByUpdated(a, b) {
  return String(b.updatedAt ?? b.createdAt ?? "").localeCompare(String(a.updatedAt ?? a.createdAt ?? ""));
}

export default function TasksView({ data, onNew, onOpenRoom, onBack }) {
  const [tasks, setTasks] = useState([]);
  const [graph, setGraph] = useState(null);
  const [mode, setMode] = useState("list");
  const [filter, setFilter] = useState("open");
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState(null);
  const [detailTask, setDetailTask] = useState(null);

  const agents = useMemo(() => data?.agents ?? [], [data?.agents]);
  const names = useMemo(() => new Map(agents.map((agent) => [agent.id, agent.displayName])), [agents]);

  const load = async () => {
    try {
      const res = mode === "graph" ? await api.taskGraph() : await api.tasks();
      setTasks(res.tasks ?? []);
      setGraph(mode === "graph" ? (res.graph ?? null) : null);
      setError("");
    } catch (err) {
      setError(err.message);
    }
  };

  useEffect(() => {
    load();
    const timer = setInterval(load, 3000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  async function act(task, action) {
    setBusyId(task.id);
    setError("");
    try {
      if (action === "dispatch") await api.dispatchTask(task.id);
      else if (action === "retry") await api.retryTask(task.id);
      else await api.updateTask(task.id, { status: action });
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyId(null);
    }
  }

  const visible =
    filter === "open"
      ? tasks.filter((task) => !TERMINAL.has(task.status))
      : filter
        ? tasks.filter((task) => task.status === filter)
        : tasks;

  const taskById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  const titleOf = (id) => taskById.get(id)?.title ?? id;
  const ready = useMemo(() => new Set(graph?.ready ?? []), [graph]);
  const blockedById = useMemo(
    () => new Map((graph?.blocked ?? []).map((entry) => [entry.taskId, entry])),
    [graph],
  );

  const graphRows = useMemo(() => {
    if (!graph) return [];
    const visibleTasks = tasks.filter((task) => {
      if (filter === "open") return !TERMINAL.has(task.status);
      if (filter) return task.status === filter;
      return true;
    });
    const visibleIds = new Set(visibleTasks.map((task) => task.id));
    const visibleById = new Map(visibleTasks.map((task) => [task.id, task]));
    const children = graph.children ?? {};
    const rows = [];
    const visited = new Set();
    function walk(task, depth) {
      if (!task || visited.has(task.id)) return;
      visited.add(task.id);
      rows.push({ task, depth });
      for (const childId of children[task.id] ?? []) {
        const child = visibleById.get(childId);
        if (child) walk(child, depth + 1);
      }
    }
    const roots = visibleTasks
      .filter((task) => !task.parentId || !visibleIds.has(task.parentId))
      .sort(sortByUpdated);
    for (const root of roots) walk(root, 0);
    // Parent/child cycles or hidden ancestors must not make tasks disappear.
    for (const task of [...visibleTasks].sort(sortByUpdated)) walk(task, 0);
    return rows;
  }, [graph, tasks, filter]);

  function blockerText(entry) {
    if (!entry) return "";
    const parts = [];
    if (entry.waitingOn?.length) parts.push(`依赖 ${entry.waitingOn.map(titleOf).join("、")}`);
    if (entry.waitingOnChildren?.length) {
      parts.push(`子任务 ${entry.waitingOnChildren.map(titleOf).join("、")}`);
    }
    if (entry.waitingOnParent) {
      parts.push(`父任务 ${titleOf(entry.waitingOnParent)}（${entry.parentStatus ?? "?"}）`);
    }
    if (entry.hiddenDependency) parts.push("含不可见依赖/子任务");
    return parts.join("；");
  }

  const graphWarnings = !graph
    ? []
    : [
        ...(graph.cycles ?? []).map((cycle) => `依赖环：${cycle.map(titleOf).join(" → ")}`),
        ...(graph.ancestorCycles ?? []).map((cycle) => `父子环：${cycle.map(titleOf).join(" → ")}`),
        ...(graph.missingDeps ?? []).map(
          (entry) => `缺失依赖：${titleOf(entry.taskId)} → ${entry.dependsOn}`,
        ),
        ...(graph.parentMissing ?? []).map(
          (entry) => `父任务缺失：${titleOf(entry.taskId)} → ${entry.parentId}`,
        ),
        ...(graph.depthViolations ?? []).map(
          (entry) => `深度违规：${titleOf(entry.taskId)}（${entry.reason}，depth ${entry.depth}）`,
        ),
      ];

  return (
    <section className="tasks-view">
      <header className="view-head">
        <button type="button" className="icon-btn only-mobile" onClick={onBack} aria-label="返回会话列表">
          <Icon name="back" />
        </button>
        <div className="view-title">
          <h2>任务</h2>
          <p>持久任务台账；到期会派发到房间，重启不丢</p>
        </div>
        <div className="view-actions">
          <button type="button" className="primary" onClick={onNew}>
            <Icon name="plus" size={16} />
            新建任务
          </button>
        </div>
      </header>

      <div className="tasks-filters">
        <label className="field compact">
          <span>状态</span>
          <select value={filter} onChange={(e) => setFilter(e.target.value)}>
            <option value="open">未完成</option>
            <option value="">全部</option>
            {Object.entries(STATUS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <div className="tasks-mode-toggle" role="group" aria-label="任务视图">
          <button
            type="button"
            className={mode === "list" ? "primary small" : "ghost small"}
            onClick={() => setMode("list")}
          >
            列表
          </button>
          <button
            type="button"
            className={mode === "graph" ? "primary small" : "ghost small"}
            onClick={() => setMode("graph")}
          >
            任务图
          </button>
        </div>
        <span className="tasks-count">{visible.length} 个任务</span>
      </div>

      {error && <p className="form-error">{error}</p>}

      {mode === "graph" ? (
        <div className="task-graph-list">
          {graphWarnings.length > 0 && (
            <div className="task-graph-warnings">
              <strong>图警告</strong>
              {graphWarnings.map((warning, index) => (
                <p key={`${index}-${warning}`}>{warning}</p>
              ))}
            </div>
          )}
          {graphRows.map(({ task, depth }) => {
            const owner = task.ownerName || names.get(task.owner) || "未指定";
            const acceptance = acceptanceState(task);
            const blocked = blockerText(blockedById.get(task.id));
            const childCount = (graph?.children?.[task.id] ?? []).length;
            const parentTitle = task.parentId ? titleOf(task.parentId) : "—";
            return (
              <article
                className={`task-graph-node status-${task.status}`}
                key={task.id}
                style={{ "--task-depth": depth }}
              >
                <div className="task-graph-node-head">
                  <span className={`task-status status-${task.status}`}>
                    {STATUS[task.status] ?? task.status}
                  </span>
                  <button type="button" className="task-graph-title" onClick={() => setDetailTask(task)}>
                    {task.title}
                  </button>
                  {task.kind === "group" && <span className="task-graph-badge">group</span>}
                  {task.kind === "verify" && <span className="task-graph-badge">verify</span>}
                  {ready.has(task.id) && <span className="task-graph-badge ready">ready</span>}
                  {acceptance && (
                    <span className={`task-graph-badge ${acceptance === "验收失败" ? "danger" : ""}`}>
                      {acceptance}
                    </span>
                  )}
                  {task.needsAttention && <span className="task-attention">需关注</span>}
                </div>
                <p className="task-meta">
                  负责人：{owner} · 父：{parentTitle} · 子任务 {childCount}
                  {task.roomName
                    ? ` · 房间：${task.roomName}`
                    : task.roomId
                      ? " · 房间已删除"
                      : " · 未绑定房间"}
                  {task.assignee ? ` · 认领：${names.get(task.assignee) || task.assignee}` : ""}
                </p>
                {blocked && <p className="task-graph-blockers">阻塞：{blocked}</p>}
                {blockedById.get(task.id)?.hiddenDependency && (
                  <p className="task-graph-blockers">有不可见的依赖/子任务仍在阻塞此任务。</p>
                )}
              </article>
            );
          })}
          {!graphRows.length && !error && (
            <p className="muted">
              {graph ? "还没有任务。新建一个，到期会自动派发到房间。" : "加载任务图中…"}
            </p>
          )}
        </div>
      ) : (
        <div className="task-list">
          {visible.map((task) => {
            const owner = task.ownerName || names.get(task.owner) || "未指定";
            const last = task.checkpoints?.at(-1);
            const due = task.dueAt ? timeOf(task.dueAt) : "未设定";
            const working = busyId === task.id;
            const roomState = task.roomState ?? (task.roomId ? "bound" : "unbound");
            const roomReady = roomState === "bound";
            return (
              <article className={`task-card status-${task.status}`} key={task.id}>
                <div className="task-top">
                  <div className="task-title">
                    <span className={`task-status status-${task.status}`}>
                      {STATUS[task.status] ?? task.status}
                    </span>
                    <h3>{task.title}</h3>
                    {task.needsAttention && <span className="task-attention">需关注</span>}
                  </div>
                  <time className="task-due">到期：{due}</time>
                </div>
                {task.description && <p className="task-desc">{task.description}</p>}
                <p className="task-meta">
                  负责人：{owner}
                  {task.roomName
                    ? ` · 房间：${task.roomName}`
                    : roomState === "missing"
                      ? " · 房间已删除"
                      : " · 未绑定房间"}
                  {task.cron
                    ? ` · cron ${task.cron}${task.timezone ? ` (${task.timezone})` : ""}`
                    : task.intervalMinutes > 0
                      ? ` · 每 ${task.intervalMinutes} 分钟`
                      : " · 一次性"}
                  {task.maxRetries > 0
                    ? ` · 重试 ${task.retryCount}/${task.maxRetries}（退避 ${task.retryBackoffMinutes} 分钟）`
                    : " · 不重试"}
                  {task.lastDispatchedAt ? ` · 已派发：${timeOf(task.lastDispatchedAt)}` : ""}
                </p>
                {task.lastError && <p className="form-error">{task.lastError}</p>}
                {last && <p className="task-checkpoint">最近检查点：{last.text}</p>}
                <div className="task-actions">
                  {(task.status === "pending" || task.status === "blocked") && (
                    <button
                      type="button"
                      className="primary small"
                      disabled={working || !roomReady}
                      title={roomReady ? undefined : "先绑定一个存在的房间"}
                      onClick={() => act(task, "dispatch")}
                    >
                      派发
                    </button>
                  )}
                  {task.status === "failed" && (
                    <button
                      type="button"
                      className="primary small"
                      disabled={working || !roomReady}
                      title={roomReady ? undefined : "先绑定一个存在的房间"}
                      onClick={() => act(task, "retry")}
                    >
                      重试
                    </button>
                  )}
                  {task.status === "active" && (
                    <button
                      type="button"
                      className="primary small"
                      disabled={working}
                      onClick={() => act(task, "done")}
                    >
                      标记完成
                    </button>
                  )}
                  {task.status === "active" && (
                    <button
                      type="button"
                      className="ghost"
                      disabled={working}
                      onClick={() => act(task, "blocked")}
                    >
                      阻塞
                    </button>
                  )}
                  {(task.status === "done" || task.status === "cancelled" || task.status === "failed") && (
                    <button
                      type="button"
                      className="ghost"
                      disabled={working || !roomReady}
                      title={roomReady ? undefined : "先绑定一个存在的房间"}
                      onClick={() => act(task, "pending")}
                    >
                      重开
                    </button>
                  )}
                  {task.status !== "done" && task.status !== "cancelled" && (
                    <button
                      type="button"
                      className="ghost"
                      disabled={working}
                      onClick={() => act(task, "cancelled")}
                    >
                      取消
                    </button>
                  )}
                  <button type="button" className="ghost" onClick={() => setDetailTask(task)}>
                    详情
                  </button>
                  {!roomReady && (
                    <button type="button" className="ghost" onClick={() => setDetailTask(task)}>
                      绑定房间…
                    </button>
                  )}
                  {roomReady && (
                    <button type="button" className="ghost" onClick={() => onOpenRoom(task.roomId)}>
                      打开房间
                    </button>
                  )}
                </div>
              </article>
            );
          })}
          {!visible.length && <p className="muted">还没有任务。新建一个，到期会自动派发到房间。</p>}
        </div>
      )}

      {detailTask && (
        <TaskDetailModal
          task={detailTask}
          tasks={tasks}
          agents={agents}
          rooms={data?.rooms ?? []}
          onOpenTask={setDetailTask}
          onClose={() => setDetailTask(null)}
          onOpenRoom={onOpenRoom}
          onSaved={load}
        />
      )}
    </section>
  );
}
