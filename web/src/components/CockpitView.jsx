import Avatar from "./Avatar";
import Icon from "./Icon";

function goalTitle(goal) {
  return goal?.title || goal?.name || goal?.summary || goal?.id || "未命名目标";
}

function roomTitle(room) {
  if (!room) return "";
  if (room.kind !== "dm") return room.name || room.id;
  const peer = room.members?.find((member) => member.kind === "agent");
  return peer?.displayName || room.name || room.id;
}

export default function CockpitView({ data, live, onOpenRoom, onOpenWorkbench, onAlerts, onAgents }) {
  const agents = data?.agents ?? [];
  const goals = data?.goals ?? [];
  const rooms = (data?.rooms ?? []).filter((room) => !room.hidden);
  const liveByAgent = new Map(
    Object.values(live ?? {})
      .filter((item) => item?.agentId)
      .map((item) => [item.agentId, item]),
  );
  const activeAgents = agents.filter((agent) => liveByAgent.has(agent.id));
  return (
    <section className="cockpit-view">
      <header className="view-head">
        <div className="view-title">
          <h2>指挥台</h2>
          <p>
            Agent 队伍 · 目标 · 任务流 · 实时活动
            {activeAgents.length ? ` · ${activeAgents.length} 个运行中` : " · 当前全部空闲"}
          </p>
        </div>
        <div className="view-actions">
          <button type="button" className="ghost small" onClick={() => onOpenWorkbench?.("overview")}>
            工作台概览
          </button>
          <button type="button" className="primary small" onClick={() => onOpenWorkbench?.("tasks")}>
            任务
          </button>
        </div>
      </header>

      <section className="cockpit-card">
        <h3>Agent 队伍</h3>
        {agents.length ? (
          <div className="cockpit-agent-grid">
            {agents.map((agent) => {
              const liveItem = liveByAgent.get(agent.id);
              const working = Boolean(liveItem);
              return (
                <article key={agent.id} className="cockpit-agent-card">
                  <div className="cockpit-agent-head">
                    <Avatar
                      name={agent.displayName || agent.name}
                      src={agent.avatarUrl ?? null}
                      alt={agent.displayName || agent.name}
                      size={30}
                    />
                    <div className="cockpit-agent-meta">
                      <strong>{agent.displayName || agent.name || agent.id}</strong>
                      <span className="muted">
                        {[agent.role, agent.runtime].filter(Boolean).join(" · ") || "agent"}
                      </span>
                    </div>
                    <span className={`cockpit-agent-state${working ? " working" : ""}`}>
                      {working ? "进行中" : "空闲"}
                    </span>
                  </div>
                  <p className="cockpit-agent-line">
                    {working
                      ? liveItem.text ||
                        (liveItem.tools?.length
                          ? `工具：${liveItem.tools.at(-1)?.name ?? "执行中"}`
                          : "正在处理…")
                      : "等待消息"}
                  </p>
                </article>
              );
            })}
          </div>
        ) : (
          <p className="muted">还没有 Agent。可在 Agents 页面创建。</p>
        )}
        {onAgents ? (
          <button type="button" className="ghost small" onClick={onAgents}>
            管理 Agents
          </button>
        ) : null}
      </section>

      <div className="cockpit-columns">
        <section className="cockpit-card">
          <h3>目标</h3>
          {goals.length ? (
            <ul className="cockpit-list">
              {goals.slice(0, 6).map((goal) => (
                <li key={goal.id}>
                  <button type="button" className="cockpit-row" onClick={() => onOpenWorkbench?.("goals")}>
                    <span>
                      <strong>{goalTitle(goal)}</strong>
                      <span className="muted">
                        {[goal.status, goal.ownerName || goal.ownerId].filter(Boolean).join(" · ")}
                      </span>
                    </span>
                    <Icon name="chevron-right" size={14} />
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">暂无目标。</p>
          )}
        </section>

        <section className="cockpit-card">
          <h3>最近会话</h3>
          {rooms.length ? (
            <ul className="cockpit-list">
              {rooms.slice(0, 8).map((room) => (
                <li key={room.id}>
                  <button type="button" className="cockpit-row" onClick={() => onOpenRoom?.(room.id)}>
                    <span className="cockpit-room-main">
                      <strong>{roomTitle(room)}</strong>
                      <span className="muted">
                        {room.lastMessage?.displayName || room.lastMessage?.senderName || "—"}
                        {room.lastMessage?.text ? `：${String(room.lastMessage.text).slice(0, 48)}` : ""}
                      </span>
                    </span>
                    {room.unread || room.mentionUnread ? (
                      <span className="app-rail-badge wide">
                        {(room.mentionUnread || 0) > 0 ? `@${room.mentionUnread}` : room.unread}
                      </span>
                    ) : null}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">暂无会话。</p>
          )}
        </section>
      </div>

      <section className="cockpit-card">
        <h3>快速入口</h3>
        <div className="cockpit-quick">
          <button type="button" className="ghost small" onClick={() => onOpenWorkbench?.("tasks")}>
            任务列表
          </button>
          <button type="button" className="ghost small" onClick={() => onOpenWorkbench?.("goals")}>
            目标管理
          </button>
          <button type="button" className="ghost small" onClick={() => onOpenWorkbench?.("leases")}>
            工作区与租约
          </button>
          <button type="button" className="ghost small" onClick={() => onAlerts?.("all")}>
            收件箱
          </button>
        </div>
      </section>
    </section>
  );
}
