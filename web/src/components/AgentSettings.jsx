import { useEffect, useState } from "react";
import KnowledgeManager from "./KnowledgeManager.jsx";
import DmSupervisionPanel from "./DmSupervisionPanel.jsx";
import Avatar from "./Avatar";
import { api } from "../api";
import { runtimeLabel } from "../runtime";
import {
  initialToolsMode,
  toolGateRuntimeSupported,
  toolsModeRuntimeSupported,
} from "../agent-settings-model.mjs";
import { mergeRolePreview } from "../lib/role-template-preview.mjs";

const WAKE_OPTIONS = [
  { value: "human_all", label: "人类消息全部判断（默认）" },
  { value: "mention_only", label: "只在被 @ 时回复" },
  { value: "mention_or_reply", label: "被 @ 或回复时判断" },
  { value: "ambient", label: "只响应 @/回复/任务（ambient）" },
  { value: "routed", label: "人类消息只由一个 routed agent 接（routed）" },
  { value: "all", label: "所有消息都判断" },
  { value: "digest", label: "只收摘要" },
];

const HELP = {
  displayName: "房间列表、消息和 Agent 目录里显示的名字。",
  tags: "自由文本标签。会作为 @ 别名、Agent Card 的技能/搜索关键词；不是权限。可手输，也可从建议里选。",
  template:
    "主模板决定角色卡、默认工具/只读优先级；可多选附加角色模板合并职责/边界/知识包（冲突以主模板为准）。",
  wake: "单选：决定哪些消息会唤醒它。human_all 最主动；mention_only / ambient 最安静。",
  status: "暂停后仍能收到消息，但不会启动新的 turn。",
  cooldown: "ambient 自动唤醒的冷却时间；直接 @ 和回复不受影响。",
  maxTurns: "ambient 自动唤醒的每小时上限；直接 @ 和回复不受影响。0 = 不限。",
  toolsMode:
    "工具由角色决定：coder/lead 可写，reviewer/verifier/committer 只读；Claude 使用角色的工具列表，Codex/DSH 映射为 sandbox/permission mode。旧值 full 为兼容保留；开启「完全权限」会忽略角色工具/沙箱限制。",
  toolGate: "Claude/Codex CLI 的执行前门禁；高危工具需要人类批准。开启完全权限时门禁不生效。",
  fullAccess:
    "完全权限（danger）：不设 Codex/DSH 沙箱，可读写任意文件、联网、运行任意命令；reviewer 的只读角色和 ro 租约不再强制。只给可信 agent 开。",
  workspaceOnly:
    "开启后，门禁还会拒绝 Read/Glob/Grep 访问 agent cwd 之外的路径，并拒绝 shell 工具；写入始终受 cwd 限制。",
  dailyBudget: "每日成本上限；只有能上报 USD 的 runtime 生效。0 = 不限。",
  contextWindow: "0 = 不告警/不限（默认）；设正数才启用上下文占用提醒和自动 handoff。",
  autoHandoff: "上下文接近上限时自动写交接快照并重启 session，避免把上下文撑爆。",
  handoffPercent: "达到这个上下文百分比时触发自动 handoff。",
  model: "留空使用 runtime 默认模型；不同 runtime 的模型名不同。",
  dshProfile: "DSH 创造模式使用的 profile 名；只对该 runtime 生效。",
  hermesProfile:
    "Hermes profile 名（hermes -p <profile>），用于绑定到该节点上的某个 Hermes agent；留空使用 default。需在执行节点上已创建。",
  sessionScope:
    "room（默认）：每个房间独立 session，避免不同用户的私聊上下文混在一起；agent：跨房间共享同一份记忆。",
  visibility:
    "public（默认）：同 tenant 可见；team：同团队可见；private：只有 owner、授权用户和同房间成员可见。",
  teamIds: "visibility=team 时使用；逗号分隔的 team id。",
  allowPeerDm: "允许其他 agent 主动创建或加入与它的私聊。",
  owner: "agent 的负责人；可转移给同 tenant 的其他用户。",
  grants: "给其他用户授予 view / dm / invite / use / admin 能力；不会改变可见性本身。",
  resetSession: "清空该 agent 的 native 上下文，下一轮从新会话开始；任务和文件不受影响。",
  systemPrompt:
    "这个 agent 的基础自定义指令。模板角色卡、角色知识包、工具清单会自动拼在后面；保存后下一轮生效。",
};

function Hint({ children }) {
  return <small className="field-hint">{children}</small>;
}

export default function AgentSettings({ agent, templates, peers = [], orgHosts = [], onSave }) {
  const [displayName, setDisplayName] = useState(agent.displayName ?? "");
  const initialTemplateIds =
    Array.isArray(agent.templateIds) && agent.templateIds.length
      ? [...new Set([agent.templateId ?? agent.templateIds[0], ...agent.templateIds].filter(Boolean))]
      : [agent.templateId ?? "generic"];
  const [templateIds, setTemplateIds] = useState(initialTemplateIds);
  const templateId = templateIds[0] || "generic";
  const [roles, setRoles] = useState(
    (agent.roles ?? []).filter((r) => !initialTemplateIds.includes(r)).join(", "),
  );
  const [wakePolicy, setWakePolicy] = useState(agent.wakePolicy ?? "human_all");
  const [toolsMode, setToolsMode] = useState(() => initialToolsMode(agent));
  const [toolGate, setToolGate] = useState(Boolean(agent.toolGate));
  const [fullAccess, setFullAccess] = useState(Boolean(agent.fullAccess));
  const [workspaceOnly, setWorkspaceOnly] = useState(Boolean(agent.workspaceOnly));
  const [dailyBudgetUsd, setDailyBudgetUsd] = useState(Number(agent.dailyBudgetUsd ?? 0));
  const [contextWindow, setContextWindow] = useState(Number(agent.contextWindow ?? 0));
  const [autoHandoff, setAutoHandoff] = useState(agent.autoHandoff !== false);
  const [autoHandoffPercent, setAutoHandoffPercent] = useState(
    Math.round(Number(agent.autoHandoffPercent ?? 0.9) * 100),
  );
  const [onboarding, setOnboarding] = useState(agent.onboarding ?? null);
  const [onboardingBusy, setOnboardingBusy] = useState(false);
  const [driver, setDriver] = useState(agent.driver === "external" ? "external" : "gateway");
  const [tokens, setTokens] = useState([]);
  const [tokenName, setTokenName] = useState("external agent");
  const [newToken, setNewToken] = useState(null);
  const [tokenBusy, setTokenBusy] = useState(false);
  const [tokenError, setTokenError] = useState("");
  const [tokenCopied, setTokenCopied] = useState(false);
  const [selfCheck, setSelfCheck] = useState(agent.selfCheck !== false);
  const [selfCheckMinutes, setSelfCheckMinutes] = useState(
    agent.selfCheckMs ? String(Math.round((Number(agent.selfCheckMs) / 60000) * 10) / 10) : "",
  );
  const [selfCheckL2, setSelfCheckL2] = useState(agent.selfCheckL2 === true);
  const [selfCheckModel, setSelfCheckModel] = useState(agent.selfCheckModel ?? "");
  const [model, setModel] = useState(agent.model ?? "");
  const [dshProfile, setDshProfile] = useState(agent.dshProfile ?? "");
  const [hermesProfile, setHermesProfile] = useState(agent.hermesProfile ?? "");
  const [sessionScope, setSessionScope] = useState(agent.sessionScope ?? "room");
  const [visibility, setVisibility] = useState(agent.visibility ?? "public");
  const [hostId, setHostId] = useState(agent.hostId ?? "local");
  const [teamIds, setTeamIds] = useState((agent.teamIds ?? []).join(", "));
  const [allowPeerDm, setAllowPeerDm] = useState(agent.allowPeerDm !== false);
  const [ownerId, setOwnerId] = useState(agent.ownerId ?? "");
  const [users, setUsers] = useState([]);
  const [grants, setGrants] = useState([]);
  const [grantUser, setGrantUser] = useState("");
  const [grantCapability, setGrantCapability] = useState("view");
  const [resetting, setResetting] = useState(false);
  const [status, setStatus] = useState(agent.paused ? "paused" : "active");
  const [cooldownSec, setCooldownSec] = useState(Math.round((agent.triage?.cooldownMs ?? 15000) / 1000));
  const [maxTurns, setMaxTurns] = useState(agent.triage?.maxTurnsPerHour ?? 30);
  const [skipAcks, setSkipAcks] = useState(agent.triage?.skipAcks ?? true);
  const [systemPrompt, setSystemPrompt] = useState(agent.systemPrompt ?? "");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [dirty, setDirty] = useState(false);
  const template = templates.find((t) => t.id === templateId) ?? templates[0] ?? null;
  const rolePreview = mergeRolePreview(templates, templateIds);
  const toggleTemplate = (id, checked) =>
    setTemplateIds((prev) => {
      const next = checked ? [...prev, id] : prev.filter((item) => item !== id);
      const unique = [...new Set(next)];
      return unique.length ? unique : ["generic"];
    });
  const promoteTemplate = (id) => setTemplateIds((prev) => [id, ...prev.filter((item) => item !== id)]);

  const refreshTokens = async () => {
    try {
      const res = await api.agentTokens(agent.id);
      setTokens(res?.tokens ?? []);
    } catch {
      setTokens([]);
    }
  };

  useEffect(() => {
    setOnboarding(agent.onboarding ?? null);
  }, [agent.id, agent.onboarding]);

  useEffect(() => {
    setNewToken(null);
    setTokenError("");
    setTokenCopied(false);
    refreshTokens();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent.id]);

  async function issueToken() {
    if (tokenBusy) return;
    setTokenBusy(true);
    setTokenError("");
    setTokenCopied(false);
    try {
      const res = await api.createAgentToken(agent.id, { name: tokenName.trim() || "external agent" });
      setNewToken(res);
      await refreshTokens();
    } catch (err) {
      setTokenError(err.message || "签发 token 失败");
    } finally {
      setTokenBusy(false);
    }
  }

  async function revokeToken(tokenId) {
    if (tokenBusy) return;
    if (!window.confirm("撤销这个外部 Agent token？撤销后使用它的桥接进程会立即失去权限。")) return;
    setTokenBusy(true);
    setTokenError("");
    try {
      await api.revokeAgentToken(agent.id, tokenId);
      await refreshTokens();
    } catch (err) {
      setTokenError(err.message || "撤销 token 失败");
    } finally {
      setTokenBusy(false);
    }
  }

  useEffect(() => {
    let alive = true;
    api
      .users()
      .then((res) => {
        if (alive) setUsers((res.users ?? []).filter((user) => user.status === "active"));
      })
      .catch(() => {});
    api
      .agentGrants(agent.id)
      .then((res) => {
        if (alive) setGrants(res.grants ?? []);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [agent.id]);

  useEffect(() => {
    setDisplayName(agent.displayName ?? "");
    const nextIds =
      Array.isArray(agent.templateIds) && agent.templateIds.length
        ? [...new Set([agent.templateId ?? agent.templateIds[0], ...agent.templateIds].filter(Boolean))]
        : [agent.templateId ?? "generic"];
    setTemplateIds(nextIds);
    setRoles((agent.roles ?? []).filter((r) => !nextIds.includes(r)).join(", "));
    setWakePolicy(agent.wakePolicy ?? "human_all");
    setToolsMode(initialToolsMode(agent));
    setToolGate(Boolean(agent.toolGate));
    setFullAccess(Boolean(agent.fullAccess));
    setWorkspaceOnly(Boolean(agent.workspaceOnly));
    setDailyBudgetUsd(Number(agent.dailyBudgetUsd ?? 0));
    setContextWindow(Number(agent.contextWindow ?? 0));
    setAutoHandoff(agent.autoHandoff !== false);
    setAutoHandoffPercent(Math.round(Number(agent.autoHandoffPercent ?? 0.9) * 100));
    setDriver(agent.driver === "external" ? "external" : "gateway");
    setSelfCheck(agent.selfCheck !== false);
    setSelfCheckMinutes(
      agent.selfCheckMs ? String(Math.round((Number(agent.selfCheckMs) / 60000) * 10) / 10) : "",
    );
    setSelfCheckL2(agent.selfCheckL2 === true);
    setSelfCheckModel(agent.selfCheckModel ?? "");
    setModel(agent.model ?? "");
    setDshProfile(agent.dshProfile ?? "");
    setHermesProfile(agent.hermesProfile ?? "");
    setSessionScope(agent.sessionScope ?? "room");
    setVisibility(agent.visibility ?? "public");
    setHostId(agent.hostId ?? "local");
    setTeamIds((agent.teamIds ?? []).join(", "));
    setAllowPeerDm(agent.allowPeerDm !== false);
    setOwnerId(agent.ownerId ?? "");
    setGrantUser("");
    setGrants(agent.grants ?? []);
    setStatus(agent.paused ? "paused" : "active");
    setCooldownSec(Math.round((agent.triage?.cooldownMs ?? 15000) / 1000));
    setMaxTurns(agent.triage?.maxTurnsPerHour ?? 30);
    setSkipAcks(agent.triage?.skipAcks ?? true);
    setSystemPrompt(agent.systemPrompt ?? "");
    setDirty(false);
    setSaved(false);
    // Only reset when switching agents. bootstrap polls every 2.5s and gives a
    // fresh object each time; depending on the object would erase unsaved edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent.id]);

  async function submit(e) {
    e.preventDefault();
    setSaving(true);
    setSaved(false);
    try {
      const ok = await onSave(agent.id, {
        displayName,
        templateId,
        templateIds,
        roles,
        wakePolicy,
        toolsMode,
        toolGate,
        fullAccess,
        workspaceOnly,
        dailyBudgetUsd,
        contextWindow,
        autoHandoff,
        autoHandoffPercent: Math.min(1, Math.max(0.5, Number(autoHandoffPercent) / 100)),
        selfCheck,
        selfCheckMs:
          String(selfCheckMinutes).trim() === ""
            ? null
            : Math.max(1000, Math.round(Number(selfCheckMinutes) * 60000) || 600000),
        driver,
        selfCheckL2,
        selfCheckModel: selfCheckModel.trim() || null,
        model,
        dshProfile: dshProfile || null,
        hermesProfile: hermesProfile.trim().toLowerCase() || null,
        sessionScope,
        visibility,
        hostId,
        teamIds: teamIds
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean),
        allowPeerDm,
        ownerId: ownerId || undefined,
        grants,
        status,
        triage: {
          cooldownMs: Math.max(0, Number(cooldownSec) || 0) * 1000,
          maxTurnsPerHour: Math.max(0, Number(maxTurns) || 0),
          skipAcks,
        },
        systemPrompt,
      });
      if (ok) {
        setDirty(false);
        setSaved(true);
        setTimeout(() => setSaved(false), 2500);
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      className="settings-agent"
      onSubmit={submit}
      onChange={() => {
        setDirty(true);
        setSaved(false);
      }}
    >
      <div className="settings-agent-head">
        <Avatar name={agent.name} size={40} />
        <div>
          <div className="settings-agent-name">{agent.displayName}</div>
          <div className="settings-agent-handle">
            @{agent.name} · {runtimeLabel(agent.runtime)}
          </div>
        </div>
        <span className="settings-saved" aria-live="polite">
          {saved ? "已保存" : ""}
        </span>
      </div>

      <div className="field-row">
        <label className="field">
          <span title={HELP.displayName}>显示名</span>
          <input
            name="displayName"
            autoComplete="off"
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
          />
        </label>
        <label className="field">
          <span title={HELP.tags}>标签 / 角色别名（逗号分隔）</span>
          <input
            name="roles"
            autoComplete="off"
            list="agent-tag-options"
            value={roles}
            onChange={(e) => setRoles(e.target.value)}
          />
          <datalist id="agent-tag-options">
            {templates.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </datalist>
          <Hint>用于 @ 别名、Agent Card 技能展示和搜索；不是权限。可手输，也可从建议里选。</Hint>
        </label>
      </div>

      <div className="field-row">
        <div className="field">
          <span>角色组合</span>
          <div className="settings-note">
            {templates
              .filter((t) => templateIds.includes(t.id))
              .map((t) => (t.id === templateId ? `${t.name}（主角色）` : t.name))
              .join(" + ") || "—"}
          </div>
          <Hint>主角色决定工具/只读优先级；在下方多选列表勾选/取消或设为主角色。</Hint>
        </div>
        <label className="field">
          <span title={HELP.wake}>唤醒策略</span>
          <select name="wakePolicy" value={wakePolicy} onChange={(e) => setWakePolicy(e.target.value)}>
            {WAKE_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          <Hint>单选；决定哪些消息会唤醒它。human_all 最主动，mention_only / ambient 最安静。</Hint>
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
        <Hint>可多选附加角色，合并职责/边界/知识包；冲突时主角色优先。</Hint>
      </div>

      <div className="field-row">
        <label className="field">
          <span>驱动方式</span>
          <select name="driver" value={driver} onChange={(e) => setDriver(e.target.value)}>
            <option value="gateway">gateway（IM 自动唤醒）</option>
            <option value="external">external（外部 Agent 接入）</option>
          </select>
          <Hint>
            external 时 gateway 只把唤醒写入 inbox，不启动 turn；外部 Agent 通过 /api/agent/v1
            读取和发送消息。
          </Hint>
        </label>
        <div className="field">
          <span>外部接入状态</span>
          <div className="settings-note">
            驱动：{agent.driver === "external" ? "external" : "gateway"} · 最近活跃：
            {agent.lastSeenAt ? new Date(agent.lastSeenAt).toLocaleString() : "—"}
          </div>
        </div>
      </div>

      {driver === "external" ? (
        <div className="settings-subhead" data-external-agent-tokens>
          <div>
            <strong>外部 Agent 接入</strong>
            <Hint>
              先保存 driver=external；再签发 Agent token（只显示一次，不要发到聊天/日志）。任意支持
              MCP/CLI/自定义命令的外部 Agent（Codex、Hermes、DSH、WorkBuddy 等）都可用
              MCP（scripts/agent-im-mcp.mjs）、CLI（scripts/agent-im-client.mjs）或常驻桥接（node
              scripts/agent-im-bridge.mjs --runtime codex|hermes|dsh|command --command "..."）接入。
            </Hint>
          </div>
          <div className="settings-actions">
            <input
              name="external-token-name"
              value={tokenName}
              onChange={(e) => setTokenName(e.target.value)}
              placeholder="token 备注名"
              aria-label="token 备注名"
            />
            <button type="button" className="primary small" disabled={tokenBusy} onClick={issueToken}>
              {tokenBusy ? "处理中…" : "签发外部 Agent token"}
            </button>
          </div>
          {tokenError ? <p className="form-error">{tokenError}</p> : null}
          {newToken ? (
            <div className="settings-note" role="status">
              <p>
                <strong>新 token（仅显示一次）：</strong>{" "}
                <code className="automation-secret-value">{newToken.token}</code>{" "}
                <button
                  type="button"
                  className="ghost small"
                  onClick={async () => {
                    try {
                      await navigator.clipboard?.writeText(newToken.token);
                      setTokenCopied(true);
                    } catch {
                      setTokenCopied(false);
                    }
                  }}
                >
                  {tokenCopied ? "已复制" : "复制"}
                </button>
              </p>
              <p>
                Agent API：
                <code>{(typeof window !== "undefined" ? window.location.origin : "") + "/api/agent/v1"}</code>
              </p>
              <p>
                MCP：
                <code>
                  {"AGENT_IM_URL=" +
                    (typeof window !== "undefined" ? window.location.origin : "") +
                    " AGENT_IM_AGENT_TOKEN=<token> node scripts/agent-im-mcp.mjs"}
                </code>
              </p>
              <p>
                常驻桥接（任意支持 CLI/命令的 Agent，含 WorkBuddy）：
                <code>node scripts/agent-im-bridge.mjs --runtime codex</code>
              </p>
            </div>
          ) : null}
          {tokens.length ? (
            <div className="user-list">
              {tokens.map((token) => (
                <div className="user-row" key={token.id}>
                  <div className="user-meta">
                    <strong>{token.name || token.id}</strong>
                    <span className="settings-note">
                      {token.prefix}… · {(token.scopes ?? []).join(", ")} ·{" "}
                      {token.revokedAt
                        ? "已撤销"
                        : token.expiresAt
                          ? "过期 " + new Date(token.expiresAt).toLocaleString()
                          : "永不过期"}
                    </span>
                  </div>
                  {!token.revokedAt ? (
                    <button
                      type="button"
                      className="ghost small"
                      disabled={tokenBusy}
                      onClick={() => revokeToken(token.id)}
                    >
                      撤销
                    </button>
                  ) : null}
                </div>
              ))}
            </div>
          ) : (
            <p className="settings-note">还没有外部 Agent token。</p>
          )}
        </div>
      ) : null}

      {template && (
        <div className="template-preview compact">
          <div className="template-preview-head">
            <strong>
              {rolePreview.displayName}
              <span className="template-readonly">只读模板</span>
            </strong>
            <span>{rolePreview.primary?.mission}</span>
          </div>
          {rolePreview.missions.length > 1 ? (
            <p className="template-meta">角色描述：{rolePreview.missions.join("；")}</p>
          ) : null}
          <p className="template-boundary">
            职责：{rolePreview.responsibilities.slice(0, 6).join("；") || "无"}
          </p>
          <p className="template-boundary">边界：{rolePreview.boundaries.slice(0, 4).join("；") || "无"}</p>
          <p className="template-meta">
            工具：{rolePreview.tools.join(" / ") || "无"} · 知识包：
            {rolePreview.knowledgePacks.join("、") || "无"}
          </p>
          {rolePreview.ordered.length > 1 ? (
            <p className="template-meta">
              组合：{rolePreview.names.join(" + ")}（主角色 {rolePreview.primary?.name}{" "}
              的工具/只读优先级优先）
            </p>
          ) : null}
          <p className="template-meta">
            角色卡来自模板，只读；要改这个 agent 的行为，编辑下方系统提示或它的私有知识文件。
          </p>
        </div>
      )}

      <div className="field-row">
        <label className="field">
          <span title={HELP.status}>状态</span>
          <select name="status" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="active">启用</option>
            <option value="paused">暂停（收到消息也不跑）</option>
          </select>
          <Hint>暂停后仍会收消息，但不会启动新的 turn。</Hint>
        </label>
        <label className="field">
          <span title={HELP.cooldown}>triage 冷却（秒）</span>
          <input
            type="number"
            name="cooldownSec"
            min="0"
            step="1"
            value={cooldownSec}
            onChange={(e) => setCooldownSec(e.target.value)}
          />
          <Hint>ambient 自动唤醒的冷却；直接 @ 和回复不受影响。</Hint>
        </label>
      </div>

      <div className="field-row">
        <label className="field">
          <span title={HELP.maxTurns}>每小时上限（0 = 不限）</span>
          <input
            type="number"
            name="maxTurns"
            min="0"
            step="1"
            value={maxTurns}
            onChange={(e) => setMaxTurns(e.target.value)}
          />
          <Hint>只限制 ambient 自动唤醒；直接 @ 和回复不受影响。</Hint>
        </label>
        <label className="check-inline" title="纯 ack、表情等没有新增信息的消息不触发自动唤醒">
          <input type="checkbox" checked={skipAcks} onChange={(e) => setSkipAcks(e.target.checked)} />
          <span>跳过纯 ack / emoji</span>
        </label>
      </div>

      <div className="field-row">
        <label className="field">
          <span title={HELP.toolsMode}>工具（由角色决定）</span>
          <select
            name="toolsMode"
            value={toolsMode}
            disabled={!toolsModeRuntimeSupported(agent.runtime) || fullAccess}
            onChange={(e) => setToolsMode(e.target.value)}
          >
            <option value="template">按角色（推荐）</option>
            <option value="full">完整工具（兼容保留）</option>
            <option value="off">关闭工具（例外）</option>
          </select>
          <Hint>
            工具集来自角色模板：coder/lead 可写，reviewer/verifier/committer 只读。开启「完全权限」后 Claude
            拿到全部工具，Codex/DSH 使用 danger-full-access，角色只读不再强制。
          </Hint>
        </label>
        <label className="check-inline" title={HELP.fullAccess}>
          <input type="checkbox" checked={fullAccess} onChange={(e) => setFullAccess(e.target.checked)} />
          <span>完全权限（danger：任意文件 + 联网 + 命令；reviewer 同样）</span>
        </label>
        <label className="check-inline" title={HELP.toolGate}>
          <input
            type="checkbox"
            checked={toolGate}
            disabled={!toolGateRuntimeSupported(agent.runtime) || fullAccess}
            onChange={(e) => setToolGate(e.target.checked)}
          />
          <span>PreToolUse 预执行门禁（Claude/Codex；高危工具需人类批准；完全权限开启时不生效）</span>
        </label>
        <label className="check-inline" title={HELP.workspaceOnly}>
          <input
            type="checkbox"
            checked={workspaceOnly}
            onChange={(e) => setWorkspaceOnly(e.target.checked)}
          />
          <span>读工具也限制在 agent cwd 内（需开启门禁；写入始终受 cwd 限制）</span>
        </label>
        <label className="field">
          <span title={HELP.dailyBudget}>每日预算 USD（0 = 不限）</span>
          <input
            type="number"
            name="dailyBudgetUsd"
            min="0"
            step="0.5"
            value={dailyBudgetUsd}
            onChange={(e) => setDailyBudgetUsd(e.target.value)}
          />
          <Hint>只有能上报 USD 的 runtime 生效；0 = 不限。</Hint>
        </label>
      </div>

      <div className="field-row">
        <label className="field">
          <span title={HELP.contextWindow}>上下文窗口 tokens（0 = 未知）</span>
          <input
            type="number"
            name="contextWindow"
            min="0"
            step="1000"
            value={contextWindow}
            onChange={(e) => setContextWindow(e.target.value)}
          />
          <Hint>用于上下文占用提醒；0 = 未知。</Hint>
        </label>
        <label className="check-inline" title={HELP.autoHandoff}>
          <input type="checkbox" checked={autoHandoff} onChange={(e) => setAutoHandoff(e.target.checked)} />
          <span>上下文超限自动 handoff + 重启 session</span>
        </label>
        <label className="field">
          <span title={HELP.handoffPercent}>自动 handoff 阈值（%）</span>
          <input
            type="number"
            min="50"
            max="100"
            step="5"
            value={autoHandoffPercent}
            onChange={(e) => setAutoHandoffPercent(e.target.value)}
            disabled={!autoHandoff}
          />
        </label>
      </div>

      <div className="field-row">
        <label
          className="check-inline"
          title="仅作漏消息兜底：确定性重放（@/reply/人类 DM/任务/请求）+ 歧义信号轻量判断（需显式开启 L2 且 runtime 支持）。Agent 完全空闲、房间安静达到阈值并按消息水位最多检查一次；没有新消息不重复检查。关闭可避免额外 LLM 请求。"
        >
          <input type="checkbox" checked={selfCheck} onChange={(e) => setSelfCheck(e.target.checked)} />
          <span>空闲自检（确定性重放 + 歧义信号轻量判断）</span>
        </label>
        <label className="field">
          <span title="房间安静阈值；留空使用全局默认（10 分钟）">安静阈值（分钟）</span>
          <input
            type="number"
            min="0.5"
            step="0.5"
            placeholder="默认 10"
            value={selfCheckMinutes}
            onChange={(e) => setSelfCheckMinutes(e.target.value)}
            disabled={!selfCheck}
          />
          <Hint>房间内无新消息且 Agent 无活动达到该时长才考虑自检。</Hint>
        </label>
        <label
          className="check-inline"
          title="显式开启 L2：仅对未 @ 本 Agent 的 ask_human/tool_request/room_request 歧义信号调用独立短会话做轻量判断（不写长期 session、关闭工具、输入≤1500 字/输出≤64 tokens/超时 20s）。默认关闭；不支持的 runtime 自动跳过。"
        >
          <input
            type="checkbox"
            checked={selfCheckL2}
            onChange={(e) => setSelfCheckL2(e.target.checked)}
            disabled={!selfCheck}
          />
          <span>歧义信号轻量判断（L2，显式开启）</span>
        </label>
        <label className="field">
          <span title="L2 轻量判断使用的模型；留空沿用该 Agent 自己的模型">自检轻量模型（可选）</span>
          <input
            type="text"
            name="selfCheckModel"
            autoComplete="off"
            spellCheck={false}
            value={selfCheckModel}
            onChange={(e) => setSelfCheckModel(e.target.value)}
            placeholder="留空沿用 Agent 模型"
            disabled={!selfCheck || !selfCheckL2}
          />
          <Hint>仅用于 L2 歧义信号判断；建议配置轻量模型，描述性信号与确定性重放不会额外调用模型。</Hint>
        </label>
        <label className="field">
          <span title={HELP.model}>模型（留空用默认）</span>
          <input
            type="text"
            name="model"
            autoComplete="off"
            spellCheck={false}
            value={model}
            onChange={(e) => setModel(e.target.value)}
            placeholder="deepseek-flash / gpt-5 / claude-sonnet-5-5"
          />
          <Hint>留空使用 runtime 默认模型；不同 runtime 的模型名不同。</Hint>
        </label>
        {agent.runtime === "dsh" ? (
          <label className="field">
            <span title={HELP.dshProfile}>DSH profile（创造模式用）</span>
            <input
              value={dshProfile}
              onChange={(e) => setDshProfile(e.target.value)}
              placeholder="headless / 创造模式 profile 名"
            />
          </label>
        ) : null}
        {agent.runtime === "hermes" ? (
          <label className="field">
            <span title={HELP.hermesProfile}>Hermes profile（绑定的 Hermes agent）</span>
            <input
              value={hermesProfile}
              onChange={(e) => setHermesProfile(e.target.value)}
              placeholder="default / consultant（留空用 default）"
            />
            <Hint>
              对应 Hermes profile 需在执行节点上已存在（hermes profile create）；peer
              执行时使用对方节点上的同名 profile。
            </Hint>
          </label>
        ) : null}
        <label className="field">
          <span title={HELP.sessionScope}>Session 作用域</span>
          <select value={sessionScope} onChange={(e) => setSessionScope(e.target.value)}>
            <option value="agent">整个 agent（跨房间共享记忆）</option>
            <option value="room">每房间独立 session</option>
          </select>
          <Hint>agent = 跨房间共享同一份上下文；room = 每个房间独立。</Hint>
        </label>
        <label className="field">
          <span title={HELP.visibility}>可见性</span>
          <select name="visibility" value={visibility} onChange={(e) => setVisibility(e.target.value)}>
            <option value="private">私有（仅 owner）</option>
            <option value="team">团队</option>
            <option value="public">公开（本域）</option>
          </select>
        </label>
        <label className="field">
          <span>运行位置</span>
          <select name="hostId" value={hostId} onChange={(e) => setHostId(e.target.value)}>
            <option value="local">本机</option>
            {hostId &&
            hostId !== "local" &&
            !hostId.startsWith("host_") &&
            !hostId.startsWith("org:") &&
            !peers.some((peer) => `peer:${peer.nodeId}` === hostId) ? (
              <option value={hostId}>{hostId}</option>
            ) : null}
            {agent.hostId?.startsWith("host_") ? <option value={agent.hostId}>{agent.hostId}</option> : null}
            {agent.hostId?.startsWith("org:") &&
            !orgHosts.some((host) => `org:${host.hostId}` === agent.hostId) ? (
              <option value={agent.hostId}>组织节点：{agent.hostName || agent.hostId.slice(4)}</option>
            ) : null}
            {orgHosts.map((host) => (
              <option
                key={host.hostId}
                value={`org:${host.hostId}`}
                disabled={host.remoteExecution === false && agent.hostId !== `org:${host.hostId}`}
              >
                组织节点：{host.name} ({host.matrixServerName || host.hostId})
                {host.online === false
                  ? "（离线）"
                  : host.remoteExecution === false
                    ? "（未开启远程执行）"
                    : ""}
              </option>
            ))}
            {peers.map((peer) => (
              <option key={peer.nodeId} value={`peer:${peer.nodeId}`}>
                节点：{peer.name} ({peer.nodeId})
              </option>
            ))}
          </select>
          {String(hostId).startsWith("org:") ? (
            <Hint>
              执行节点使用自己的 CLI 凭证/额度与文件系统；token
              计入执行节点；workspace/路径由执行节点本地解析，不共享本机文件；绑定本机 workspace
              路径的任务会被阻止。
            </Hint>
          ) : null}
        </label>
        <label className="field">
          <span title={HELP.teamIds}>Team IDs（visibility=team 时使用）</span>
          <input
            value={teamIds}
            onChange={(e) => setTeamIds(e.target.value)}
            placeholder="team_xxx, team_yyy"
          />
        </label>
        <label className="check-inline" title={HELP.allowPeerDm}>
          <input type="checkbox" checked={allowPeerDm} onChange={(e) => setAllowPeerDm(e.target.checked)} />
          <span>允许其他 agent 私聊我</span>
        </label>
        <label className="field">
          <span title={HELP.owner}>Owner（可转移同 tenant 用户）</span>
          {users.length > 0 ? (
            <select value={ownerId} onChange={(e) => setOwnerId(e.target.value)}>
              {users.map((user) => (
                <option key={user.id} value={user.id}>
                  {user.displayName || user.username} (@{user.username})
                </option>
              ))}
            </select>
          ) : (
            <input
              value={ownerId}
              onChange={(e) => setOwnerId(e.target.value)}
              placeholder="@user:localhost / usr_..."
            />
          )}
        </label>
        <div className="field">
          <span title={HELP.grants}>Private 授权（同 tenant 用户）</span>
          <div className="row-actions">
            {grants.map((grant) => (
              <button
                key={`${grant.subjectId}:${grant.capability}`}
                type="button"
                className="tool-chip"
                title="撤销这个授权"
                onClick={() =>
                  setGrants(
                    grants.filter(
                      (item) => !(item.subjectId === grant.subjectId && item.capability === grant.capability),
                    ),
                  )
                }
              >
                {grant.displayName || grant.username || grant.subjectId} · {grant.capability} ×
              </button>
            ))}
            {!grants.length ? <span className="muted">没有额外授权</span> : null}
          </div>
          <div className="row-actions">
            {users.length > 0 ? (
              <select value={grantUser} onChange={(e) => setGrantUser(e.target.value)}>
                <option value="">选择用户</option>
                {users.map((user) => (
                  <option key={user.id} value={user.id}>
                    {user.displayName || user.username} (@{user.username})
                  </option>
                ))}
              </select>
            ) : (
              <input
                value={grantUser}
                onChange={(e) => setGrantUser(e.target.value)}
                placeholder="用户 id（如 usr_...）"
              />
            )}
            <select value={grantCapability} onChange={(e) => setGrantCapability(e.target.value)}>
              <option value="view">view</option>
              <option value="dm">dm</option>
              <option value="invite">invite</option>
              <option value="use">use</option>
              <option value="admin">admin</option>
            </select>
            <button
              type="button"
              disabled={!grantUser.trim()}
              onClick={() => {
                const subjectId = grantUser.trim();
                if (!subjectId) return;
                setGrants((prev) => {
                  const next = prev.filter(
                    (item) => !(item.subjectId === subjectId && item.capability === grantCapability),
                  );
                  return [...next, { subjectId, capability: grantCapability }];
                });
                setGrantUser("");
              }}
            >
              添加授权
            </button>
          </div>
        </div>
        <div className="field">
          <span title={HELP.resetSession}>会话上下文</span>
          <button
            type="button"
            className="approve-tool deny"
            disabled={resetting}
            onClick={async () => {
              if (
                !window.confirm(
                  "重置会话会清空该 agent 的 native 上下文，下一次从新会话开始；任务/文档不受影响。确认？",
                )
              )
                return;
              setResetting(true);
              try {
                await api.resetSession(agent.id);
              } finally {
                setResetting(false);
              }
            }}
          >
            {resetting ? "重置中…" : "重置会话（清空上下文）"}
          </button>
          <button
            type="button"
            className="approve-tool"
            disabled={resetting}
            onClick={async () => {
              if (
                !window.confirm(
                  "生成结构化交接快照（最近消息 + 未完成任务）到 agent knowledge，然后重置会话；确认？",
                )
              )
                return;
              setResetting(true);
              try {
                await api.handoffAgent(agent.id);
                setSaved(true);
                setTimeout(() => setSaved(false), 2500);
              } finally {
                setResetting(false);
              }
            }}
          >
            交接快照并重置
          </button>
          <button
            type="button"
            className="approve-tool"
            disabled={resetting}
            onClick={async () => {
              if (
                !window.confirm(
                  "确定性压缩：摘要最近消息 + 未完成任务，写入 handoff-latest.md 后重启会话。不是 provider 的 /compact；确认？",
                )
              )
                return;
              setResetting(true);
              try {
                await api.compactAgent(agent.id);
                setSaved(true);
                setTimeout(() => setSaved(false), 2500);
              } finally {
                setResetting(false);
              }
            }}
          >
            压缩上下文（摘要 + 重启）
          </button>
        </div>
      </div>

      {agent.approvedTools?.length > 0 && (
        <div className="approved-tools">
          <span>已批准工具：</span>
          {agent.approvedTools.map((tool) => (
            <button
              key={tool}
              type="button"
              className="tool-chip"
              title="撤销这个工具"
              onClick={async () => {
                setSaving(true);
                try {
                  await onSave(agent.id, {
                    approvedTools: agent.approvedTools.filter((item) => item !== tool),
                  });
                } finally {
                  setSaving(false);
                }
              }}
            >
              {tool} ×
            </button>
          ))}
        </div>
      )}

      {onboarding ? (
        <div className="settings-note">
          初始化状态：<strong>{onboarding.status}</strong> · 模板 {onboarding.templateId ?? "—"} · 模板版本{" "}
          {onboarding.templateVersion ?? "—"} · 技能{" "}
          {(onboarding.installedSkills ?? []).map((s) => s.id).join(", ") || "无"}
          {onboarding.missingSkills?.length ? ` · 缺失技能：${onboarding.missingSkills.join(", ")}` : ""}
          <div className="settings-savebar" style={{ marginTop: 6 }}>
            <button
              type="button"
              disabled={onboardingBusy}
              onClick={async () => {
                setOnboardingBusy(true);
                try {
                  const res = await api.refreshAgentOnboarding(agent.id);
                  setOnboarding(res?.onboarding ?? onboarding);
                  setSaved(true);
                  setTimeout(() => setSaved(false), 2000);
                } finally {
                  setOnboardingBusy(false);
                }
              }}
            >
              重新初始化 / 刷新技能
            </button>
            <button
              type="button"
              className="primary"
              disabled={onboardingBusy || onboarding.status === "completed"}
              onClick={async () => {
                setOnboardingBusy(true);
                try {
                  const res = await api.completeAgentOnboarding(agent.id);
                  setOnboarding(res?.onboarding ?? onboarding);
                  setSaved(true);
                  setTimeout(() => setSaved(false), 2000);
                } finally {
                  setOnboardingBusy(false);
                }
              }}
            >
              标记初始化完成
            </button>
          </div>
        </div>
      ) : null}

      <div onChange={(e) => e.stopPropagation()}>
        <DmSupervisionPanel agent={agent} />
      </div>

      <KnowledgeManager agentId={agent.id} />

      <p className="form-note">
        私有知识：<code>app/data/agents/{agent.name}/knowledge/*.md</code>；角色知识包在
        <code>app/role-knowledge/{templateId}.md</code>。改模板/工具/提示会重建 runtime。
      </p>

      {agent.runtime !== "script" && (
        <label className="field">
          <span title={HELP.systemPrompt}>系统提示（保存后下一轮生效）</span>
          <textarea
            name="systemPrompt"
            autoComplete="off"
            value={systemPrompt}
            onChange={(e) => setSystemPrompt(e.target.value)}
            rows={5}
          />
          <Hint>这是该 agent 的基础自定义指令；模板角色卡、知识包、工具清单会自动拼在后面，下一轮生效。</Hint>
        </label>
      )}

      <div className="settings-savebar">
        <span className="settings-savebar-note" aria-live="polite">
          {saving ? "保存中…" : dirty ? "有未保存的修改" : saved ? "已保存" : "修改后点保存生效"}
        </span>
        <button type="submit" className="primary" disabled={saving || !dirty}>
          {saving ? "保存中…" : "保存"}
        </button>
      </div>
    </form>
  );
}
