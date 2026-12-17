import { useEffect, useState } from "react";
import { api } from "../api";
import Icon from "./Icon";
import SecuritySettings from "./SecuritySettings";

const USD = new Intl.NumberFormat("zh-CN", { style: "currency", currency: "USD", maximumFractionDigits: 4 });
const money = (value, estimated = false) => `${estimated ? "~" : ""}${USD.format(value)}`;
async function decApi(path, { method = "GET", body } = {}) {
  const res = await fetch(`/api/dec${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) throw new Error(data?.error || `${res.status} ${res.statusText}`);
  return data;
}

const bytes = (value) => {
  const n = Math.max(0, Number(value) || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
};

export default function SettingsView({
  data,
  auth,
  notifications,
  onToggleNotifications,
  onPauseAll,
  onUpdatePolicy,
  onHardKill,
  onRefresh,
  onLogout,
  onActivity,
  onBack,
}) {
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
  const [decData, setDecData] = useState(null);
  const [decMessage, setDecMessage] = useState("");
  const [decOrgName, setDecOrgName] = useState("");
  const [decInviteOrg, setDecInviteOrg] = useState("");
  const [decInviteKey, setDecInviteKey] = useState("");
  const [decInviteName, setDecInviteName] = useState("");
  const [decInviteCode, setDecInviteCode] = useState("");
  const [decInviteResult, setDecInviteResult] = useState(null);
  const [decJoin, setDecJoin] = useState({ orgId: "", inviteId: "", code: "", endpoint: "" });
  const [decWorkspaceRoot, setDecWorkspaceRoot] = useState("");
  const [decWorkspaceDirty, setDecWorkspaceDirty] = useState(false);
  const [decWorkspaceMsg, setDecWorkspaceMsg] = useState("");
  const [pairingCode, setPairingCode] = useState(null);
  const [pairEndpoint, setPairEndpoint] = useState("");
  const [pairCode, setPairCode] = useState("");
  const [teamList, setTeamList] = useState([]);
  const [userList, setUserList] = useState([]);
  const [teamName, setTeamName] = useState("");
  const [teamMembers, setTeamMembers] = useState([]);
  const [teamMessage, setTeamMessage] = useState("");
  const approval = data?.policy?.approval ?? {};
  // offline=deny is rejected by the API (no presence tracking); always
  // normalize the stored value back to the only implemented behavior.
  const updateApproval = (patch) =>
    onUpdatePolicy?.({ approval: { ...approval, ...patch, offline: "wait" } });
  const refreshNodeInfo = () =>
    api
      .nodeInfo()
      .then((res) => setNodeInfo(res))
      .catch(() => {});
  const refreshDec = () =>
    decApi("/bootstrap")
      .then((res) => setDecData(res))
      .catch(() => {});
  useEffect(() => {
    if (auth?.user?.role !== "admin") return undefined;
    refreshDec();
    const timer = setInterval(refreshDec, 5000);
    return () => clearInterval(timer);
  }, [auth?.user?.role]);
  useEffect(() => {
    if (!decWorkspaceDirty) setDecWorkspaceRoot(decData?.settings?.workspaceRoot ?? "");
  }, [decData?.settings?.workspaceRoot, decWorkspaceDirty]);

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

      <div className="settings-section">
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
        </dl>
      </div>

      {auth?.user?.role === "admin" ? (
        <div className="settings-section">
          <h3>管理</h3>
          <p className="settings-note">
            活动 / 审计包含 gateway 事件、工具调用和成本明细，只对管理员开放，不放在主导航里。
          </p>
          <div className="settings-actions">
            <button type="button" onClick={onActivity}>
              打开活动 / 审计
            </button>
          </div>
        </div>
      ) : null}

      {auth?.enabled ? <SecuritySettings auth={auth} onLogout={onLogout} /> : null}

      {auth?.user?.role === "admin" ? (
        <div className="settings-section">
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
              <input name="weeklyDigest" defaultValue={data?.policy?.operator?.weeklyDigest ?? "mon 09:00"} />
            </label>
            <button type="submit" className="primary small">
              保存通知配置
            </button>
          </form>
        </div>
      ) : null}

      {auth?.user?.role === "admin" ? (
        <div className="settings-section">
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
        <div className="settings-section">
          <h3>去中心化组织网络</h3>
          <p className="settings-note">
            每台安装 Agent IM 的主机都是一个节点（host）；不创建组织也可以先在本机使用会话、Agents 和任务。
            创建或加入组织后，主机之间会在局域网自动发现并同步组织账本、目录、房间消息和任务。
          </p>
          {decData?.host ? (
            <div className="user-list">
              <div className="user-row">
                <div className="user-meta">
                  <strong>
                    {decData.host.name}
                    <span className="badge-role">
                      {decData.orgs?.length ? `${decData.orgs.length} org` : "本地模式"}
                    </span>
                  </strong>
                  <span>
                    {decData.host.hostId} · master {decData.master?.id} · 指纹 {decData.host.fingerprint}
                  </span>
                  <span>
                    endpoints：
                    {(decData.host.endpoints?.length ? decData.host.endpoints : [decData.host.endpoint]).join(
                      " / ",
                    )}
                  </span>
                </div>
                <div className="row-actions">
                  <button
                    type="button"
                    className="ghost"
                    onClick={async () => {
                      setDecMessage("");
                      try {
                        await decApi("/sync", { method: "POST", body: {} });
                        setDecMessage("已同步组织节点");
                        await refreshDec();
                      } catch (err) {
                        setDecMessage(err.message);
                      }
                    }}
                  >
                    同步全部节点
                  </button>
                  <button type="button" className="ghost" onClick={() => refreshDec()}>
                    刷新
                  </button>
                </div>
              </div>
            </div>
          ) : null}

          {decData?.master?.publicKey ? (
            <div style={{ marginTop: 12 }}>
              <h4 className="settings-subhead">我的 master 公钥</h4>
              <p className="settings-note">
                邀请其他同事加入组织时，把这段公钥 PEM
                发给对方组织的管理员；加入别人组织时，把它发给邀请你的人。
              </p>
              <textarea
                readOnly
                value={decData.master.publicKey}
                rows={3}
                style={{ width: "100%", fontFamily: "monospace", fontSize: 12 }}
                onFocus={(e) => e.target.select()}
              />
              <div className="row-actions">
                <button
                  type="button"
                  className="ghost"
                  onClick={async () => {
                    setDecMessage("");
                    try {
                      await navigator.clipboard.writeText(decData.master.publicKey);
                      setDecMessage("已复制我的 master 公钥");
                    } catch {
                      setDecMessage("复制失败，请手动选中文本框内容复制");
                    }
                  }}
                >
                  复制我的公钥
                </button>
              </div>
            </div>
          ) : null}

          <div style={{ marginTop: 12 }}>
            <h4 className="settings-subhead">局域网发现的主机</h4>
            <p className="settings-note">
              自动发现同一局域网内运行 Agent IM 的主机（UDP
              47890）。请先创建组织，再选择主机发起邀请；对方界面会弹出通知，确认后自动加入组织并同步。
            </p>
            <div className="user-list">
              {(decData?.discovered ?? []).map((item) => (
                <div className="user-row" key={item.hostId}>
                  <div className="user-meta">
                    <strong>
                      {item.name}
                      <span className="badge-role">{item.hostId}</span>
                    </strong>
                    <span>
                      {(item.endpoints?.length ? item.endpoints : [item.endpoint])
                        .filter(Boolean)
                        .join(" / ") || "—"}{" "}
                      · 指纹 {item.fingerprint || "—"}
                    </span>
                  </div>
                  <div className="row-actions">
                    <button
                      type="button"
                      className="primary small"
                      disabled={!decData?.orgs?.length}
                      onClick={async () => {
                        setDecMessage("");
                        const orgId = decInviteOrg || decData.orgs[0]?.orgId;
                        try {
                          await decApi(`/orgs/${encodeURIComponent(orgId)}/invite-host`, {
                            method: "POST",
                            body: { hostId: item.hostId },
                          });
                          setDecMessage(`已向 ${item.name} 发送邀请，等待对方确认`);
                          await refreshDec();
                        } catch (err) {
                          setDecMessage(err.message);
                        }
                      }}
                    >
                      邀请加入组织
                    </button>
                  </div>
                </div>
              ))}
              {!decData?.discovered?.length ? (
                <p className="settings-note">
                  暂未发现同局域网的其他主机：请确认对方已启动、防火墙允许 UDP 47890 组播，并处于同一广播域。
                </p>
              ) : null}
            </div>
            {decData?.orgs?.length ? (
              <p className="settings-note">
                当前使用组织：
                <select
                  value={decInviteOrg || decData.orgs[0]?.orgId || ""}
                  onChange={(e) => setDecInviteOrg(e.target.value)}
                >
                  {decData.orgs.map((org) => (
                    <option key={org.orgId} value={org.orgId}>
                      {org.name}
                    </option>
                  ))}
                </select>
              </p>
            ) : (
              <p className="settings-note">还没有组织：先在上方创建组织，才能邀请其他主机。</p>
            )}
          </div>

          {decData?.settings ? (
            <div style={{ marginTop: 12 }}>
              <h4 className="settings-subhead">工作空间根目录</h4>
              <p className="settings-note">
                当前生效：
                <code>{decData.settings.workspaceRoot || "默认（数据目录下 decentralized）"}</code>
                <br />
                Agent 目录：<code>{decData.settings.agentsBase || "—"}/&lt;agent-name&gt;/</code>
                <br />
                任务目录：<code>{decData.settings.tasksBase || "—"}/&lt;taskId&gt;/</code>
                <br />
                修改后新 turn 生效，已有工作区文件不会自动搬迁；有 Agent 正在执行时不能修改。
              </p>
              <form
                className="inline-form"
                onSubmit={async (e) => {
                  e.preventDefault();
                  setDecWorkspaceMsg("");
                  try {
                    const res = await decApi("/settings", {
                      method: "PATCH",
                      body: { workspaceRoot: decWorkspaceRoot.trim() || null },
                    });
                    setDecWorkspaceDirty(false);
                    setDecWorkspaceRoot(res.settings?.workspaceRoot ?? "");
                    setDecWorkspaceMsg("已保存，新的 turn 会使用新的工作空间根目录");
                    await refreshDec();
                  } catch (err) {
                    setDecWorkspaceMsg(err.message);
                  }
                }}
              >
                <label className="field compact" style={{ minWidth: 340 }}>
                  <span>根目录（留空恢复默认）</span>
                  <input
                    value={decWorkspaceRoot}
                    onChange={(e) => {
                      setDecWorkspaceRoot(e.target.value);
                      setDecWorkspaceDirty(true);
                      setDecWorkspaceMsg("");
                    }}
                    placeholder={
                      decData.settings.workspaceRootDefault || decData.settings.dataDir || "留空使用默认目录"
                    }
                    spellCheck={false}
                  />
                </label>
                <button type="submit" className="primary small">
                  保存
                </button>
                <button
                  type="button"
                  className="ghost"
                  onClick={async () => {
                    setDecWorkspaceMsg("");
                    try {
                      const res = await decApi("/settings", {
                        method: "PATCH",
                        body: { workspaceRoot: null },
                      });
                      setDecWorkspaceDirty(false);
                      setDecWorkspaceRoot(res.settings?.workspaceRoot ?? "");
                      setDecWorkspaceMsg("已恢复默认工作空间根目录");
                      await refreshDec();
                    } catch (err) {
                      setDecWorkspaceMsg(err.message);
                    }
                  }}
                >
                  恢复默认
                </button>
              </form>
              {decWorkspaceMsg ? <p className="settings-saved">{decWorkspaceMsg}</p> : null}
            </div>
          ) : null}

          <div
            className="grid"
            style={{ display: "grid", gap: 12, gridTemplateColumns: "repeat(auto-fit,minmax(280px,1fr))" }}
          >
            <form
              className="inline-form"
              onSubmit={async (e) => {
                e.preventDefault();
                setDecMessage("");
                try {
                  await decApi("/orgs", { method: "POST", body: { name: decOrgName.trim() } });
                  setDecOrgName("");
                  setDecMessage("组织已创建");
                  await refreshDec();
                } catch (err) {
                  setDecMessage(err.message);
                }
              }}
            >
              <label className="field compact">
                <span>创建组织</span>
                <input
                  value={decOrgName}
                  onChange={(e) => setDecOrgName(e.target.value)}
                  placeholder="公司/团队名称"
                  required
                />
              </label>
              <button type="submit" className="primary small">
                创建组织
              </button>
            </form>

            <form
              className="inline-form"
              onSubmit={async (e) => {
                e.preventDefault();
                setDecMessage("");
                try {
                  const res = await decApi("/orgs/join", {
                    method: "POST",
                    body: {
                      orgId: decJoin.orgId.trim(),
                      inviteId: decJoin.inviteId.trim(),
                      code: decJoin.code.trim() || null,
                      endpoint: decJoin.endpoint.trim(),
                    },
                  });
                  setDecMessage(`已加入组织：${res.state?.name ?? decJoin.orgId}`);
                  await refreshDec();
                } catch (err) {
                  setDecMessage(err.message);
                }
              }}
            >
              <label className="field compact">
                <span>加入组织 · orgId</span>
                <input
                  value={decJoin.orgId}
                  onChange={(e) => setDecJoin({ ...decJoin, orgId: e.target.value })}
                  required
                />
              </label>
              <label className="field compact">
                <span>inviteId</span>
                <input
                  value={decJoin.inviteId}
                  onChange={(e) => setDecJoin({ ...decJoin, inviteId: e.target.value })}
                  required
                />
              </label>
              <label className="field compact">
                <span>配对码</span>
                <input
                  value={decJoin.code}
                  onChange={(e) => setDecJoin({ ...decJoin, code: e.target.value })}
                />
              </label>
              <label className="field compact">
                <span>邀请方 endpoint</span>
                <input
                  value={decJoin.endpoint}
                  onChange={(e) => setDecJoin({ ...decJoin, endpoint: e.target.value })}
                  placeholder="http://192.168.1.20:8790"
                  required
                />
              </label>
              <button type="submit" className="primary small">
                加入组织
              </button>
            </form>
          </div>

          {decData?.orgs?.length ? (
            <form
              className="inline-form"
              onSubmit={async (e) => {
                e.preventDefault();
                setDecMessage("");
                try {
                  const res = await decApi(
                    `/orgs/${encodeURIComponent(decInviteOrg || decData.orgs[0].orgId)}/invite`,
                    {
                      method: "POST",
                      body: {
                        inviteePublicKey: decInviteKey.trim(),
                        name: decInviteName.trim(),
                        code: decInviteCode.trim() || null,
                      },
                    },
                  );
                  setDecInviteResult(res.invite);
                  setDecMessage("邀请已生成：把 orgId / inviteId / 配对码 / endpoint 发给对方 master");
                  await refreshDec();
                } catch (err) {
                  setDecMessage(err.message);
                }
              }}
            >
              <label className="field compact">
                <span>邀请加入的组织</span>
                <select
                  value={decInviteOrg || decData.orgs[0]?.orgId || ""}
                  onChange={(e) => setDecInviteOrg(e.target.value)}
                >
                  {decData.orgs.map((org) => (
                    <option key={org.orgId} value={org.orgId}>
                      {org.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field compact" style={{ minWidth: 280 }}>
                <span>对方 master 公钥 PEM</span>
                <textarea
                  value={decInviteKey}
                  onChange={(e) => setDecInviteKey(e.target.value)}
                  rows={2}
                  placeholder="-----BEGIN PUBLIC KEY-----"
                  required
                />
              </label>
              <label className="field compact">
                <span>对方显示名</span>
                <input value={decInviteName} onChange={(e) => setDecInviteName(e.target.value)} />
              </label>
              <label className="field compact">
                <span>一次性配对码</span>
                <input value={decInviteCode} onChange={(e) => setDecInviteCode(e.target.value)} />
              </label>
              <button type="submit" className="primary small">
                生成邀请
              </button>
            </form>
          ) : null}
          {decInviteResult ? (
            <pre className="settings-note" style={{ whiteSpace: "pre-wrap", wordBreak: "break-all" }}>
              {JSON.stringify(decInviteResult, null, 2)}
            </pre>
          ) : null}
          {decMessage ? <p className="settings-saved">{decMessage}</p> : null}

          <div className="user-list">
            {(decData?.orgs ?? []).map((org) => {
              const members = org.public?.members ?? [];
              const admins = new Set((org.public?.admins ?? []).map((item) => item.id));
              const hosts = org.public?.hosts ?? [];
              const teams = org.public?.teams ?? [];
              const memberName = (id) => members.find((item) => item.id === id)?.displayName || id;
              const hostName = (id) => hosts.find((item) => item.hostId === id)?.name || id;
              const isAdmin = org.role === "admin" && !org.public?.dissolved;
              return (
                <div className="card" key={org.orgId} style={{ marginBottom: 12 }}>
                  <h4 className="settings-subhead" style={{ marginTop: 0 }}>
                    {org.name}
                    <span className="badge-role">
                      {org.role === "admin" ? "组织管理员" : org.role === "member" ? "成员" : "观察者"}
                    </span>
                    {org.public?.dissolved ? <span className="badge-role">已解散</span> : null}
                  </h4>
                  <p className="settings-note">
                    组织 ID：<code>{org.orgId}</code> · 我的身份：
                    {org.role === "admin" ? "组织管理员" : org.member ? "成员" : "未加入"}
                  </p>

                  <div className="settings-subhead">成员名单（{members.length}）</div>
                  <div className="user-list">
                    {members.map((member) => (
                      <div className="user-row" key={member.id}>
                        <div className="user-meta">
                          <strong>
                            {member.displayName || member.id}
                            {admins.has(member.id) ? (
                              <span className="badge-role">组织管理员</span>
                            ) : (
                              <span className="badge-role">成员</span>
                            )}
                            {member.id === decData.master?.id ? (
                              <span className="badge-role">本机</span>
                            ) : null}
                          </strong>
                          <span>
                            {member.id} · hosts：
                            {(member.hosts ?? []).map(hostName).join("、") || "—"}
                          </span>
                        </div>
                        {isAdmin && member.id !== decData.master?.id && !admins.has(member.id) ? (
                          <div className="row-actions">
                            <button
                              type="button"
                              className="ghost small"
                              onClick={async () => {
                                if (
                                  !window.confirm(
                                    `将 ${member.displayName || member.id} 移出组织？其 host 将停止同步。`,
                                  )
                                )
                                  return;
                                try {
                                  await decApi(
                                    `/orgs/${encodeURIComponent(org.orgId)}/members/${encodeURIComponent(member.id)}`,
                                    { method: "DELETE" },
                                  );
                                  setDecMessage("成员已移除");
                                  await refreshDec();
                                } catch (err) {
                                  setDecMessage(err.message);
                                }
                              }}
                            >
                              移除成员
                            </button>
                          </div>
                        ) : null}
                      </div>
                    ))}
                    {!members.length ? <p className="settings-note">暂无成员</p> : null}
                  </div>

                  <div className="settings-subhead">已加入的 Hosts（{hosts.length}）</div>
                  <div className="user-list">
                    {hosts.map((host) => (
                      <div className="user-row" key={host.hostId}>
                        <div className="user-meta">
                          <strong>
                            {host.name || host.hostId}
                            {host.hostId === decData.host?.hostId ? (
                              <span className="badge-role">本机</span>
                            ) : null}
                          </strong>
                          <span>
                            {host.hostId} · 机主：{memberName(host.masterId)} · endpoints：
                            {(host.endpoints?.length ? host.endpoints : [host.endpoint])
                              .filter(Boolean)
                              .join(" / ") || "—"}
                          </span>
                        </div>
                        {isAdmin && host.hostId !== decData.host?.hostId ? (
                          <div className="row-actions">
                            <button
                              type="button"
                              className="ghost small"
                              onClick={async () => {
                                if (!window.confirm(`移除 host ${host.name || host.hostId}？`)) return;
                                try {
                                  await decApi(
                                    `/orgs/${encodeURIComponent(org.orgId)}/hosts/${encodeURIComponent(host.hostId)}`,
                                    { method: "DELETE" },
                                  );
                                  setDecMessage("Host 已移除");
                                  await refreshDec();
                                } catch (err) {
                                  setDecMessage(err.message);
                                }
                              }}
                            >
                              移除 host
                            </button>
                          </div>
                        ) : null}
                      </div>
                    ))}
                    {!hosts.length ? <p className="settings-note">暂无 host</p> : null}
                  </div>

                  <div className="settings-subhead">Teams（组织内人类成员分组）</div>
                  <p className="settings-note">
                    Team 是组织内的成员分组，用于限制 visibility=team 的 Agent 或 team
                    访问策略；不是聊天群，也不是 Agent 小队。
                  </p>
                  <div className="user-list">
                    {teams.map((team) => {
                      const candidates = members.filter(
                        (member) => !(team.members ?? []).includes(member.id),
                      );
                      return (
                        <div className="user-row" key={team.id}>
                          <div className="user-meta">
                            <strong>
                              {team.name}
                              <span className="badge-role">{team.id}</span>
                            </strong>
                            <span>
                              成员：
                              {(team.members ?? []).map(memberName).join("、") || "暂无"}
                            </span>
                            {isAdmin ? (
                              <div className="row-actions" style={{ marginTop: 4 }}>
                                {candidates.length ? (
                                  <select
                                    defaultValue=""
                                    onChange={async (e) => {
                                      if (!e.target.value) return;
                                      try {
                                        await decApi(
                                          `/orgs/${encodeURIComponent(org.orgId)}/teams/${encodeURIComponent(team.id)}/members`,
                                          { method: "POST", body: { memberId: e.target.value } },
                                        );
                                        setDecMessage("已加入 Team");
                                        await refreshDec();
                                      } catch (err) {
                                        setDecMessage(err.message);
                                      }
                                    }}
                                  >
                                    <option value="">添加成员…</option>
                                    {candidates.map((member) => (
                                      <option key={member.id} value={member.id}>
                                        {member.displayName || member.id}
                                      </option>
                                    ))}
                                  </select>
                                ) : null}
                                {(team.members ?? []).map((memberId) => (
                                  <button
                                    key={memberId}
                                    type="button"
                                    className="ghost small"
                                    onClick={async () => {
                                      try {
                                        await decApi(
                                          `/orgs/${encodeURIComponent(org.orgId)}/teams/${encodeURIComponent(team.id)}/members/${encodeURIComponent(memberId)}`,
                                          { method: "DELETE" },
                                        );
                                        setDecMessage("已移出 Team");
                                        await refreshDec();
                                      } catch (err) {
                                        setDecMessage(err.message);
                                      }
                                    }}
                                  >
                                    移除 {memberName(memberId)}
                                  </button>
                                ))}
                              </div>
                            ) : null}
                          </div>
                          {isAdmin ? (
                            <div className="row-actions">
                              <button
                                type="button"
                                className="danger small"
                                onClick={async () => {
                                  if (!window.confirm(`删除 Team「${team.name}」？不会删除成员或 Agent。`))
                                    return;
                                  try {
                                    await decApi(
                                      `/orgs/${encodeURIComponent(org.orgId)}/teams/${encodeURIComponent(team.id)}`,
                                      { method: "DELETE" },
                                    );
                                    setDecMessage("Team 已删除");
                                    await refreshDec();
                                  } catch (err) {
                                    setDecMessage(err.message);
                                  }
                                }}
                              >
                                删除 Team
                              </button>
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                    {!teams.length ? <p className="settings-note">还没有 Team</p> : null}
                  </div>

                  <div className="row-actions">
                    <button
                      type="button"
                      className="ghost"
                      onClick={async () => {
                        const teamId = window.prompt("新建 Team ID（小写字母/数字）");
                        if (!teamId) return;
                        const name = window.prompt("Team 名称", teamId) || teamId;
                        try {
                          await decApi(`/orgs/${encodeURIComponent(org.orgId)}/teams`, {
                            method: "POST",
                            body: { teamId, name },
                          });
                          setDecMessage("Team 已创建");
                          await refreshDec();
                        } catch (err) {
                          setDecMessage(err.message);
                        }
                      }}
                    >
                      新建 Team
                    </button>
                    <button
                      type="button"
                      className="ghost"
                      onClick={async () => {
                        try {
                          await decApi(`/orgs/${encodeURIComponent(org.orgId)}/sync`, {
                            method: "POST",
                            body: {},
                          });
                          setDecMessage("已同步组织成员主机");
                          await refreshDec();
                        } catch (err) {
                          setDecMessage(err.message);
                        }
                      }}
                    >
                      同步组织节点
                    </button>
                    {isAdmin ? (
                      <button
                        type="button"
                        className="danger"
                        onClick={async () => {
                          if (
                            !window.confirm(
                              `解散组织「${org.name}」？该操作会同步到所有成员主机，且不可恢复。`,
                            )
                          )
                            return;
                          const reason = window.prompt("解散原因（可选）", "") ?? "";
                          try {
                            await decApi(`/orgs/${encodeURIComponent(org.orgId)}/dissolve`, {
                              method: "POST",
                              body: { reason },
                            });
                            setDecMessage("组织已解散，将同步到其他成员主机");
                            await refreshDec();
                          } catch (err) {
                            setDecMessage(err.message);
                          }
                        }}
                      >
                        解散组织
                      </button>
                    ) : null}
                    {!org.public?.dissolved && org.member && org.role !== "admin" ? (
                      <button
                        type="button"
                        className="danger"
                        onClick={async () => {
                          if (!window.confirm(`退出组织「${org.name}」？退出后本机将停止同步该组织的数据。`))
                            return;
                          try {
                            await decApi(`/orgs/${encodeURIComponent(org.orgId)}/leave`, {
                              method: "POST",
                              body: {},
                            });
                            setDecMessage("已退出组织，可从本机移除");
                            await refreshDec();
                          } catch (err) {
                            setDecMessage(err.message);
                          }
                        }}
                      >
                        退出组织
                      </button>
                    ) : null}
                    {org.public?.dissolved || !org.member ? (
                      <button
                        type="button"
                        className="danger"
                        onClick={async () => {
                          if (
                            !window.confirm(
                              `从本机删除组织「${org.name}」的数据？将删除本机该组织的账本、目录和关联房间/任务（不影响其他主机）。`,
                            )
                          )
                            return;
                          try {
                            await decApi(`/orgs/${encodeURIComponent(org.orgId)}/remove-local`, {
                              method: "POST",
                              body: {},
                            });
                            setDecMessage("已从本机删除该组织");
                            await refreshDec();
                          } catch (err) {
                            setDecMessage(err.message);
                          }
                        }}
                      >
                        从本机删除
                      </button>
                    ) : null}
                  </div>
                </div>
              );
            })}
            {!decData?.orgs?.length ? (
              <p className="settings-note">
                还没有组织：可以在上方创建或加入；不加入组织也可以直接使用会话和本地 Agent。
              </p>
            ) : null}
          </div>
        </div>
      ) : null}

      {auth?.user?.role === "admin" && nodeInfo && !nodeInfo?.decentralized ? (
        <div className="settings-section">
          <h3>节点网络</h3>
          <p className="settings-note">
            本节点在局域网自动广播；两台节点配对后，可在新建/编辑 Agent 时选择对方节点作为运行位置，运行时和
            workspace 在对方节点执行/创建。
          </p>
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
                    <button type="button" className="ghost" onClick={() => setPairEndpoint(item.endpoint)}>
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
        <div className="settings-section">
          <h3>Runtime hosts</h3>
          <p className="settings-note">
            注册后 token 只显示一次，存 SHA-256；host 心跳携带 Bearer token。吊销后该 host 不能心跳/接任务。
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
        <div className="settings-section">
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
                    Object.fromEntries((res.workspaces ?? []).map((workspace) => [workspace.id, workspace])),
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
                      if (!window.confirm(`移除 workspace 记录 ${workspace.name}？不会删除文件。`)) return;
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
        <div className="settings-section">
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

      <div className="settings-section">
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

      <div className="settings-section">
        <h3>自动恢复</h3>
        <p className="settings-note">
          默认关闭。自动补课只重放 pending 消息；自动重试只重试 failed turn，最多 5 次。仅本地 gateway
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
          <span>自动重试（failed turn）</span>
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

      <div className="settings-section">
        <h3>审批</h3>
        <p className="settings-note">
          高危工具=Bash/PowerShell/Write/Edit/NotebookEdit/Agent/Task。mode=off 完全关闭门禁；high_risk
          只拦高危工具；all 拦截所有非安全工具。门禁只对开启 toolGate 的 Claude agent 生效。非高危审批仍由
          agent owner、room owner、人类 leader、admin 决定；高危按「高危工具审批人」执行，admin
          始终可批。requesterFallback 仅在高危审批人=提问者且没有提问者时生效。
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
            onChange={(e) => updateApproval({ timeoutMs: Math.max(1, Number(e.target.value) || 1) * 60_000 })}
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

      <div className="settings-section">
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

      <div className="settings-section">
        <h3>全局控制</h3>
        <p className="settings-note">
          {data?.agents?.filter((a) => a.status === "paused").length ?? 0} 个 agent 暂停中，共{" "}
          {data?.agents?.length ?? 0} 个。暂停只阻止下一轮，当前进行中的 turn 会跑完；可以随时恢复。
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

      <div className="settings-section">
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
              数据来自 app/data/audit.jsonl 的 usage 事件。Claude 使用 CLI 返回的 total_cost_usd；非 Claude 按
              DeepSeek 官方价格表估算（~ 前缀，空闲/高峰分时）， 未知模型只显示 token。triage 跳过不会产生
              turn。
            </p>
          </>
        ) : (
          <p className="muted">加载中…</p>
        )}
      </div>

      {auth?.user?.role === "admin" ? (
        <div className="settings-section">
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

      <div className="settings-section">
        <h3>房间日预算</h3>
        <p className="settings-note">
          达到预算后该房间的新 turn 直接 PASS 并写 audit（scope=room）；0 表示不限。agent 日预算仍独立生效。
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
        <div className="settings-section">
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

      <div className="settings-section">
        <h3>Agent 配置</h3>
        <p className="settings-note">
          每个 agent 的角色模板、工具权限、每日预算、triage、暂停和系统提示，在 Agents 页对应 agent
          的「设置」里改。
        </p>
      </div>
    </section>
  );
}
