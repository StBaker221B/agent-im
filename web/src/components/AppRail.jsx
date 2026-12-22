import Avatar from "./Avatar";
import BrandMark from "./BrandMark";
import Icon from "./Icon";
import { useI18n } from "../i18n-react.js";

export default function AppRail({
  variant = "s2",
  data = null,
  view = "",
  connected = false,
  alertCount = 0,
  mentionCount = 0,
  isAdmin = false,
  onCockpit,
  onWorkbench,
  onSessions,
  onAlerts,
  onAgents,
  onContacts,
  onOrg,
  onAdmin,
  onActivity,
  onSettings,
  onProfile,
  onOpenPalette,
}) {
  const { t } = useI18n();
  const human = data?.human ?? null;
  const inboxCount = (Number(alertCount) || 0) + (Number(mentionCount) || 0);
  const items = [
    ...(variant === "s3" && onCockpit
      ? [
          {
            id: "cockpit",
            labelKey: "nav.cockpit",
            icon: "activity",
            onClick: onCockpit,
            active: view === "cockpit",
          },
        ]
      : []),
    {
      id: "workbench",
      labelKey: "nav.workbench",
      icon: "tasks",
      onClick: onWorkbench,
      active: view === "workbench" || view === "tasks",
    },
    { id: "sessions", labelKey: "nav.sessions", icon: "at", onClick: onSessions, active: view === "chat" },
    {
      id: "alerts",
      labelKey: "nav.inbox",
      icon: "alert",
      onClick: onAlerts,
      active: view === "alerts",
      badge: inboxCount,
    },
    { id: "agents", labelKey: "nav.agents", icon: "agent", onClick: onAgents, active: view === "agents" },
    {
      id: "contacts",
      labelKey: "nav.contacts",
      icon: "users",
      onClick: onContacts,
      active: view === "contacts",
    },
    ...(onOrg
      ? [{ id: "org", labelKey: "nav.org", icon: "org", onClick: onOrg, active: view === "org" }]
      : []),
    ...(isAdmin
      ? [
          {
            id: "admin-rooms",
            labelKey: "nav.admin",
            icon: "settings",
            onClick: onAdmin,
            active: view === "admin-rooms",
          },
          {
            id: "activity",
            labelKey: "nav.activity",
            icon: "activity",
            onClick: onActivity,
            active: view === "activity",
          },
        ]
      : []),
  ].filter((item) => typeof item.onClick === "function");
  const expanded = variant === "s3";
  return (
    <nav className={`app-rail app-rail-${variant}`} aria-label={t("nav.main")}>
      <div className="app-rail-brand" title={connected ? t("nav.connected") : t("nav.disconnected")}>
        <BrandMark />
        {expanded ? <strong>Agent IM</strong> : null}
      </div>
      <div className="app-rail-nav">
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`app-rail-item${item.active ? " active" : ""}`}
            onClick={item.onClick}
            aria-label={t(item.labelKey)}
            aria-current={item.active ? "page" : undefined}
            title={t(item.labelKey)}
          >
            <span className="app-rail-icon">
              <Icon name={item.icon} size={expanded ? 17 : 18} />
              {!expanded && item.badge > 0 ? (
                <span className="app-rail-badge">{item.badge > 99 ? "99+" : item.badge}</span>
              ) : null}
            </span>
            <span className="app-rail-label">{t(item.labelKey)}</span>
            {expanded && item.badge > 0 ? <span className="app-rail-badge wide">{item.badge}</span> : null}
          </button>
        ))}
      </div>
      <div className="app-rail-foot">
        {onOpenPalette ? (
          <button
            type="button"
            className="app-rail-item"
            onClick={onOpenPalette}
            aria-label={t("nav.command")}
            title={t("nav.command")}
          >
            <span className="app-rail-icon">
              <Icon name="search" size={expanded ? 17 : 18} />
            </span>
            <span className="app-rail-label">{t("nav.search")}</span>
          </button>
        ) : null}
        {onSettings ? (
          <button type="button" className="app-rail-item" onClick={onSettings} aria-label="设置" title="设置">
            <span className="app-rail-icon">
              <Icon name="settings" size={expanded ? 17 : 18} />
            </span>
            <span className="app-rail-label">{t("nav.settings")}</span>
          </button>
        ) : null}
        {onProfile && human ? (
          <button
            type="button"
            className="app-rail-item app-rail-profile"
            onClick={() => onProfile(human)}
            aria-label={t("nav.profile")}
            title={human.displayName || human.name || t("nav.profile")}
          >
            <Avatar
              name={human.displayName || human.name || "Me"}
              src={human.avatarUrl ?? null}
              alt={human.displayName || human.name || t("nav.profile")}
              size={expanded ? 24 : 26}
            />
            {expanded ? (
              <span className="app-rail-label">{human.displayName || human.name || t("nav.profile")}</span>
            ) : null}
          </button>
        ) : null}
      </div>
    </nav>
  );
}
