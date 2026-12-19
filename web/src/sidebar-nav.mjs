// Sidebar navigation groups (S1 classic IM first). The admin group is only
// produced for administrators; the server still enforces permissions.

export function sidebarGroups({
  isAdmin = false,
  canOrg = false,
  agentCount = 0,
  alertCount = 0,
  mentionCount = 0,
} = {}) {
  const groups = [
    {
      id: "work",
      label: "工作",
      items: [
        { id: "workbench", label: "工作台", icon: "tasks" },
        {
          id: "alerts",
          label: "收件箱·待办",
          icon: "alert",
          count: (Number(alertCount) || 0) + (Number(mentionCount) || 0),
        },
      ],
    },
    {
      id: "collab",
      label: "协作",
      items: [
        { id: "agents", label: "Agents", icon: "agent", count: agentCount },
        { id: "contacts", label: "通讯录", icon: "users" },
        ...(canOrg ? [{ id: "org", label: "组织网络", icon: "org" }] : []),
      ],
    },
    {
      id: "admin",
      label: "管理",
      items: isAdmin
        ? [
            { id: "admin-rooms", label: "管理台", icon: "users" },
            { id: "activity", label: "活动与审计", icon: "activity" },
          ]
        : [],
    },
  ];
  return groups.filter((group) => group.items.length > 0);
}
