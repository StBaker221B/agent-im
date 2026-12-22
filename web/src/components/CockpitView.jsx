import Avatar from "./Avatar";
import Icon from "./Icon";
import { useI18n } from "../i18n-react.js";

function goalTitle(goal, t) {
  return goal?.title || goal?.name || goal?.summary || goal?.id || t("cockpit.untitledGoal");
}

function roomTitle(room) {
  if (!room) return "";
  if (room.kind !== "dm") return room.name || room.id;
  const peer = room.members?.find((member) => member.kind === "agent");
  return peer?.displayName || room.name || room.id;
}

export default function CockpitView({ data, live, onOpenRoom, onOpenWorkbench, onAlerts, onAgents }) {
  const { t } = useI18n();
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
          <h2>{t("cockpit.title")}</h2>
          <p>
            {t("cockpit.subtitle")}
            {activeAgents.length ? t("cockpit.running", { n: activeAgents.length }) : t("cockpit.allIdle")}
          </p>
        </div>
        <div className="view-actions">
          <button type="button" className="ghost small" onClick={() => onOpenWorkbench?.("overview")}>
            {t("cockpit.overview")}
          </button>
          <button type="button" className="primary small" onClick={() => onOpenWorkbench?.("tasks")}>
            {t("cockpit.tasks")}
          </button>
        </div>
      </header>

      <section className="cockpit-card">
        <h3>{t("cockpit.team")}</h3>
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
                      {working ? t("cockpit.working") : t("cockpit.idle")}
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
          <p className="muted">{t("cockpit.noAgents")}</p>
        )}
        {onAgents ? (
          <button type="button" className="ghost small" onClick={onAgents}>
            {t("cockpit.manageAgents")}
          </button>
        ) : null}
      </section>

      <div className="cockpit-columns">
        <section className="cockpit-card">
          <h3>{t("cockpit.goals")}</h3>
          {goals.length ? (
            <ul className="cockpit-list">
              {goals.slice(0, 6).map((goal) => (
                <li key={goal.id}>
                  <button type="button" className="cockpit-row" onClick={() => onOpenWorkbench?.("goals")}>
                    <span>
                      <strong>{goalTitle(goal, t)}</strong>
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
            <p className="muted">{t("cockpit.noGoals")}</p>
          )}
        </section>

        <section className="cockpit-card">
          <h3>{t("cockpit.recentRooms")}</h3>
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
            <p className="muted">{t("cockpit.noRooms")}</p>
          )}
        </section>
      </div>

      <section className="cockpit-card">
        <h3>{t("cockpit.quick")}</h3>
        <div className="cockpit-quick">
          <button type="button" className="ghost small" onClick={() => onOpenWorkbench?.("tasks")}>
            {t("cockpit.quickTasks")}
          </button>
          <button type="button" className="ghost small" onClick={() => onOpenWorkbench?.("goals")}>
            {t("cockpit.quickGoals")}
          </button>
          <button type="button" className="ghost small" onClick={() => onOpenWorkbench?.("leases")}>
            {t("cockpit.quickLeases")}
          </button>
          <button type="button" className="ghost small" onClick={() => onAlerts?.("all")}>
            {t("cockpit.quickInbox")}
          </button>
        </div>
      </section>
    </section>
  );
}
