import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { api } from "../api";
import { useDialogFocus } from "../useDialogFocus";
import {
  AUTOMATION_ACTION_LABELS,
  AUTOMATION_ACTION_TYPES,
  AUTOMATION_MESSAGE_TYPES,
  AUTOMATION_OPS,
  AUTOMATION_OP_LABELS,
  AUTOMATION_RUN_STATUSES,
  AUTOMATION_RUN_STATUS_LABELS,
  AUTOMATION_TASK_EVENT_LABELS,
  AUTOMATION_TASK_EVENTS,
  AUTOMATION_TRIGGER_LABELS,
  AUTOMATION_TRIGGER_TYPES,
  actionFor,
  actionSummary,
  buildAutomationPayload,
  conditionPathHints,
  emptyAutomationForm,
  formatDate,
  ruleToForm,
  templateHints,
  triggerSummary,
} from "../automation-ui.mjs";
import Icon from "./Icon";

function labelForTrigger(type) {
  return AUTOMATION_TRIGGER_LABELS[type] ?? type;
}

function labelForAction(type) {
  return AUTOMATION_ACTION_LABELS[type] ?? type;
}

function labelForRunStatus(status) {
  return AUTOMATION_RUN_STATUS_LABELS[status] ?? status ?? "—";
}

function stepDuration(step) {
  const start = Date.parse(step?.startedAt ?? "");
  const end = Date.parse(step?.finishedAt ?? "");
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return `${Math.max(0, end - start)} ms`;
}

function roomLabel(room) {
  return `${room.name || room.id}${room.paused ? "（已暂停）" : ""}`;
}

function SecretNotice({ secret, onClose }) {
  const [copied, setCopied] = useState(false);
  const secretRef = useDialogFocus(onClose);
  const copy = async () => {
    try {
      await navigator.clipboard?.writeText(secret.secret);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="modal-backdrop automation-secret-backdrop">
      <div
        className="modal automation-secret-modal"
        ref={secretRef}
        role="dialog"
        aria-modal="true"
        aria-label="Webhook 密钥"
      >
        <header className="modal-head">
          <h2>Webhook 密钥（仅显示一次）</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭 Webhook 密钥">
            <Icon name="close" />
          </button>
        </header>
        <div className="modal-body">
          <p className="settings-note">请立即保存。关闭后无法再次查看；轮换密钥会让旧密钥立即失效。</p>
          <div className="automation-secret-field">
            <span>Public ID</span>
            <code>{secret.publicId}</code>
          </div>
          <div className="automation-secret-field">
            <span>签名密钥</span>
            <code className="automation-secret-value">{secret.secret}</code>
          </div>
          <p className="settings-note">
            接收地址：<code>POST /api/automation-hooks/{secret.publicId}</code>
          </p>
          <div className="settings-actions">
            <button type="button" className="primary" onClick={copy}>
              {copied ? "已复制" : "复制密钥"}
            </button>
            <button type="button" className="ghost" onClick={onClose}>
              我已保存，关闭
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function RunHistoryModal({ rule, onClose }) {
  const [status, setStatus] = useState("");
  const [runs, setRuns] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [retryBusy, setRetryBusy] = useState("");
  const [nextCursor, setNextCursor] = useState(null);
  const [hasMore, setHasMore] = useState(false);
  const dialogRef = useDialogFocus(onClose);

  const load = useCallback(
    async ({ append = false, cursor = null } = {}) => {
      setLoading(true);
      setError("");
      if (!append) {
        setRuns([]);
        setHasMore(false);
        setNextCursor(null);
      }
      try {
        const result = await api.automationRuns(rule.id, { status, limit: 20, cursor });
        const rows = Array.isArray(result?.runs) ? result.runs : [];
        setRuns((previous) => (append ? [...previous, ...rows] : rows));
        setHasMore(Boolean(result?.hasMore));
        setNextCursor(result?.nextCursor ?? null);
      } catch (err) {
        setError(err.message || "运行历史加载失败");
      } finally {
        setLoading(false);
      }
    },
    [rule.id, status],
  );

  useEffect(() => {
    load({ append: false, cursor: null });
  }, [load]);

  async function handleRetry(run) {
    if (retryBusy) return;
    setRetryBusy(run.id);
    setError("");
    try {
      await api.retryAutomationRun(run.id);
      await load({ append: false, cursor: null });
    } catch (err) {
      setError(err.message || "重试失败");
    } finally {
      setRetryBusy("");
    }
  }

  return (
    <div className="modal-backdrop automation-history-backdrop">
      <div
        className="modal automation-history-modal"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={`运行历史：${rule.name}`}
      >
        <header className="modal-head">
          <div>
            <h2>运行历史</h2>
            <p className="settings-note">{rule.name}</p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭运行历史">
            <Icon name="close" />
          </button>
        </header>
        <div className="modal-body">
          <div className="automation-history-toolbar">
            <label className="field compact">
              <span>状态</span>
              <select
                name="automation-run-status"
                value={status}
                onChange={(event) => setStatus(event.target.value)}
              >
                <option value="">全部状态</option>
                {AUTOMATION_RUN_STATUSES.map((value) => (
                  <option key={value} value={value}>
                    {labelForRunStatus(value)}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="ghost small"
              onClick={() => load({ append: false, cursor: null })}
            >
              刷新
            </button>
          </div>
          {error ? (
            <div className="automation-error" role="alert">
              <span>{error}</span>
              <button
                type="button"
                className="ghost small"
                onClick={() => load({ append: false, cursor: null })}
              >
                重试
              </button>
            </div>
          ) : null}
          {loading && !runs.length ? (
            <p className="automation-loading" role="status">
              正在加载运行历史…
            </p>
          ) : null}
          {!loading && !error && !runs.length ? (
            <div className="empty-state compact">
              <strong className="empty-state-title">暂无运行历史</strong>
              <p className="empty-state-desc">规则触发后会在这里显示每个步骤的结果。</p>
            </div>
          ) : null}
          <div className="automation-runs">
            {runs.map((run) => (
              <article className="automation-run-card" key={run.id}>
                <div className="automation-run-head">
                  <span className={`automation-badge status-${run.status ?? "unknown"}`}>
                    {labelForRunStatus(run.status)}
                  </span>
                  <span>{formatDate(run.createdAt)}</span>
                  <span>{run.trigger?.type ?? "trigger"}</span>
                  {run.errorCode ? <code>{run.errorCode}</code> : null}
                  {["failed", "partial", "skipped"].includes(run.status) ? (
                    <button
                      type="button"
                      className="ghost small"
                      disabled={Boolean(retryBusy)}
                      onClick={() => handleRetry(run)}
                    >
                      {retryBusy === run.id ? "重试中…" : "手动重试"}
                    </button>
                  ) : null}
                </div>
                {run.steps?.length ? (
                  <ol className="automation-step-list">
                    {run.steps.map((step) => (
                      <li key={`${run.id}-${step.index}`} className={`step-${step.status}`}>
                        <span>
                          {step.index + 1}. {labelForAction(step.actionType)}
                        </span>
                        <span>{labelForRunStatus(step.status)}</span>
                        {stepDuration(step) ? <span>{stepDuration(step)}</span> : null}
                        {step.targetSummary ? <code>{step.targetSummary}</code> : null}
                        {step.errorCode ? <code>{step.errorCode}</code> : null}
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="settings-note">没有步骤记录。</p>
                )}
              </article>
            ))}
          </div>
          {hasMore && nextCursor ? (
            <div className="settings-actions">
              <button
                type="button"
                className="ghost"
                disabled={loading}
                onClick={() => load({ append: true, cursor: nextCursor })}
              >
                {loading ? "加载中…" : "加载更多"}
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function ActionFields({ action, index, rooms, agents, goals, onChange }) {
  const type = action.type;
  const set = (key, value) => onChange({ ...action, [key]: value });
  const singleRoomSelect = (
    <label className="field compact">
      <span>目标房间</span>
      <select
        name={`automation-action-${index}-room`}
        value={action.roomId ?? ""}
        onChange={(event) => set("roomId", event.target.value)}
      >
        <option value="">请选择房间</option>
        {rooms.map((room) => (
          <option key={room.id} value={room.id}>
            {roomLabel(room)}
          </option>
        ))}
        {action.roomId && !rooms.some((room) => room.id === action.roomId) ? (
          <option value={action.roomId}>{action.roomId}</option>
        ) : null}
      </select>
    </label>
  );
  if (type === "room.message") {
    return (
      <div className="automation-action-fields">
        {singleRoomSelect}
        <label className="field compact automation-span-2">
          <span>消息模板</span>
          <textarea
            name={`automation-action-${index}-text-template`}
            rows={4}
            value={action.textTemplate ?? ""}
            onChange={(event) => set("textTemplate", event.target.value)}
            placeholder="例如：任务 {{trigger.task.title}} 已完成"
          />
        </label>
        <label className="field compact">
          <span>额外提醒成员（逗号分隔，可空）</span>
          <input
            name={`automation-action-${index}-mentions`}
            value={action.mentions ?? ""}
            onChange={(event) => set("mentions", event.target.value)}
            placeholder="@admin:localhost"
          />
        </label>
        <label className="field compact">
          <span>线程 ID（可空）</span>
          <input
            name={`automation-action-${index}-thread`}
            value={action.threadId ?? ""}
            onChange={(event) => set("threadId", event.target.value)}
            placeholder="main"
          />
        </label>
      </div>
    );
  }
  if (type === "task.create") {
    return (
      <div className="automation-action-fields">
        <label className="field compact automation-span-2">
          <span>任务标题模板</span>
          <input
            name={`automation-action-${index}-title-template`}
            value={action.titleTemplate ?? ""}
            onChange={(event) => set("titleTemplate", event.target.value)}
            placeholder="跟进：{{trigger.task.title}}"
          />
        </label>
        <label className="field compact automation-span-2">
          <span>描述模板</span>
          <textarea
            name={`automation-action-${index}-description-template`}
            rows={3}
            value={action.descriptionTemplate ?? ""}
            onChange={(event) => set("descriptionTemplate", event.target.value)}
          />
        </label>
        <label className="field compact automation-span-2">
          <span>验收标准模板</span>
          <textarea
            name={`automation-action-${index}-acceptance-template`}
            rows={2}
            value={action.acceptanceTemplate ?? ""}
            onChange={(event) => set("acceptanceTemplate", event.target.value)}
          />
        </label>
        {singleRoomSelect}
        <label className="field compact">
          <span>负责人（Agent/用户 ID，可空）</span>
          <input
            name={`automation-action-${index}-owner`}
            value={action.ownerId ?? ""}
            onChange={(event) => set("ownerId", event.target.value)}
            list={`automation-action-${index}-owners`}
          />
          <datalist id={`automation-action-${index}-owners`}>
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.displayName || agent.name || agent.id}
              </option>
            ))}
          </datalist>
        </label>
        <label className="field compact">
          <span>关联目标（可空）</span>
          <select
            name={`automation-action-${index}-goal`}
            value={action.goalId ?? ""}
            onChange={(event) => set("goalId", event.target.value)}
          >
            <option value="">不关联目标</option>
            {goals.map((goal) => (
              <option key={goal.id} value={goal.id}>
                {goal.title}
              </option>
            ))}
          </select>
        </label>
        <label className="field compact">
          <span>优先级</span>
          <input
            type="number"
            name={`automation-action-${index}-priority`}
            min="-1000"
            max="1000"
            value={action.priority ?? "0"}
            onChange={(event) => set("priority", event.target.value)}
          />
        </label>
        <label className="field compact">
          <span>到期时间模板（可空）</span>
          <input
            name={`automation-action-${index}-due`}
            value={action.dueAtTemplate ?? ""}
            onChange={(event) => set("dueAtTemplate", event.target.value)}
            placeholder="ISO 时间或模板"
          />
        </label>
        <label className="checkbox-field automation-span-2">
          <input
            type="checkbox"
            name={`automation-action-${index}-dispatch-now`}
            checked={Boolean(action.dispatchNow)}
            onChange={(event) => set("dispatchNow", event.target.checked)}
          />
          <span>创建后立即派发（需负责人且满足派发条件）</span>
        </label>
      </div>
    );
  }
  if (type === "task.dispatch") {
    return (
      <div className="automation-action-fields">
        <label className="field compact">
          <span>任务 ID（任务事件触发时可留空）</span>
          <input
            name={`automation-action-${index}-task-id`}
            value={action.taskId ?? ""}
            onChange={(event) => set("taskId", event.target.value)}
          />
        </label>
        <label className="field compact">
          <span>派给 Agent（可空，保持原负责人）</span>
          <select
            name={`automation-action-${index}-agent`}
            value={action.agentId ?? ""}
            onChange={(event) => set("agentId", event.target.value)}
          >
            <option value="">保持原负责人</option>
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.displayName || agent.name || agent.id}
              </option>
            ))}
          </select>
        </label>
      </div>
    );
  }
  if (type === "agent.wake") {
    return (
      <div className="automation-action-fields">
        <label className="field compact">
          <span>目标 Agent</span>
          <select
            name={`automation-action-${index}-wake-agent`}
            value={action.agentId ?? ""}
            onChange={(event) => set("agentId", event.target.value)}
          >
            <option value="">请选择 Agent</option>
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.displayName || agent.name || agent.id}
              </option>
            ))}
          </select>
        </label>
        {singleRoomSelect}
        <label className="field compact automation-span-2">
          <span>内部提示模板（可空）</span>
          <textarea
            name={`automation-action-${index}-prompt-template`}
            rows={3}
            value={action.promptTemplate ?? ""}
            onChange={(event) => set("promptTemplate", event.target.value)}
          />
        </label>
      </div>
    );
  }
  return (
    <div className="automation-action-fields">
      <label className="field compact automation-span-2">
        <span>出站 URL 模板</span>
        <input
          name={`automation-action-${index}-url-template`}
          value={action.urlTemplate ?? ""}
          onChange={(event) => set("urlTemplate", event.target.value)}
          placeholder="https://example.com/hook"
        />
      </label>
      <label className="field compact automation-span-2">
        <span>JSON body 模板</span>
        <textarea
          name={`automation-action-${index}-body-template`}
          rows={4}
          value={action.bodyTemplate ?? "{}"}
          onChange={(event) => set("bodyTemplate", event.target.value)}
        />
      </label>
      <label className="checkbox-field automation-span-2">
        <input
          type="checkbox"
          name={`automation-action-${index}-allow-sensitive`}
          checked={Boolean(action.allowSensitivePayload)}
          onChange={(event) => set("allowSensitivePayload", event.target.checked)}
        />
        <span>允许模板读取任务标题/描述、消息正文等敏感字段（默认禁止）</span>
      </label>
    </div>
  );
}

function RuleEditorModal({ rule, data, onClose, onSaved }) {
  const [form, setForm] = useState(() => (rule ? ruleToForm(rule) : emptyAutomationForm()));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const dialogRef = useDialogFocus(onClose);
  const idPrefix = useId();
  const rooms = useMemo(() => data?.rooms ?? [], [data?.rooms]);
  const agents = useMemo(() => data?.agents ?? [], [data?.agents]);
  const goals = useMemo(() => data?.goals ?? [], [data?.goals]);

  const updateField = (key, value) => {
    setError("");
    setForm((previous) => ({ ...previous, [key]: value }));
  };
  const updateCondition = (index, patch) =>
    setForm((previous) => ({
      ...previous,
      conditions: previous.conditions.map((row, rowIndex) =>
        rowIndex === index ? { ...row, ...patch } : row,
      ),
    }));
  const updateAction = (index, next) =>
    setForm((previous) => ({
      ...previous,
      actions: previous.actions.map((row, rowIndex) => (rowIndex === index ? next : row)),
    }));

  const submit = async (event) => {
    event.preventDefault();
    if (saving) return;
    setError("");
    let payload;
    try {
      payload = buildAutomationPayload(form);
    } catch (err) {
      setError(err.message);
      return;
    }
    setSaving(true);
    try {
      const result = rule
        ? await api.updateAutomation(rule.id, payload)
        : await api.createAutomation(payload);
      onSaved(result, Boolean(rule));
    } catch (err) {
      setError(err.message || "保存规则失败");
    } finally {
      setSaving(false);
    }
  };

  const hints = conditionPathHints(form.triggerType);
  const placeholders = templateHints(form.triggerType);
  const roomsValue = Array.isArray(form.triggerRoomIds) ? form.triggerRoomIds : [];

  return (
    <div className="modal-backdrop automation-editor-backdrop">
      <div
        className="modal automation-editor-modal"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={rule ? `编辑规则：${rule.name}` : "新建自动化规则"}
      >
        <header className="modal-head">
          <div>
            <h2>{rule ? "编辑自动化规则" : "新建自动化规则"}</h2>
            <p className="settings-note">按「当 / 且 / 则」配置；保存时前后端都会校验。</p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭规则编辑">
            <Icon name="close" />
          </button>
        </header>
        <div className="modal-body">
          {error ? (
            <p className="form-error" role="alert">
              {error}
            </p>
          ) : null}
          <form
            className="automation-editor-form"
            onSubmit={submit}
            noValidate
            aria-busy={saving || undefined}
          >
            <fieldset className="settings-fieldset" disabled={saving}>
              <legend>基本信息</legend>
              <div className="automation-form-grid">
                <label className="field compact automation-span-2">
                  <span>规则名称</span>
                  <input
                    name="automation-name"
                    required
                    maxLength={120}
                    value={form.name}
                    onChange={(event) => updateField("name", event.target.value)}
                    placeholder="例如：任务完成通知"
                  />
                </label>
                <label className="field compact automation-span-2">
                  <span>说明（可空）</span>
                  <textarea
                    name="automation-description"
                    rows={2}
                    maxLength={2000}
                    value={form.description}
                    onChange={(event) => updateField("description", event.target.value)}
                  />
                </label>
                <label className="checkbox-field">
                  <input
                    type="checkbox"
                    name="automation-enabled"
                    checked={form.enabled}
                    onChange={(event) => updateField("enabled", event.target.checked)}
                  />
                  <span>创建后启用</span>
                </label>
              </div>
            </fieldset>

            <fieldset className="settings-fieldset" disabled={saving}>
              <legend>当（触发器）</legend>
              <div className="automation-form-grid">
                <label className="field compact">
                  <span>触发类型</span>
                  <select
                    name="automation-trigger-type"
                    value={form.triggerType}
                    onChange={(event) => updateField("triggerType", event.target.value)}
                  >
                    {AUTOMATION_TRIGGER_TYPES.map((type) => (
                      <option key={type} value={type}>
                        {labelForTrigger(type)}
                      </option>
                    ))}
                  </select>
                </label>
                {form.triggerType === "schedule" ? (
                  <>
                    <label className="field compact">
                      <span>调度方式</span>
                      <select
                        name="automation-schedule-mode"
                        value={form.scheduleMode}
                        onChange={(event) => updateField("scheduleMode", event.target.value)}
                      >
                        <option value="interval">固定间隔</option>
                        <option value="cron">cron 表达式</option>
                      </select>
                    </label>
                    {form.scheduleMode === "cron" ? (
                      <>
                        <label className="field compact">
                          <span>cron（5 段：分 时 日 月 周）</span>
                          <input
                            name="automation-cron"
                            value={form.cron}
                            onChange={(event) => updateField("cron", event.target.value)}
                            placeholder="0 9 * * *"
                            spellCheck={false}
                          />
                        </label>
                        <label className="field compact">
                          <span>时区（IANA，可空=本地）</span>
                          <input
                            name="automation-timezone"
                            value={form.timezone}
                            onChange={(event) => updateField("timezone", event.target.value)}
                            placeholder="Asia/Shanghai"
                            spellCheck={false}
                          />
                        </label>
                      </>
                    ) : (
                      <label className="field compact">
                        <span>间隔（分钟，1–525600）</span>
                        <input
                          type="number"
                          name="automation-interval"
                          min="1"
                          max="525600"
                          value={form.intervalMinutes}
                          onChange={(event) => updateField("intervalMinutes", event.target.value)}
                        />
                      </label>
                    )}
                    <p className="settings-note automation-span-2">
                      {form.scheduleMode === "cron"
                        ? "cron 使用标准 5 段语法，与后端任务调度一致；时区留空使用服务器本地时区。"
                        : "长停机后只补当前/最新槽位，不会连续补发历史分钟。"}
                    </p>
                  </>
                ) : null}
                {form.triggerType === "task" ? (
                  <>
                    <div className="field compact automation-span-2">
                      <span>任务事件</span>
                      <div className="automation-check-grid">
                        {AUTOMATION_TASK_EVENTS.map((eventName) => (
                          <label className="checkbox-field" key={eventName}>
                            <input
                              type="checkbox"
                              name={`automation-task-event-${eventName}`}
                              checked={form.taskEvents.includes(eventName)}
                              onChange={(event) =>
                                updateField(
                                  "taskEvents",
                                  event.target.checked
                                    ? [...form.taskEvents, eventName]
                                    : form.taskEvents.filter((item) => item !== eventName),
                                )
                              }
                            />
                            <span>{AUTOMATION_TASK_EVENT_LABELS[eventName]}</span>
                          </label>
                        ))}
                      </div>
                    </div>
                    <label className="field compact automation-span-2">
                      <span>限定房间（可多选，Ctrl/⌘ 选择；留空=全部）</span>
                      <select
                        name="automation-trigger-rooms"
                        multiple
                        className="automation-multi"
                        value={roomsValue}
                        onChange={(event) =>
                          updateField(
                            "triggerRoomIds",
                            [...event.target.selectedOptions].map((option) => option.value),
                          )
                        }
                      >
                        {rooms.map((room) => (
                          <option key={room.id} value={room.id}>
                            {roomLabel(room)}
                          </option>
                        ))}
                      </select>
                    </label>
                  </>
                ) : null}
                {form.triggerType === "message" ? (
                  <>
                    <label className="field compact automation-span-2">
                      <span>限定房间（可多选；留空=全部）</span>
                      <select
                        name="automation-trigger-rooms"
                        multiple
                        className="automation-multi"
                        value={roomsValue}
                        onChange={(event) =>
                          updateField(
                            "triggerRoomIds",
                            [...event.target.selectedOptions].map((option) => option.value),
                          )
                        }
                      >
                        {rooms.map((room) => (
                          <option key={room.id} value={room.id}>
                            {roomLabel(room)}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="field compact automation-span-2">
                      <span>关键字（逗号分隔；留空=任意文本）</span>
                      <input
                        name="automation-message-keywords"
                        value={form.messageKeywords}
                        onChange={(event) => updateField("messageKeywords", event.target.value)}
                        placeholder="deploy, 发布"
                      />
                    </label>
                    <label className="field compact">
                      <span>发送者类型</span>
                      <select
                        name="automation-message-sender-kind"
                        value={form.messageSenderKind}
                        onChange={(event) => updateField("messageSenderKind", event.target.value)}
                      >
                        <option value="">任意</option>
                        <option value="human">人类</option>
                        <option value="agent">Agent</option>
                        <option value="system">系统</option>
                      </select>
                    </label>
                    <label className="field compact">
                      <span>消息类型</span>
                      <select
                        name="automation-message-msgtype"
                        value={form.messageMsgtype}
                        onChange={(event) => updateField("messageMsgtype", event.target.value)}
                      >
                        <option value="">任意</option>
                        {AUTOMATION_MESSAGE_TYPES.map((type) => (
                          <option key={type} value={type}>
                            {type}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="field compact automation-span-2">
                      <span>被 @ 成员 ID（逗号分隔，可空）</span>
                      <input
                        name="automation-message-mentions"
                        value={form.messageMentionIds}
                        onChange={(event) => updateField("messageMentionIds", event.target.value)}
                        placeholder="@admin:localhost"
                      />
                    </label>
                  </>
                ) : null}
                {form.triggerType === "webhook" ? (
                  <>
                    <label className="field compact">
                      <span>最大请求体（字节，1024–65536）</span>
                      <input
                        type="number"
                        name="automation-webhook-max-bytes"
                        min="1024"
                        max="65536"
                        value={form.webhookMaxBytes}
                        onChange={(event) => updateField("webhookMaxBytes", event.target.value)}
                      />
                    </label>
                    <p className="settings-note automation-span-2">
                      保存后生成不可猜测的 Public ID 与 HMAC
                      secret（仅响应显示一次）。切换走该触发器会删除密钥。
                    </p>
                  </>
                ) : null}
              </div>
            </fieldset>

            <fieldset className="settings-fieldset" disabled={saving}>
              <legend>且（条件，全部满足；可留空）</legend>
              <p className="settings-note">
                允许字段：{hints.join("、")}
                {form.triggerType === "webhook" ? "，以及 trigger.webhook.payload.&lt;字段&gt;" : ""}
              </p>
              {form.conditions.map((condition, index) => (
                <div className="automation-condition-row" key={`condition-${index}`}>
                  <label className="field compact">
                    <span>字段</span>
                    <input
                      name="automation-condition-path"
                      list={`${idPrefix}-condition-paths`}
                      value={condition.path}
                      onChange={(event) => updateCondition(index, { path: event.target.value })}
                      placeholder="trigger.task.status"
                      spellCheck={false}
                    />
                  </label>
                  <label className="field compact">
                    <span>操作符</span>
                    <select
                      name="automation-condition-op"
                      value={condition.op}
                      onChange={(event) => updateCondition(index, { op: event.target.value })}
                    >
                      {AUTOMATION_OPS.map((op) => (
                        <option key={op} value={op}>
                          {AUTOMATION_OP_LABELS[op] ?? op}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field compact">
                    <span>值</span>
                    {condition.op === "exists" ? (
                      <select
                        name="automation-condition-value"
                        value={condition.value}
                        onChange={(event) => updateCondition(index, { value: event.target.value })}
                      >
                        <option value="true">存在</option>
                        <option value="false">不存在</option>
                      </select>
                    ) : (
                      <input
                        name="automation-condition-value"
                        value={condition.value}
                        onChange={(event) => updateCondition(index, { value: event.target.value })}
                        placeholder={condition.op === "in" ? "值1, 值2" : "比较值"}
                      />
                    )}
                  </label>
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() =>
                      setForm((previous) => ({
                        ...previous,
                        conditions: previous.conditions.filter((_, rowIndex) => rowIndex !== index),
                      }))
                    }
                    aria-label={`移除第 ${index + 1} 个条件`}
                  >
                    移除
                  </button>
                </div>
              ))}
              <datalist id={`${idPrefix}-condition-paths`}>
                {[...hints, ...(form.triggerType === "webhook" ? ["trigger.webhook.payload.field"] : [])].map(
                  (path) => (
                    <option key={path} value={path} />
                  ),
                )}
              </datalist>
              <button
                type="button"
                className="ghost small automation-add-condition"
                onClick={() =>
                  setForm((previous) => ({
                    ...previous,
                    conditions: [
                      ...previous.conditions,
                      {
                        path: conditionPathHints(previous.triggerType)[0] ?? "rule.name",
                        op: "eq",
                        value: "",
                      },
                    ],
                  }))
                }
              >
                ＋ 添加条件
              </button>
            </fieldset>

            <fieldset className="settings-fieldset" disabled={saving}>
              <legend>则（动作，按顺序执行）</legend>
              <p className="settings-note">
                可用模板占位符：{placeholders.join("、")}。条件或模板失败时不会执行后续动作。
              </p>
              {form.actions.map((action, index) => (
                <section className="automation-action-row" key={`action-${index}`}>
                  <div className="automation-action-head">
                    <strong>动作 {index + 1}</strong>
                    <label className="field compact">
                      <span>动作类型</span>
                      <select
                        name={`automation-action-${index}-type`}
                        value={action.type}
                        onChange={(event) =>
                          updateAction(
                            index,
                            actionFor(event.target.value, { ...action, type: event.target.value }),
                          )
                        }
                      >
                        {AUTOMATION_ACTION_TYPES.map((type) => (
                          <option key={type} value={type}>
                            {labelForAction(type)}
                          </option>
                        ))}
                      </select>
                    </label>
                    <button
                      type="button"
                      className="ghost small"
                      onClick={() =>
                        setForm((previous) => ({
                          ...previous,
                          actions: previous.actions.filter((_, rowIndex) => rowIndex !== index),
                        }))
                      }
                      disabled={form.actions.length <= 1}
                      aria-label={`移除第 ${index + 1} 个动作`}
                    >
                      移除
                    </button>
                  </div>
                  <ActionFields
                    action={action}
                    index={index}
                    rooms={rooms}
                    agents={agents}
                    goals={goals}
                    onChange={(next) => updateAction(index, next)}
                  />
                </section>
              ))}
              <button
                type="button"
                className="ghost small automation-add-action"
                onClick={() =>
                  setForm((previous) => ({
                    ...previous,
                    actions: [...previous.actions, actionFor("room.message")],
                  }))
                }
                disabled={form.actions.length >= 10}
              >
                ＋ 添加动作
              </button>
            </fieldset>

            <div className="settings-actions automation-editor-actions">
              <button type="button" className="ghost" onClick={onClose} disabled={saving}>
                取消
              </button>
              <button type="submit" className="primary automation-save">
                {saving ? "保存中…" : rule ? "保存修改" : "创建规则"}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}

export default function AutomationSettings({ data }) {
  const [rules, setRules] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [message, setMessage] = useState(null);
  const [triggerFilter, setTriggerFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [editor, setEditor] = useState(null);
  const [historyRule, setHistoryRule] = useState(null);
  const [secret, setSecret] = useState(null);
  const [busyId, setBusyId] = useState("");
  const [dryRun, setDryRun] = useState(null);
  const [dryRunBusy, setDryRunBusy] = useState("");

  const loadRules = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const result = await api.automations();
      const base = Array.isArray(result?.automations) ? result.automations : [];
      const withRuns = await Promise.all(
        base.map(async (rule) => {
          try {
            const runResult = await api.automationRuns(rule.id, { limit: 1 });
            return { ...rule, latestRun: runResult?.runs?.[0] ?? null };
          } catch {
            return { ...rule, latestRun: null };
          }
        }),
      );
      setRules(withRuns);
    } catch (err) {
      setRules([]);
      setError(err.message || "自动化规则加载失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadRules();
  }, [loadRules]);

  const visibleRules = useMemo(
    () =>
      rules.filter(
        (rule) =>
          (!triggerFilter || rule.trigger?.type === triggerFilter) &&
          (statusFilter === "all" ||
            (statusFilter === "enabled" && rule.enabled) ||
            (statusFilter === "disabled" && !rule.enabled)),
      ),
    [rules, statusFilter, triggerFilter],
  );
  const enabledCount = rules.filter((rule) => rule.enabled).length;
  const latestFailedCount = rules.filter((rule) => rule.latestRun?.status === "failed").length;

  const handleSaved = async (result, wasEdit) => {
    setEditor(null);
    const automation = result?.automation;
    if (result?.webhookSecret) {
      setSecret({
        secret: result.webhookSecret,
        publicId: result.webhookPublicId ?? automation?.trigger?.config?.publicId ?? "",
      });
    }
    setMessage({ kind: "ok", text: wasEdit ? "规则已更新" : "规则已创建" });
    await loadRules();
  };

  const handleDryRun = async (rule) => {
    setDryRunBusy(rule.id);
    setMessage(null);
    try {
      const preview = await api.dryRunAutomation(rule.id);
      setDryRun({ ...preview, ruleName: preview.ruleName ?? rule.name });
    } catch (err) {
      setMessage({ kind: "error", text: err.message || "试运行失败" });
    } finally {
      setDryRunBusy("");
    }
  };

  const handleToggle = async (rule) => {
    setBusyId(rule.id);
    setMessage(null);
    try {
      await api.updateAutomation(rule.id, { enabled: !rule.enabled });
      setMessage({ kind: "ok", text: `规则「${rule.name}」已${rule.enabled ? "停用" : "启用"}` });
      await loadRules();
    } catch (err) {
      setMessage({ kind: "error", text: err.message || "启停规则失败" });
    } finally {
      setBusyId("");
    }
  };

  const handleRotate = async (rule) => {
    if (
      !window.confirm(`轮换规则「${rule.name}」的 Webhook 密钥？旧密钥会立即失效，调用方需要改用新密钥。`)
    ) {
      return;
    }
    setBusyId(rule.id);
    setMessage(null);
    try {
      const result = await api.rotateAutomationWebhookSecret(rule.id);
      setSecret({
        secret: result.webhookSecret,
        publicId:
          result.webhookPublicId ??
          result.automation?.trigger?.config?.publicId ??
          rule.trigger?.config?.publicId ??
          "",
      });
      setMessage({ kind: "ok", text: `已轮换「${rule.name}」的 Webhook 密钥` });
      await loadRules();
    } catch (err) {
      setMessage({ kind: "error", text: err.message || "轮换 Webhook 密钥失败" });
    } finally {
      setBusyId("");
    }
  };

  const handleDelete = async (rule) => {
    if (!window.confirm(`删除规则「${rule.name}」？删除后立即停止触发，运行历史仍会保留；此操作不可撤销。`)) {
      return;
    }
    setBusyId(rule.id);
    setMessage(null);
    try {
      await api.deleteAutomation(rule.id);
      setMessage({ kind: "ok", text: `已删除规则「${rule.name}」` });
      await loadRules();
    } catch (err) {
      setMessage({ kind: "error", text: err.message || "删除规则失败" });
    } finally {
      setBusyId("");
    }
  };

  return (
    <div
      className="settings-section automation-settings"
      id="settings-automations"
      data-settings-section="settings-automations"
    >
      <div className="automation-heading">
        <div>
          <h3>自动化规则</h3>
          <p className="settings-note">
            当事件发生且条件满足时，自动执行消息、任务、Agent 唤醒或 Webhook 动作。仅管理员可管理。
          </p>
        </div>
        <button
          type="button"
          className="primary small automation-create"
          onClick={() => setEditor({ rule: null })}
        >
          <Icon name="plus" size={15} /> 新建规则
        </button>
      </div>

      {secret ? <SecretNotice secret={secret} onClose={() => setSecret(null)} /> : null}
      {editor ? (
        <RuleEditorModal
          rule={editor.rule}
          data={data}
          onClose={() => setEditor(null)}
          onSaved={handleSaved}
        />
      ) : null}
      {historyRule ? <RunHistoryModal rule={historyRule} onClose={() => setHistoryRule(null)} /> : null}

      <div className="automation-summary">
        <span>
          启用 <strong>{enabledCount}</strong> / 共 <strong>{rules.length}</strong> 条
        </span>
        <span className={latestFailedCount ? "automation-failed-count" : ""}>
          最近运行失败 <strong>{latestFailedCount}</strong> 条
        </span>
      </div>

      <div className="automation-filters">
        <label className="field compact">
          <span>触发器</span>
          <select
            name="automation-trigger-filter"
            value={triggerFilter}
            onChange={(event) => setTriggerFilter(event.target.value)}
          >
            <option value="">全部触发器</option>
            {AUTOMATION_TRIGGER_TYPES.map((type) => (
              <option key={type} value={type}>
                {labelForTrigger(type)}
              </option>
            ))}
          </select>
        </label>
        <label className="field compact">
          <span>规则状态</span>
          <select
            name="automation-status-filter"
            value={statusFilter}
            onChange={(event) => setStatusFilter(event.target.value)}
          >
            <option value="all">全部</option>
            <option value="enabled">已启用</option>
            <option value="disabled">已停用</option>
          </select>
        </label>
        <button type="button" className="ghost small" onClick={loadRules} disabled={loading}>
          刷新
        </button>
      </div>

      {message ? (
        <p
          className={message.kind === "error" ? "form-error" : "settings-saved"}
          role={message.kind === "error" ? "alert" : "status"}
        >
          {message.text}
        </p>
      ) : null}

      {error ? (
        <div className="automation-error" role="alert">
          <span>加载失败：{error}</span>
          <button type="button" className="ghost small" onClick={loadRules}>
            重试
          </button>
        </div>
      ) : null}

      {loading && !rules.length ? (
        <div className="automation-skeletons" role="status" aria-label="正在加载自动化规则">
          <span className="automation-loading">正在加载自动化规则…</span>
          {[0, 1, 2].map((row) => (
            <div className="automation-skeleton" key={row} aria-hidden="true" />
          ))}
        </div>
      ) : null}

      {!loading && !error && rules.length === 0 ? (
        <div className="empty-state compact automation-empty">
          <span className="empty-state-icon" aria-hidden="true">
            <Icon name="activity" size={22} />
          </span>
          <strong className="empty-state-title">还没有自动化规则</strong>
          <p className="empty-state-desc">从定时提醒、任务完成通知或入站 Webhook 开始创建第一条规则。</p>
          <div className="empty-state-actions">
            <button type="button" className="primary small" onClick={() => setEditor({ rule: null })}>
              <Icon name="plus" size={15} /> 新建规则
            </button>
          </div>
        </div>
      ) : null}

      {!loading && rules.length > 0 && visibleRules.length === 0 ? (
        <div className="empty-state compact automation-filter-empty">
          <strong className="empty-state-title">没有匹配的规则</strong>
          <p className="empty-state-desc">调整触发器或启用状态筛选后再试。</p>
        </div>
      ) : null}

      {dryRun ? (
        <div className="settings-note" role="status">
          <p>
            <strong>试运行（不产生副作用）：{dryRun.ruleName}</strong>{" "}
            <button type="button" className="ghost small" onClick={() => setDryRun(null)}>
              关闭
            </button>
          </p>
          <p>
            条件匹配：{dryRun.conditions?.matched ? "是" : "否"} · 可运行：{dryRun.wouldRun ? "是" : "否"}
            {dryRun.warnings?.length ? ` · 提示：${dryRun.warnings.join(", ")}` : ""}
          </p>
          <p>
            动作预览：
            {(dryRun.actions ?? [])
              .map(
                (action) =>
                  `${action.index + 1}. ${labelForAction(action.type)}${action.summary ? `（${action.summary}）` : ""}`,
              )
              .join("；") || "无"}
          </p>
        </div>
      ) : null}

      {visibleRules.length > 0 ? (
        <div className="automation-list">
          {visibleRules.map((rule) => {
            const busy = busyId === rule.id;
            const publicId = rule.trigger?.type === "webhook" ? rule.trigger.config?.publicId : null;
            return (
              <article className="automation-card" key={rule.id} data-automation-id={rule.id}>
                <div className="automation-card-head">
                  <div className="automation-card-title">
                    <strong>{rule.name}</strong>
                    <span className={`automation-badge ${rule.enabled ? "enabled" : "disabled"}`}>
                      {rule.enabled ? "已启用" : "已停用"}
                    </span>
                    <span className="automation-badge neutral">{labelForTrigger(rule.trigger?.type)}</span>
                  </div>
                  <button
                    type="button"
                    className={`automation-switch${rule.enabled ? " on" : ""}`}
                    role="switch"
                    aria-checked={Boolean(rule.enabled)}
                    aria-label={`${rule.enabled ? "停用" : "启用"}规则 ${rule.name}`}
                    disabled={busy}
                    onClick={() => handleToggle(rule)}
                  >
                    {rule.enabled ? "停用" : "启用"}
                  </button>
                </div>
                {rule.description ? <p className="automation-description">{rule.description}</p> : null}
                <dl className="automation-card-facts">
                  <div>
                    <dt>触发</dt>
                    <dd>{triggerSummary(rule)}</dd>
                  </div>
                  <div>
                    <dt>动作</dt>
                    <dd>
                      {(rule.actions ?? []).map((action, index) => (
                        <span className="automation-action-chip" key={`${rule.id}-action-${index}`}>
                          {actionSummary(action)}
                        </span>
                      ))}
                    </dd>
                  </div>
                  <div>
                    <dt>最近运行</dt>
                    <dd>
                      {rule.latestRun ? (
                        <span className="automation-latest-run">
                          <span className={`automation-badge status-${rule.latestRun.status}`}>
                            {labelForRunStatus(rule.latestRun.status)}
                          </span>
                          <span>{formatDate(rule.latestRun.createdAt)}</span>
                          {rule.latestRun.errorCode ? <code>{rule.latestRun.errorCode}</code> : null}
                        </span>
                      ) : (
                        <span className="muted">暂无运行</span>
                      )}
                    </dd>
                  </div>
                  {publicId ? (
                    <div>
                      <dt>Public ID</dt>
                      <dd>
                        <code className="automation-public-id">{publicId}</code>
                      </dd>
                    </div>
                  ) : null}
                </dl>
                <div className="automation-card-actions">
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() => setEditor({ rule })}
                    disabled={busy}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() => handleDryRun(rule)}
                    disabled={busy || Boolean(dryRunBusy)}
                  >
                    {dryRunBusy === rule.id ? "试运行中…" : "试运行"}
                  </button>
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() => setHistoryRule(rule)}
                    disabled={busy}
                  >
                    运行历史
                  </button>
                  {publicId ? (
                    <button
                      type="button"
                      className="ghost small"
                      onClick={() => handleRotate(rule)}
                      disabled={busy}
                    >
                      轮换密钥
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="danger small"
                    onClick={() => handleDelete(rule)}
                    disabled={busy}
                  >
                    删除
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
