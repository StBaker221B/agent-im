import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import Icon from "./Icon";
import AppearanceControls from "./AppearanceControls";
import { useI18n } from "../i18n-react.js";
import AutomationSettings from "./AutomationSettings";
import SecuritySettings from "./SecuritySettings";

const USD = new Intl.NumberFormat("zh-CN", { style: "currency", currency: "USD", maximumFractionDigits: 4 });
const money = (value, estimated = false) => `${estimated ? "~" : ""}${USD.format(value)}`;
const bytes = (value) => {
  const n = Math.max(0, Number(value) || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
};

const SETTINGS_GROUPS = [
  {
    id: "system",
    label: "系统",
    sections: [
      {
        id: "settings-appearance",
        title: "外观",
        keywords: "外观 主题 皮肤 风格 跟随系统 深色 浅色 theme skin style appearance",
      },
      {
        id: "settings-system",
        title: "系统",
        keywords: "系统 homeserver 服务器 人类账号 版本 状态",
      },
      {
        id: "settings-usage",
        title: "用量（今天 / 累计）",
        keywords: "用量 成本 tokens 消耗 今天 累计 usage cost",
      },
    ],
  },
  {
    id: "members",
    label: "成员与租户",
    sections: [
      {
        id: "settings-tenant",
        title: "本机租户（Tenant）",
        keywords: "本机租户 tenant 成员 名单 隔离 域",
      },
      {
        id: "settings-admin",
        title: "管理",
        keywords: "管理 管理员 角色 admin 成员",
      },
      {
        id: "settings-security",
        title: "安全",
        keywords: "安全 账号安全 密码 登录 登出 用户管理 security password",
      },
      {
        id: "settings-teams",
        title: "Teams（用户组）",
        keywords: "Teams 用户组 团队 team",
      },
      {
        id: "settings-deleted-agents",
        title: "已删除 agent",
        keywords: "已删除 agent 恢复 deleted",
      },
      {
        id: "settings-room-budget",
        title: "房间日预算",
        keywords: "房间 日预算 预算 budget",
      },
      {
        id: "settings-room-leader",
        title: "房间 leader",
        keywords: "房间 leader 负责人",
      },
    ],
  },
  {
    id: "collab",
    label: "协作与集成",
    sections: [
      {
        id: "settings-agent-config",
        title: "Agent 配置",
        keywords: "Agent 配置 模板 权限 预算 提示词 agents",
      },
    ],
  },
  {
    id: "automation",
    label: "自动化与通知",
    sections: [
      {
        id: "settings-ops",
        title: "运营 / 通知",
        keywords: "运营 通知 飞书 webhook ops",
      },
      {
        id: "settings-autonomy",
        title: "自治",
        keywords: "自治 自主 策略 autonomy",
      },
      {
        id: "settings-parallelism",
        title: "并行执行",
        keywords: "并行 并发 调度 parity parallelism lane 多会话",
      },
      {
        id: "settings-recovery",
        title: "自动恢复",
        keywords: "自动恢复 恢复 recovery",
      },
      {
        id: "settings-approval",
        title: "审批",
        keywords: "审批 批准 拒绝 approval tool gate",
      },
      {
        id: "settings-notifications",
        title: "通知",
        keywords: "通知 桌面 浏览器 notifications",
      },
      {
        id: "settings-global-controls",
        title: "全局控制",
        keywords: "全局控制 暂停全部 硬 kill pause kill",
      },
      {
        id: "settings-automations",
        title: "自动化规则",
        keywords: "自动化 规则 触发器 动作 webhook automation",
      },
    ],
  },
  {
    id: "data",
    label: "数据与备份",
    sections: [
      {
        id: "settings-workspaces",
        title: "Workspaces",
        keywords: "Workspaces 工作区 路径 配额 workspace",
      },
      {
        id: "settings-backup",
        title: "备份",
        keywords: "备份 backup 恢复 导出",
      },
    ],
  },
  {
    id: "advanced",
    label: "高级",
    sections: [
      {
        id: "settings-node-network",
        title: "节点网络",
        keywords: "节点 网络 node network 配对 组织",
      },
      {
        id: "settings-runtime-hosts",
        title: "Runtime hosts",
        keywords: "Runtime hosts 主机 远端 remote",
      },
    ],
  },
];

function SystemIdentityStatus() {
  const [info, setInfo] = useState(null);
  useEffect(() => {
    let alive = true;
    api
      .systemIdentity()
      .then((res) => {
        if (alive) setInfo(res);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);
  if (!info) return null;
  return (
    <div>
      <dt>控制消息身份</dt>
      <dd>
        {info.mode === "system"
          ? `system${info.matrixId ? ` · ${info.displayName || ""} (${info.matrixId})` : ""}`
          : `legacy（未启用系统身份${info.fallbackReason ? `：${info.fallbackReason}` : ""}）`}
      </dd>
    </div>
  );
}

export default function SettingsView({
  data,
  auth,
  appearance,
  prefersDark = false,
  onAppearanceChange,
  notifications,
  onToggleNotifications,
  onPauseAll,
  onUpdatePolicy,
  onHardKill,
  onRefresh,
  onLogout,
  onActivity,
  onOrg,
  onBack,
}) {
  const { t } = useI18n();
  const [toolsMessage, setToolsMessage] = useState("");
  const [usage, setUsage] = useState(null);
  const [backupList, setBackupList] = useState([]);
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupMessage, setBackupMessage] = useState("");
  const [workspaceList, setWorkspaceList] = useState([]);
  const [workspaceForm, setWorkspaceForm] = useState({ kind: "room", name: "", path: "" });
  const [workspaceMessage, setWorkspaceMessage] = useState("");
  const [workspaceUsage, setWorkspaceUsage] = useState({});
  const [workspaceUsageBusy, setWorkspaceUsageBusy] = useState(false);
  const [quotaWorkspaceId, setQuotaWorkspaceId] = useState("");
  const [quotaMb, setQuotaMb] = useState("");
  const [roomBudgetId, setRoomBudgetId] = useState("");
  const [roomBudgetUsd, setRoomBudgetUsd] = useState("");
  const [roomBudgetMessage, setRoomBudgetMessage] = useState("");
  const [leaderRoomId, setLeaderRoomId] = useState("");
  const [leaderValue, setLeaderValue] = useState("");
  const [leaderMessage, setLeaderMessage] = useState("");
  const [deletedAgents, setDeletedAgents] = useState([]);
  const [hostList, setHostList] = useState([]);
  const [hostName, setHostName] = useState("");
  const [hostMessage, setHostMessage] = useState("");
  const [newHostToken, setNewHostToken] = useState("");
  const [nodeInfo, setNodeInfo] = useState(null);
  const [nodeMessage, setNodeMessage] = useState("");
  const [pairingCode, setPairingCode] = useState(null);
  const [pairEndpoint, setPairEndpoint] = useState("");
  const [pairCode, setPairCode] = useState("");
  const [teamList, setTeamList] = useState([]);
  const [userList, setUserList] = useState([]);
  const [orgInfo, setOrgInfo] = useState(null);
  const [orgName, setOrgName] = useState("");
  const [orgMessage, setOrgMessage] = useState("");
  const [teamName, setTeamName] = useState("");
  const [teamMembers, setTeamMembers] = useState([]);
  const [teamMessage, setTeamMessage] = useState("");
  const approval = data?.policy?.approval ?? {};
  const humanId = data?.human?.id;
  const isAdmin = !auth?.enabled || auth?.user?.role === "admin";
  const parallelSavedMode = ["off", "production", "rollback"].includes(data?.policy?.parallelismMode)
    ? data.policy.parallelismMode
    : null;
  const parallelEffective = data?.parallelism ?? {};
  const parallelEffectiveOn = Number(parallelEffective.effectiveParallelism || 1) > 1;
  const parallelToggleValue =
    (parallelSavedMode ?? (parallelEffectiveOn ? "production" : "off")) === "production" ? "on" : "off";
  const parallelPendingRestart =
    (parallelSavedMode === "production" && !parallelEffectiveOn) ||
    (parallelSavedMode === "off" && parallelEffectiveOn);
  // offline=deny is rejected by the API (no presence tracking); always
  // normalize the stored value back to the only implemented behavior.
  const updateApproval = (patch) =>
    onUpdatePolicy?.({ approval: { ...approval, ...patch, offline: "wait" } });
  const refreshNodeInfo = () =>
    api
      .nodeInfo()
      .then((res) => setNodeInfo(res))
      .catch(() => {});

  const loadOrg = () =>
    fetch("/api/org")
      .then((res) => (res.ok ? res.json() : null))
      .then((body) => {
        if (body?.org) {
          setOrgInfo(body);
          setOrgName((current) => current || body.org.name || "");
        }
      })
      .catch(() => {});

  useEffect(() => {
    if (!humanId) return undefined;
    let alive = true;
    const load = () =>
      fetch("/api/org")
        .then((res) => (res.ok ? res.json() : null))
        .then((body) => {
          if (!alive || !body?.org) return;
          setOrgInfo(body);
          setOrgName((current) => current || body.org.name || "");
        })
        .catch(() => {});
    load();
    const timer = setInterval(load, 5000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [humanId]);

  useEffect(() => {
    if (auth?.user?.role !== "admin") return;
    let alive = true;
    const load = () =>
      api
        .nodeInfo()
        .then((res) => {
          if (alive) setNodeInfo(res);
        })
        .catch(() => {});
    load();
    const timer = setInterval(load, 5000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [auth?.user?.role]);

  useEffect(() => {
    if (auth?.user?.role !== "admin") return;
    let alive = true;
    const load = () =>
      api
        .teams()
        .then((res) => {
          if (alive) setTeamList(res.teams ?? []);
        })
        .catch(() => {});
    api
      .users()
      .then((res) => {
        if (alive) setUserList((res.users ?? []).filter((user) => user.status === "active"));
      })
      .catch(() => {});
    load();
    return () => {
      alive = false;
    };
  }, [auth?.user?.role]);

  useEffect(() => {
    if (auth?.user?.role !== "admin") return;
    let alive = true;
    const load = () =>
      api
        .workspaces()
        .then((res) => {
          if (alive) setWorkspaceList(res.workspaces ?? []);
        })
        .catch(() => {});
    load();
    return () => {
      alive = false;
    };
  }, [auth?.user?.role]);

  useEffect(() => {
    if (auth?.user?.role !== "admin") return;
    let alive = true;
    const load = () =>
      api
        .hosts()
        .then((res) => {
          if (alive) setHostList(res.hosts ?? []);
        })
        .catch(() => {});
    load();
    return () => {
      alive = false;
    };
  }, [auth?.user?.role]);

  useEffect(() => {
    if (auth?.user?.role !== "admin") return;
    let alive = true;
    const load = () =>
      api
        .deletedAgents()
        .then((res) => {
          if (alive) setDeletedAgents(res.agents ?? []);
        })
        .catch(() => {});
    load();
    return () => {
      alive = false;
    };
  }, [auth?.user?.role]);

  useEffect(() => {
    if (auth?.user?.role !== "admin") return;
    let alive = true;
    const load = () =>
      api
        .backups()
        .then((res) => {
          if (alive) setBackupList(res.backups ?? []);
        })
        .catch(() => {});
    load();
    return () => {
      alive = false;
    };
  }, [auth?.user?.role]);

  useEffect(() => {
    let alive = true;
    const load = () =>
      api
        .usage()
        .then((d) => {
          if (alive) setUsage(d);
        })
        .catch(() => {});
    load();
    const timer = setInterval(load, 5000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);

  async function applyAllToolsMode(mode) {
    const label = mode === "full" ? "完整工具（可写）" : mode === "template" ? "按模板" : "关闭工具";
    if (
      !window.confirm(`把全部 agent 的工具权限设为「${label}」？会重建 runtime，进行中的 turn 可能被中断。`)
    ) {
      return;
    }
    setToolsMessage("正在应用…");
    try {
      const res = await api.setAllToolsMode(mode);
      const failed = res.failed?.length ? `，${res.failed.length} 个失败` : "";
      setToolsMessage(`已更新 ${res.count} 个 agent${failed}`);
      await onRefresh?.();
    } catch (err) {
      setToolsMessage(err.message);
    }
  }

  const contentRef = useRef(null);
  const [settingsQuery, setSettingsQuery] = useState("");
  const [activeSection, setActiveSection] = useState("");
  const [presentSectionIds, setPresentSectionIds] = useState(null);

  // Track which sections are actually rendered (admin/auth conditional blocks)
  // so the left navigation never links to a hidden/nonexistent section.
  useEffect(() => {
    const root = contentRef.current;
    if (!root) return;
    const ids = [...root.querySelectorAll("[data-settings-section]")]
      .map((el) => el.dataset.settingsSection)
      .sort()
      .join(",");
    setPresentSectionIds((previous) => (previous === ids ? previous : ids));
  }, [auth, data, orgInfo]);

  const availableGroups = useMemo(() => {
    const present = presentSectionIds === null ? null : new Set(presentSectionIds.split(",").filter(Boolean));
    return SETTINGS_GROUPS.map((group) => ({
      ...group,
      sections: group.sections.filter((section) => {
        if (section.id === "settings-security" && !auth?.enabled) return false;
        return !present || present.has(section.id);
      }),
    })).filter((group) => group.sections.length > 0);
  }, [auth?.enabled, presentSectionIds]);

  const filteredGroups = useMemo(() => {
    const q = settingsQuery.trim().toLowerCase();
    if (!q) return availableGroups;
    return availableGroups
      .map((group) => ({
        ...group,
        sections: group.sections.filter((section) =>
          `${group.label} ${section.title} ${section.keywords}`.toLowerCase().includes(q),
        ),
      }))
      .filter((group) => group.sections.length > 0);
  }, [availableGroups, settingsQuery]);

  const visibleSectionKey = filteredGroups
    .flatMap((group) => group.sections.map((section) => section.id))
    .join(",");

  useEffect(() => {
    const root = contentRef.current;
    if (!root) return;
    const visible = new Set(visibleSectionKey ? visibleSectionKey.split(",") : []);
    for (const el of root.querySelectorAll("[data-settings-section]")) {
      el.hidden = !visible.has(el.dataset.settingsSection);
    }
  }, [visibleSectionKey]);

  function jumpToSection(id) {
    setActiveSection(id);
    const target = contentRef.current?.querySelector(`[data-settings-section="${id}"]`);
    if (target && typeof target.scrollIntoView === "function") {
      target.scrollIntoView({ block: "start", behavior: "smooth" });
    }
  }

  return (
    <section className="settings-view">
      <header className="view-head">
        <button type="button" className="icon-btn only-mobile" onClick={onBack} aria-label="返回会话列表">
          <Icon name="back" />
        </button>
        <div className="view-title">
          <h2>设置</h2>
          <p>系统信息、用量和全局配置；开关/下拉即时保存，带「保存」的小节需要提交表单</p>
        </div>
      </header>

      <div className="settings-layout">
        <aside className="settings-nav" aria-label="设置分组">
          <div className="settings-filter">
            <Icon name="search" size={15} />
            <input
              name="settings-search"
              type="search"
              value={settingsQuery}
              onChange={(event) => setSettingsQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  setSettingsQuery("");
                }
              }}
              placeholder={t("settings.searchPlaceholder")}
              aria-label={t("settings.searchAria")}
              autoComplete="off"
              spellCheck={false}
            />
          </div>
          {filteredGroups.length === 0 && settingsQuery.trim() ? (
            <p className="settings-nav-empty">{t("settings.noMatch")}</p>
          ) : null}
          {filteredGroups.map((group) => (
            <section
              className="settings-nav-group"
              key={group.id}
              data-settings-group={group.id}
              aria-label={group.label}
            >
              <div className="settings-nav-group-head">{group.label}</div>
              {group.sections.map((section) => (
                <a
                  key={section.id}
                  href={`#${section.id}`}
                  className={`settings-nav-link${activeSection === section.id ? " active" : ""}`}
                  aria-current={activeSection === section.id ? "true" : undefined}
                  onClick={(event) => {
                    event.preventDefault();
                    jumpToSection(section.id);
                  }}
                >
                  {section.title}
                </a>
              ))}
            </section>
          ))}
        </aside>

        <div className="settings-content" ref={contentRef}>
          {settingsQuery.trim() && filteredGroups.length === 0 ? (
            <div className="settings-filter-empty empty-state" role="status">
              <strong>{t("settings.noMatch")}</strong>
              <p>{t("settings.noMatchDesc")}</p>
              <button type="button" className="ghost small" onClick={() => setSettingsQuery("")}>
                {t("settings.clearFilter")}
              </button>
            </div>
          ) : null}
          <div
            className="settings-section"
            id="settings-appearance"
            data-settings-section="settings-appearance"
          >
            <h3>{t("settings.appearance")}</h3>
            {appearance && onAppearanceChange ? (
              <AppearanceControls
                appearance={appearance}
                onChange={onAppearanceChange}
                prefersDark={prefersDark}
                idPrefix="settings"
              />
            ) : (
              <p className="muted">{t("settings.appearanceLoading")}</p>
            )}
          </div>

          <div className="settings-section" id="settings-system" data-settings-section="settings-system">
            <h3>系统</h3>
            <dl className="settings-facts">
              <div>
                <dt>Homeserver</dt>
                <dd>{data?.homeserver ?? "—"}</dd>
              </div>
              <div>
                <dt>服务器名</dt>
                <dd>{data?.serverName ?? "—"}</dd>
              </div>
              <div>
                <dt>人类账号</dt>
                <dd>@{data?.human?.name ?? "—"}</dd>
              </div>
              <div>
                <dt>Agent / 会话</dt>
                <dd>
                  {data?.agents?.length ?? 0} / {data?.rooms?.length ?? 0}
                </dd>
              </div>
              <SystemIdentityStatus />
            </dl>
            <div className="settings-actions">
              <button
                type="button"
                className="ghost"
                onClick={async () => {
                  if (
                    !window.confirm(
                      "退出 Agent IM Matrix？将停止本机服务与内置 Tuwunel，已保存数据不会丢失。",
                    )
                  ) {
                    return;
                  }
                  try {
                    await api.exitApp();
                  } catch {
                    // Local service may close the connection while exiting.
                  }
                }}
              >
                退出 Agent IM Matrix
              </button>
            </div>
          </div>

          <div className="settings-section" id="settings-tenant" data-settings-section="settings-tenant">
            <h3>本机租户（Tenant）</h3>
            {orgInfo?.org ? (
              <>
                <dl className="settings-facts">
                  <div>
                    <dt>租户名称</dt>
                    <dd>{orgInfo.org.name}</dd>
                  </div>
                  <div>
                    <dt>租户 ID</dt>
                    <dd>{orgInfo.org.id}</dd>
                  </div>
                  <div>
                    <dt>成员 / 公开 Agent</dt>
                    <dd>
                      {orgInfo.org.members.length} /{" "}
                      {
                        (data?.agents ?? []).filter((agent) => (agent.visibility ?? "public") !== "private")
                          .length
                      }
                    </dd>
                  </div>
                </dl>
                <div className="settings-subhead">成员名单（{orgInfo.org.members.length}）</div>
                <div className="user-list">
                  {orgInfo.org.members.map((member) => (
                    <div className="user-row" key={member.id}>
                      <div className="user-meta">
                        <strong>
                          {member.displayName || member.username}
                          <span className="badge-role">
                            {member.role === "admin" ? "租户管理员" : "成员"}
                          </span>
                          {member.id === auth?.user?.id ? <span className="badge-role">本机</span> : null}
                          {member.status !== "active" ? (
                            <span className="badge-role">{member.status}</span>
                          ) : null}
                        </strong>
                        <span>
                          @{member.username} · {member.id}
                          {member.matrixId ? ` · ${member.matrixId}` : ""}
                        </span>
                      </div>
                      {auth?.user?.role === "admin" && member.status === "active" ? (
                        <div className="row-actions">
                          <button
                            type="button"
                            className="ghost small"
                            onClick={async () => {
                              const nextRole = member.role === "admin" ? "member" : "admin";
                              try {
                                const res = await fetch(`/api/users/${encodeURIComponent(member.id)}`, {
                                  method: "PATCH",
                                  headers: { "Content-Type": "application/json" },
                                  body: JSON.stringify({ role: nextRole }),
                                });
                                const body = await res.json().catch(() => null);
                                if (!res.ok) throw new Error(body?.error || "修改角色失败");
                                setOrgMessage(nextRole === "admin" ? "已设为租户管理员" : "已设为普通成员");
                                if (member.id === auth?.user?.id && nextRole !== "admin") {
                                  window.location.reload();
                                  return;
                                }
                                await loadOrg();
                                await onRefresh?.();
                              } catch (err) {
                                setOrgMessage(err.message);
                              }
                            }}
                          >
                            {member.role === "admin" ? "设为租户成员" : "设为租户管理员"}
                          </button>
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
                {auth?.user?.role === "admin" ? (
                  <form
                    className="inline-form"
                    onSubmit={async (event) => {
                      event.preventDefault();
                      setOrgMessage("");
                      const name = orgName.trim();
                      if (!name) {
                        setOrgMessage("组织名称不能为空");
                        return;
                      }
                      try {
                        const res = await fetch("/api/org", {
                          method: "PATCH",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({ name }),
                        });
                        const body = await res.json().catch(() => null);
                        if (!res.ok) throw new Error(body?.error || "保存失败");
                        setOrgInfo(body);
                        setOrgMessage("组织名称已保存");
                        await onRefresh?.();
                      } catch (err) {
                        setOrgMessage(err.message);
                      }
                    }}
                  >
                    <label className="field compact">
                      <span>修改租户名称</span>
                      <input
                        value={orgName}
                        onChange={(event) => setOrgName(event.target.value)}
                        maxLength={80}
                      />
                    </label>
                    <button type="submit" className="primary small">
                      保存
                    </button>
                  </form>
                ) : null}
                {orgMessage ? <p className="settings-saved">{orgMessage}</p> : null}
                <p className="settings-note">
                  本机租户（Tenant）是本机的账号/Agent/房间隔离域（默认 default），
                  <strong>不是联邦组织</strong>。 跨主机的「联邦组织」（如
                  lan-org）在左侧「组织网络」页面单独管理；只有本机管理员可以调整租户成员角色，普通成员无权修改他人身份。新增成员/禁用账号/重置密码在下方「用户管理」；同租户可联系人与
                  public Agent 在左侧「通讯录」自动生成。
                </p>
              </>
            ) : (
              <p className="settings-note">正在加载组织信息…</p>
            )}
          </div>

          {auth?.user?.role === "admin" ? (
            <div className="settings-section" id="settings-admin" data-settings-section="settings-admin">
              <h3>管理</h3>
              <p className="settings-note">
                活动 / 审计包含服务事件、工具调用和成本明细，只对管理员开放，不放在主导航里。
              </p>
              <div className="settings-actions">
                <button type="button" onClick={onActivity}>
                  打开活动 / 审计
                </button>
              </div>
            </div>
          ) : null}

          {auth?.enabled ? (
            <div id="settings-security" data-settings-section="settings-security">
              <SecuritySettings auth={auth} onLogout={onLogout} />
            </div>
          ) : null}

          {auth?.user?.role === "admin" ? (
            <div className="settings-section" id="settings-ops" data-settings-section="settings-ops">
              <h3>运营 / 通知</h3>
              <p className="settings-note">
                steward/日志巡检的高危问题会发到房间和 webhook；email 需要 server 配 SMTP env。
              </p>
              <form
                className="inline-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  const form = new FormData(event.currentTarget);
                  onUpdatePolicy?.({
                    operator: {
                      roomId: String(form.get("roomId") ?? ""),
                      webhookUrl: String(form.get("webhookUrl") ?? ""),
                      webhookType: String(form.get("webhookType") ?? "generic"),
                      email: String(form.get("email") ?? ""),
                      weeklyDigest: String(form.get("weeklyDigest") ?? ""),
                    },
                  });
                }}
              >
                <label className="field compact">
                  <span>通知房间 ID</span>
                  <input
                    name="roomId"
                    defaultValue={data?.policy?.operator?.roomId ?? ""}
                    placeholder="!room:localhost"
                  />
                </label>
                <label className="field compact">
                  <span>Webhook URL</span>
                  <input
                    name="webhookUrl"
                    defaultValue={data?.policy?.operator?.webhookUrl ?? ""}
                    placeholder="https://..."
                  />
                </label>
                <label className="field compact">
                  <span>Webhook 格式</span>
                  <select name="webhookType" defaultValue={data?.policy?.operator?.webhookType ?? "generic"}>
                    <option value="generic">generic JSON</option>
                    <option value="feishu">飞书 text</option>
                  </select>
                </label>
                <label className="field compact">
                  <span>Email（需 SMTP env）</span>
                  <input name="email" defaultValue={data?.policy?.operator?.email ?? ""} />
                </label>
                <label className="field compact">
                  <span>每周 digest（预留）</span>
                  <input
                    name="weeklyDigest"
                    defaultValue={data?.policy?.operator?.weeklyDigest ?? "mon 09:00"}
                  />
                </label>
                <button type="submit" className="primary small">
                  保存通知配置
                </button>
              </form>
            </div>
          ) : null}

          {auth?.user?.role === "admin" ? <AutomationSettings data={data} /> : null}

          {auth?.user?.role === "admin" ? (
            <div className="settings-section" id="settings-teams" data-settings-section="settings-teams">
              <h3>Teams（用户组）</h3>
              <p className="settings-note">
                agent 的 visibility=team 时，只有 agent.teamIds 与用户所属 team 有交集才可见。
              </p>
              <div className="user-list">
                {teamList.map((team) => (
                  <div className="user-row" key={team.id}>
                    <div className="user-meta">
                      <strong>{team.name}</strong>
                      <span>
                        {team.id} · {team.members?.map((member) => member.username).join(", ") || "无成员"}
                      </span>
                    </div>
                    <div className="row-actions">
                      <button
                        type="button"
                        className="danger"
                        onClick={async () => {
                          if (!window.confirm(`删除 team ${team.name}？不会删除用户/agent。`)) return;
                          try {
                            await api.deleteTeamGroup(team.id);
                            setTeamList((await api.teams()).teams ?? []);
                          } catch (err) {
                            setTeamMessage(err.message);
                          }
                        }}
                      >
                        删除
                      </button>
                    </div>
                  </div>
                ))}
                {!teamList.length ? <p className="settings-note">暂无 team。</p> : null}
              </div>
              <form
                className="inline-form"
                onSubmit={async (event) => {
                  event.preventDefault();
                  setTeamMessage("");
                  try {
                    await api.createTeamGroup({ name: teamName, memberIds: teamMembers });
                    setTeamName("");
                    setTeamMembers([]);
                    setTeamMessage("team 已创建");
                    setTeamList((await api.teams()).teams ?? []);
                  } catch (err) {
                    setTeamMessage(err.message);
                  }
                }}
              >
                <label className="field compact">
                  <span>Team 名称</span>
                  <input value={teamName} onChange={(e) => setTeamName(e.target.value)} required />
                </label>
                <div className="field">
                  <span>成员</span>
                  <div className="row-actions">
                    {userList.map((user) => (
                      <label className="check-inline" key={user.id}>
                        <input
                          type="checkbox"
                          checked={teamMembers.includes(user.id)}
                          onChange={(e) =>
                            setTeamMembers((prev) =>
                              e.target.checked ? [...prev, user.id] : prev.filter((id) => id !== user.id),
                            )
                          }
                        />
                        <span>{user.displayName || user.username}</span>
                      </label>
                    ))}
                  </div>
                </div>
                <button type="submit" className="primary small">
                  创建 team
                </button>
              </form>
              {teamMessage ? <p className="settings-saved">{teamMessage}</p> : null}
            </div>
          ) : null}

          {auth?.user?.role === "admin" ? (
            <div
              className="settings-section"
              id="settings-node-network"
              data-settings-section="settings-node-network"
            >
              <h3>节点网络</h3>
              <p className="settings-note">
                本节点在局域网自动广播；两台节点配对后，可在新建/编辑 Agent
                时选择对方节点作为运行位置，运行时和 workspace
                在对方节点执行/创建。这里只负责本机节点配置；跨主机的联邦组织与组织账本请到「组织网络」查看。
              </p>
              {onOrg ? (
                <div className="row-actions">
                  <button type="button" className="ghost small" onClick={onOrg}>
                    打开组织网络
                  </button>
                </div>
              ) : null}
              {nodeInfo?.node ? (
                <div className="user-list">
                  <div className="user-row">
                    <div className="user-meta">
                      <strong>
                        {nodeInfo.node.name}
                        <span className="badge-role">
                          {nodeInfo.discoveryEnabled ? "discovery on" : "discovery off"}
                        </span>
                      </strong>
                      <span>
                        {nodeInfo.node.nodeId} · {nodeInfo.node.endpoint} · 指纹 {nodeInfo.node.fingerprint}
                      </span>
                    </div>
                  </div>
                </div>
              ) : null}
              <div className="row-actions">
                <button
                  type="button"
                  className="ghost"
                  onClick={async () => {
                    setNodeMessage("");
                    try {
                      const res = await api.createPairingCode();
                      setPairingCode(res);
                      setNodeMessage("配对码已生成（2 分钟内有效，只显示一次）");
                    } catch (err) {
                      setNodeMessage(err.message);
                    }
                  }}
                >
                  生成配对码
                </button>
                <button type="button" className="ghost" onClick={() => refreshNodeInfo()}>
                  刷新
                </button>
              </div>
              {pairingCode ? (
                <p className="settings-warning">
                  配对码：<code>{pairingCode.code}</code>（有效期至{" "}
                  {new Date(pairingCode.expiresAt).toLocaleTimeString()}）
                </p>
              ) : null}
              <div className="user-list">
                {(nodeInfo?.discovered ?? [])
                  .filter((item) => !(nodeInfo?.peers ?? []).some((peer) => peer.nodeId === item.nodeId))
                  .map((item) => (
                    <div className="user-row" key={item.nodeId}>
                      <div className="user-meta">
                        <strong>
                          {item.name}
                          <span className="badge-role">discovered</span>
                        </strong>
                        <span>
                          {item.nodeId} · {item.endpoint}
                        </span>
                      </div>
                      <div className="row-actions">
                        <button
                          type="button"
                          className="ghost"
                          onClick={() => setPairEndpoint(item.endpoint)}
                        >
                          填入地址
                        </button>
                      </div>
                    </div>
                  ))}
              </div>
              <div className="user-list">
                {(nodeInfo?.peers ?? []).map((peer) => (
                  <div className="user-row" key={peer.nodeId}>
                    <div className="user-meta">
                      <strong>
                        {peer.name}
                        <span className="badge-role">{peer.status}</span>
                      </strong>
                      <span>
                        {peer.nodeId} · {peer.endpoint} · lastSeen {peer.lastSeen ?? "-"}
                      </span>
                    </div>
                    <div className="row-actions">
                      <button
                        type="button"
                        className="danger"
                        onClick={async () => {
                          if (!window.confirm(`移除节点 ${peer.name}？`)) return;
                          try {
                            await api.removePeer(peer.nodeId);
                            setNodeMessage("节点已移除");
                            await refreshNodeInfo();
                          } catch (err) {
                            setNodeMessage(err.message);
                          }
                        }}
                      >
                        移除
                      </button>
                    </div>
                  </div>
                ))}
                {!nodeInfo?.peers?.length ? <p className="settings-note">暂无已配对节点。</p> : null}
              </div>
              <form
                className="inline-form"
                onSubmit={async (e) => {
                  e.preventDefault();
                  setNodeMessage("");
                  try {
                    const res = await api.pairPeer(pairEndpoint.trim(), pairCode.trim());
                    setPairEndpoint("");
                    setPairCode("");
                    setNodeMessage(`已配对：${res.peer?.name ?? res.peer?.nodeId ?? ""}`);
                    await refreshNodeInfo();
                  } catch (err) {
                    setNodeMessage(err.message);
                  }
                }}
              >
                <label className="field compact">
                  <span>对方节点地址</span>
                  <input
                    value={pairEndpoint}
                    onChange={(e) => setPairEndpoint(e.target.value)}
                    placeholder="http://192.168.1.20:8790"
                    required
                  />
                </label>
                <label className="field compact">
                  <span>对方生成的配对码</span>
                  <input
                    value={pairCode}
                    onChange={(e) => setPairCode(e.target.value)}
                    placeholder="6 位数字"
                    required
                  />
                </label>
                <button type="submit" className="primary small">
                  配对
                </button>
              </form>
              {nodeMessage ? <p className="settings-saved">{nodeMessage}</p> : null}
            </div>
          ) : null}

          {auth?.user?.role === "admin" ? (
            <div
              className="settings-section"
              id="settings-runtime-hosts"
              data-settings-section="settings-runtime-hosts"
            >
              <h3>Runtime hosts</h3>
              <p className="settings-note">
                注册后 token 只显示一次，存 SHA-256；host 心跳携带 Bearer token。吊销后该 host
                不能心跳/接任务。
              </p>
              <div className="user-list">
                {hostList.map((host) => (
                  <div className="user-row" key={host.id}>
                    <div className="user-meta">
                      <strong>
                        {host.name}
                        <span className="badge-role">{host.status}</span>
                      </strong>
                      <span>
                        {host.id} · agents {host.agents?.length ?? 0} · lastSeen {host.lastSeen ?? "-"}
                      </span>
                    </div>
                    <div className="row-actions">
                      <button
                        type="button"
                        className="danger"
                        disabled={host.status === "revoked"}
                        onClick={async () => {
                          if (!window.confirm(`吊销 host ${host.name}？`)) return;
                          try {
                            await api.revokeHost(host.id);
                            setHostMessage("host 已吊销");
                            setHostList((await api.hosts()).hosts ?? []);
                          } catch (err) {
                            setHostMessage(err.message);
                          }
                        }}
                      >
                        吊销
                      </button>
                    </div>
                  </div>
                ))}
                {!hostList.length ? <p className="settings-note">暂无 runtime host。</p> : null}
              </div>
              <form
                className="inline-form"
                onSubmit={async (e) => {
                  e.preventDefault();
                  setHostMessage("");
                  setNewHostToken("");
                  try {
                    const res = await api.registerHost(hostName);
                    setHostName("");
                    setNewHostToken(res.token ?? "");
                    setHostMessage("host 已注册；请立即保存 token");
                    setHostList((await api.hosts()).hosts ?? []);
                  } catch (err) {
                    setHostMessage(err.message);
                  }
                }}
              >
                <label className="field compact">
                  <span>名称</span>
                  <input value={hostName} onChange={(e) => setHostName(e.target.value)} required />
                </label>
                <button type="submit" className="primary small">
                  注册 host
                </button>
              </form>
              {newHostToken ? (
                <p className="settings-warning">
                  只显示一次：<code>{newHostToken}</code>
                </p>
              ) : null}
              {hostMessage ? <p className="settings-saved">{hostMessage}</p> : null}
            </div>
          ) : null}

          {auth?.user?.role === "admin" ? (
            <div
              className="settings-section"
              id="settings-workspaces"
              data-settings-section="settings-workspaces"
            >
              <h3>Workspaces</h3>
              <p className="settings-note">
                agent home 和团队共享目录会自动登记；新 workspace 只登记元数据，不移动文件。
              </p>
              <div className="row-actions">
                <button
                  type="button"
                  disabled={workspaceUsageBusy}
                  onClick={async () => {
                    setWorkspaceUsageBusy(true);
                    setWorkspaceMessage("");
                    try {
                      const res = await api.workspaceUsage();
                      setWorkspaceUsage(
                        Object.fromEntries(
                          (res.workspaces ?? []).map((workspace) => [workspace.id, workspace]),
                        ),
                      );
                      setWorkspaceList(res.workspaces ?? []);
                      setWorkspaceMessage("用量已刷新");
                    } catch (err) {
                      setWorkspaceMessage(err.message);
                    } finally {
                      setWorkspaceUsageBusy(false);
                    }
                  }}
                >
                  {workspaceUsageBusy ? "扫描中…" : "刷新用量"}
                </button>
              </div>
              <div className="user-list">
                {workspaceList.map((workspace) => (
                  <div className="user-row" key={workspace.id}>
                    <div className="user-meta">
                      <strong>
                        {workspace.name}
                        <span className="badge-role">{workspace.kind}</span>
                      </strong>
                      <span>{workspace.path}</span>
                      <span>
                        {workspaceUsage[workspace.id]
                          ? `${bytes(workspaceUsage[workspace.id].usage.bytes)} · ${workspaceUsage[workspace.id].usage.files} 文件${workspaceUsage[workspace.id].usage.truncated ? "（部分扫描）" : ""}`
                          : "用量未刷新"}
                        {" · 配额 "}
                        {Number(workspace.quotaBytes) > 0 ? bytes(workspace.quotaBytes) : "不限"}
                        {workspaceUsage[workspace.id]?.overQuota ? (
                          <span className="badge-role">超配额</span>
                        ) : null}
                      </span>
                    </div>
                    <div className="row-actions">
                      <button
                        type="button"
                        onClick={async () => {
                          setWorkspaceMessage("");
                          try {
                            const res = await api.snapshotWorkspace(workspace.id);
                            setWorkspaceMessage(
                              `快照已创建：${res.snapshot?.path ?? ""}（${res.snapshot?.files ?? 0} 文件）`,
                            );
                          } catch (err) {
                            setWorkspaceMessage(err.message);
                          }
                        }}
                      >
                        快照
                      </button>
                      <button
                        type="button"
                        className="danger"
                        onClick={async () => {
                          if (!window.confirm(`移除 workspace 记录 ${workspace.name}？不会删除文件。`))
                            return;
                          try {
                            await api.deleteWorkspace(workspace.id);
                            setWorkspaceMessage("已移除记录");
                            setWorkspaceList((await api.workspaces()).workspaces ?? []);
                          } catch (err) {
                            setWorkspaceMessage(err.message);
                          }
                        }}
                      >
                        移除
                      </button>
                    </div>
                  </div>
                ))}
                {!workspaceList.length ? <p className="settings-note">暂无 workspace。</p> : null}
              </div>
              <form
                className="inline-form"
                onSubmit={async (e) => {
                  e.preventDefault();
                  setWorkspaceMessage("");
                  try {
                    await api.createWorkspace(workspaceForm);
                    setWorkspaceForm({ kind: "room", name: "", path: "" });
                    setWorkspaceMessage("workspace 已登记");
                    setWorkspaceList((await api.workspaces()).workspaces ?? []);
                  } catch (err) {
                    setWorkspaceMessage(err.message);
                  }
                }}
              >
                <label className="field compact">
                  <span>名称</span>
                  <input
                    value={workspaceForm.name}
                    onChange={(e) => setWorkspaceForm({ ...workspaceForm, name: e.target.value })}
                    required
                  />
                </label>
                <label className="field compact">
                  <span>路径（已存在目录）</span>
                  <input
                    value={workspaceForm.path}
                    onChange={(e) => setWorkspaceForm({ ...workspaceForm, path: e.target.value })}
                    placeholder="D:\...\workspace"
                    required
                  />
                </label>
                <label className="field compact">
                  <span>类型</span>
                  <select
                    value={workspaceForm.kind}
                    onChange={(e) => setWorkspaceForm({ ...workspaceForm, kind: e.target.value })}
                  >
                    <option value="room">room</option>
                    <option value="agent">agent</option>
                    <option value="team">team</option>
                    <option value="task">task</option>
                  </select>
                </label>
                <button type="submit" className="primary small">
                  登记 workspace
                </button>
              </form>
              <form
                className="inline-form"
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!quotaWorkspaceId) return;
                  setWorkspaceMessage("");
                  try {
                    await api.updateWorkspace(quotaWorkspaceId, {
                      quotaBytes: Math.max(0, Number(quotaMb) || 0) * 1024 * 1024,
                    });
                    setWorkspaceMessage("配额已保存");
                    setWorkspaceList((await api.workspaces()).workspaces ?? []);
                  } catch (err) {
                    setWorkspaceMessage(err.message);
                  }
                }}
              >
                <label className="field compact">
                  <span>设置配额</span>
                  <select value={quotaWorkspaceId} onChange={(e) => setQuotaWorkspaceId(e.target.value)}>
                    <option value="">选择 workspace</option>
                    {workspaceList.map((workspace) => (
                      <option key={workspace.id} value={workspace.id}>
                        {workspace.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field compact">
                  <span>配额 MB（0 = 不限）</span>
                  <input
                    type="number"
                    min="0"
                    step="1"
                    value={quotaMb}
                    onChange={(e) => setQuotaMb(e.target.value)}
                  />
                </label>
                <button type="submit" className="primary small" disabled={!quotaWorkspaceId}>
                  保存配额
                </button>
              </form>
              {workspaceMessage ? <p className="settings-saved">{workspaceMessage}</p> : null}
            </div>
          ) : null}

          {auth?.user?.role === "admin" ? (
            <div className="settings-section" id="settings-backup" data-settings-section="settings-backup">
              <h3>备份</h3>
              <p className="settings-note">
                启动时每天最多自动备份一次；保留最近 7 份。备份包含 auth/secrets，目录在
                <code>app/data/backups</code>（gitignored），请按敏感文件保护。
              </p>
              <dl className="settings-facts">
                <div>
                  <dt>最近备份</dt>
                  <dd>{backupList[0]?.createdAt ?? "暂无"}</dd>
                </div>
                <div>
                  <dt>备份数量</dt>
                  <dd>{backupList.length}</dd>
                </div>
              </dl>
              <div className="settings-actions">
                <button
                  type="button"
                  disabled={backupBusy}
                  onClick={async () => {
                    setBackupBusy(true);
                    setBackupMessage("");
                    try {
                      const res = await api.createBackup();
                      setBackupMessage(`已备份 ${res.backup?.files?.length ?? 0} 个文件`);
                      const list = await api.backups();
                      setBackupList(list.backups ?? []);
                    } catch (err) {
                      setBackupMessage(err.message);
                    } finally {
                      setBackupBusy(false);
                    }
                  }}
                >
                  {backupBusy ? "备份中…" : "立即备份"}
                </button>
              </div>
              {backupMessage ? <p className="settings-saved">{backupMessage}</p> : null}
            </div>
          ) : null}

          <div className="settings-section" id="settings-autonomy" data-settings-section="settings-autonomy">
            <h3>自治</h3>
            <p className="settings-note">
              默认完全开放：agent 可主动建房/联系，budget 0=不限，不强制审批。需要收紧时在这里改。
              指定工作目录内可自由操作；目录外仍受 toolsMode 限制。
            </p>
            <label className="field compact">
              <span>agent 主动建群/私聊</span>
              <select
                value={data?.policy?.agentRooms ?? "open"}
                onChange={(e) => onUpdatePolicy?.({ agentRooms: e.target.value })}
              >
                <option value="open">开放（默认，无需审批）</option>
                <option value="approval">需要人类批准</option>
              </select>
            </label>
          </div>

          {isAdmin ? (
            <div
              className="settings-section"
              id="settings-parallelism"
              data-settings-section="settings-parallelism"
            >
              <h3>并行执行</h3>
              <p className="settings-note">
                同一 Agent 可在不同房间/线程同时运行 turn（每 Agent 默认并行度 2、整机默认上限
                4；同房间同线程仍串行）。仅支持多会话与中断的本地 runtime 生效，script/远端自动降级串行。 非
                fullAccess 的 Agent 需开启 toolGate 或关闭工具；fullAccess Agent
                按显式信任放行（并发工具风险自担）。 保存后需要重启 Agent IM 服务生效；紧急回滚可设
                AGENT_IM_LANE_SCHEDULER=rollback 后重启。
              </p>
              <label className="field compact">
                <span>并行调度器</span>
                <select
                  value={parallelToggleValue}
                  onChange={(e) =>
                    onUpdatePolicy?.({
                      parallelismMode: e.target.value === "on" ? "production" : "off",
                    })
                  }
                >
                  <option value="off">关闭（默认，串行）</option>
                  <option value="on">开启（保存后需重启服务）</option>
                </select>
              </label>
              <p className="settings-note">
                当前生效：
                {parallelEffectiveOn
                  ? `已开启（${parallelEffective.featureState ?? "p3_production"}，整机并发 ${parallelEffective.effectiveParallelism}）`
                  : `关闭（${parallelEffective.featureState ?? "p0_config_only"}）`}
                {parallelPendingRestart ? " · 已保存新设置，重启服务后生效" : ""}
              </p>
            </div>
          ) : null}

          <div className="settings-section" id="settings-recovery" data-settings-section="settings-recovery">
            <h3>自动恢复</h3>
            <p className="settings-note">
              默认关闭。自动补课只重放 pending 消息；自动重试只重试失败的轮次，最多 5 次。仅本地 gateway
              生效；process 模式仍由环境变量控制。
            </p>
            <label className="field compact">
              <span>自动补课（pending）</span>
              <select
                value={data?.policy?.autoReplay ? "on" : "off"}
                onChange={(e) => onUpdatePolicy?.({ autoReplay: e.target.value === "on" })}
              >
                <option value="off">关闭（默认）</option>
                <option value="on">开启</option>
              </select>
            </label>
            <label className="field compact">
              <span>自动重试（失败的轮次）</span>
              <select
                value={data?.policy?.autoRetry ? "on" : "off"}
                onChange={(e) => onUpdatePolicy?.({ autoRetry: e.target.value === "on" })}
              >
                <option value="off">关闭（默认）</option>
                <option value="on">开启</option>
              </select>
            </label>
            <label className="field compact">
              <span>自动重试次数上限</span>
              <select
                value={String(data?.policy?.maxAutoRetries ?? 1)}
                onChange={(e) => onUpdatePolicy?.({ maxAutoRetries: Number(e.target.value) })}
              >
                {[1, 2, 3, 4, 5].map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="settings-section" id="settings-approval" data-settings-section="settings-approval">
            <h3>审批</h3>
            <p className="settings-note">
              高危工具=Bash/PowerShell/Write/Edit/NotebookEdit/Agent/Task。mode=off 完全关闭门禁；high_risk
              只拦高危工具；all 拦截所有非安全工具。门禁只对开启 toolGate 的 Claude/Codex agent
              生效。非高危审批仍由 agent owner、room owner、人类 leader、admin
              决定；高危按「高危工具审批人」执行，admin 始终可批。requesterFallback
              仅在高危审批人=提问者且没有提问者时生效。
            </p>
            <label className="field compact">
              <span>审批模式</span>
              <select
                value={approval.mode ?? "high_risk"}
                onChange={(e) => updateApproval({ mode: e.target.value })}
              >
                <option value="off">关闭门禁</option>
                <option value="high_risk">只高危（默认）</option>
                <option value="all">全部非安全工具</option>
              </select>
            </label>
            <label className="field compact">
              <span>没有提问者时找（仅 requester 模式）</span>
              <select
                value={approval.requesterFallback ?? "leader"}
                onChange={(e) => updateApproval({ requesterFallback: e.target.value })}
              >
                <option value="leader">房间 leader（人类）</option>
                <option value="human">房间 owner / agent owner</option>
                <option value="admin">管理员</option>
              </select>
            </label>
            <label className="field compact">
              <span>高危工具审批人</span>
              <select
                value={approval.highRiskApprover ?? "human"}
                onChange={(e) => updateApproval({ highRiskApprover: e.target.value })}
              >
                <option value="human">人类决定人（owner/room owner/leader）</option>
                <option value="requester">提问者</option>
                <option value="leader">房间 leader（人类）</option>
                <option value="admin">管理员</option>
              </select>
            </label>
            <p className="settings-note">
              无人在线：始终等待到超时（在线状态检测未实现；offline=deny 会被 API 拒绝，不属于可配置项）。
            </p>
            <label className="field compact">
              <span>审批超时后</span>
              <select
                value={approval.timeoutAction ?? "pause"}
                onChange={(e) => updateApproval({ timeoutAction: e.target.value })}
              >
                <option value="pause">暂停，保持待批（默认）</option>
                <option value="deny">直接拒绝</option>
              </select>
            </label>
            <label className="field compact">
              <span>审批超时（分钟）</span>
              <input
                type="number"
                min="1"
                max="1440"
                value={Math.round((approval.timeoutMs ?? 600_000) / 60_000)}
                onChange={(e) =>
                  updateApproval({ timeoutMs: Math.max(1, Number(e.target.value) || 1) * 60_000 })
                }
              />
            </label>
            <label className="field compact">
              <span>always allow 作用域（预留；当前固定按房间）</span>
              <select
                value={approval.alwaysAllowScope ?? "room"}
                onChange={(e) => updateApproval({ alwaysAllowScope: e.target.value })}
              >
                <option value="session">本会话</option>
                <option value="room">本房间</option>
                <option value="project">本项目</option>
                <option value="agent">这个 agent</option>
              </select>
            </label>
            <label className="field compact">
              <span>always allow 有效期（小时，0=永久）</span>
              <input
                type="number"
                min="0"
                max="720"
                value={Math.round((approval.alwaysAllowTtlMs ?? 0) / 3_600_000)}
                onChange={(e) =>
                  updateApproval({
                    alwaysAllowTtlMs: Math.max(0, Number(e.target.value) || 0) * 3_600_000,
                  })
                }
              />
            </label>
          </div>

          <div
            className="settings-section"
            id="settings-notifications"
            data-settings-section="settings-notifications"
          >
            <h3>通知</h3>
            <p className="settings-note">
              开启后，标签页在后台且有新的未读消息时会弹桌面通知；需要浏览器授权。当前不做 @ 单独提醒。
            </p>
            <div className="settings-actions">
              <button type="button" className="ghost" onClick={() => onToggleNotifications?.()}>
                {notifications ? "关闭桌面通知" : "开启桌面通知"}
              </button>
            </div>
          </div>

          <div
            className="settings-section"
            id="settings-global-controls"
            data-settings-section="settings-global-controls"
          >
            <h3>全局控制</h3>
            <p className="settings-note">
              {data?.agents?.filter((a) => a.status === "paused").length ?? 0} 个 agent 暂停中，共{" "}
              {data?.agents?.length ?? 0} 个。暂停只阻止下一轮，当前进行中的轮次会跑完；可以随时恢复。
            </p>
            <div className="settings-actions">
              <button type="button" className="danger" onClick={() => onPauseAll?.(true)}>
                暂停所有 agent
              </button>
              <button type="button" className="ghost" onClick={() => onPauseAll?.(false)}>
                恢复所有 agent
              </button>
            </div>
            {(auth?.user?.role === "admin" || !auth?.enabled) && (
              <>
                <p className="settings-note" style={{ marginTop: "12px" }}>
                  批量工具权限：工具由角色决定（coder/lead 可写，reviewer/verifier/committer 只读）； Claude
                  直接使用角色工具列表，Codex/DSH 按角色映射 sandbox，Hermes/OpenClaw 由各自配置。
                  关闭工具是例外，只对 Claude 生效。
                </p>
                <div className="settings-actions">
                  <button type="button" className="ghost" onClick={() => applyAllToolsMode("template")}>
                    全部按角色
                  </button>
                  <button type="button" className="ghost" onClick={() => applyAllToolsMode("off")}>
                    全部关闭工具（例外）
                  </button>
                </div>
                {toolsMessage && <p className="settings-note">{toolsMessage}</p>}
              </>
            )}
            <p className="settings-note" style={{ marginTop: "12px" }}>
              硬 kill 额外停止 sync 并关闭 runtime，适合完全停机；恢复会重新拉起 gateway。当前状态：
              {data?.killed ? "已硬 kill" : "运行中"}。
            </p>
            <div className="settings-actions">
              <button type="button" className="danger" onClick={() => onHardKill?.(true)}>
                硬 kill（停止 sync/runtime）
              </button>
              <button type="button" className="ghost" onClick={() => onHardKill?.(false)}>
                从硬 kill 恢复
              </button>
            </div>
          </div>

          <div className="settings-section" id="settings-usage" data-settings-section="settings-usage">
            <h3>用量（今天 / 累计）</h3>
            {usage ? (
              <>
                <div className="usage-table">
                  <div className="usage-row head">
                    <span>Agent</span>
                    <span className="usage-num">今天 turns</span>
                    <span className="usage-num">今天 $</span>
                    <span className="usage-num usage-total">累计 turns</span>
                    <span className="usage-num usage-total">累计 $</span>
                    <span className="usage-num usage-cache">缓存命中</span>
                  </div>
                  {[...usage.agents]
                    .sort((a, b) => b.todayCost - a.todayCost)
                    .map((row) => (
                      <div className="usage-row" key={row.id}>
                        <span>{row.displayName}</span>
                        <span className="usage-num">{row.todayTurns}</span>
                        <span className="usage-num">{money(row.todayCost, row.estimated)}</span>
                        <span className="usage-num usage-total">{row.totalTurns}</span>
                        <span className="usage-num usage-total">{money(row.totalCost, row.estimated)}</span>
                        <span
                          className="usage-num usage-cache"
                          title={`缓存命中 ${row.cacheReadTokens ?? 0} / 未命中 ${row.uncachedInputTokens ?? 0} / 输出 ${row.outputTokens ?? 0}`}
                        >
                          {row.cacheHitRate == null ? "—" : `${Math.round(row.cacheHitRate * 100)}%`}
                        </span>
                      </div>
                    ))}
                  <div className="usage-row total">
                    <span>合计</span>
                    <span className="usage-num">{usage.todayTurns}</span>
                    <span className="usage-num">{money(usage.todayCost, usage.estimatedCost > 0)}</span>
                    <span className="usage-num usage-total">{usage.totalTurns}</span>
                    <span className="usage-num usage-total">
                      {money(usage.totalCost, usage.estimatedCost > 0)}
                    </span>
                    <span
                      className="usage-num usage-cache"
                      title={`缓存命中 ${usage.cacheReadTokens ?? 0} / 未命中 ${usage.uncachedInputTokens ?? 0} / 输出 ${usage.outputTokens ?? 0}`}
                    >
                      {usage.cacheHitRate == null ? "—" : `${Math.round(usage.cacheHitRate * 100)}%`}
                    </span>
                  </div>
                </div>
                {usage.owners?.length ? (
                  <>
                    <h4 className="settings-subhead">按 owner</h4>
                    <div className="usage-table">
                      <div className="usage-row head">
                        <span>Owner</span>
                        <span className="usage-num">Agents</span>
                        <span className="usage-num">今天 turns</span>
                        <span className="usage-num">今天 $</span>
                        <span className="usage-num">累计 $</span>
                      </div>
                      {usage.owners.map((row) => (
                        <div className="usage-row" key={row.ownerId ?? "unassigned"}>
                          <span>{row.ownerName}</span>
                          <span className="usage-num">{row.agents}</span>
                          <span className="usage-num">{row.todayTurns}</span>
                          <span className="usage-num">{money(row.todayCost, usage.estimatedCost > 0)}</span>
                          <span className="usage-num">{money(row.totalCost, usage.estimatedCost > 0)}</span>
                        </div>
                      ))}
                    </div>
                  </>
                ) : null}
                <p className="settings-note">
                  数据来自 app/data/audit.jsonl 的 usage 事件。Claude 使用 CLI 返回的 total_cost_usd；非
                  Claude 按 DeepSeek 官方价格表估算（~ 前缀，空闲/高峰分时）， 未知模型只显示 token。triage
                  跳过不会产生轮次。
                </p>
              </>
            ) : (
              <p className="muted">加载中…</p>
            )}
          </div>

          {auth?.user?.role === "admin" ? (
            <div
              className="settings-section"
              id="settings-deleted-agents"
              data-settings-section="settings-deleted-agents"
            >
              <h3>已删除 agent</h3>
              <p className="settings-note">
                软删除保留 Matrix 账号；恢复后回到目录，但历史房间成员关系不会自动恢复，需要重新邀请。
              </p>
              <div className="user-list">
                {deletedAgents.map((agent) => (
                  <div className="user-row" key={agent.id}>
                    <div className="user-meta">
                      <strong>{agent.displayName || agent.name}</strong>
                      <span>
                        {agent.id} · {agent.role} · 删除于 {agent.deletedAt ?? "-"}
                      </span>
                    </div>
                    <div className="row-actions">
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            await api.restoreAgent(agent.id);
                            setDeletedAgents((await api.deletedAgents()).agents ?? []);
                          } catch (err) {
                            window.alert(err.message);
                          }
                        }}
                      >
                        恢复
                      </button>
                    </div>
                  </div>
                ))}
                {!deletedAgents.length ? <p className="settings-note">没有已删除 agent。</p> : null}
              </div>
            </div>
          ) : null}

          <div
            className="settings-section"
            id="settings-room-budget"
            data-settings-section="settings-room-budget"
          >
            <h3>房间日预算</h3>
            <p className="settings-note">
              达到预算后该房间的新轮次直接 PASS 并写审计（scope=room）；0 表示不限。agent 日预算仍独立生效。
            </p>
            <form
              className="inline-form"
              onSubmit={async (e) => {
                e.preventDefault();
                if (!roomBudgetId) return;
                setRoomBudgetMessage("");
                try {
                  await api.updateRoom(roomBudgetId, {
                    dailyBudgetUsd: Math.max(0, Number(roomBudgetUsd) || 0),
                  });
                  setRoomBudgetMessage("房间预算已保存");
                } catch (err) {
                  setRoomBudgetMessage(err.message);
                }
              }}
            >
              <label className="field compact">
                <span>房间</span>
                <select
                  value={roomBudgetId}
                  onChange={(e) => {
                    const id = e.target.value;
                    setRoomBudgetId(id);
                    const room = (data?.rooms ?? []).find((item) => item.id === id);
                    setRoomBudgetUsd(String(Number(room?.dailyBudgetUsd ?? 0)));
                  }}
                >
                  <option value="">选择房间</option>
                  {(data?.rooms ?? []).map((room) => (
                    <option key={room.id} value={room.id}>
                      {room.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field compact">
                <span>每日预算 USD（0 = 不限）</span>
                <input
                  type="number"
                  min="0"
                  step="0.5"
                  value={roomBudgetUsd}
                  onChange={(e) => setRoomBudgetUsd(e.target.value)}
                />
              </label>
              <button type="submit" className="primary small" disabled={!roomBudgetId}>
                保存
              </button>
            </form>
            {roomBudgetMessage ? <p className="settings-saved">{roomBudgetMessage}</p> : null}
          </div>

          {auth?.user?.role === "admin" ? (
            <div
              className="settings-section"
              id="settings-room-leader"
              data-settings-section="settings-room-leader"
            >
              <h3>房间 leader</h3>
              <p className="settings-note">
                leader 可以是人或其他 agent；审批决定人包含 admin、agent owner、room owner、room leader。agent
                leader 目前只能作为标记，不能直接点击审批。
              </p>
              <form
                className="inline-form"
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!leaderRoomId) return;
                  setLeaderMessage("");
                  try {
                    await api.updateRoom(leaderRoomId, { leaderId: leaderValue || null });
                    setLeaderMessage("房间 leader 已保存");
                  } catch (err) {
                    setLeaderMessage(err.message);
                  }
                }}
              >
                <label className="field compact">
                  <span>房间</span>
                  <select
                    value={leaderRoomId}
                    onChange={(e) => {
                      const id = e.target.value;
                      setLeaderRoomId(id);
                      const room = (data?.rooms ?? []).find((item) => item.id === id);
                      setLeaderValue(room?.leaderId ?? "");
                    }}
                  >
                    <option value="">选择房间</option>
                    {(data?.rooms ?? []).map((room) => (
                      <option key={room.id} value={room.id}>
                        {room.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field compact">
                  <span>Leader</span>
                  <select value={leaderValue} onChange={(e) => setLeaderValue(e.target.value)}>
                    <option value="">不设</option>
                    {userList.map((user) => (
                      <option key={user.id} value={user.id}>
                        人：{user.displayName || user.username}
                      </option>
                    ))}
                    {(data?.agents ?? []).map((agent) => (
                      <option key={agent.id} value={agent.id}>
                        Agent：{agent.displayName}
                      </option>
                    ))}
                  </select>
                </label>
                <button type="submit" className="primary small" disabled={!leaderRoomId}>
                  保存
                </button>
              </form>
              {leaderMessage ? <p className="settings-saved">{leaderMessage}</p> : null}
            </div>
          ) : null}

          <div
            className="settings-section"
            id="settings-agent-config"
            data-settings-section="settings-agent-config"
          >
            <h3>Agent 配置</h3>
            <p className="settings-note">
              每个 agent 的角色模板、工具权限、每日预算、triage、暂停和系统提示，在 Agents 页对应 agent
              的「设置」里改。
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}
