import { useMemo, useState } from "react";
import Avatar from "./Avatar";
import Icon from "./Icon";
import { runtimeLabel } from "../runtime";
import { agentLocationLabel, visibilityLabel } from "../agent-meta";

const STATUS = {
  idle: "空闲",
  working: "思考中",
  paused: "已暂停",
  offline: "离线",
  remote: "远端",
};

export default function AgentsView({
  agents,
  peers = [],
  orgHosts = [],
  isAdmin = false,
  onNew,
  onNewTeam,
  onIntake,
  onDm,
  onConfigure,
  onTogglePause,
  onProfile,
  onBack,
}) {
  const [query, setQuery] = useState("");
  const [busyId, setBusyId] = useState(null);
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return agents;
    return agents.filter((agent) =>
      [
        agent.name,
        agent.displayName,
        agent.templateName,
        agent.mission,
        agent.role,
        ...(agent.roles ?? []),
        visibilityLabel(agent),
        agent.remoteHostName ?? "",
        agent.orgName ?? "",
        agent.hostName ?? "",
      ]
        .join(" ")
        .toLowerCase()
        .includes(needle),
    );
  }, [agents, query]);

  async function togglePause(agent) {
    if (!onTogglePause || busyId) return;
    setBusyId(agent.id);
    try {
      await onTogglePause(agent);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="agents-view">
      <header className="view-head">
        <button type="button" className="icon-btn only-mobile" onClick={onBack} aria-label="返回会话列表">
          <Icon name="back" />
        </button>
        <div className="view-title">
          <h2>Agents</h2>
          <p>房间里可以对话的参与者</p>
        </div>
        <div className="view-actions">
          {isAdmin && (
            <button type="button" className="ghost" onClick={onIntake}>
              评估需求
            </button>
          )}
          {isAdmin && (
            <button type="button" className="ghost" onClick={onNewTeam}>
              创建小队
            </button>
          )}
          <button type="button" className="primary" onClick={onNew}>
            <Icon name="plus" size={16} />
            新建 agent
          </button>
        </div>
      </header>

      <p className="view-note">
        Claude agent 会阅读每条人类消息，自己决定是否回复；没有补充就安静地 PASS。测试脚本只在被 @
        时回复，用来验证协议。
      </p>

      <div className="search agent-search">
        <Icon name="search" size={16} />
        <input
          name="agent-search"
          autoComplete="off"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="按名字/角色/模板/职责筛选 agent"
          aria-label="筛选 agent"
        />
      </div>

      <div className="agent-list">
        {filtered.map((agent) => (
          <article className="agent-card" key={agent.id}>
            <button
              type="button"
              className="avatar-btn"
              onClick={() => onProfile(agent)}
              aria-label={`查看 ${agent.displayName} 的资料`}
            >
              <Avatar name={agent.name} size={46} />
            </button>
            <div className="agent-main">
              <div className="agent-name">
                {agent.displayName}
                <span>@{agent.name}</span>
              </div>
              <div className="agent-meta">
                <span className={`chip-runtime ${agent.runtime}`}>{runtimeLabel(agent.runtime)}</span>
                <span
                  className="chip-role"
                  title={
                    agent.remote
                      ? `运行在远端主机 ${agent.remoteHostName || agent.remoteHostId || agent.orgName || ""}（只读目录；设置请在所属主机管理）`
                      : String(agent.hostId ?? "").startsWith("org:")
                        ? `运行时与 workspace 在组织节点 ${agent.hostName || agent.hostId} 执行；Agent 归属本机创建者`
                        : "运行位置"
                  }
                >
                  {agentLocationLabel(agent, peers, orgHosts)}
                </span>
                {agent.remote && agent.orgName ? (
                  <span className="chip-role" title="所属组织">
                    {agent.orgName}
                  </span>
                ) : null}
                <span className={`chip-role visibility-${agent.visibility ?? "private"}`} title="可见性">
                  {visibilityLabel(agent)}
                </span>
                {agent.templateName && <span className="chip-role">{agent.templateName}</span>}
                {(agent.roles ?? [])
                  .filter((role) => role !== agent.templateId)
                  .map((role) => (
                    <span className="chip-role" key={role}>
                      {role}
                    </span>
                  ))}
              </div>
            </div>
            <div className={`agent-status ${agent.status}`}>
              <span className={`status-dot ${agent.status}`} aria-hidden="true" />
              {STATUS[agent.status] ?? agent.status}
            </div>
            <div className="agent-actions">
              {!agent.remote && onTogglePause && (
                <button
                  type="button"
                  className={`ghost${agent.paused ? " agent-resume" : ""}`}
                  disabled={busyId === agent.id}
                  onClick={() => togglePause(agent)}
                  title={agent.paused ? "恢复这个 agent 的响应" : "暂停这个 agent；当前 turn 会跑完"}
                >
                  {agent.paused ? "启用" : "暂停"}
                </button>
              )}
              {!agent.remote && (
                <button type="button" className="ghost" onClick={() => onConfigure(agent.id)}>
                  设置
                </button>
              )}
              <button
                type="button"
                className="ghost"
                onClick={() => onDm(agent.id)}
                title={agent.remote ? "向远端 Agent 发起私聊/发送消息" : undefined}
              >
                私聊
              </button>
            </div>
          </article>
        ))}

        {!filtered.length && (
          <div className="agents-empty">
            <p>{query ? "没有匹配的 agent。" : "还没有 agent。"}</p>
            {!query && (
              <button type="button" className="primary" onClick={onNew}>
                创建第一个
              </button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
