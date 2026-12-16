import { useEffect, useState } from "react";
import { api } from "../api";
import Icon from "./Icon";
import { useDialogFocus } from "../useDialogFocus";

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
  return Number.isNaN(date.getTime()) ? ts : date.toLocaleString("zh-CN", { hour12: false });
}

function acceptanceOf(value) {
  if (!value) return null;
  if (typeof value === "string") return { text: value };
  return value;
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

function notWiredMessage(err) {
  const status = err?.status;
  if ([404, 405, 501].includes(status)) {
    return `接口尚未接线（D2a 服务端，HTTP ${status}）：${err.message}。表单内容会保留，接线后可直接提交。`;
  }
  return err?.message ?? "操作失败";
}

/** Children input: a JSON array, or one `title | description` per line. */
function parseChildSpecs(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return [];
  if (raw.startsWith("[")) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("子任务 JSON 解析失败，请检查格式");
    }
    if (!Array.isArray(parsed)) throw new Error("子任务 JSON 必须是数组");
    return parsed
      .map((item) => (typeof item === "string" ? { title: item } : item))
      .filter((item) => item && String(item.title ?? "").trim());
  }
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [title, description = ""] = line.split("|").map((part) => part.trim());
      if (!title) throw new Error("每行至少需要一个子任务标题");
      return { title, description };
    });
}

export default function TaskDetailModal({
  task: initial,
  tasks = [],
  agents = [],
  rooms = [],
  onClose,
  onOpenRoom,
  onOpenTask,
  onSaved,
}) {
  const dialogRef = useDialogFocus(onClose);
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState("");
  const [artifactKind, setArtifactKind] = useState("file");
  const [artifactRef, setArtifactRef] = useState("");
  const [artifactTitle, setArtifactTitle] = useState("");
  const [artifactBusy, setArtifactBusy] = useState(false);
  const [bindRoomId, setBindRoomId] = useState("");
  const [binding, setBinding] = useState(false);
  const [decomposeText, setDecomposeText] = useState("");
  const [verifyAgentId, setVerifyAgentId] = useState("");
  const [verifyVerdict, setVerifyVerdict] = useState("pass");
  const [verifyEvidence, setVerifyEvidence] = useState("");
  const [linkArtifactId, setLinkArtifactId] = useState("");

  useEffect(() => {
    let alive = true;
    setData(null);
    setError("");
    setActionError("");
    setNotice("");
    api
      .taskEvents(initial.id)
      .then((res) => {
        if (alive) setData(res);
      })
      .catch((err) => {
        if (alive) setError(err.message);
      });
    return () => {
      alive = false;
    };
  }, [initial.id]);

  const task = data?.task ?? initial;
  const events = data?.events ?? [];
  const artifacts = data?.artifacts ?? [];
  const checkpoints = task.checkpoints ?? [];
  const roomReady = task.roomExists !== false && Boolean(task.roomId);
  const acceptance = acceptanceOf(task.acceptance);
  const verification = task.verification ?? null;
  const parent = task.parentId ? (tasks.find((item) => item.id === task.parentId) ?? null) : null;
  const children = tasks.filter((item) => item.parentId === task.id);
  const assignee = task.assignee || task.owner || "";
  const agentChoices = agents.some((agent) => agent.id === assignee)
    ? agents
    : assignee
      ? [{ id: assignee, displayName: assignee }, ...agents]
      : agents;

  async function runAction(label, fn, message) {
    if (busy) return false;
    setBusy(label);
    setActionError("");
    setNotice("");
    try {
      await fn();
      const fresh = await api.taskEvents(task.id);
      setData(fresh);
      await onSaved?.();
      setNotice(message);
      return true;
    } catch (err) {
      setActionError(notWiredMessage(err));
      return false;
    } finally {
      setBusy("");
    }
  }

  async function decompose(event) {
    event.preventDefault();
    let childrenSpecs;
    try {
      childrenSpecs = parseChildSpecs(decomposeText);
    } catch (err) {
      setActionError(err.message);
      return;
    }
    if (!childrenSpecs.length) {
      setActionError("请至少输入一个子任务");
      return;
    }
    const ok = await runAction(
      "decompose",
      () => api.decomposeTask(task.id, { children: childrenSpecs }),
      `已提交拆解（${childrenSpecs.length} 个子任务）`,
    );
    if (ok) setDecomposeText("");
  }

  async function verify(event) {
    event.preventDefault();
    if (!verifyAgentId) {
      setActionError("请选择验证者 agent");
      return;
    }
    await runAction(
      "verify",
      () =>
        api.verifyTask(task.id, {
          agentId: verifyAgentId,
          verdict: verifyVerdict,
          evidence: verifyEvidence.trim(),
        }),
      "验证结果已提交",
    );
  }

  async function ensureRoom() {
    await runAction("room", () => api.ensureTaskRoom(task.id), "任务房间已就绪");
  }

  async function archiveRoom() {
    if (!window.confirm("归档任务房间（暂停 + 只读，不删除）？")) return;
    await runAction("archive", () => api.archiveTaskRoom(task.id), "任务房间已归档");
  }

  async function linkArtifact(event) {
    event.preventDefault();
    const artifactId = linkArtifactId.trim();
    if (!artifactId) return;
    const ok = await runAction(
      "link-artifact",
      () => api.addTaskArtifact(task.id, { artifactId }),
      "产物已关联",
    );
    if (ok) setLinkArtifactId("");
  }

  async function resolveQuestion(index) {
    try {
      await api.resolveTaskQuestion(task.id, index);
      setData(await api.taskEvents(task.id));
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal task-detail-modal"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={`任务详情：${task.title}`}
        tabIndex={-1}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="modal-head">
          <div>
            <h2>{task.title}</h2>
            <p className="muted">
              {STATUS[task.status] ?? task.status}
              {task.ownerName ? ` · ${task.ownerName}` : ""}
              {task.roomName ? ` · ${task.roomName}` : task.roomId ? " · 房间已删除" : " · 未绑定房间"}
            </p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <Icon name="close" />
          </button>
        </header>

        {error && <p className="form-error">{error}</p>}

        {!roomReady && (
          <section className="task-bind-room">
            <h3>绑定房间</h3>
            <p className="muted">这个任务原来绑定的房间已删除或未绑定；先选一个存在的房间，任务才能派发。</p>
            <form
              className="inline-form"
              onSubmit={async (event) => {
                event.preventDefault();
                if (!bindRoomId || binding) return;
                setBinding(true);
                setError("");
                try {
                  await api.updateTask(task.id, { roomId: bindRoomId });
                  await onSaved?.();
                  const res = await api.taskEvents(task.id);
                  setData(res);
                  setBindRoomId("");
                } catch (err) {
                  setError(err.message);
                } finally {
                  setBinding(false);
                }
              }}
            >
              <label className="field compact">
                <span>房间</span>
                <select value={bindRoomId} onChange={(e) => setBindRoomId(e.target.value)} required>
                  <option value="">选择房间…</option>
                  {rooms.map((room) => (
                    <option key={room.id} value={room.id}>
                      {room.name || room.id}
                    </option>
                  ))}
                </select>
              </label>
              <button type="submit" className="primary small" disabled={binding || !bindRoomId}>
                绑定
              </button>
            </form>
          </section>
        )}

        {actionError && <p className="form-error">{actionError}</p>}
        {notice && <p className="settings-saved">{notice}</p>}
        {(task.questions ?? []).length > 0 ? (
          <section className="task-detail-section">
            <h3>等待人类回答</h3>
            {(task.questions ?? []).map((question, index) => (
              <div className="task-timeline-item" key={`${question.at}-${index}`}>
                <time>{timeOf(question.at)}</time>
                <p>{question.text}</p>
                <span className="muted">{question.agentId ?? ""}</span>
                {question.answeredAt ? (
                  <span className="muted"> · 已回答 {timeOf(question.answeredAt)}</span>
                ) : (
                  <button type="button" className="text-btn" onClick={() => resolveQuestion(index)}>
                    标记已回答
                  </button>
                )}
              </div>
            ))}
          </section>
        ) : null}

        <div className="task-detail-grid">
          <section>
            <h3>图关系与验收</h3>
            <p className="task-meta">
              kind：{task.kind || "task"} · depth：{task.depth ?? 0}
              {task.assignee ? ` · 认领：${task.assignee}` : ""}
            </p>
            <p className="task-meta">
              父任务：
              {parent ? (
                <button type="button" className="ghost small" onClick={() => onOpenTask?.(parent)}>
                  {parent.title}
                </button>
              ) : task.parentId ? (
                `${task.parentId}（不可见或缺失）`
              ) : (
                "无"
              )}
            </p>
            <p className="task-meta">
              子任务：
              {children.length
                ? children.map((child) => (
                    <button
                      type="button"
                      className="ghost small"
                      key={child.id}
                      onClick={() => onOpenTask?.(child)}
                    >
                      {child.title}
                    </button>
                  ))
                : "无"}
            </p>
            {acceptance ? (
              <p className="task-meta">
                验收标准：{acceptance.text || "—"}
                {acceptance.requireArtifact ? " · 需要产物" : ""}
                {acceptance.verifier ? ` · 指定验证者：${acceptance.verifier}` : ""}
              </p>
            ) : (
              <p className="muted">未设置验收标准。</p>
            )}
            {task.artifactIds?.length > 0 && (
              <p className="task-meta">关联产物：{task.artifactIds.join("、")}</p>
            )}
            {task.verifiedAt && (
              <p className="task-meta">
                已验证：{timeOf(task.verifiedAt)} · {task.verifiedBy || "—"}
              </p>
            )}
            {verification ? (
              <div className="task-verification">
                <p className="task-meta">
                  验证结果：
                  <span className={`task-graph-badge ${verificationFailed(task) ? "danger" : ""}`}>
                    {verification.verdict || verification.result || "已记录"}
                  </span>
                </p>
                {verification.evidence && (
                  <p className="task-meta">
                    证据：
                    {typeof verification.evidence === "string"
                      ? verification.evidence
                      : JSON.stringify(verification.evidence)}
                  </p>
                )}
                {Array.isArray(verification.failures) && verification.failures.length > 0 && (
                  <ul className="task-verification-failures">
                    {verification.failures.map((failure, index) => (
                      <li key={index}>{typeof failure === "string" ? failure : JSON.stringify(failure)}</li>
                    ))}
                  </ul>
                )}
                <details>
                  <summary>原始验证记录</summary>
                  <pre>{JSON.stringify(verification, null, 2)}</pre>
                </details>
              </div>
            ) : (
              <p className="muted">还没有验证记录。</p>
            )}
          </section>

          <section>
            <h3>图操作</h3>
            <form onSubmit={decompose}>
              <label className="field">
                <span>拆解为子任务（JSON 数组，或每行 `标题 | 描述`）</span>
                <textarea
                  rows={4}
                  value={decomposeText}
                  onChange={(e) => setDecomposeText(e.target.value)}
                  placeholder={"子任务 A | 说明\n子任务 B"}
                />
              </label>
              <button type="submit" className="ghost small" disabled={Boolean(busy) || !decomposeText.trim()}>
                {busy === "decompose" ? "提交中…" : "拆解"}
              </button>
            </form>

            <form className="inline-form" onSubmit={verify}>
              <label className="field compact">
                <span>验证者 agent</span>
                <select value={verifyAgentId} onChange={(e) => setVerifyAgentId(e.target.value)}>
                  <option value="">选择 agent…</option>
                  {agentChoices.map((agent) => (
                    <option key={agent.id} value={agent.id}>
                      {agent.displayName || agent.id}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field compact">
                <span>结论</span>
                <select value={verifyVerdict} onChange={(e) => setVerifyVerdict(e.target.value)}>
                  <option value="pass">通过（pass）</option>
                  <option value="fail">不通过（fail）</option>
                </select>
              </label>
              <label className="field compact">
                <span>证据（可选）</span>
                <input value={verifyEvidence} onChange={(e) => setVerifyEvidence(e.target.value)} />
              </label>
              <button type="submit" className="ghost small" disabled={Boolean(busy)}>
                {busy === "verify" ? "提交中…" : "提交验证"}
              </button>
            </form>

            <div className="task-graph-buttons">
              <button type="button" className="ghost small" disabled={Boolean(busy)} onClick={ensureRoom}>
                {busy === "room" ? "处理中…" : "确保任务房间"}
              </button>
              <button type="button" className="ghost small" disabled={Boolean(busy)} onClick={archiveRoom}>
                {busy === "archive" ? "归档中…" : "归档任务房间"}
              </button>
            </div>

            <form className="inline-form" onSubmit={linkArtifact}>
              <label className="field compact">
                <span>关联已有产物 ID</span>
                <input value={linkArtifactId} onChange={(e) => setLinkArtifactId(e.target.value)} />
              </label>
              <button
                type="submit"
                className="ghost small"
                disabled={Boolean(busy) || !linkArtifactId.trim()}
              >
                {busy === "link-artifact" ? "关联中…" : "关联产物"}
              </button>
            </form>
          </section>

          <section>
            <h3>检查点</h3>
            {checkpoints.map((checkpoint, index) => (
              <div className="task-timeline-item" key={`${checkpoint.ts}-${index}`}>
                <time>{timeOf(checkpoint.ts)}</time>
                <p>{checkpoint.text}</p>
                <span className="muted">{checkpoint.by}</span>
              </div>
            ))}
            {!checkpoints.length && <p className="muted">还没有检查点。</p>}
          </section>

          <section>
            <h3>审计事件</h3>
            {events.map((event, index) => (
              <div className="task-timeline-item" key={`${event.ts}-${index}`}>
                <time>{timeOf(event.ts)}</time>
                <p>
                  <strong>{event.kind}</strong>
                  {event.status ? ` · ${event.status}` : ""}
                  {event.agentId ? ` · ${event.agentId}` : ""}
                </p>
                {event.text && <span className="muted">{String(event.text).slice(0, 200)}</span>}
                {event.error && <span className="form-error">{event.error}</span>}
              </div>
            ))}
            {!events.length && <p className="muted">没有 taskId 关联的审计事件。</p>}
          </section>

          <section>
            <h3>产物引用</h3>
            {artifacts.map((artifact) => (
              <div className="task-timeline-item" key={artifact.id}>
                <time>{timeOf(artifact.createdAt)}</time>
                <p>
                  <strong>{artifact.kind}</strong>
                  {artifact.title ? ` · ${artifact.title}` : ""}
                </p>
                <span className="muted">
                  {/^https?:/i.test(artifact.ref) ? (
                    <a href={artifact.ref} target="_blank" rel="noreferrer">
                      {artifact.ref}
                    </a>
                  ) : (
                    <code>{artifact.ref}</code>
                  )}
                </span>
              </div>
            ))}
            {!artifacts.length && <p className="muted">还没有登记产物。</p>}
            <form
              className="inline-form"
              onSubmit={async (event) => {
                event.preventDefault();
                if (!artifactRef.trim() || artifactBusy) return;
                setArtifactBusy(true);
                try {
                  await api.createArtifact({
                    taskId: task.id,
                    roomId: task.roomId || null,
                    kind: artifactKind,
                    ref: artifactRef.trim(),
                    title: artifactTitle.trim(),
                  });
                  setArtifactRef("");
                  setArtifactTitle("");
                  const res = await api.taskEvents(task.id);
                  setData(res);
                } catch (err) {
                  setError(err.message);
                } finally {
                  setArtifactBusy(false);
                }
              }}
            >
              <label className="field compact">
                <span>类型</span>
                <select value={artifactKind} onChange={(e) => setArtifactKind(e.target.value)}>
                  {["file", "branch", "pr", "diff", "url", "commit", "other"].map((kind) => (
                    <option key={kind} value={kind}>
                      {kind}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field compact">
                <span>引用（路径/分支/PR URL）</span>
                <input value={artifactRef} onChange={(e) => setArtifactRef(e.target.value)} required />
              </label>
              <label className="field compact">
                <span>标题（可选）</span>
                <input value={artifactTitle} onChange={(e) => setArtifactTitle(e.target.value)} />
              </label>
              <button type="submit" className="primary small" disabled={artifactBusy || !artifactRef.trim()}>
                添加
              </button>
            </form>
          </section>
        </div>

        <div className="modal-actions">
          {roomReady && onOpenRoom && (
            <button type="button" className="ghost" onClick={() => onOpenRoom(task.roomId)}>
              打开房间
            </button>
          )}
          <button type="button" className="primary" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}
