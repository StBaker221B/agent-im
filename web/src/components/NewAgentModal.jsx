import { useEffect, useState } from "react";
import Icon from "./Icon";
import { useDialogFocus } from "../useDialogFocus";
import { RUNTIME_OPTIONS } from "../runtime";

export default function NewAgentModal({
  templates,
  peers = [],
  orgHosts = [],
  busy,
  error,
  onClose,
  onCreateAgent,
}) {
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [templateIds, setTemplateIds] = useState(["generic"]);
  const templateId = templateIds[0] || "generic";
  const extraTemplateIds = templateIds.slice(1);
  const [roles, setRoles] = useState("");
  const [runtime, setRuntime] = useState("claude");
  const [driver, setDriver] = useState("gateway");
  const [model, setModel] = useState("");
  const [hermesProfile, setHermesProfile] = useState("");
  const [visibility, setVisibility] = useState("public");
  const [hostId, setHostId] = useState("local");
  const [toolsMode, setToolsMode] = useState("template");
  const [systemPrompt, setSystemPrompt] = useState("");
  const dialogRef = useDialogFocus(onClose);

  useEffect(() => {
    if (!templates.length) return;
    setTemplateIds((prev) => {
      const valid = prev.filter((id) => templates.some((t) => t.id === id));
      if (valid.length) return valid;
      return [templates.some((t) => t.id === "generic") ? "generic" : templates[0].id];
    });
  }, [templates]);

  const template = templates.find((t) => t.id === templateId) ?? templates[0] ?? null;
  const toggleTemplate = (id, checked) =>
    setTemplateIds((prev) => {
      const next = checked ? [...prev, id] : prev.filter((item) => item !== id);
      const unique = [...new Set(next)];
      return unique.length ? unique : ["generic"];
    });
  const promoteTemplate = (id) => setTemplateIds((prev) => [id, ...prev.filter((item) => item !== id)]);
  const canSubmit = username.trim() && !busy;

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="新建 agent"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="modal-head">
          <h2>新建 Agent</h2>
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
              if (canSubmit) {
                onCreateAgent({
                  username: username.trim().toLowerCase(),
                  displayName: displayName.trim(),
                  templateId,
                  templateIds,
                  roles,
                  runtime,
                  driver,
                  model,
                  hermesProfile: runtime === "hermes" ? hermesProfile.trim() || null : null,
                  visibility,
                  hostId,
                  toolsMode,
                  systemPrompt,
                });
              }
            }}
          >
            <div className="field-row">
              <label className="field">
                <span>ID（用于 @）</span>
                <input
                  name="username"
                  autoComplete="off"
                  spellCheck={false}
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="frontend-dev"
                  pattern="[a-z0-9._=\-]{1,32}"
                  title="小写字母、数字和 . _ = -"
                  autoFocus
                  required
                />
              </label>
              <label className="field">
                <span>显示名</span>
                <input
                  name="displayName"
                  autoComplete="off"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="前端助手"
                />
              </label>
            </div>
            <div className="field">
              <span>角色模板（多选；第一个勾选的为主角色，决定工具/只读优先级）</span>
              <div className="role-template-picker">
                {templates.map((t) => {
                  const selected = templateIds.includes(t.id);
                  const primary = templateId === t.id;
                  return (
                    <span key={t.id} className="role-template-item" title={t.mission}>
                      <label className="check-inline">
                        <input
                          type="checkbox"
                          name="templateIds"
                          value={t.id}
                          checked={selected}
                          onChange={(e) => toggleTemplate(t.id, e.target.checked)}
                        />
                        <span>
                          {t.name}（{t.category}）{primary ? " · 主角色" : ""}
                        </span>
                      </label>
                      {selected && !primary ? (
                        <button type="button" className="ghost small" onClick={() => promoteTemplate(t.id)}>
                          设为主角色
                        </button>
                      ) : null}
                    </span>
                  );
                })}
              </div>
              <small className="field-hint">
                可多选附加角色，合并职责/边界/知识包；冲突时主角色优先，额外角色与主角色可随时取消或切换。
              </small>
            </div>

            {template && (
              <div className="template-preview">
                <div className="template-preview-head">
                  <strong>{template.name}</strong>
                  <span>{template.mission}</span>
                </div>
                <ul>
                  {template.responsibilities.slice(0, 4).map((x) => (
                    <li key={x}>{x}</li>
                  ))}
                </ul>
                <p className="template-boundary">边界：{template.boundaries.slice(0, 3).join("；")}</p>
                <p className="template-meta">
                  工具：{(template.tools?.allow ?? []).join(" / ") || "无"} · 知识包：
                  {(template.knowledgePacks ?? []).join("、") || "无"}
                </p>
                {templateIds.length > 1 ? (
                  <p className="template-meta">
                    角色组合：
                    {templates
                      .filter((t) => templateIds.includes(t.id))
                      .map((t) => t.name)
                      .join(" + ")}
                    （主角色工具/只读优先）
                  </p>
                ) : null}
              </div>
            )}
            {templates
              .filter((t) => extraTemplateIds.includes(t.id) && t.id !== templateId)
              .map((t) => (
                <div className="template-preview compact" key={t.id}>
                  <div className="template-preview-head">
                    <strong>附加角色：{t.name}</strong>
                    <span>{t.mission}</span>
                  </div>
                  <p className="template-boundary">
                    职责：{(t.responsibilities ?? []).slice(0, 3).join("；")}
                  </p>
                  <p className="template-boundary">边界：{(t.boundaries ?? []).slice(0, 2).join("；")}</p>
                  <p className="template-meta">知识包：{(t.knowledgePacks ?? []).join("、") || "无"}</p>
                </div>
              ))}
            <div className="field-row">
              <label className="field">
                <span>驱动方式</span>
                <select name="driver" value={driver} onChange={(e) => setDriver(e.target.value)}>
                  <option value="gateway">gateway（由 Agent IM 自动启动 CLI）</option>
                  <option value="external">external（外部 Codex/Hermes/DSH 自己连接）</option>
                </select>
                <small className="field-hint">
                  external 时保存后到 Agent 设置里签发 token；任意支持 MCP/CLI/自定义命令的
                  Agent（Codex、Hermes、DSH、WorkBuddy 等）都可接入。
                </small>
              </label>

              <label className="field">
                <span>Runtime</span>
                <select name="runtime" value={runtime} onChange={(e) => setRuntime(e.target.value)}>
                  {RUNTIME_OPTIONS.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>{runtime === "claude" ? "工具权限" : "工具权限（由原生 CLI 控制）"}</span>
                <select
                  name="toolsMode"
                  value={toolsMode}
                  disabled={!["claude", "codex", "hermes", "openclaw", "dsh"].includes(runtime)}
                  onChange={(e) => setToolsMode(e.target.value)}
                >
                  <option value="template">按模板（推荐）</option>
                  <option value="full">完整工具（可写；需要时再放开）</option>
                  <option value="off">关闭工具</option>
                </select>
              </label>
            </div>
            <label className="field">
              <span>模型（可选，留空用默认）</span>
              <input
                name="model"
                autoComplete="off"
                spellCheck={false}
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder="例如 deepseek-flash / gpt-5 / claude-sonnet-5-5"
              />
            </label>
            {runtime === "hermes" ? (
              <label className="field">
                <span>Hermes profile（可选）</span>
                <input
                  name="hermesProfile"
                  autoComplete="off"
                  spellCheck={false}
                  value={hermesProfile}
                  onChange={(e) => setHermesProfile(e.target.value)}
                  placeholder="default / consultant（执行节点上已创建的 profile）"
                />
              </label>
            ) : null}
            <label className="field">
              <span>可见性</span>
              <select name="visibility" value={visibility} onChange={(e) => setVisibility(e.target.value)}>
                <option value="private">私有（仅创建者）</option>
                <option value="team">团队</option>
                <option value="public">公开（本域所有成员可访问）</option>
              </select>
            </label>
            {peers.length > 0 || orgHosts.length > 0 ? (
              <label className="field">
                <span>执行位置（仅执行 runtime/workspace；归属仍是当前创建者）</span>
                <select name="hostId" value={hostId} onChange={(e) => setHostId(e.target.value)}>
                  <option value="local">本机执行</option>
                  {orgHosts.map((host) => {
                    const disabled = host.remoteExecution === false || host.online === false;
                    return (
                      <option key={host.hostId} value={`org:${host.hostId}`} disabled={disabled}>
                        组织节点：{host.name} ({host.matrixServerName || host.hostId})
                        {host.online === false
                          ? "（离线）"
                          : host.remoteExecution === false
                            ? "（未开启远程执行）"
                            : ""}
                      </option>
                    );
                  })}
                  {peers.map((peer) => (
                    <option key={peer.nodeId} value={`peer:${peer.nodeId}`}>
                      已配对节点：{peer.name} ({peer.nodeId})
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {String(hostId).startsWith("org:") ? (
              <p className="form-note">
                执行节点使用它自己的 CLI 登录/API Key、工具与文件系统，token/额度计入执行节点；workspace
                与相对路径在执行节点本地创建，不共享本机文件；任务与环境应按执行节点准备，引用本机绝对路径会失败。
              </p>
            ) : null}
            <label className="field">
              <span>标签（逗号分隔，仅展示）</span>
              <input
                name="roles"
                autoComplete="off"
                value={roles}
                onChange={(e) => setRoles(e.target.value)}
                placeholder="例如：auth, frontend"
              />
            </label>
            <label className="field">
              <span>个人补充（追加到默认提示，可留空）</span>
              <textarea
                name="systemPrompt"
                autoComplete="off"
                value={systemPrompt}
                onChange={(e) => setSystemPrompt(e.target.value)}
                rows={3}
                placeholder="只写这个 agent 的个性化要求；角色卡和知识包会自动追加。"
              />
            </label>
            <p className="form-note">
              角色卡、角色知识包和私有 knowledge 会在运行时拼接；创建后自动开私聊。公开 agent
              同租户成员都能看到、私聊并邀请进房间；私有仅创建者可见。Agent
              始终创建在当前主机，归属当前创建者（owner）；
              {peers.length > 0 || orgHosts.length > 0
                ? "选择组织节点或已配对节点时，仅运行时与 workspace 在该主机执行/创建，Matrix 身份、房间、任务与审计仍归本机创建者；组织网络只负责通信，不集中执行 Agent。"
                : "当前没有其他可用节点，只在本地执行。"}
            </p>
            <button type="submit" className="primary wide" disabled={!canSubmit}>
              {busy ? "创建中…" : "创建并私聊"}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
