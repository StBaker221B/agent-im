import { useMemo, useState } from "react";
import Avatar from "./Avatar";
import Icon from "./Icon";
import EmptyState from "./EmptyState";
import { agentLocationLabel, visibilityLabel } from "../agent-meta.mjs";

function uniqueList(values) {
  return [...new Set((values ?? []).filter((value) => String(value ?? "").trim()).map(String))];
}

export default function ContactsView({ data, onDm, onNew, onBack, onNotify }) {
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState("all");
  const selfId = data?.human?.id;
  const orgHostOnline = useMemo(() => {
    const map = new Map();
    for (const host of data?.orgHosts ?? []) {
      const online = Boolean(host?.online);
      if (host?.hostId) map.set(`id:${host.hostId}`, online);
      if (host?.name) map.set(`name:${host.name}`, online);
    }
    return map;
  }, [data?.orgHosts]);

  function hostOnlineFor(hostIds = [], hostNames = []) {
    const flags = [];
    for (const rawId of hostIds) {
      if (!rawId) continue;
      const id = String(rawId).replace(/^org:/, "");
      const key = `id:${id}`;
      if (orgHostOnline.has(key)) flags.push(orgHostOnline.get(key));
    }
    for (const name of hostNames) {
      if (name && orgHostOnline.has(`name:${name}`)) flags.push(orgHostOnline.get(`name:${name}`));
    }
    return flags.length ? flags.some(Boolean) : null;
  }

  function humanPresence(human) {
    const raw = data?.presence?.humans?.[human.id] ?? data?.presence?.humans?.[human.matrixId];
    const localState = raw === "online" || raw === "away" || raw === "offline" ? raw : null;
    const hasOrgHosts = Boolean((human.hosts ?? []).length || (human.hostNames ?? []).length);
    if (human.remote || (!localState && hasOrgHosts)) {
      const hostOnline = hostOnlineFor(human.hosts ?? [], human.hostNames ?? []);
      if (hostOnline === true) return { state: "online", label: "在线", title: "所属 Host 在线" };
      if (hostOnline === false) return { state: "offline", label: "离线", title: "所属 Host 离线" };
      if (localState)
        return {
          state: localState,
          label: localState === "online" ? "在线" : localState === "away" ? "离开" : "离线",
          title: `presence: ${localState}`,
        };
      return { state: "offline", label: "离线", title: "所属 Host 状态未知" };
    }
    if (localState === "online") return { state: "online", label: "在线", title: "presence: online" };
    if (localState === "away") return { state: "away", label: "离开", title: "presence: away" };
    return { state: "offline", label: "离线", title: "presence: offline" };
  }

  function agentPresence(agent) {
    if (agent.remote) {
      const hostIds = [];
      const hostNames = [];
      if (agent.remoteHostId) hostIds.push(agent.remoteHostId);
      if (String(agent.hostId ?? "").startsWith("org:")) hostIds.push(String(agent.hostId).slice(4));
      if (agent.remoteHostName) hostNames.push(agent.remoteHostName);
      const hostOnline = hostOnlineFor(hostIds, hostNames);
      if (hostOnline === true) return { state: "online", label: "在线", title: "远端 Host 在线" };
      if (hostOnline === false) return { state: "offline", label: "离线", title: "远端 Host 离线" };
      return { state: "offline", label: "离线", title: "远端 Host 状态未知" };
    }
    const raw = data?.presence?.agents?.[agent.id] ?? agent.status ?? "offline";
    if (raw === "working") return { state: "working", label: "工作中", title: "presence: working" };
    if (raw === "paused") return { state: "away", label: "已暂停", title: "presence: paused" };
    if (raw === "idle" || raw === "online")
      return { state: "online", label: "在线", title: "presence: online" };
    return { state: "offline", label: "离线", title: "presence: offline" };
  }

  function renderPresence(info) {
    const dotClass =
      info.state === "online"
        ? "idle"
        : info.state === "working" || info.state === "away"
          ? "working"
          : "offline";
    return (
      <span
        className={`contact-presence ${info.state}`}
        title={info.title}
        aria-label={`状态：${info.label}`}
      >
        <span className={`status-dot ${dotClass}`} aria-hidden="true" />
        {info.label}
      </span>
    );
  }
  const hasContacts =
    (data?.humans ?? []).length > 0 ||
    (data?.agents ?? []).some((a) => (a.visibility ?? "public") !== "private");

  const humans = useMemo(() => {
    const list = (data?.humans ?? []).filter((human) => human.id !== selfId);
    const needle = query.trim().toLowerCase();
    if (!needle) return list;
    return list.filter((human) =>
      [
        human.name,
        human.username,
        human.displayName,
        ...(human.orgNames ?? []),
        ...(human.hostNames ?? []),
        human.id,
      ]
        .join(" ")
        .toLowerCase()
        .includes(needle),
    );
  }, [data?.humans, query, selfId]);

  const agents = useMemo(() => {
    const list = (data?.agents ?? []).filter((agent) => {
      if (agent.id === selfId) return false;
      const visibility = agent.visibility ?? "public";
      return visibility === "public" || visibility === "team";
    });
    const needle = query.trim().toLowerCase();
    if (!needle) return list;
    return list.filter((agent) =>
      [
        agent.name,
        agent.displayName,
        agent.role,
        agent.mission,
        agent.ownerName,
        agent.ownerId,
        agent.orgName,
        ...(agent.orgNames ?? []),
        ...(agent.roles ?? []),
        agentLocationLabel(agent, data?.nodePeers ?? [], data?.orgHosts ?? []),
      ]
        .join(" ")
        .toLowerCase()
        .includes(needle),
    );
  }, [data?.agents, data?.nodePeers, data?.orgHosts, query, selfId]);

  const showHumans = tab === "all" || tab === "humans";
  const showAgents = tab === "all" || tab === "agents";
  const visibleCount = (showHumans ? humans.length : 0) + (showAgents ? agents.length : 0);
  const trimmedQuery = query.trim();

  const clearSearch = () => setQuery("");

  async function copyHandle(handle, name) {
    const text = `@${handle}`;
    let copied;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {
      try {
        const area = document.createElement("textarea");
        area.value = text;
        area.setAttribute("readonly", "");
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        copied = document.execCommand("copy");
        area.remove();
      } catch {
        copied = false;
      }
    }
    if (copied) onNotify?.(`已复制 @${handle}`);
    else onNotify?.(`复制失败，请手动复制 @${handle}（${name}）`);
  }

  return (
    <section className="agents-view contacts-view">
      <div className="contacts-shell">
        <header className="view-head contacts-head">
          <button type="button" className="icon-btn only-mobile" onClick={onBack} aria-label="返回会话列表">
            <Icon name="back" />
          </button>
          <div className="view-title">
            <h2>通讯录</h2>
            <p>同一组织内可联系的人类成员和公开 Agent</p>
          </div>
          <div className="view-actions contacts-head-meta">
            <span className="contacts-head-count">
              {trimmedQuery ? `匹配 ${visibleCount} 位` : `共 ${humans.length + agents.length} 位可联系人`}
            </span>
          </div>
        </header>

        <div className="contacts-toolbar">
          <div className="contacts-tabs" role="tablist" aria-label="通讯录分类">
            {[
              ["all", `全部 (${humans.length + agents.length})`],
              ["humans", `成员 (${humans.length})`],
              ["agents", `Agents (${agents.length})`],
            ].map(([value, label]) => (
              <button
                key={value}
                type="button"
                role="tab"
                aria-selected={tab === value}
                className={`contacts-tab${tab === value ? " active" : ""}`}
                onClick={() => setTab(value)}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="contacts-search">
            <Icon name="search" size={16} />
            <input
              className="input"
              type="search"
              placeholder="搜索姓名、@handle、Agent、组织、Host…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              aria-label="搜索通讯录"
            />
            {query ? (
              <button
                type="button"
                className="contacts-search-clear"
                onClick={clearSearch}
                aria-label="清空通讯录搜索"
                title="清空搜索"
              >
                <Icon name="close" size={14} />
              </button>
            ) : null}
          </div>
        </div>

        {!hasContacts ? (
          <EmptyState
            icon="users"
            title="暂无其他可联系人"
            description="当前租户里还没有其他用户或公开 Agent；管理员可在设置中创建用户，或在 Agents 页创建 public Agent。"
            actionLabel="新建会话"
            onAction={onNew}
          />
        ) : visibleCount === 0 ? (
          <EmptyState
            icon="search"
            title={trimmedQuery ? "没有匹配的联系人" : "这个分类暂时没有联系人"}
            description={
              trimmedQuery
                ? `没有找到与「${trimmedQuery}」匹配的成员或 Agent，试试姓名、@handle、组织或 Host。`
                : "切换上方分类查看其他可联系人。"
            }
            actionLabel={trimmedQuery ? "清空搜索" : "查看全部"}
            onAction={() => (trimmedQuery ? clearSearch() : setTab("all"))}
          />
        ) : (
          <div className="contacts-body">
            {showHumans && (
              <section className="contacts-group" aria-labelledby="contacts-members-title">
                <div className="contacts-group-head">
                  <h3 id="contacts-members-title">
                    当前租户成员 <span className="contacts-group-count">({humans.length})</span>
                  </h3>
                  <span className="contacts-group-hint">同租户的人类成员，可直接发起私聊</span>
                </div>
                {humans.length ? (
                  <div className="contacts-grid">
                    {humans.map((human) => {
                      const name = human.displayName || human.name || human.username || human.id;
                      const handle = human.username || human.name || human.id;
                      const orgNames = uniqueList(human.orgNames);
                      const hostNames = uniqueList(human.hostNames);
                      return (
                        <article
                          className="contact-card contact-human"
                          key={human.id}
                          data-contact-kind="human"
                          data-contact-id={human.id}
                        >
                          <div className="contact-top">
                            <div className="contact-avatar">
                              <Avatar name={name} src={human.avatarUrl ?? null} alt={name} size={44} />
                            </div>
                            <div className="contact-identity">
                              <div className="contact-name-row">
                                <h4 title={name}>{name}</h4>
                                {human.isAdmin ? (
                                  <span className="contact-badge admin">组织管理员</span>
                                ) : (
                                  <span className="contact-badge">成员</span>
                                )}
                                {renderPresence(humanPresence(human))}
                              </div>
                              <div className="contact-handle-row">
                                <span className="contact-handle">@{handle}</span>
                                <span className="contact-id" title={human.id}>
                                  {human.id}
                                </span>
                              </div>
                            </div>
                          </div>
                          <div className="contact-chips">
                            <span className="contact-chip contact-chip-role">
                              <span className="contact-chip-label">角色</span>
                              {human.isAdmin ? "管理员" : "成员"}
                            </span>
                            {orgNames.map((org) => (
                              <span
                                className="contact-chip contact-chip-org"
                                key={`org-${org}`}
                                title={`组织：${org}`}
                              >
                                <span className="contact-chip-label">组织</span>
                                {org}
                              </span>
                            ))}
                            {hostNames.map((host) => (
                              <span
                                className="contact-chip contact-chip-host"
                                key={`host-${host}`}
                                title={`Host：${host}`}
                              >
                                <span className="contact-chip-label">Host</span>
                                {host}
                              </span>
                            ))}
                          </div>
                          <div className="contact-foot">
                            <span className="contact-foot-note">当前租户成员</span>
                            <div className="contact-actions">
                              <button
                                type="button"
                                className="ghost small contact-copy"
                                onClick={() => copyHandle(handle, name)}
                                aria-label={`复制 ${name} 的 handle @${handle}`}
                              >
                                复制 handle
                              </button>
                              <button
                                type="button"
                                className="primary small contact-dm"
                                onClick={() => onDm({ kind: "human", id: human.id })}
                                aria-label={`私聊 ${name}`}
                              >
                                私聊
                              </button>
                            </div>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                ) : (
                  <div className="contacts-empty-inline" role="status">
                    <span>
                      {trimmedQuery ? `没有匹配「${trimmedQuery}」的成员` : "当前租户暂时没有其他人类成员。"}
                    </span>
                    {trimmedQuery ? (
                      <button type="button" className="ghost small" onClick={clearSearch}>
                        清空搜索
                      </button>
                    ) : null}
                  </div>
                )}
              </section>
            )}

            {showAgents && (
              <section className="contacts-group" aria-labelledby="contacts-agents-title">
                <div className="contacts-group-head">
                  <h3 id="contacts-agents-title">
                    公开 Agent <span className="contacts-group-count">({agents.length})</span>
                  </h3>
                  <span className="contacts-group-hint">公开或团队可见的 Agent，可按职责找到合适的助手</span>
                </div>
                {agents.length ? (
                  <div className="contacts-grid">
                    {agents.map((agent) => {
                      const name = agent.displayName || agent.name || "Agent";
                      const handle = agent.name || agent.id;
                      const role =
                        agent.templateName || (agent.role === "generic" ? "通用助手" : agent.role) || "Agent";
                      const visibility = visibilityLabel(agent);
                      const location = agentLocationLabel(agent, data?.nodePeers ?? [], data?.orgHosts ?? []);
                      const orgNames = uniqueList([agent.orgName, ...(agent.orgNames ?? [])]);
                      const extraRoles = uniqueList(agent.roles).filter(
                        (item) => item !== agent.templateId && item !== agent.role,
                      );
                      const owner = agent.ownerName || agent.ownerId || "—";
                      const mission = String(agent.mission ?? "").trim();
                      return (
                        <article
                          className="contact-card contact-agent"
                          key={agent.id}
                          data-contact-kind="agent"
                          data-contact-id={agent.id}
                        >
                          <div className="contact-top">
                            <div className="contact-avatar">
                              <Avatar
                                name={name}
                                src={agent.avatarUrl ?? null}
                                alt={name}
                                size={44}
                                kind="agent"
                              />
                            </div>
                            <div className="contact-identity">
                              <div className="contact-name-row">
                                <h4 title={name}>{name}</h4>
                                <span className={`contact-badge visibility-${agent.visibility ?? "public"}`}>
                                  {visibility}
                                </span>
                                {agent.remote ? <span className="contact-badge remote">远端</span> : null}
                                {renderPresence(agentPresence(agent))}
                              </div>
                              <div className="contact-handle-row">
                                <span className="contact-handle">@{handle}</span>
                                <span className="contact-id" title={agent.id}>
                                  {agent.id}
                                </span>
                              </div>
                            </div>
                          </div>
                          <div className="contact-chips">
                            <span className="contact-chip contact-chip-role" title="Agent 角色">
                              <span className="contact-chip-label">角色</span>
                              {role}
                            </span>
                            {extraRoles.map((item) => (
                              <span className="contact-chip" key={`role-${item}`} title="附加角色">
                                {item}
                              </span>
                            ))}
                            {orgNames.map((org) => (
                              <span
                                className="contact-chip contact-chip-org"
                                key={`org-${org}`}
                                title={`组织：${org}`}
                              >
                                <span className="contact-chip-label">组织</span>
                                {org}
                              </span>
                            ))}
                            {location ? (
                              <span
                                className="contact-chip contact-chip-host"
                                title={`运行位置：${location}`}
                              >
                                <span className="contact-chip-label">Host</span>
                                {location}
                              </span>
                            ) : null}
                            <span className="contact-chip contact-chip-owner" title={`所有者：${owner}`}>
                              <span className="contact-chip-label">所有者</span>
                              {owner}
                            </span>
                          </div>
                          {mission ? (
                            <p className="contact-mission" title={mission}>
                              {mission}
                            </p>
                          ) : null}
                          <div className="contact-foot">
                            <span className="contact-foot-note">可私聊的 Agent</span>
                            <div className="contact-actions">
                              <button
                                type="button"
                                className="ghost small contact-copy"
                                onClick={() => copyHandle(handle, name)}
                                aria-label={`复制 ${name} 的 handle @${handle}`}
                              >
                                复制 handle
                              </button>
                              <button
                                type="button"
                                className="primary small contact-dm"
                                onClick={() => onDm(agent.id)}
                                aria-label={`私聊 ${name}`}
                              >
                                私聊
                              </button>
                            </div>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                ) : (
                  <div className="contacts-empty-inline" role="status">
                    <span>
                      {trimmedQuery
                        ? `没有匹配「${trimmedQuery}」的 Agent`
                        : "当前租户还没有可见的 public / team Agent"}
                    </span>
                    {trimmedQuery ? (
                      <button type="button" className="ghost small" onClick={clearSearch}>
                        清空搜索
                      </button>
                    ) : null}
                  </div>
                )}
              </section>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
