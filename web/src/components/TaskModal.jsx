import { useEffect, useState } from "react";
import { api } from "../api";
import Icon from "./Icon";
import { useDialogFocus } from "../useDialogFocus";

function defaultDueInput() {
  const date = new Date(Date.now() + 5 * 60_000);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export default function TaskModal({
  agents,
  rooms,
  goals = [],
  initialGoalId = "",
  busy,
  error,
  onClose,
  onCreate,
}) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [owner, setOwner] = useState("");
  const [goalId, setGoalId] = useState(initialGoalId || "");
  const [roomId, setRoomId] = useState(rooms[0]?.id ?? "");
  const [dueAt, setDueAt] = useState(defaultDueInput());
  const [intervalMinutes, setIntervalMinutes] = useState(0);
  const [cron, setCron] = useState("");
  const [timezone, setTimezone] = useState("");
  const [maxRetries, setMaxRetries] = useState(2);
  const [retryBackoffMinutes, setRetryBackoffMinutes] = useState(5);
  const [dependsOn, setDependsOn] = useState([]);
  const [candidates, setCandidates] = useState([]);
  const [workspaces, setWorkspaces] = useState([]);
  const [goalOptions, setGoalOptions] = useState(goals);
  const [acceptance, setAcceptance] = useState("");
  const [workspaceKind, setWorkspaceKind] = useState("none");
  const [workspaceId, setWorkspaceId] = useState("");
  const [workspacePath, setWorkspacePath] = useState("");
  const [repoPath, setRepoPath] = useState("");
  const [base, setBase] = useState("HEAD");
  const [workspaceMode, setWorkspaceMode] = useState("rw");
  const dialogRef = useDialogFocus(onClose);

  useEffect(() => {
    let alive = true;
    Promise.allSettled([api.tasks(), api.workspaces(), api.goals()]).then(
      ([taskResult, workspaceResult, goalResult]) => {
        if (!alive) return;
        if (taskResult.status === "fulfilled") {
          setCandidates(
            (taskResult.value.tasks ?? [])
              .filter((task) => ["pending", "blocked", "active"].includes(task.status))
              .slice(0, 50),
          );
        }
        if (workspaceResult.status === "fulfilled") {
          setWorkspaces((workspaceResult.value.workspaces ?? []).filter((item) => item.kind === "task"));
        }
        if (goalResult.status === "fulfilled") setGoalOptions(goalResult.value.goals ?? []);
      },
    );
    return () => {
      alive = false;
    };
  }, []);
  const workspaceValid =
    workspaceKind === "none" ||
    (workspaceKind === "existing" && workspaceId) ||
    (workspaceKind === "folder" && workspacePath.trim()) ||
    ((workspaceKind === "git" || workspaceKind === "orca") && repoPath.trim());
  const recurringConflict = workspaceKind !== "none" && (Number(intervalMinutes) > 0 || Boolean(cron.trim()));
  const canSubmit = title.trim() && roomId && workspaceValid && !recurringConflict && !busy;

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="新建工作项"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="modal-head">
          <h2>新建工作项</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <Icon name="close" />
          </button>
        </header>
        <div className="modal-body">
          {error && <p className="form-error">{error}</p>}
          <form
            className="form"
            onSubmit={(e) => {
              e.preventDefault();
              if (!canSubmit) return;
              const workspacePayload =
                workspaceKind === "existing" && workspaceId
                  ? { workspaceId, workspaceMode }
                  : workspaceKind === "folder" && workspacePath.trim()
                    ? {
                        workspace: {
                          provider: "folder",
                          path: workspacePath.trim(),
                          name: title.trim(),
                        },
                        workspaceMode,
                      }
                    : (workspaceKind === "git" || workspaceKind === "orca") && repoPath.trim()
                      ? {
                          workspace: {
                            provider: workspaceKind,
                            repoPath: repoPath.trim(),
                            base: base.trim() || "HEAD",
                            name: title.trim(),
                          },
                          workspaceMode,
                        }
                      : {};
              onCreate({
                title: title.trim(),
                description: description.trim(),
                acceptance: acceptance.trim() || null,
                owner: owner || null,
                goalId: goalId || null,
                roomId,
                dueAt: dueAt ? new Date(dueAt).toISOString() : null,
                intervalMinutes: Math.max(0, Number(intervalMinutes) || 0),
                cron: cron.trim() || null,
                timezone: timezone.trim() || null,
                maxRetries: Math.max(0, Number(maxRetries) || 0),
                retryBackoffMinutes: Math.max(1, Number(retryBackoffMinutes) || 1),
                dependsOn,
                ...workspacePayload,
              });
            }}
          >
            <label className="field">
              <span>任务标题</span>
              <input
                name="title"
                autoComplete="off"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="例如：每周一整理上周账单"
                required
              />
            </label>
            <label className="field">
              <span>描述</span>
              <textarea
                name="description"
                autoComplete="off"
                rows={4}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="要做什么、产出什么"
              />
            </label>
            <label className="field">
              <span>验收标准</span>
              <textarea
                name="acceptance"
                autoComplete="off"
                rows={2}
                value={acceptance}
                onChange={(e) => setAcceptance(e.target.value)}
                placeholder="可验证的完成条件，例如：测试全绿、报告含结论"
              />
            </label>
            <div className="field-row">
              <label className="field">
                <span>负责 agent</span>
                <select name="owner" value={owner} onChange={(e) => setOwner(e.target.value)}>
                  <option value="">不指定</option>
                  {agents.map((agent) => (
                    <option key={agent.id} value={agent.id}>
                      {agent.displayName}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>派发到房间</span>
                <select name="roomId" value={roomId} onChange={(e) => setRoomId(e.target.value)} required>
                  {rooms.map((room) => (
                    <option key={room.id} value={room.id}>
                      {room.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label className="field">
              <span>关联 Goal</span>
              <select name="goalId" value={goalId} onChange={(e) => setGoalId(e.target.value)}>
                <option value="">不关联 Goal</option>
                {goalOptions
                  .filter((goal) => !["abandoned"].includes(goal.status))
                  .map((goal) => (
                    <option key={goal.id} value={goal.id}>
                      {goal.title} · {goal.status} · {goal.progress?.done ?? 0}/{goal.progress?.total ?? 0}
                    </option>
                  ))}
              </select>
            </label>
            <div className="field">
              <span>工作区</span>
              <div className="row-actions">
                {[
                  ["none", "不绑定"],
                  ["existing", "已有工作区"],
                  ["folder", "文件夹（已存在）"],
                  ["git", "Git worktree"],
                  ["orca", "Orca worktree"],
                ].map(([value, label]) => (
                  <label className="check-inline" key={value}>
                    <input
                      type="radio"
                      name="workspaceKind"
                      value={value}
                      checked={workspaceKind === value}
                      onChange={() => setWorkspaceKind(value)}
                    />
                    <span>{label}</span>
                  </label>
                ))}
              </div>
              {workspaceKind === "existing" ? (
                <select
                  value={workspaceId}
                  onChange={(e) => setWorkspaceId(e.target.value)}
                  aria-label="已有工作区"
                >
                  <option value="">选择工作区</option>
                  {workspaces.map((workspace) => (
                    <option key={workspace.id} value={workspace.id}>
                      {workspace.name} · {workspace.provider ?? "local"} · {workspace.path}
                    </option>
                  ))}
                </select>
              ) : null}
              {workspaceKind === "folder" ? (
                <input
                  name="workspacePath"
                  autoComplete="off"
                  value={workspacePath}
                  onChange={(e) => setWorkspacePath(e.target.value)}
                  placeholder="已存在的绝对路径，例如 D:\work\docs"
                  aria-label="工作区文件夹路径"
                />
              ) : null}
              {workspaceKind === "git" || workspaceKind === "orca" ? (
                <div className="field-row">
                  <input
                    name="repoPath"
                    autoComplete="off"
                    value={repoPath}
                    onChange={(e) => setRepoPath(e.target.value)}
                    placeholder="仓库绝对路径，例如 D:\repos\my-project"
                    aria-label="仓库路径"
                  />
                  <input
                    name="workspaceBase"
                    autoComplete="off"
                    value={base}
                    onChange={(e) => setBase(e.target.value)}
                    placeholder="base（默认 HEAD）"
                    aria-label="base"
                  />
                </div>
              ) : null}
              {workspaceKind !== "none" ? (
                <label className="field">
                  <span>工作区模式</span>
                  <select
                    value={workspaceMode}
                    onChange={(e) => setWorkspaceMode(e.target.value)}
                    aria-label="工作区模式"
                  >
                    <option value="rw">可写</option>
                    <option value="ro">只读</option>
                  </select>
                </label>
              ) : null}
            </div>
            <div className="field-row">
              <label className="field">
                <span>首次到期（到期后自动派发）</span>
                <input
                  type="datetime-local"
                  name="dueAt"
                  value={dueAt}
                  onChange={(e) => setDueAt(e.target.value)}
                />
              </label>
              <label className="field">
                <span>重复间隔（分钟，0 = 一次性）</span>
                <input
                  type="number"
                  name="intervalMinutes"
                  min="0"
                  step="1"
                  value={intervalMinutes}
                  onChange={(e) => setIntervalMinutes(e.target.value)}
                />
              </label>
            </div>
            <div className="field-row">
              <label className="field">
                <span>Cron（5 段；留空用间隔）</span>
                <input
                  name="cron"
                  autoComplete="off"
                  spellCheck={false}
                  value={cron}
                  onChange={(e) => setCron(e.target.value)}
                  placeholder="0 9 * * 1-5 = 工作日 09:00"
                />
              </label>
              <label className="field">
                <span>时区（IANA；留空用服务器本地）</span>
                <input
                  name="timezone"
                  autoComplete="off"
                  spellCheck={false}
                  value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                  placeholder="Asia/Shanghai"
                />
              </label>
            </div>
            <div className="field">
              <span>依赖任务（全部 done 才派发）</span>
              <div className="row-actions">
                {candidates.map((task) => (
                  <label className="check-inline" key={task.id}>
                    <input
                      type="checkbox"
                      checked={dependsOn.includes(task.id)}
                      onChange={(e) =>
                        setDependsOn((prev) =>
                          e.target.checked ? [...prev, task.id] : prev.filter((id) => id !== task.id),
                        )
                      }
                    />
                    <span>
                      {task.title} · {task.status}
                    </span>
                  </label>
                ))}
                {!candidates.length ? <span className="muted">没有可选任务</span> : null}
              </div>
            </div>
            <div className="field-row">
              <label className="field">
                <span>失败重试次数</span>
                <input
                  type="number"
                  name="maxRetries"
                  min="0"
                  step="1"
                  value={maxRetries}
                  onChange={(e) => setMaxRetries(e.target.value)}
                />
              </label>
              <label className="field">
                <span>重试退避基数（分钟）</span>
                <input
                  type="number"
                  name="retryBackoffMinutes"
                  min="1"
                  step="1"
                  value={retryBackoffMinutes}
                  onChange={(e) => setRetryBackoffMinutes(e.target.value)}
                />
              </label>
            </div>
            <p className="form-note">
              任务会持久化到 app/data/tasks.json。一次性任务派发后变“进行中”；重复任务派发后按间隔排下一次，
              重启不会重复派发。失败按 5/10/20… 分钟退避重试，耗尽后置 failed 并标记需关注；当前不做轮次
              级恢复。
            </p>
            <button type="submit" className="primary wide" disabled={!canSubmit}>
              {busy ? "创建中…" : "创建工作项"}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
