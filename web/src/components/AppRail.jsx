import Avatar from "./Avatar";
import BrandMark from "./BrandMark";
import Icon from "./Icon";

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
  const human = data?.human ?? null;
  const inboxCount = (Number(alertCount) || 0) + (Number(mentionCount) || 0);
  const items = [
    ...(variant === "s3" && onCockpit
      ? [{ id: "cockpit", label: "指挥台", icon: "activity", onClick: onCockpit, active: view === "cockpit" }]
      : []),
    {
      id: "workbench",
      label: "工作台",
      icon: "tasks",
      onClick: onWorkbench,
      active: view === "workbench" || view === "tasks",
    },
    { id: "sessions", label: "会话", icon: "at", onClick: onSessions, active: view === "chat" },
    {
      id: "alerts",
      label: "收件箱",
      icon: "alert",
      onClick: onAlerts,
      active: view === "alerts",
      badge: inboxCount,
    },
    { id: "agents", label: "Agents", icon: "agent", onClick: onAgents, active: view === "agents" },
    { id: "contacts", label: "通讯录", icon: "users", onClick: onContacts, active: view === "contacts" },
    ...(onOrg ? [{ id: "org", label: "组织", icon: "org", onClick: onOrg, active: view === "org" }] : []),
    ...(isAdmin
      ? [
          {
            id: "admin-rooms",
            label: "管理台",
            icon: "settings",
            onClick: onAdmin,
            active: view === "admin-rooms",
          },
          {
            id: "activity",
            label: "活动",
            icon: "activity",
            onClick: onActivity,
            active: view === "activity",
          },
        ]
      : []),
  ].filter((item) => typeof item.onClick === "function");
  const expanded = variant === "s3";
  return (
    <nav className={`app-rail app-rail-${variant}`} aria-label="主导航">
      <div className="app-rail-brand" title={connected ? "本地已连接" : "连接中断"}>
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
            aria-label={item.label}
            aria-current={item.active ? "page" : undefined}
            title={item.label}
          >
            <span className="app-rail-icon">
              <Icon name={item.icon} size={expanded ? 17 : 18} />
              {!expanded && item.badge > 0 ? (
                <span className="app-rail-badge">{item.badge > 99 ? "99+" : item.badge}</span>
              ) : null}
            </span>
            <span className="app-rail-label">{item.label}</span>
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
            aria-label="搜索与命令"
            title="搜索与命令"
          >
            <span className="app-rail-icon">
              <Icon name="search" size={expanded ? 17 : 18} />
            </span>
            <span className="app-rail-label">搜索</span>
          </button>
        ) : null}
        {onSettings ? (
          <button type="button" className="app-rail-item" onClick={onSettings} aria-label="设置" title="设置">
            <span className="app-rail-icon">
              <Icon name="settings" size={expanded ? 17 : 18} />
            </span>
            <span className="app-rail-label">设置</span>
          </button>
        ) : null}
        {onProfile && human ? (
          <button
            type="button"
            className="app-rail-item app-rail-profile"
            onClick={() => onProfile(human)}
            aria-label="我的资料"
            title={human.displayName || human.name || "我的资料"}
          >
            <Avatar
              name={human.displayName || human.name || "我"}
              src={human.avatarUrl ?? null}
              alt={human.displayName || human.name || "我的资料"}
              size={expanded ? 24 : 26}
            />
            {expanded ? (
              <span className="app-rail-label">{human.displayName || human.name || "我的资料"}</span>
            ) : null}
          </button>
        ) : null}
      </div>
    </nav>
  );
}
