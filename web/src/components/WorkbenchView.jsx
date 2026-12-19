import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import {
  buildWorkGraph,
  leaseRows,
  needsMeItems,
  selectDefaultTask,
  taskStage,
  workspaceForTask,
} from "../workbench-data";
import WorkGraphPanel from "./WorkGraphPanel";
import WorkItemPanel from "./WorkItemPanel";
import NeedsMePanel from "./NeedsMePanel";
import LeasePanel from "./LeasePanel";
import GoalsPanel from "./GoalsPanel";
import TasksView from "./TasksView";
import EmptyState from "./EmptyState";
import LoadingState from "./LoadingState";

export default function WorkbenchView({
  data,
  onOpenRoom,
  onAlerts,
  onNewTask,
  onPauseAll = null,
  refreshSignal = 0,
  focusTaskId = null,
  focusNonce = 0,
  section: controlledSection,
  onSectionChange = null,
}) {
  const [tasks, setTasks] = useState([]);
  const [goals, setGoals] = useState([]);
  const [internalSection, setInternalSection] = useState("tasks");
  const section = controlledSection ?? internalSection;
  const setSection = (next) => {
    if (controlledSection === undefined) setInternalSection(next);
    onSectionChange?.(next);
  };
  const [graph, setGraph] = useState(null);
  const [alerts, setAlerts] = useState(null);
  const [workspaces, setWorkspaces] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [refreshKey, setRefreshKey] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [tasksLoaded, setTasksLoaded] = useState(false);
  const focusApplied = useRef("");

  useEffect(() => {
    let alive = true;
    async function load() {
      const [taskResult, graphResult, alertResult, workspaceResult, goalResult] = await Promise.allSettled([
        api.tasks(),
        api.taskGraph(),
        api.alerts(),
        api.workspaces(),
        api.goals(),
      ]);
      if (!alive) return;
      const failed = [];
      if (taskResult.status === "fulfilled") {
        const nextTasks = taskResult.value.tasks ?? [];
        setTasks(nextTasks);
        setTasksLoaded(true);
        setSelectedId((current) => {
          if (current && nextTasks.some((task) => task.id === current)) return current;
          return selectDefaultTask(nextTasks)?.id ?? null;
        });
      } else {
        failed.push("tasks");
      }
      if (graphResult.status === "fulfilled") setGraph(graphResult.value.graph ?? null);
      else failed.push("graph");
      if (alertResult.status === "fulfilled") setAlerts(alertResult.value);
      else failed.push("alerts");
      if (workspaceResult.status === "fulfilled") {
        setWorkspaces(workspaceResult.value.workspaces ?? []);
      } else {
        failed.push("workspaces");
      }
      if (goalResult.status === "fulfilled") {
        setGoals(goalResult.value.goals ?? []);
      } else {
        failed.push("goals");
      }
      setNow(Date.now());
      setError(failed.length ? `部分数据加载失败：${failed.join("、")}（保留上次数据）` : "");
      setLoading(false);
    }
    load();
    const timer = setInterval(load, 5000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [refreshKey, refreshSignal]);

  useEffect(() => {
    setActionError("");
  }, [selectedId]);

  useEffect(() => {
    if (!focusTaskId) {
      focusApplied.current = "";
      return;
    }
    if (loading || !tasksLoaded) return;
    const key = `${focusTaskId}:${focusNonce}`;
    if (focusApplied.current === key) return;
    focusApplied.current = key;
    if (tasks.some((task) => task.id === focusTaskId)) {
      setSelectedId(focusTaskId);
    } else {
      setSelectedId(selectDefaultTask(tasks)?.id ?? null);
    }
    if (controlledSection === undefined) setInternalSection("tasks");
    onSectionChange?.("tasks");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusTaskId, focusNonce, loading, tasksLoaded, tasks]);

  const workspacesById = useMemo(() => new Map(workspaces.map((item) => [item.id, item])), [workspaces]);
  const rows = useMemo(() => buildWorkGraph(tasks, graph ?? {}), [tasks, graph]);
  const agentsById = useMemo(() => new Map((data?.agents ?? []).map((agent) => [agent.id, agent])), [data]);
  const roomsById = useMemo(() => new Map((data?.rooms ?? []).map((room) => [room.id, room])), [data]);
  const selected = tasks.find((task) => task.id === selectedId) ?? null;
  const selectedWorkspace = workspaceForTask(selected, workspacesById);
  async function deleteTaskById(task) {
    if (!window.confirm(`删除「${task.title || task.id}」？任务和子任务会从台账移除，审计保留。`)) return;
    await runAction(async () => {
      await api.deleteTask(task.id, { cascade: true });
      if (selectedId === task.id) setSelectedId(null);
    });
  }

  async function runAction(fn) {
    setActionBusy(true);
    setActionError("");
    try {
      await fn();
      setRefreshKey((value) => value + 1);
    } catch (err) {
      setActionError(err.message);
    } finally {
      setActionBusy(false);
    }
  }

  const actions = selected
    ? {
        onAssign: (agentId) => runAction(() => api.updateTask(selected.id, { owner: agentId })),
        onDispatch: () => runAction(() => api.dispatchTask(selected.id)),
        onRetry: () => runAction(() => api.retryTask(selected.id)),
        onRelease: (agentId) => runAction(() => api.releaseTask(selected.id, agentId)),
        onPauseAgent: (agentId, paused) =>
          runAction(() => api.updateAgent(agentId, { status: paused ? "paused" : "active" })),
        onDone: () => runAction(() => api.updateTask(selected.id, { status: "done" })),
        onCancel: () => runAction(() => api.updateTask(selected.id, { status: "cancelled" })),
        onDelete: () =>
          runAction(async () => {
            await api.deleteTask(selected.id, { cascade: true });
            setSelectedId(null);
          }),
        onSnapshot: selectedWorkspace
          ? () =>
              runAction(async () => {
                const shot = await api.snapshotWorkspace(selectedWorkspace.id);
                const snapshotPath = shot.snapshot?.path;
                if (!snapshotPath) throw new Error("snapshot did not return a path");
                await api.addTaskArtifact(selected.id, {
                  kind: "diff",
                  ref: snapshotPath,
                  title: "workspace snapshot",
                });
              })
          : null,
        onVerify: ({ verdict, evidence }) =>
          runAction(() => api.verifyTask(selected.id, { verdict, evidence })),
      }
    : null;

  const needsMe = useMemo(() => needsMeItems(alerts ?? {}), [alerts]);
  const leases = useMemo(
    () => leaseRows(tasks, workspacesById, agentsById, now),
    [tasks, workspacesById, agentsById, now],
  );

  const pausedAgents = (data?.agents ?? []).filter(
    (agent) => agent.paused || agent.status === "paused",
  ).length;

  return (
    <section className="workbench">
      <header className="workbench-head">
        <div>
          <h2>工作台</h2>
          <p className="muted">概览、任务、目标与工作区租约；收件箱·待办集中处理人类请求。</p>
        </div>
        <div className="workbench-head-actions">
          <div className="workbench-tabs" role="tablist" aria-label="工作台视图">
            {[
              ["overview", "概览"],
              ["tasks", "任务"],
              ["goals", `目标${goals.length ? ` (${goals.length})` : ""}`],
              ["leases", "工作区与租约"],
            ].map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                data-workbench-tab={id}
                aria-selected={section === id}
                className={section === id ? "active" : ""}
                onClick={() => setSection(id)}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="workbench-head-buttons">
            {onNewTask ? (
              <button type="button" className="primary" onClick={() => onNewTask()}>
                新建任务
              </button>
            ) : null}
            <span className="muted">{graph ? `${graph.ready?.length ?? 0} 个可认领` : ""}</span>
            <button
              type="button"
              className="ghost"
              onClick={() => {
                setLoading(true);
                setRefreshKey((value) => value + 1);
              }}
            >
              刷新
            </button>
            {onAlerts ? (
              <button type="button" className="ghost" onClick={() => onAlerts("all")}>
                收件箱·待办
              </button>
            ) : null}
            {onPauseAll ? (
              <button
                type="button"
                className="ghost workbench-pause-all"
                onClick={() => onPauseAll(true)}
                title="暂停所有 Agent（会先确认；可在设置›全局控制或暂停横幅恢复）"
              >
                暂停全部
              </button>
            ) : null}
          </div>
        </div>
      </header>

      {error ? (
        <div className="inline-error" role="alert">
          <span className="inline-error-title">载入失败</span>
          <span className="form-error">{error}</span>
          <button
            type="button"
            className="ghost small"
            onClick={() => {
              setLoading(true);
              setRefreshKey((value) => value + 1);
            }}
          >
            重试
          </button>
        </div>
      ) : null}
      {pausedAgents > 0 ? (
        <div className="workbench-banner workbench-paused-banner" role="status">
          <span>{pausedAgents} 个 Agent 当前已暂停：@ 消息不会唤醒它们，暂停状态持久化在服务端。</span>
          {onPauseAll ? (
            <button type="button" className="primary small" onClick={() => onPauseAll(false)}>
              恢复所有 Agent
            </button>
          ) : null}
        </div>
      ) : null}
      {loading && !tasks.length ? <LoadingState label="正在载入工作台…" rows={3} cards /> : null}

      {section === "goals" ? (
        <GoalsPanel
          goals={goals}
          tasks={tasks}
          agents={data?.agents ?? []}
          rooms={data?.rooms ?? []}
          refreshSignal={refreshKey}
          onChanged={() => setRefreshKey((value) => value + 1)}
          onNewTask={onNewTask}
          onOpenTask={(taskId) => {
            setSection("tasks");
            setSelectedId(taskId);
          }}
        />
      ) : section === "overview" ? (
        <div className="workbench-grid workbench-overview-grid">
          <section className="workbench-col workbench-graph" aria-label="工作图">
            <h3>工作图</h3>
            <WorkGraphPanel
              rows={rows}
              selectedId={selectedId}
              onSelect={(taskId) => {
                setSelectedId(taskId);
                setSection("tasks");
              }}
              onDelete={deleteTaskById}
              stageOf={taskStage}
              onNew={onNewTask}
            />
          </section>

          <aside className="workbench-col workbench-side" aria-label="需要我">
            <h3>需要我（{needsMe.length}）</h3>
            <NeedsMePanel
              items={needsMe}
              onOpenTask={(taskId) => {
                setSelectedId(taskId);
                setSection("tasks");
              }}
              onOpenRoom={onOpenRoom}
              onAlerts={() => onAlerts?.("approval")}
            />
            <h3>摘要</h3>
            <div className="workbench-overview-stats">
              <span>任务 {tasks.length}</span>
              <span>
                未完成 {tasks.filter((task) => !["done", "cancelled"].includes(task.status)).length}
              </span>
              <span>目标 {goals.length}</span>
              <span>活跃租约 {leases.length}</span>
              <span>可认领 {graph?.ready?.length ?? 0}</span>
            </div>
          </aside>
        </div>
      ) : section === "leases" ? (
        <div className="workbench-grid workbench-leases-layout">
          <section className="workbench-col workbench-leases" aria-label="工作区与租约">
            <h3>Agents / 租约</h3>
            <LeasePanel
              rows={leases}
              onOpenTask={(taskId) => {
                setSelectedId(taskId);
                setSection("tasks");
              }}
              onNew={onNewTask}
            />
          </section>
          <section className="workbench-col workbench-workspaces" aria-label="工作区">
            <h3>工作区（{workspaces.length}）</h3>
            {workspaces.length ? (
              <ul className="workbench-leases">
                {workspaces.map((workspace) => (
                  <li key={workspace.id}>
                    <div className="workbench-lease-row">
                      <span className="workbench-lease-title">
                        <strong>{workspace.name || workspace.id}</strong> · {workspace.kind || "workspace"}
                      </span>
                      <span className="muted">
                        {workspace.path || "—"}
                        {workspace.roomId ? ` · 房间 ${workspace.roomId}` : ""}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <EmptyState
                className="compact"
                icon="org"
                title="还没有工作区"
                description="创建任务工作区或等待 Agent 上报工作区后，这里会列出路径与绑定房间。"
                actionLabel="新建任务"
                onAction={() => onNewTask?.()}
              />
            )}
          </section>
        </div>
      ) : (
        <div className="workbench-tasks-layout">
          <section className="workbench-col workbench-tasks-embed" aria-label="任务">
            <TasksView
              data={data}
              embedded
              onNew={onNewTask}
              onOpenRoom={onOpenRoom}
              refreshSignal={refreshKey + refreshSignal}
            />
          </section>
          <section className="workbench-col workbench-item" aria-label="工作项详情">
            <WorkItemPanel
              task={selected}
              workspace={selectedWorkspace}
              agentsById={agentsById}
              roomsById={roomsById}
              onOpenRoom={onOpenRoom}
              now={now}
              actions={actions}
              busy={actionBusy}
              actionError={actionError}
              refreshSignal={refreshKey}
            />
          </section>
        </div>
      )}
    </section>
  );
}
