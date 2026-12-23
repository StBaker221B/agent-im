import { useCallback, useEffect, useState } from "react";
import EmptyState from "./EmptyState";

async function decApi(path, { method = "GET", body } = {}) {
  const res = await fetch(`/api/dec${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `请求失败 (${res.status})`);
  return data;
}

export default function OrgNetworkSection({ canAdmin = false } = {}) {
  const [boot, setBoot] = useState(null);
  const [message, setMessage] = useState("");
  const [orgName, setOrgName] = useState("");
  const [inviteOrgId, setInviteOrgId] = useState("");
  const [guests, setGuests] = useState([]);
  const [guestMemberId, setGuestMemberId] = useState("");
  const [guestHours, setGuestHours] = useState("24");
  const [hostExec, setHostExec] = useState(null);
  const [hostExecBusy, setHostExecBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const data = await decApi("/bootstrap");
      setBoot(data);
      if (!inviteOrgId && data?.orgs?.[0]?.orgId) setInviteOrgId(data.orgs[0].orgId);
      if (canAdmin) {
        const guestData = await decApi("/guests").catch(() => ({ guests: [] }));
        setGuests(guestData.guests ?? []);
      }
    } catch {
      // The org network may be disabled; keep the section quiet.
    }
  }, [inviteOrgId, canAdmin]);

  const loadHostExec = useCallback(async () => {
    if (!canAdmin) return;
    try {
      const res = await fetch("/api/org/host-exec");
      if (!res.ok) return;
      setHostExec(await res.json());
    } catch {
      // Older backend or auth disabled? Leave hidden.
    }
  }, [canAdmin]);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, [refresh]);

  useEffect(() => {
    loadHostExec();
  }, [loadHostExec]);

  async function saveHostExec(next) {
    if (hostExecBusy) return;
    setHostExecBusy(true);
    setMessage("");
    try {
      const res = await fetch("/api/org/host-exec", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(next),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `保存失败 (${res.status})`);
      setHostExec(data);
      setMessage("远程执行策略已保存");
    } catch (err) {
      setMessage(err.message);
    } finally {
      setHostExecBusy(false);
    }
  }

  async function act(action, okMessage) {
    setMessage("");
    try {
      const result = await action();
      const resolved = typeof okMessage === "function" ? okMessage(result) : okMessage;
      if (resolved) setMessage(resolved);
      await refresh();
    } catch (err) {
      setMessage(err.message);
    }
  }

  if (!boot) {
    return (
      <div className="settings-section">
        <h3>自组网 / 组织账本</h3>
        <p className="settings-note">正在连接本机组织网络…（若已禁用 AGENT_IM_ORG_NETWORK 则不会启用）</p>
      </div>
    );
  }

  const orgs = boot.orgs ?? [];
  const discovered = boot.discovered ?? [];
  const invitations = boot.incomingInvitations ?? boot.invitations ?? [];
  const targetOrgId = inviteOrgId || orgs[0]?.orgId || "";
  const targetOrg = orgs.find((org) => org.orgId === targetOrgId) ?? null;
  const targetOrgHostIds = new Set((targetOrg?.public?.hosts ?? []).map((host) => host.hostId));
  const invitableDiscovered = discovered.filter((host) => !targetOrgHostIds.has(host.hostId));
  const hiddenDiscoveredCount = discovered.length - invitableDiscovered.length;
  const orgMembers = [];
  for (const org of orgs) {
    if (!org.member || org.public?.dissolved) continue;
    for (const member of org.public?.members ?? []) {
      if (!orgMembers.some((item) => item.id === member.id)) orgMembers.push(member);
    }
  }
  const selectedGuestMember =
    orgMembers.find((member) => member.id === guestMemberId) ?? orgMembers[0] ?? null;

  return (
    <div className="settings-section">
      <h3>联邦组织网络（Org Network · LAN Matrix）</h3>
      <p className="settings-note">
        <strong>联邦组织</strong>（如 lan-org）由多台 Agent IM
        主机通过签名组织账本组成，决定跨主机目录/通讯录、Matrix
        联邦信任与访客范围；一台主机可加入多个联邦组织。它与「设置 → 本机租户（Tenant，默认
        default）」不同：租户只描述本机账号/Agent/房间的隔离域。
        只有本机管理员（以及经多签批准的组织管理员）可以创建/邀请/调整联邦组织成员与角色，普通成员只读。组织内主机用各自
        Matrix server_name 经局域网 DNS/私有 CA 自动联邦：成员/公开 Agent 出现在通讯录，可私聊、建群、@ 远程
        Agent 与派发任务。
      </p>

      <div className="user-list">
        <div className="user-row">
          <div className="user-meta">
            <strong>
              本机主机
              <span className="badge-role">{boot.host?.hostId}</span>
            </strong>
            <span>
              {boot.host?.name} · master {boot.master?.id} · endpoints{" "}
              {(boot.host?.endpoints ?? [boot.host?.endpoint]).filter(Boolean).join(" / ") || "—"}
            </span>
          </div>
        </div>
      </div>

      {canAdmin && hostExec ? (
        <div className="settings-section host-exec-policy">
          <div className="settings-subhead">本机作为执行节点（远程 Agent 执行授权）</div>
          <p className="settings-note">
            默认关闭。开启后，只有下方勾选的组织节点可以通过签名请求在本机部署/运行 Agent；执行使用本机 CLI
            凭证与额度，工作区与会话数据落在本机；工具门禁暂不支持。
            {hostExec.source === "env"
              ? " 当前由环境变量 AGENT_IM_ORG_REMOTE_EXEC 覆盖，页面保存的策略将在移除该环境变量后生效。"
              : ""}
          </p>
          <label className="check-inline">
            <input
              type="checkbox"
              checked={Boolean(hostExec.enabled)}
              onChange={(event) => setHostExec({ ...hostExec, enabled: event.target.checked })}
            />
            <span>允许被授权的组织节点在本机远程执行 Agent</span>
          </label>
          <div className="user-list" style={{ marginTop: 8 }}>
            {(hostExec.hosts ?? []).length ? (
              (hostExec.hosts ?? []).map((host) => {
                const allowed = (hostExec.allowedSenders ?? []).includes(host.hostId);
                return (
                  <label className="check-inline" key={host.hostId}>
                    <input
                      type="checkbox"
                      checked={allowed}
                      onChange={(event) => {
                        const current = new Set(hostExec.allowedSenders ?? []);
                        if (event.target.checked) current.add(host.hostId);
                        else current.delete(host.hostId);
                        setHostExec({ ...hostExec, allowedSenders: [...current] });
                      }}
                    />
                    <span>
                      允许 {host.name} ({host.hostId})
                    </span>
                  </label>
                );
              })
            ) : (
              <p className="settings-note">
                当前没有同组织的其他主机；加入组织后此处会列出可授权的来源节点。
              </p>
            )}
          </div>
          <div className="settings-actions">
            <button
              type="button"
              className="primary small"
              disabled={hostExecBusy}
              onClick={() =>
                saveHostExec({
                  enabled: Boolean(hostExec.enabled),
                  allowedSenders: hostExec.allowedSenders ?? [],
                })
              }
            >
              {hostExecBusy ? "保存中…" : "保存远程执行策略"}
            </button>
          </div>
        </div>
      ) : null}

      <div className="settings-subhead">创建联邦组织</div>
      {canAdmin ? (
        <form
          className="inline-form"
          onSubmit={(event) => {
            event.preventDefault();
            const name = orgName.trim();
            if (!name) return;
            act(async () => {
              await decApi("/orgs", { method: "POST", body: { name } });
              setOrgName("");
            }, "组织已创建");
          }}
        >
          <label className="field compact">
            <span>联邦组织名称</span>
            <input value={orgName} onChange={(event) => setOrgName(event.target.value)} maxLength={80} />
          </label>
          <button type="submit" className="primary small">
            创建联邦组织
          </button>
        </form>
      ) : (
        <p className="settings-note">仅管理员（本机 master）可以创建或管理组织网络。</p>
      )}

      <div className="settings-subhead">局域网发现的主机（{invitableDiscovered.length}）</div>
      <p className="settings-note">
        自动发现同一局域网运行 Agent IM 的主机（UDP {47890}
        ）。选择组织后点击「邀请加入组织」，对方界面会弹出确认通知。
        {hiddenDiscoveredCount > 0
          ? ` 已在当前组织中的 ${hiddenDiscoveredCount} 台主机已从邀请列表隐藏。`
          : ""}
      </p>
      {orgs.length > 0 ? (
        <label className="field compact">
          <span>邀请加入的组织</span>
          <select value={targetOrgId} onChange={(event) => setInviteOrgId(event.target.value)}>
            {orgs.map((org) => (
              <option key={org.orgId} value={org.orgId}>
                {org.name}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <p className="settings-note">先创建一个组织，才能邀请发现的主机。</p>
      )}
      <div className="user-list">
        {invitableDiscovered.map((host) => (
          <div className="user-row" key={host.hostId}>
            <div className="user-meta">
              <strong>
                {host.name}
                <span className="badge-role">{host.hostId.slice(0, 12)}…</span>
              </strong>
              <span>
                {(host.endpoints ?? [host.endpoint]).filter(Boolean).join(" / ") || "—"} · 指纹{" "}
                {host.fingerprint || "—"}
              </span>
            </div>
            <div className="row-actions">
              <button
                type="button"
                className="primary small"
                disabled={!targetOrgId || !canAdmin}
                onClick={() =>
                  act(
                    () =>
                      decApi(`/orgs/${encodeURIComponent(targetOrgId)}/invite-host`, {
                        method: "POST",
                        body: { hostId: host.hostId },
                      }),
                    `已向 ${host.name} 发送邀请，等待对方确认`,
                  )
                }
              >
                邀请加入组织
              </button>
            </div>
          </div>
        ))}
        {!invitableDiscovered.length ? (
          discovered.length ? (
            <p className="settings-note">已发现的局域网主机都已加入当前组织。</p>
          ) : (
            <EmptyState
              className="compact"
              icon="org"
              title="暂未发现同局域网其他主机"
              description="确认对方已启动 Agent IM、防火墙允许 UDP 47890，然后刷新重试。"
              actionLabel="刷新发现列表"
              onAction={() => refresh()}
            />
          )
        ) : null}
      </div>

      {invitations.length > 0 ? (
        <>
          <div className="settings-subhead">收到的组织邀请（{invitations.length}）</div>
          <div className="user-list">
            {invitations.map((invitation) => (
              <div className="user-row" key={invitation.id}>
                <div className="user-meta">
                  <strong>{invitation.orgName || invitation.orgId}</strong>
                  <span>
                    邀请方：
                    {invitation.inviter?.displayName ||
                      invitation.inviter?.hostName ||
                      invitation.inviter?.hostId ||
                      "—"}
                  </span>
                </div>
                <div className="row-actions">
                  <button
                    type="button"
                    className="primary small"
                    disabled={!canAdmin}
                    onClick={() =>
                      act(
                        () =>
                          decApi(`/invitations/${encodeURIComponent(invitation.id)}/accept`, {
                            method: "POST",
                            body: {},
                          }),
                        `已加入组织「${invitation.orgName || invitation.orgId}」`,
                      )
                    }
                  >
                    接受并加入
                  </button>
                  <button
                    type="button"
                    className="ghost small"
                    disabled={!canAdmin}
                    onClick={() =>
                      act(
                        () =>
                          decApi(`/invitations/${encodeURIComponent(invitation.id)}/decline`, {
                            method: "POST",
                            body: {},
                          }),
                        "已忽略邀请",
                      )
                    }
                  >
                    忽略
                  </button>
                </div>
              </div>
            ))}
          </div>
        </>
      ) : null}

      <div className="settings-subhead">已加入的联邦组织（{orgs.length}）</div>
      {orgs.map((org) => {
        const members = org.public?.members ?? [];
        const hosts = org.public?.hosts ?? [];
        const isAdmin = canAdmin && org.role === "admin" && !org.public?.dissolved;
        return (
          <div className="card" key={org.orgId} style={{ marginBottom: 12 }}>
            <strong>
              {org.name}
              <span className="badge-role">
                {org.role === "admin" ? "联邦组织管理员" : org.member ? "组织成员" : "观察者"}
              </span>
              {org.public?.dissolved ? <span className="badge-role">已解散</span> : null}
            </strong>
            <p className="settings-note">联邦组织 ID：{org.orgId}</p>
            {(() => {
              const pending = (boot.pendingAdminChanges ?? []).filter((change) => change.orgId === org.orgId);
              if (!pending.length) return null;
              return (
                <div className="card" style={{ marginBottom: 10 }}>
                  <div className="settings-subhead">待批准的管理员变更（{pending.length}）</div>
                  {pending.map((change) => (
                    <div className="user-row" key={change.requestId}>
                      <div className="user-meta">
                        <strong>
                          提议管理员：
                          {(change.admins ?? []).map((admin) => admin.name || admin.id).join("、")}
                        </strong>
                        <span>
                          原因：{change.reason || "—"} · 签名 {change.signatures?.length ?? 0}/
                          {change.required} · 发起主机 {change.fromHostId}
                        </span>
                      </div>
                      {change.canApprove ? (
                        <div className="row-actions">
                          <button
                            type="button"
                            className="primary small"
                            onClick={() =>
                              act(
                                () =>
                                  decApi(
                                    `/orgs/${encodeURIComponent(org.orgId)}/admin-change/${encodeURIComponent(change.requestId)}/approve`,
                                    { method: "POST", body: {} },
                                  ),
                                (res) =>
                                  res?.finalized ? "已批准并提交管理员变更" : "已签名并发送给发起管理员",
                              )
                            }
                          >
                            批准
                          </button>
                          <button
                            type="button"
                            className="danger small"
                            onClick={() =>
                              act(
                                () =>
                                  decApi(
                                    `/orgs/${encodeURIComponent(org.orgId)}/admin-change/${encodeURIComponent(change.requestId)}/reject`,
                                    { method: "POST", body: {} },
                                  ),
                                "已拒绝管理员变更",
                              )
                            }
                          >
                            拒绝
                          </button>
                        </div>
                      ) : (
                        <span className="badge-role">等待其他管理员批准</span>
                      )}
                    </div>
                  ))}
                </div>
              );
            })()}
            <div className="settings-subhead">组织成员（{members.length}）</div>
            <p className="settings-note">
              只有联邦组织管理员可以调整管理员/成员身份（多管理员时需对方主机协同批准）；普通成员无权修改他人身份。
            </p>
            <div className="user-list">
              {members.map((member) => (
                <div className="user-row" key={member.id}>
                  <div className="user-meta">
                    <strong>{member.displayName || member.name || member.id}</strong>
                    <span>
                      {member.id} ·{" "}
                      {org.public?.admins?.some((admin) => admin.id === member.id)
                        ? "联邦组织管理员"
                        : "组织成员"}
                      {member.id === boot.master?.id ? " · 本机" : ""}
                    </span>
                  </div>
                  {isAdmin && member.id !== boot.master?.id ? (
                    <div className="row-actions">
                      <button
                        type="button"
                        className="ghost small"
                        onClick={() => {
                          const admins = org.public?.admins ?? [];
                          const isMemberAdmin = admins.some((admin) => admin.id === member.id);
                          if (isMemberAdmin && admins.length <= 1) return;
                          const nextAdmins = isMemberAdmin
                            ? admins.filter((admin) => admin.id !== member.id)
                            : [
                                ...admins,
                                {
                                  id: member.id,
                                  publicKey: member.publicKey,
                                  displayName: member.displayName || member.name || member.id,
                                },
                              ];
                          act(
                            () =>
                              decApi(`/orgs/${encodeURIComponent(org.orgId)}/admins`, {
                                method: "POST",
                                body: { admins: nextAdmins, reason: "ui" },
                              }),
                            (res) =>
                              res?.pending
                                ? `已发起管理员变更，等待其他管理员批准（签名 ${res.request?.signatures?.length ?? 1}/${res.threshold ?? res.request?.required ?? 1}）`
                                : isMemberAdmin
                                  ? "已设为普通成员"
                                  : "已设为组织管理员",
                          );
                        }}
                      >
                        {org.public?.admins?.some((admin) => admin.id === member.id)
                          ? "设为成员"
                          : "设为管理员"}
                      </button>
                      {!org.public?.admins?.some((admin) => admin.id === member.id) ? (
                        <button
                          type="button"
                          className="danger small"
                          onClick={() => {
                            if (!window.confirm(`将成员「${member.displayName || member.id}」移出组织？`))
                              return;
                            act(
                              () =>
                                decApi(
                                  `/orgs/${encodeURIComponent(org.orgId)}/members/${encodeURIComponent(member.id)}`,
                                  { method: "DELETE" },
                                ),
                              "已移除成员，将同步到其他成员主机",
                            );
                          }}
                        >
                          移除成员
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ))}
              {!members.length ? <p className="settings-note">暂无成员</p> : null}
            </div>
            <div className="settings-subhead">Hosts（{hosts.length}）</div>
            <div className="user-list">
              {hosts.map((host) => (
                <div className="user-row" key={host.hostId}>
                  <div className="user-meta">
                    <strong>
                      {host.name || host.hostId}
                      {host.hostId === boot.host?.hostId ? <span className="badge-role">本机</span> : null}
                    </strong>
                    <span>
                      {host.hostId} · master {host.masterId} ·{" "}
                      {(host.endpoints ?? [host.endpoint]).filter(Boolean).join(" / ")}
                    </span>
                  </div>
                  {isAdmin && host.hostId !== boot.host?.hostId ? (
                    <div className="row-actions">
                      <button
                        type="button"
                        className="danger small"
                        onClick={() => {
                          if (!window.confirm(`将 Host「${host.name || host.hostId}」移出组织？`)) return;
                          act(
                            () =>
                              decApi(
                                `/orgs/${encodeURIComponent(org.orgId)}/hosts/${encodeURIComponent(host.hostId)}`,
                                { method: "DELETE" },
                              ),
                            "已移除 Host，将同步到其他成员主机",
                          );
                        }}
                      >
                        移除 Host
                      </button>
                    </div>
                  ) : null}
                </div>
              ))}
              {!hosts.length ? <p className="settings-note">暂无 host</p> : null}
            </div>
            <div className="row-actions">
              <button
                type="button"
                className="ghost small"
                disabled={!canAdmin}
                onClick={() =>
                  act(async () => {
                    await decApi(`/orgs/${encodeURIComponent(org.orgId)}/sync`, { method: "POST", body: {} });
                  }, "已同步组织成员主机")
                }
              >
                同步组织节点
              </button>
              {canAdmin &&
              org.member &&
              !org.public?.dissolved &&
              org.public?.hosts &&
              !org.public.hosts.some((host) => host.hostId === boot.host?.hostId) ? (
                <button
                  type="button"
                  className="primary small"
                  onClick={() =>
                    act(
                      () =>
                        decApi(`/orgs/${encodeURIComponent(org.orgId)}/hosts/bind`, {
                          method: "POST",
                          body: {},
                        }),
                      "已绑定本机 Host 到组织",
                    )
                  }
                >
                  绑定本机 Host
                </button>
              ) : null}
              {isAdmin ? (
                <button
                  type="button"
                  className="danger small"
                  onClick={() => {
                    if (!window.confirm(`解散组织「${org.name}」？该操作会同步到所有成员主机，且不可恢复。`))
                      return;
                    const reason = window.prompt("解散原因（可选）", "");
                    if (reason === null) return;
                    act(
                      () =>
                        decApi(`/orgs/${encodeURIComponent(org.orgId)}/dissolve`, {
                          method: "POST",
                          body: { reason },
                        }),
                      "组织已解散，将同步到其他成员主机",
                    );
                  }}
                >
                  解散组织
                </button>
              ) : null}
              {canAdmin && !org.public?.dissolved && org.member && org.role !== "admin" ? (
                <button
                  type="button"
                  className="danger small"
                  onClick={() => {
                    if (!window.confirm(`退出组织「${org.name}」？`)) return;
                    act(
                      () =>
                        decApi(`/orgs/${encodeURIComponent(org.orgId)}/leave`, { method: "POST", body: {} }),
                      "已退出组织",
                    );
                  }}
                >
                  退出组织
                </button>
              ) : null}
              {canAdmin && (org.public?.dissolved || !org.member) ? (
                <button
                  type="button"
                  className="danger small"
                  onClick={() => {
                    if (!window.confirm(`从本机删除组织「${org.name}」的数据？（不影响其他主机）`)) return;
                    act(
                      () =>
                        decApi(`/orgs/${encodeURIComponent(org.orgId)}/remove-local`, {
                          method: "POST",
                          body: {},
                        }),
                      "已从本机删除组织",
                    );
                  }}
                >
                  从本机删除
                </button>
              ) : null}
            </div>
          </div>
        );
      })}
      {!orgs.length ? (
        <EmptyState
          icon="org"
          title="还没有加入任何联邦组织"
          description="可以创建联邦组织、邀请发现的主机，或接受其他主机发来的组织邀请。"
          actionLabel="刷新组织列表"
          onAction={() => refresh()}
        />
      ) : null}
      {canAdmin ? (
        <>
          <div className="settings-subhead">访客授权（Guest，{guests.length}）</div>
          <p className="settings-note">
            实名访客：从组织成员中选择一位，授权其 user_
            身份以挑战签名方式登录本机（无需本机账号）。访客在登录页选择
            「实名访客登录（Guest）」，用自己身份私钥签名 nonce（可用 scripts/guest-sign.mjs 生成签名）。
          </p>
          <div className="user-list">
            {guests.map((guest) => (
              <div className="user-row" key={guest.userId}>
                <div className="user-meta">
                  <strong>{guest.displayName || guest.userId}</strong>
                  <span style={{ wordBreak: "break-all" }}>
                    {guest.userId} · 范围 {JSON.stringify(guest.scope || {})} · 到期{" "}
                    {guest.expiresAt ? new Date(guest.expiresAt).toLocaleString() : "长期"}
                  </span>
                </div>
                <div className="row-actions">
                  <button
                    type="button"
                    className="danger small"
                    onClick={() =>
                      act(
                        () => decApi(`/guests/${encodeURIComponent(guest.userId)}`, { method: "DELETE" }),
                        "已撤销访客授权",
                      )
                    }
                  >
                    撤销
                  </button>
                </div>
              </div>
            ))}
            {!guests.length ? <p className="settings-note">暂无访客授权。</p> : null}
          </div>
          {orgMembers.length > 0 ? (
            <form
              className="inline-form"
              onSubmit={(event) => {
                event.preventDefault();
                const member = selectedGuestMember;
                if (!member) return;
                const hours = Number(guestHours);
                act(
                  () =>
                    decApi("/guests", {
                      method: "POST",
                      body: {
                        userId: member.id,
                        publicKey: member.publicKey,
                        displayName: member.displayName || member.name || member.id,
                        scope: { orgIds: orgs.filter((item) => item.member).map((item) => item.orgId) },
                        expiresAt: Number.isFinite(hours) && hours > 0 ? Date.now() + hours * 3600000 : null,
                      },
                    }),
                  "已添加访客授权",
                );
              }}
            >
              <label className="field compact">
                <span>组织成员</span>
                <select
                  value={selectedGuestMember?.id || ""}
                  onChange={(event) => setGuestMemberId(event.target.value)}
                >
                  {orgMembers.map((member) => (
                    <option key={member.id} value={member.id}>
                      {member.displayName || member.name || member.id} · {member.id}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field compact">
                <span>有效小时（0 为长期）</span>
                <input
                  type="number"
                  min="0"
                  value={guestHours}
                  onChange={(event) => setGuestHours(event.target.value)}
                />
              </label>
              <button type="submit" className="primary small">
                授权访客
              </button>
            </form>
          ) : (
            <p className="settings-note">加入组织并拥有成员后才能授权访客。</p>
          )}
        </>
      ) : null}
      {message ? <p className="settings-saved">{message}</p> : null}
    </div>
  );
}
