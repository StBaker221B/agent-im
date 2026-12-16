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

export default function WorkbenchView({
  data,
  onOpenRoom,
  onAlerts,
  onNewTask,
  refreshSignal = 0,
  focusTaskId = null,
  focusNonce = 0,
}) {
  const [tasks, setTasks] = useState([]);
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
      const [taskResult, graphResult, alertResult, workspaceResult] = await Promise.allSettled([
        api.tasks(),
        api.taskGraph(),
        api.alerts(),
        api.workspaces(),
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

  return (
    <section className="workbench">
      <header className="workbench-head">
        <div>
          <h2>工作台</h2>
          <p className="muted">工作项、工作区与租约；IM 仍可从左侧进入。</p>
        </div>
        <div className="workbench-head-actions">
          <span className="badge">工作台</span>
          {onNewTask ? (
            <button type="button" className="primary" onClick={onNewTask}>
              新建工作项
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
            <button type="button" className="ghost" onClick={onAlerts}>
              待办
            </button>
          ) : null}
        </div>
      </header>

      {error ? (
        <div className="workbench-banner" role="status">
          {error}
        </div>
      ) : null}
      {loading && !tasks.length ? (
        <div className="workbench-empty" role="status">
          正在载入工作台…
        </div>
      ) : null}

      <div className="workbench-grid">
        <section className="workbench-col workbench-graph" aria-label="工作图">
          <h3>工作图</h3>
          <WorkGraphPanel
            rows={rows}
            selectedId={selectedId}
            onSelect={setSelectedId}
            onDelete={deleteTaskById}
            stageOf={taskStage}
          />
        </section>

        <section className="workbench-col workbench-item" aria-label="工作项">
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

        <aside className="workbench-col workbench-side" aria-label="需要我">
          <h3>需要我（{needsMe.length}）</h3>
          <NeedsMePanel
            items={needsMe}
            onOpenTask={setSelectedId}
            onOpenRoom={onOpenRoom}
            onAlerts={onAlerts}
          />
          <h3>Agents / 租约</h3>
          <LeasePanel rows={leases} onOpenTask={setSelectedId} />
        </aside>
      </div>
    </section>
  );
}
