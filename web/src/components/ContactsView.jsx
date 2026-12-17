import { useMemo, useState } from "react";
import Avatar from "./Avatar";
import Icon from "./Icon";

export default function ContactsView({ data, onDm, onBack }) {
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState("all");
  const selfId = data?.human?.id;
  const orgs = (data?.orgs ?? []).filter((org) => org.member);
  const hasContacts =
    (data?.humans ?? []).length > 0 ||
    (data?.agents ?? []).some((a) => (a.visibility ?? "public") !== "private");

  const humans = useMemo(() => {
    const list = (data?.humans ?? []).filter((human) => human.id !== selfId);
    const needle = query.trim().toLowerCase();
    if (!needle) return list;
    return list.filter((human) =>
      [human.name, human.username, human.displayName, ...(human.orgNames ?? []), human.id]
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
      [agent.name, agent.displayName, agent.role, agent.mission, agent.ownerName, ...(agent.roles ?? [])]
        .join(" ")
        .toLowerCase()
        .includes(needle),
    );
  }, [data?.agents, query, selfId]);

  const showHumans = tab === "all" || tab === "humans";
  const showAgents = tab === "all" || tab === "agents";

  return (
    <section className="agents-view">
      <header className="view-head">
        <button type="button" className="icon-btn only-mobile" onClick={onBack} aria-label="返回会话列表">
          <Icon name="back" />
        </button>
        <div className="view-title">
          <h2>通讯录</h2>
          <p>同一组织内可联系的人类成员和公开 Agent</p>
        </div>
        <div className="view-actions">
          <input
            className="input"
            type="search"
            placeholder="搜索姓名、Agent、组织…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            aria-label="搜索通讯录"
          />
        </div>
      </header>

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
            className={`ghost small${tab === value ? " active" : ""}`}
            onClick={() => setTab(value)}
          >
            {label}
          </button>
        ))}
      </div>

      {!orgs.length ? (
        <div className="empty-state">
          <h3>还没有加入组织</h3>
          <p>
            通讯录由组织成员名单和 Agent 目录自动生成。请先在 设置 → 去中心化组织网络
            创建组织，或让组织管理员邀请本机加入。
          </p>
        </div>
      ) : (
        <div className="contacts-body">
          <p className="settings-note">
            所在组织：{orgs.map((org) => org.name).join("、")}。列表自动同步：组织成员来自签名账本，Agent
            来自各主机发布的目录（仅 public / team）；私有 Agent 不会出现在其他人的通讯录中。
          </p>

          {showHumans && (
            <div className="contacts-group">
              <h3>组织成员 ({humans.length})</h3>
              <div className="user-list">
                {humans.map((human) => (
                  <div className="user-row" key={human.id}>
                    <div className="user-meta">
                      <Avatar name={human.displayName || human.name || "?"} size={32} />
                      <div>
                        <strong>
                          {human.displayName || human.name}
                          {human.isAdmin ? <span className="badge-role">组织管理员</span> : null}
                        </strong>
                        <span>
                          @{human.username || human.name || human.id} · {human.id}
                        </span>
                        {human.orgNames?.length || human.hostNames?.length ? (
                          <span>
                            组织：{(human.orgNames ?? []).join("、") || "—"} · Hosts：
                            {(human.hostNames ?? []).join("、") || "—"}
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <div className="row-actions">
                      <button
                        type="button"
                        className="primary small"
                        onClick={() => onDm({ kind: "human", id: human.id })}
                      >
                        私聊
                      </button>
                    </div>
                  </div>
                ))}
                {!humans.length ? (
                  <p className="settings-note">
                    {query
                      ? "没有匹配的成员"
                      : "组织里目前只有本机一个成员；邀请其他主机加入后会出现在这里。"}
                  </p>
                ) : null}
              </div>
            </div>
          )}

          {showAgents && (
            <div className="contacts-group">
              <h3>公开 Agent ({agents.length})</h3>
              <div className="user-list">
                {agents.map((agent) => (
                  <div className="user-row" key={agent.id}>
                    <div className="user-meta">
                      <Avatar name={agent.displayName || agent.name || "A"} size={32} kind="agent" />
                      <div>
                        <strong>
                          {agent.displayName || agent.name}
                          <span className="badge-role">
                            {agent.visibility === "team" ? "team" : "public"}
                          </span>
                          {agent.remote ? <span className="badge-role">远端</span> : null}
                        </strong>
                        <span>
                          {agent.role || agent.templateName || "Agent"} · 所有者{" "}
                          {agent.ownerName || agent.ownerId || "—"} · Host{" "}
                          {agent.hostId === "local"
                            ? "本机"
                            : String(agent.hostId ?? "—").replace(/^peer:/, "")}
                        </span>
                        {agent.mission ? <span>{agent.mission}</span> : null}
                      </div>
                    </div>
                    <div className="row-actions">
                      <button type="button" className="primary small" onClick={() => onDm(agent.id)}>
                        私聊
                      </button>
                    </div>
                  </div>
                ))}
                {!agents.length ? (
                  <p className="settings-note">
                    {query ? "没有匹配的 Agent" : "组织内还没有可见的 public / team Agent"}
                  </p>
                ) : null}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
