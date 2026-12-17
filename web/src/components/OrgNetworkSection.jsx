import { useCallback, useEffect, useState } from "react";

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

export default function OrgNetworkSection() {
  const [boot, setBoot] = useState(null);
  const [message, setMessage] = useState("");
  const [orgName, setOrgName] = useState("");
  const [inviteOrgId, setInviteOrgId] = useState("");

  const refresh = useCallback(async () => {
    try {
      const data = await decApi("/bootstrap");
      setBoot(data);
      if (!inviteOrgId && data?.orgs?.[0]?.orgId) setInviteOrgId(data.orgs[0].orgId);
    } catch {
      // The org network may be disabled; keep the section quiet.
    }
  }, [inviteOrgId]);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, [refresh]);

  async function act(action, okMessage) {
    setMessage("");
    try {
      await action();
      if (okMessage) setMessage(okMessage);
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

  return (
    <div className="settings-section">
      <h3>自组网 / 组织账本（Matrix 主机）</h3>
      <p className="settings-note">
        在局域网自动发现其他 Agent IM 主机；创建组织后可一键邀请对方，对方确认后自动加入并同步组织账本（成员与
        Hosts）。组织账本与 Matrix 房间/账号独立存储，Matrix 房间联邦需要后续 DNS/证书/overlay 配置。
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

      <div className="settings-subhead">创建组织</div>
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
          <span>组织名称</span>
          <input value={orgName} onChange={(event) => setOrgName(event.target.value)} maxLength={80} />
        </label>
        <button type="submit" className="primary small">
          创建组织
        </button>
      </form>

      <div className="settings-subhead">局域网发现的主机（{discovered.length}）</div>
      <p className="settings-note">
        自动发现同一局域网运行 Agent IM 的主机（UDP {47890}
        ）。选择组织后点击「邀请加入组织」，对方界面会弹出确认通知。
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
        {discovered.map((host) => (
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
                disabled={!targetOrgId}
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
        {!discovered.length ? (
          <p className="settings-note">暂未发现同局域网其他主机（确认对方已启动、防火墙允许 UDP 47890）。</p>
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

      <div className="settings-subhead">已加入的组织（{orgs.length}）</div>
      {orgs.map((org) => {
        const members = org.public?.members ?? [];
        const hosts = org.public?.hosts ?? [];
        const isAdmin = org.role === "admin" && !org.public?.dissolved;
        return (
          <div className="card" key={org.orgId} style={{ marginBottom: 12 }}>
            <strong>
              {org.name}
              <span className="badge-role">
                {org.role === "admin" ? "组织管理员" : org.member ? "成员" : "观察者"}
              </span>
              {org.public?.dissolved ? <span className="badge-role">已解散</span> : null}
            </strong>
            <p className="settings-note">组织 ID：{org.orgId}</p>
            <div className="settings-subhead">成员（{members.length}）</div>
            <div className="user-list">
              {members.map((member) => (
                <div className="user-row" key={member.id}>
                  <div className="user-meta">
                    <strong>{member.displayName || member.name || member.id}</strong>
                    <span>
                      {member.id} ·{" "}
                      {org.public?.admins?.some((admin) => admin.id === member.id) ? "组织管理员" : "成员"}
                      {member.id === boot.master?.id ? " · 本机" : ""}
                    </span>
                  </div>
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
                </div>
              ))}
              {!hosts.length ? <p className="settings-note">暂无 host</p> : null}
            </div>
            <div className="row-actions">
              <button
                type="button"
                className="ghost small"
                onClick={() =>
                  act(async () => {
                    await decApi(`/orgs/${encodeURIComponent(org.orgId)}/sync`, { method: "POST", body: {} });
                  }, "已同步组织成员主机")
                }
              >
                同步组织节点
              </button>
              {isAdmin ? (
                <button
                  type="button"
                  className="danger small"
                  onClick={() => {
                    if (!window.confirm(`解散组织「${org.name}」？该操作会同步到所有成员主机，且不可恢复。`))
                      return;
                    const reason = window.prompt("解散原因（可选）", "") ?? "";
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
              {!org.public?.dissolved && org.member && org.role !== "admin" ? (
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
              {org.public?.dissolved || !org.member ? (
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
        <p className="settings-note">还没有加入任何自组网组织；可以创建组织或接受发现主机的邀请。</p>
      ) : null}
      {message ? <p className="settings-saved">{message}</p> : null}
    </div>
  );
}
