import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import Icon from "./Icon";
import EmptyState from "./EmptyState";

const STATUS = {
  active: "进行中",
  paused: "已暂停",
  done: "已完成",
  abandoned: "已放弃",
};

function timeOf(value) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString("zh-CN", { hour12: false });
}

function progressText(progress) {
  return `${progress?.done ?? 0}/${progress?.total ?? 0}`;
}

export default function GoalsPanel({
  goals = [],
  tasks = [],
  agents = [],
  rooms = [],
  refreshSignal = 0,
  onChanged = null,
  onNewTask = null,
  onOpenTask = null,
}) {
  const [selectedId, setSelectedId] = useState(goals[0]?.id ?? null);
  const [detail, setDetail] = useState(null);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [checkpoint, setCheckpoint] = useState("");
  const [runs, setRuns] = useState([]);
  const [form, setForm] = useState({
    title: "",
    description: "",
    acceptance: "",
    ownerId: agents[0]?.id ?? "",
    roomId: "",
    priority: 0,
    dueAt: "",
    scope: "agent",
    agentId: agents[0]?.id ?? "",
    loopEnabled: false,
    maxIterations: 6,
    verifier: "self",
  });

  useEffect(() => {
    setSelectedId((current) => {
      if (current && goals.some((goal) => goal.id === current)) return current;
      return goals[0]?.id ?? null;
    });
  }, [goals]);

  useEffect(() => {
    let alive = true;
    if (!selectedId) {
      setDetail(null);
      return undefined;
    }
    api
      .goal(selectedId)
      .then((res) => {
        if (alive) {
          setDetail(res.goal ?? null);
          setRuns(Array.isArray(res.goal?.runs) ? res.goal.runs : []);
          setError("");
        }
      })
      .catch((err) => {
        if (alive) setError(err.message);
      });
    return () => {
      alive = false;
    };
  }, [selectedId, refreshSignal]);

  const selected =
    detail?.id === selectedId ? detail : (goals.find((goal) => goal.id === selectedId) ?? null);
  const linkedTasks = useMemo(() => {
    if (selected?.tasks) {
      return [...selected.tasks].sort(
        (left, right) =>
          Number(left.depth ?? 0) - Number(right.depth ?? 0) ||
          String(left.createdAt ?? "").localeCompare(String(right.createdAt ?? "")),
      );
    }
    return tasks.filter((task) => task.goalId === selectedId);
  }, [selected, selectedId, tasks]);
  const openTasks = linkedTasks.filter((task) => !["done", "cancelled"].includes(task.status));

  async function run(action) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await action();
      onChanged?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function createGoal(event) {
    event.preventDefault();
    if (!form.title.trim()) return;
    await run(async () => {
      const res = await api.createGoal({
        title: form.title.trim(),
        description: form.description.trim(),
        acceptance: form.acceptance.trim(),
        ...(form.ownerId ? { ownerId: form.ownerId } : {}),
        roomId: form.roomId || null,
        scope: form.scope,
        ...(form.scope === "agent" && form.agentId ? { agentId: form.agentId } : {}),
        ...(form.scope === "agent"
          ? {
              loop: {
                enabled: Boolean(form.loopEnabled),
                maxIterations: Number(form.maxIterations) || 6,
                verifier: form.verifier,
              },
            }
          : {}),
        priority: Number(form.priority) || 0,
        dueAt: form.dueAt ? new Date(form.dueAt).toISOString() : null,
      });
      setCreating(false);
      setSelectedId(res.goal.id);
      setForm({
        title: "",
        description: "",
        acceptance: "",
        ownerId: agents[0]?.id ?? "",
        roomId: "",
        priority: 0,
        dueAt: "",
        scope: "agent",
        agentId: agents[0]?.id ?? "",
        loopEnabled: false,
        maxIterations: 6,
        verifier: "self",
      });
    });
  }

  return (
    <section className="goals-view" aria-label="目标">
      <aside className="goals-list-col">
        <div className="goals-list-head">
          <div>
            <h3>目标</h3>
            <p className="muted">{goals.length} 个长期结果</p>
          </div>
          <button type="button" className="primary small" onClick={() => setCreating((value) => !value)}>
            {creating ? "取消" : "新建目标"}
          </button>
        </div>
        {creating && (
          <form className="goal-create-form" onSubmit={createGoal}>
            <label className="field">
              <span>目标标题</span>
              <input
                name="goalTitle"
                value={form.title}
                onChange={(event) => setForm({ ...form, title: event.target.value })}
                placeholder="要达成的长期结果"
                required
              />
            </label>
            <label className="field">
              <span>验收标准</span>
              <textarea
                name="goalAcceptance"
                rows={2}
                value={form.acceptance}
                onChange={(event) => setForm({ ...form, acceptance: event.target.value })}
                placeholder="怎样算真正达成"
              />
            </label>
            <div className="field-row">
              <label className="field">
                <span>负责人</span>
                <select
                  name="goalOwner"
                  value={form.ownerId}
                  onChange={(event) => setForm({ ...form, ownerId: event.target.value })}
                >
                  <option value="">我自己</option>
                  {agents.map((agent) => (
                    <option key={agent.id} value={agent.id}>
                      {agent.displayName ?? agent.name ?? agent.id}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>关联房间</span>
                <select
                  name="goalRoom"
                  value={form.roomId}
                  onChange={(event) => setForm({ ...form, roomId: event.target.value })}
                >
                  <option value="">不关联</option>
                  {rooms.map((room) => (
                    <option key={room.id} value={room.id}>
                      {room.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="field-row">
              <label className="field">
                <span>目标类型</span>
                <select
                  name="goalScope"
                  value={form.scope}
                  onChange={(event) => setForm({ ...form, scope: event.target.value })}
                >
                  <option value="agent">单 Agent 目标</option>
                  <option value="room">群聊目标</option>
                </select>
              </label>
              {form.scope === "agent" ? (
                <label className="field">
                  <span>驱动 Agent</span>
                  <select
                    name="goalAgent"
                    value={form.agentId}
                    onChange={(event) => setForm({ ...form, agentId: event.target.value })}
                  >
                    {agents.map((agent) => (
                      <option key={agent.id} value={agent.id}>
                        {agent.displayName ?? agent.name ?? agent.id}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
            </div>
            {form.scope === "agent" ? (
              <div className="field-row">
                <label className="field">
                  <span>
                    <input
                      type="checkbox"
                      checked={form.loopEnabled}
                      onChange={(event) => setForm({ ...form, loopEnabled: event.target.checked })}
                    />{" "}
                    创建后开启自主推进（仅该 Agent 本地循环）
                  </span>
                </label>
                <label className="field">
                  <span>最大轮数</span>
                  <input
                    type="number"
                    min="1"
                    max="100"
                    value={form.maxIterations}
                    onChange={(event) => setForm({ ...form, maxIterations: event.target.value })}
                  />
                </label>
                <label className="field">
                  <span>验收方式</span>
                  <select
                    value={form.verifier}
                    onChange={(event) => setForm({ ...form, verifier: event.target.value })}
                  >
                    <option value="self">Agent 自复核</option>
                    <option value="owner">负责人/人类确认</option>
                  </select>
                </label>
              </div>
            ) : null}
            <label className="field">
              <span>描述</span>
              <textarea
                name="goalDescription"
                rows={3}
                value={form.description}
                onChange={(event) => setForm({ ...form, description: event.target.value })}
              />
            </label>
            <div className="field-row">
              <label className="field">
                <span>优先级</span>
                <input
                  name="goalPriority"
                  type="number"
                  value={form.priority}
                  onChange={(event) => setForm({ ...form, priority: event.target.value })}
                />
              </label>
              <label className="field">
                <span>截止时间</span>
                <input
                  name="goalDueAt"
                  type="datetime-local"
                  value={form.dueAt}
                  onChange={(event) => setForm({ ...form, dueAt: event.target.value })}
                />
              </label>
            </div>
            <button type="submit" className="primary wide" disabled={busy}>
              {busy ? "创建中…" : "创建目标"}
            </button>
          </form>
        )}
        <div className="goals-list">
          {goals.map((goal) => (
            <button
              type="button"
              key={goal.id}
              className={`goal-list-item${goal.id === selectedId ? " active" : ""}`}
              onClick={() => setSelectedId(goal.id)}
            >
              <span className="goal-list-title">{goal.title}</span>
              <span className="goal-list-meta">
                <span className={`goal-status status-${goal.status}`}>
                  {STATUS[goal.status] ?? goal.status}
                </span>
                <span>{progressText(goal.progress)}</span>
                {goal.needsAttention ? <span className="goal-attention">需要关注</span> : null}
              </span>
              <span className="goal-progress-track" aria-hidden="true">
                <i style={{ width: `${Math.round((goal.progress?.ratio ?? 0) * 100)}%` }} />
              </span>
              {goal.dueAt ? <span className="goal-due">截止 {timeOf(goal.dueAt)}</span> : null}
            </button>
          ))}
          {!goals.length && !creating ? (
            <EmptyState
              className="compact"
              icon="org"
              title="还没有目标"
              description="创建一个长期目标，把相关任务和验收组织在一起。"
              actionLabel="新建目标"
              onAction={() => setCreating(true)}
            />
          ) : null}
        </div>
      </aside>

      <div className="goal-detail-col">
        {error ? <p className="form-error">{error}</p> : null}
        {!selected ? (
          <EmptyState
            icon="org"
            title="创建或选择一个目标"
            description="从左侧选择目标查看进度、关联任务和检查点，或新建一个目标开始规划。"
            actionLabel="新建目标"
            onAction={() => setCreating(true)}
          />
        ) : (
          <>
            <header className="goal-detail-head">
              <div>
                <span className={`goal-status status-${selected.status}`}>
                  {STATUS[selected.status] ?? selected.status}
                </span>
                <h3>{selected.title}</h3>
                <p className="muted">
                  负责人 {selected.ownerName ?? selected.ownerId ?? "未指定"} · 最后活动{" "}
                  {timeOf(selected.lastActivityAt)}
                </p>
              </div>
              {selected.canManage ? (
                <button type="button" className="primary small" onClick={() => onNewTask?.(selected.id)}>
                  <Icon name="plus" size={15} />
                  新建关联任务
                </button>
              ) : null}
            </header>

            <div className="goal-progress-card">
              <div>
                <strong>进度 {progressText(selected.progress)}</strong>
                <span className="muted">
                  进行中 {selected.progress?.active ?? 0} · 阻塞 {selected.progress?.blocked ?? 0} · 失败{" "}
                  {selected.progress?.failed ?? 0}
                </span>
              </div>
              <span
                className="goal-progress-track large"
                aria-label={`完成 ${progressText(selected.progress)}`}
              >
                <i style={{ width: `${Math.round((selected.progress?.ratio ?? 0) * 100)}%` }} />
              </span>
              {selected.progress?.total > 0 && selected.progress.done === selected.progress.total ? (
                <p className="goal-ready-note">所有关联任务已完成，可验收/可完成；目标状态仍由你显式确认。</p>
              ) : null}
            </div>

            {selected.canManage ? (
              <div className="goal-actions">
                {selected.status !== "active" && (
                  <button
                    type="button"
                    className="ghost"
                    disabled={busy}
                    onClick={() => run(() => api.updateGoal(selected.id, { status: "active" }))}
                  >
                    重新激活
                  </button>
                )}
                {selected.status === "active" && (
                  <button
                    type="button"
                    className="ghost"
                    disabled={busy}
                    onClick={() => run(() => api.updateGoal(selected.id, { status: "paused" }))}
                  >
                    暂停
                  </button>
                )}
                {selected.status !== "done" && (
                  <button
                    type="button"
                    className="ghost"
                    disabled={busy}
                    onClick={() => run(() => api.updateGoal(selected.id, { status: "done" }))}
                  >
                    标记完成
                  </button>
                )}
                {selected.status !== "abandoned" && (
                  <button
                    type="button"
                    className="ghost"
                    disabled={busy}
                    onClick={() => run(() => api.updateGoal(selected.id, { status: "abandoned" }))}
                  >
                    放弃
                  </button>
                )}
                {selected.needsAttention && (
                  <button
                    type="button"
                    className="ghost"
                    disabled={busy}
                    onClick={() => run(() => api.updateGoal(selected.id, { needsAttention: false }))}
                  >
                    标记已处理
                  </button>
                )}
                <button
                  type="button"
                  className="danger"
                  disabled={busy || openTasks.length > 0}
                  title={openTasks.length ? "完成或取消关联任务后才能删除" : "删除目标"}
                  onClick={() => {
                    if (
                      !window.confirm(
                        `删除目标「${selected.title}」？关联任务不会被删除，但会解除关联；操作不可恢复。`,
                      )
                    )
                      return;
                    run(async () => {
                      await api.deleteGoal(selected.id);
                      setSelectedId(null);
                    });
                  }}
                >
                  删除
                </button>
              </div>
            ) : null}

            <section className="goal-section">
              <h4>验收标准</h4>
              {selected.scope !== "room" && selected.agentId ? (
                <div className="goal-loop-panel card" style={{ margin: "10px 0", padding: "10px" }}>
                  <div>
                    <strong>自主推进</strong> · {selected.state ?? "idle"} · 第 {selected.iteration ?? 0} 轮
                    {selected.nextWakeAt ? ` · 下次唤醒 ${timeOf(selected.nextWakeAt)}` : ""}
                  </div>
                  {selected.lastCheckpoint ? (
                    <p className="muted">Checkpoint: {selected.lastCheckpoint}</p>
                  ) : null}
                  {selected.stallReason || selected.stopReason ? (
                    <p className="muted">原因: {selected.stallReason ?? selected.stopReason}</p>
                  ) : null}
                  {selected.canManage ? (
                    <div className="goal-actions">
                      {selected.loop?.enabled ? (
                        <button
                          type="button"
                          className="ghost small"
                          disabled={busy}
                          onClick={() => run(() => api.goalAction(selected.id, "pause"))}
                        >
                          暂停推进
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="primary small"
                          disabled={busy}
                          onClick={() => run(() => api.goalAction(selected.id, "start"))}
                        >
                          开启自主推进
                        </button>
                      )}
                      <button
                        type="button"
                        className="ghost small"
                        disabled={busy}
                        onClick={() => run(() => api.goalAction(selected.id, "tick"))}
                      >
                        立即执行一轮
                      </button>
                      <button
                        type="button"
                        className="ghost small"
                        disabled={busy}
                        onClick={() => run(() => api.goalAction(selected.id, "cancel"))}
                      >
                        取消循环
                      </button>
                    </div>
                  ) : null}
                  {runs.length ? (
                    <ul className="goal-runs">
                      {runs
                        .slice(-5)
                        .reverse()
                        .map((run, index) => (
                          <li key={`${run.finishedAt}-${index}`} className="muted">
                            #{run.iteration} · {run.status} · {String(run.checkpoint ?? "").slice(0, 120)}
                          </li>
                        ))}
                    </ul>
                  ) : null}
                </div>
              ) : null}
              <p className="goal-copy">{selected.acceptance || "未填写验收标准。"}</p>
              {selected.description ? (
                <>
                  <h4>描述</h4>
                  <p className="goal-copy">{selected.description}</p>
                </>
              ) : null}
            </section>

            <section className="goal-section">
              <h4>关联任务（{linkedTasks.length}）</h4>
              {linkedTasks.length ? (
                <div className="goal-task-list">
                  {linkedTasks.map((task) => (
                    <button
                      type="button"
                      key={task.id}
                      className="goal-task-row"
                      style={{ marginLeft: `${Math.max(0, Number(task.depth) || 0) * 16}px` }}
                      onClick={() => onOpenTask?.(task.id)}
                    >
                      <span>{task.title}</span>
                      <span className="muted">
                        {task.status} · {task.ownerName ?? task.owner ?? "未分配"}
                      </span>
                    </button>
                  ))}
                </div>
              ) : (
                <EmptyState
                  className="compact"
                  icon="tasks"
                  title="还没有关联任务"
                  description="把任务关联到这个目标后，进度会自动汇总。"
                  actionLabel="新建任务"
                  onAction={() => onNewTask?.()}
                />
              )}
            </section>

            <section className="goal-section">
              <h4>检查点</h4>
              {selected.canManage ? (
                <form
                  className="goal-checkpoint-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (!checkpoint.trim()) return;
                    run(async () => {
                      await api.addGoalCheckpoint(selected.id, checkpoint.trim());
                      setCheckpoint("");
                    });
                  }}
                >
                  <input
                    value={checkpoint}
                    onChange={(event) => setCheckpoint(event.target.value)}
                    placeholder="记录进展、决策或风险"
                  />
                  <button type="submit" className="ghost" disabled={busy || !checkpoint.trim()}>
                    添加
                  </button>
                </form>
              ) : null}
              <div className="goal-timeline">
                {(selected.checkpoints ?? []).length ? (
                  [...selected.checkpoints].reverse().map((item, index) => (
                    <div className="goal-timeline-item" key={`${item.ts}-${index}`}>
                      <time>{timeOf(item.ts)}</time>
                      <p>{item.text}</p>
                      {item.by ? <span className="muted">{item.by}</span> : null}
                    </div>
                  ))
                ) : (
                  <p className="muted">暂无检查点。</p>
                )}
              </div>
            </section>
          </>
        )}
      </div>
    </section>
  );
}
