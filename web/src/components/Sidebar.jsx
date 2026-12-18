import { useEffect, useMemo, useState } from "react";
import Avatar from "./Avatar";
import BrandMark from "./BrandMark";
import Icon from "./Icon";
import { listTime, preview } from "../format";

function roomTitle(room) {
  if (room.kind !== "dm") return room.name;
  const peer = room.members?.find((m) => m.kind === "agent");
  return peer?.displayName || room.name;
}

export default function Sidebar({
  data,
  activeRoomId,
  view,
  connected,
  onSelectRoom,
  onNew,
  onWorkbench,
  onAgents,
  onContacts,
  onSettings,
  onAdmin,
  onOrg,
  onTasks,
  onAlerts,
  alertCount = 0,
  onMentions,
  mentionCount = 0,
  onSearch,
  onProfile,
  onDeleteRoom,
  onLeaveRoom,
  onHideRoom,
  onClearRoom,
  onUpdateRoomUi,
}) {
  const [query, setQuery] = useState("");
  const [menu, setMenu] = useState(null);
  const agents = data?.agents ?? [];
  const canManageRoom = (room) =>
    !data?.human?.role || data.human.role === "admin" || room.ownerId === data.human.id;

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e) => {
      if (e.key === "Escape") setMenu(null);
    };
    window.addEventListener("click", close);
    window.addEventListener("scroll", close, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  const filtered = useMemo(() => {
    const all = (data?.rooms ?? []).filter((room) => query.trim() || !room.hidden);
    const needle = query.trim().toLowerCase();
    if (!needle) return all;
    return all.filter((room) =>
      [
        roomTitle(room),
        room.lastMessage?.text ?? "",
        room.lastMessage?.displayName ?? "",
        ...(room.members ?? []).flatMap((member) => [member.name, member.displayName]),
      ]
        .join(" ")
        .toLowerCase()
        .includes(needle),
    );
  }, [data, query]);

  const sections = useMemo(() => {
    const pinned = filtered
      .filter((room) => room.pinned)
      .sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0));
    const folders = new Map();
    for (const room of filtered.filter((item) => !item.pinned)) {
      const key = room.folder || "";
      if (!folders.has(key)) folders.set(key, []);
      folders.get(key).push(room);
    }
    for (const rooms of folders.values()) {
      rooms.sort((a, b) => (b.lastMessage?.createdAt ?? 0) - (a.lastMessage?.createdAt ?? 0));
    }
    const folderNames = [...folders.keys()].filter(Boolean).sort((a, b) => a.localeCompare(b, "zh-CN"));
    const out = [];
    if (pinned.length) out.push({ key: "__pinned", label: "置顶", rooms: pinned });
    for (const name of folderNames) {
      out.push({ key: `folder:${name}`, label: name, rooms: folders.get(name) });
    }
    if (folders.get("")?.length) {
      out.push({ key: "__ungrouped", label: folderNames.length ? "未分组" : "", rooms: folders.get("") });
    }
    return out;
  }, [filtered]);

  function openMenu(room, x, y) {
    setMenu({ room, x: Math.min(x, window.innerWidth - 190), y: Math.min(y, window.innerHeight - 60) });
  }

  function renderRoom(room) {
    const active = room.id === activeRoomId && view === "chat";
    const last = room.lastMessage;
    const peer = room.kind === "dm" ? room.members?.find((m) => m.kind === "agent") : null;
    return (
      <div className={`room-row${active ? " active" : ""}`} key={room.id} role="listitem">
        <button
          type="button"
          className={`room${active ? " active" : ""}`}
          onClick={() => onSelectRoom(room.id)}
          onContextMenu={(e) => {
            e.preventDefault();
            openMenu(room, e.clientX, e.clientY);
          }}
        >
          <Avatar
            name={peer?.name ?? room.name}
            group={room.kind !== "dm"}
            square={room.kind !== "dm"}
            size={40}
          />
          <span className="room-body">
            <span className="room-top">
              <span className="room-name">
                {roomTitle(room)}
                {room.pinned && (
                  <span className="room-pin" title="已置顶">
                    <Icon name="pin" size={12} />
                  </span>
                )}
              </span>
              <span className="room-time">{last ? listTime(last.createdAt) : ""}</span>
            </span>
            <span className="room-bottom">
              <span className="room-preview">
                {last
                  ? `${room.kind === "group" ? `${last.displayName || last.senderName}：` : ""}${preview(
                      last.msgtype === "m.image"
                        ? `[图片] ${last.text}`
                        : last.msgtype === "m.file"
                          ? `[文件] ${last.text}`
                          : last.text,
                    )}`
                  : "还没有消息"}
              </span>
              {room.mentionUnread > 0 && (
                <span className="mention-badge" title={`${room.mentionUnread} 条 @/请求`}>
                  @
                </span>
              )}
              {room.unread > 0 && <span className="badge">{room.unread > 99 ? "99+" : room.unread}</span>}
            </span>
          </span>
        </button>
        <button
          type="button"
          className="room-more"
          title="会话菜单"
          aria-label={`${roomTitle(room)} 的菜单`}
          onClick={(e) => {
            e.stopPropagation();
            const rect = e.currentTarget.getBoundingClientRect();
            openMenu(room, rect.right - 170, rect.bottom + 4);
          }}
        >
          ⋯
        </button>
      </div>
    );
  }

  return (
    <aside className="sidebar">
      <header className="side-head">
        <div className="brand">
          <BrandMark />
          <div>
            <h1>Agent IM</h1>
            <p>
              <span className={`conn-dot ${connected ? "ok" : "bad"}`} aria-hidden="true" />
              {connected ? "本地已连接" : "连接中断"}
            </p>
          </div>
        </div>
        <button type="button" className="icon-btn" onClick={onNew} title="新建会话" aria-label="新建会话">
          <Icon name="plus" />
        </button>
      </header>

      <div className="search">
        <Icon name="search" size={16} />
        <input
          name="room-search"
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && query.trim()) {
              e.preventDefault();
              onSearch(query.trim());
            }
          }}
          placeholder="搜索会话，回车搜消息"
          aria-label="搜索会话或消息"
        />
      </div>

      {query.trim() ? (
        <button type="button" className="side-search-message" onClick={() => onSearch(query.trim())}>
          <Icon name="search" size={16} />
          <span>搜索消息「{query.trim()}」</span>
        </button>
      ) : null}

      <button
        type="button"
        className={`mentions-entry${view === "mentions" ? " active" : ""}`}
        onClick={onMentions}
      >
        <Icon name="at" size={17} />
        <span>提到我</span>
        {mentionCount > 0 && (
          <span className="foot-count alert-count">{mentionCount > 99 ? "99+" : mentionCount}</span>
        )}
      </button>

      <div className="room-list" role="list">
        {sections.map((section) => (
          <div className="room-group" key={section.key}>
            {section.label && <div className="room-group-head">{section.label}</div>}
            {section.rooms.map(renderRoom)}
          </div>
        ))}

        {!filtered.length && (
          <div className="side-empty">
            {query ? "没有匹配的会话" : "还没有会话"}
            {!query && (
              <button type="button" onClick={onNew}>
                新建一个
              </button>
            )}
          </div>
        )}
      </div>

      <footer className="side-foot">
        <button
          type="button"
          className={`foot-item${view === "workbench" ? " active" : ""}`}
          onClick={onWorkbench}
        >
          <Icon name="tasks" size={17} />
          <span>工作台</span>
        </button>
        <button type="button" className={`foot-item${view === "agents" ? " active" : ""}`} onClick={onAgents}>
          <Icon name="agent" size={17} />
          <span>Agents</span>
          <span className="foot-count">{agents.length}</span>
        </button>
        <button
          type="button"
          className={`foot-item${view === "contacts" ? " active" : ""}`}
          onClick={onContacts}
        >
          <Icon name="users" size={17} />
          <span>通讯录</span>
        </button>
        <button type="button" className={`foot-item${view === "tasks" ? " active" : ""}`} onClick={onTasks}>
          <Icon name="tasks" size={17} />
          <span>任务</span>
        </button>
        <button type="button" className={`foot-item${view === "alerts" ? " active" : ""}`} onClick={onAlerts}>
          <Icon name="alert" size={17} />
          <span>待办</span>
          {alertCount > 0 && (
            <span className="foot-count alert-count">{alertCount > 99 ? "99+" : alertCount}</span>
          )}
        </button>
        {onAdmin && (
          <button
            type="button"
            className={`foot-item${view === "admin-rooms" ? " active" : ""}`}
            onClick={onAdmin}
          >
            <Icon name="users" size={17} />
            <span>管理台</span>
          </button>
        )}
        {onOrg && (
          <button type="button" className={`foot-item${view === "org" ? " active" : ""}`} onClick={onOrg}>
            <Icon name="org" size={17} />
            <span>组织网络</span>
          </button>
        )}
        <button
          type="button"
          className={`foot-item${view === "settings" || view === "activity" ? " active" : ""}`}
          onClick={onSettings}
        >
          <Icon name="settings" size={17} />
          <span>设置</span>
        </button>
        <button
          type="button"
          className="me"
          onClick={() =>
            onProfile({
              id: data?.human?.id,
              name: data?.human?.name,
              displayName: data?.human?.displayName,
              kind: "human",
            })
          }
          title="我的资料"
        >
          <Avatar name={data?.human?.displayName ?? "你"} size={30} />
          <span className="me-name">{data?.human?.displayName ?? "…"}</span>
          <span className="me-tag">你</span>
        </button>
      </footer>

      {menu && (
        <div
          className="ctx-menu"
          style={{ left: menu.x, top: menu.y }}
          onClick={(e) => e.stopPropagation()}
          role="menu"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const room = menu.room;
              setMenu(null);
              onUpdateRoomUi?.(room.id, { pinned: !room.pinned });
            }}
          >
            {menu.room.pinned ? "取消置顶" : "置顶"}
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const room = menu.room;
              setMenu(null);
              const value = window.prompt("分组名称（留空 = 未分组）", room.folder || "");
              if (value !== null) onUpdateRoomUi?.(room.id, { folder: value });
            }}
          >
            设置分组…
          </button>
          <div className="ctx-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const room = menu.room;
              setMenu(null);
              onUpdateRoomUi(room.id, { muted: !room.muted });
            }}
          >
            {menu.room.muted ? "取消静音" : "静音"}
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const room = menu.room;
              setMenu(null);
              onHideRoom(room);
            }}
          >
            隐藏会话
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const room = menu.room;
              setMenu(null);
              onClearRoom(room);
            }}
          >
            清空聊天记录
          </button>
          {menu.room.kind !== "dm" && menu.room.isMember && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const room = menu.room;
                setMenu(null);
                onLeaveRoom(room);
              }}
            >
              退出群聊
            </button>
          )}
          {menu.room.kind === "group" && canManageRoom(menu.room) && (
            <button
              type="button"
              className="danger"
              role="menuitem"
              onClick={() => {
                const room = menu.room;
                setMenu(null);
                onDeleteRoom(room);
              }}
            >
              解散群聊
            </button>
          )}
        </div>
      )}
    </aside>
  );
}
