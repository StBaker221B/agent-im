import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Avatar from "./Avatar";
import BrandMark from "./BrandMark";
import Icon from "./Icon";
import { listTime, preview } from "../format";
import { filterRooms, roomTitle } from "../room-filter.mjs";
import { clampRoomMenuPosition, isRoomMenuKey } from "../room-menu.mjs";
import { sidebarGroups } from "../sidebar-nav.mjs";
import { commandTriggerAriaLabel, commandTriggerTitle } from "../platform.mjs";
import { useI18n } from "../i18n-react.js";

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
  onActivity,
  onTasks,
  onAlerts,
  alertCount = 0,
  onMentions,
  mentionCount = 0,
  onOpenPalette,
  isAdmin = false,
  onEmergencyStop = null,
  emergencyStopActive = false,
  onResumeEmergencyStop = null,
  onSearch,
  onProfile,
  onDeleteRoom,
  onLeaveRoom,
  onHideRoom,
  onClearRoom,
  onUpdateRoomUi,
  onRemoveRecord,
  removedRoomIds,
  drawerOpen = false,
  onOpenDrawer,
  onCloseDrawer,
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [showHidden, setShowHidden] = useState(() => {
    try {
      return localStorage.getItem("agentim.showHiddenRooms") === "1";
    } catch {
      return false;
    }
  });
  const [menu, setMenu] = useState(null);
  const menuRef = useRef(null);
  const menuTriggerRef = useRef(null);
  const longPressRef = useRef(null);
  const suppressRoomClickRef = useRef(false);
  const suppressRoomClickResetRef = useRef(null);
  const agents = data?.agents ?? [];
  useEffect(() => {
    if (!onEmergencyStop) return undefined;
    const onKeyDown = (event) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      if (!(event.ctrlKey || event.metaKey) || !event.shiftKey || event.altKey) return;
      if (String(event.key).toLowerCase() !== "x") return;
      if (
        document.querySelector(
          ".modal-backdrop, .image-lightbox, .command-backdrop, .room-settings-backdrop, [role='dialog']",
        )
      )
        return;
      event.preventDefault();
      onEmergencyStop();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onEmergencyStop]);
  const visibleRooms = useMemo(
    () => (data?.rooms ?? []).filter((room) => !removedRoomIds?.has?.(room.id)),
    [data, removedRoomIds],
  );
  const hiddenCount = visibleRooms.filter((room) => room.hidden).length;
  const groups = useMemo(
    () =>
      sidebarGroups({
        isAdmin,
        canOrg: Boolean(onOrg),
        agentCount: agents.length,
        alertCount,
        mentionCount,
      }),
    [isAdmin, onOrg, agents.length, alertCount, mentionCount],
  );
  const navLabel = (id) =>
    t(
      {
        workbench: "nav.workbench",
        alerts: "nav.alerts",
        agents: "nav.agents",
        contacts: "nav.contacts",
        org: "nav.org",
        "admin-rooms": "nav.admin",
        activity: "nav.activity",
      }[id] ?? id,
    );
  const navActions = {
    workbench: onWorkbench,
    tasks: onTasks,
    alerts: onAlerts,
    mentions: onMentions,
    agents: onAgents,
    contacts: onContacts,
    org: onOrg,
    "admin-rooms": onAdmin,
    activity: onActivity,
  };
  const navActive = {
    workbench: view === "workbench",
    tasks: view === "tasks",
    alerts: view === "alerts",
    mentions: view === "mentions",
    agents: view === "agents",
    contacts: view === "contacts",
    org: view === "org",
    "admin-rooms": view === "admin-rooms",
    activity: view === "activity",
  };

  useEffect(() => {
    try {
      localStorage.setItem("agentim.showHiddenRooms", showHidden ? "1" : "0");
    } catch {
      // localStorage may be unavailable; the toggle still works this session.
    }
  }, [showHidden]);
  const canManageRoom = (room) =>
    !data?.human?.role || data.human.role === "admin" || room.ownerId === data.human.id;

  function cancelRoomLongPress() {
    if (longPressRef.current) {
      clearTimeout(longPressRef.current);
      longPressRef.current = null;
    }
  }

  useEffect(
    () => () => {
      if (longPressRef.current) clearTimeout(longPressRef.current);
      if (suppressRoomClickResetRef.current) clearTimeout(suppressRoomClickResetRef.current);
    },
    [],
  );

  function clearSuppressedRoomClick() {
    if (suppressRoomClickResetRef.current) {
      clearTimeout(suppressRoomClickResetRef.current);
      suppressRoomClickResetRef.current = null;
    }
    suppressRoomClickRef.current = false;
  }

  function closeMenu(restoreFocus = true) {
    const trigger = menuTriggerRef.current;
    cancelRoomLongPress();
    clearSuppressedRoomClick();
    setMenu(null);
    if (restoreFocus && trigger && document.contains(trigger)) trigger.focus();
  }

  useEffect(() => {
    if (!menu) return undefined;
    const focusTimer = requestAnimationFrame(() => {
      menuRef.current?.querySelector('[role="menuitem"]:not([disabled])')?.focus();
    });
    const close = (event) => {
      if (
        event?.type === "click" &&
        suppressRoomClickRef.current &&
        event.target?.closest?.(".sidebar .room-list .room-row")
      ) {
        return;
      }
      clearSuppressedRoomClick();
      setMenu(null);
    };
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeMenu();
        return;
      }
      if (e.key === "Tab") {
        setMenu(null);
        return;
      }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
      const menuEl = menuRef.current;
      if (!menuEl || !menuEl.contains(document.activeElement)) return;
      const items = [...menuEl.querySelectorAll('[role="menuitem"]:not([disabled])')];
      if (!items.length) return;
      e.preventDefault();
      const current = items.indexOf(document.activeElement);
      let next;
      if (e.key === "Home") next = 0;
      else if (e.key === "End") next = items.length - 1;
      else if (e.key === "ArrowDown") next = current < 0 ? 0 : (current + 1) % items.length;
      else next = current <= 0 ? items.length - 1 : current - 1;
      items[next]?.focus();
    };
    window.addEventListener("click", close);
    window.addEventListener("scroll", close, true);
    window.addEventListener("keydown", onKey);
    return () => {
      cancelAnimationFrame(focusTimer);
      window.removeEventListener("click", close);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  const filtered = useMemo(
    () => filterRooms(visibleRooms, query, { showHidden }),
    [visibleRooms, query, showHidden],
  );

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
    if (pinned.length) out.push({ key: "__pinned", label: t("sidebar.pinned"), rooms: pinned });
    for (const name of folderNames) {
      out.push({ key: `folder:${name}`, label: name, rooms: folders.get(name) });
    }
    if (folders.get("")?.length) {
      out.push({
        key: "__ungrouped",
        label: folderNames.length ? t("sidebar.ungrouped") : "",
        rooms: folders.get(""),
      });
    }
    return out;
  }, [filtered, t]);

  function openMenu(room, x, y, trigger = null) {
    cancelRoomLongPress();
    if (trigger) menuTriggerRef.current = trigger;
    const position = clampRoomMenuPosition({
      x,
      y,
      width: 190,
      height: 280,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    });
    setMenu({ room, x: position.x, y: position.y });
  }

  useLayoutEffect(() => {
    if (!menu || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const position = clampRoomMenuPosition({
      x: menu.x,
      y: menu.y,
      width: rect.width || 190,
      height: rect.height || 280,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    });
    if (position.x !== menu.x || position.y !== menu.y) {
      setMenu((previous) => (previous ? { ...previous, x: position.x, y: position.y } : previous));
    }
  }, [menu]);

  function startRoomLongPress(event, room) {
    if (!event.touches || event.touches.length !== 1) return;
    const touch = event.touches[0];
    const trigger = event.currentTarget;
    const x = touch.clientX;
    const y = touch.clientY;
    clearSuppressedRoomClick();
    cancelRoomLongPress();
    longPressRef.current = setTimeout(() => {
      longPressRef.current = null;
      suppressRoomClickRef.current = true;
      openMenu(room, x, y, trigger);
    }, 520);
  }

  function renderRoom(room) {
    const active = room.id === activeRoomId && view === "chat";
    const last = room.lastMessage;
    const peer = room.kind === "dm" ? room.members?.find((m) => m.kind === "agent") : null;
    return (
      <div
        className={`room-row${active ? " active" : ""}`}
        key={room.id}
        role="listitem"
        tabIndex={0}
        aria-label={roomTitle(room)}
        aria-keyshortcuts="Shift+F10 ContextMenu"
        onContextMenu={(event) => {
          event.preventDefault();
          openMenu(room, event.clientX, event.clientY, event.currentTarget);
        }}
        onKeyDown={(event) => {
          if (isRoomMenuKey(event)) {
            event.preventDefault();
            const rect = event.currentTarget.getBoundingClientRect();
            const trigger = event.currentTarget.contains(document.activeElement)
              ? document.activeElement
              : event.currentTarget;
            openMenu(room, rect.left + 24, Math.min(rect.bottom - 8, rect.top + 24), trigger);
            return;
          }
          if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
            event.preventDefault();
            onSelectRoom(room.id);
          }
        }}
        onTouchStart={(event) => startRoomLongPress(event, room)}
        onTouchMove={cancelRoomLongPress}
        onTouchEnd={cancelRoomLongPress}
        onTouchCancel={cancelRoomLongPress}
      >
        <button
          type="button"
          className={`room${active ? " active" : ""}`}
          tabIndex={-1}
          onClick={(event) => {
            if (suppressRoomClickRef.current) {
              event.preventDefault();
              event.stopPropagation();
              if (suppressRoomClickResetRef.current) clearTimeout(suppressRoomClickResetRef.current);
              suppressRoomClickResetRef.current = setTimeout(() => {
                suppressRoomClickRef.current = false;
                suppressRoomClickResetRef.current = null;
              }, 0);
              return;
            }
            onSelectRoom(room.id);
          }}
        >
          <Avatar
            name={peer?.name ?? room.name}
            src={room.kind === "dm" ? (peer?.avatarUrl ?? room.avatarUrl ?? null) : null}
            alt={room.kind === "dm" ? peer?.displayName || room.name : room.name}
            group={room.kind !== "dm"}
            square={room.kind !== "dm"}
            size={40}
          />
          <span className="room-body">
            <span className="room-top">
              <span className="room-name">
                {roomTitle(room)}
                {room.pinned && (
                  <span className="room-pin" title={t("sidebar.pin")}>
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
                        : last.msgtype === "m.audio"
                          ? `[音频] ${last.text}`
                          : last.msgtype === "m.video"
                            ? `[视频] ${last.text}`
                            : last.msgtype === "m.file"
                              ? `[文件] ${last.text}`
                              : last.text,
                    )}`
                  : t("sidebar.noMessages")}
              </span>
              {room.mentionUnread > 0 && (
                <span className="mention-badge" title={t("sidebar.mentionTitle", { n: room.mentionUnread })}>
                  @
                </span>
              )}
              {room.unread > 0 && <span className="badge">{room.unread > 99 ? "99+" : room.unread}</span>}
            </span>
          </span>
        </button>
      </div>
    );
  }

  return (
    <aside
      className="sidebar"
      role={drawerOpen ? "dialog" : undefined}
      aria-modal={drawerOpen ? "true" : undefined}
      aria-label={drawerOpen ? "导航抽屉" : undefined}
    >
      <header className="side-head">
        <button
          type="button"
          className="icon-btn only-mobile sidebar-drawer-toggle"
          onClick={(event) => (drawerOpen ? onCloseDrawer?.() : onOpenDrawer?.(event))}
          aria-label={drawerOpen ? "关闭抽屉菜单" : "打开抽屉菜单"}
          aria-expanded={drawerOpen}
          title={drawerOpen ? "关闭菜单" : "打开菜单"}
        >
          <span aria-hidden="true">{drawerOpen ? "×" : "☰"}</span>
        </button>
        <div className="brand">
          <BrandMark />
          <div>
            <h1>Agent IM</h1>
            <p>
              <span className={`conn-dot ${connected ? "ok" : "bad"}`} aria-hidden="true" />
              <span role="status" aria-label={connected ? "本地已连接" : "连接中断"}>
                {connected ? "本地已连接" : "连接中断"}
              </span>
            </p>
          </div>
        </div>
        <button
          type="button"
          className="command-trigger"
          onClick={onOpenPalette}
          title={commandTriggerTitle()}
          aria-label={commandTriggerAriaLabel()}
        >
          <Icon name="search" size={16} />
        </button>
      </header>

      <div className="side-scroll">
        <section className="side-group" data-group="session" aria-label="会话">
          <div className="side-group-head">
            <span>会话</span>
            <div className="side-group-actions">
              <button
                type="button"
                className="icon-btn side-search-btn"
                onClick={() => onSearch?.("")}
                title={t("nav.searchMessages")}
                aria-label={t("nav.searchMessages")}
              >
                <Icon name="search" size={16} />
              </button>
              <button
                type="button"
                className="icon-btn side-add"
                onClick={onNew}
                title="新建会话"
                aria-label="新建会话"
              >
                <Icon name="plus" size={16} />
              </button>
            </div>
          </div>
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
              placeholder={t("sidebar.searchPlaceholder")}
              aria-label={t("sidebar.searchAria")}
            />
          </div>

          {query.trim() ? (
            <button type="button" className="side-search-message" onClick={() => onSearch(query.trim())}>
              <Icon name="search" size={16} />
              <span>{t("sidebar.searchMessages", { q: query.trim() })}</span>
            </button>
          ) : null}

          <div className="room-list" role="list">
            {sections.map((section) => (
              <div className="room-group" key={section.key}>
                {section.label && <div className="room-group-head">{section.label}</div>}
                {section.rooms.map(renderRoom)}
              </div>
            ))}

            {!filtered.length && (
              <div className="side-empty empty-state compact" role="status">
                <strong className="empty-state-title">
                  {query ? t("sidebar.emptyNoMatch") : t("sidebar.emptyNone")}
                </strong>
                <p className="empty-state-desc">
                  {query
                    ? t("sidebar.emptyNoMatchDesc", { q: query.trim() })
                    : showHidden
                      ? t("sidebar.emptyDesc")
                      : t("sidebar.emptyDescHidden")}
                </p>
                {query ? (
                  <button type="button" className="ghost small" onClick={() => setQuery("")}>
                    {t("sidebar.clearFilter")}
                  </button>
                ) : (
                  <button type="button" className="primary small" onClick={onNew}>
                    {t("sidebar.newChat")}
                  </button>
                )}
              </div>
            )}
          </div>
          <label className="side-hidden-toggle">
            <input
              type="checkbox"
              name="show-hidden"
              checked={showHidden}
              onChange={(event) => setShowHidden(event.target.checked)}
            />
            <span>{t("sidebar.hiddenToggle")}</span>
            {hiddenCount > 0 ? <span className="foot-count">{hiddenCount}</span> : null}
          </label>
        </section>

        <nav className="side-nav" aria-label={t("sidebar.navAria")}>
          {groups.map((group) => (
            <section
              className="side-group"
              data-group={group.id}
              aria-label={t(`nav.group.${group.id}`)}
              key={group.id}
            >
              <div className="side-group-head">
                <span>{t(`nav.group.${group.id}`)}</span>
              </div>
              {group.items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  data-nav-id={item.id}
                  className={`foot-item nav-item${navActive[item.id] ? " active" : ""}`}
                  aria-current={navActive[item.id] ? "page" : undefined}
                  onClick={() => navActions[item.id]?.()}
                >
                  <Icon name={item.icon} size={17} />
                  <span>{navLabel(item.id)}</span>
                  {item.id === "agents" ? (
                    <span className="foot-count">{item.count}</span>
                  ) : item.count > 0 ? (
                    <span
                      className={`foot-count${item.id === "alerts" || item.id === "mentions" ? " alert-count" : ""}`}
                    >
                      {item.count > 99 ? "99+" : item.count}
                    </span>
                  ) : null}
                </button>
              ))}
            </section>
          ))}
        </nav>
      </div>

      <footer className="side-foot">
        {onEmergencyStop ? (
          <button
            type="button"
            className={`foot-item emergency-stop-foot${emergencyStopActive ? " active" : ""}`}
            onClick={emergencyStopActive && onResumeEmergencyStop ? onResumeEmergencyStop : onEmergencyStop}
            title={emergencyStopActive ? "解除全局急停，恢复 Agent 运行" : "急停全部 Agent（Ctrl+Shift+X）"}
            aria-label={emergencyStopActive ? "恢复 Agent 运行" : "急停全部 Agent"}
          >
            <Icon name={emergencyStopActive ? "play" : "stop"} size={17} />
            <span>{emergencyStopActive ? "恢复 Agent" : "急停"}</span>
          </button>
        ) : null}
        <button
          type="button"
          className={`foot-item${view === "settings" ? " active" : ""}`}
          onClick={onSettings}
        >
          <Icon name="settings" size={17} />
          <span>{t("nav.settings")}</span>
        </button>
        <button
          type="button"
          className="me"
          onClick={() =>
            onProfile({
              id: data?.human?.id,
              name: data?.human?.name,
              displayName: data?.human?.displayName,
              avatarUrl: data?.human?.avatarUrl ?? null,
              kind: "human",
            })
          }
          title={t("nav.profile")}
          aria-label={t("nav.profile")}
        >
          <Avatar
            name={data?.human?.displayName ?? "你"}
            src={data?.human?.avatarUrl ?? null}
            alt={data?.human?.displayName ?? "你"}
            size={30}
          />
          <span className="me-name">{data?.human?.displayName ?? "…"}</span>
          <span className="me-tag">{t("sidebar.you")}</span>
        </button>
      </footer>

      {menu && (
        <div
          className="ctx-menu"
          ref={menuRef}
          style={{ left: menu.x, top: menu.y }}
          onClick={(e) => e.stopPropagation()}
          role="menu"
          aria-label={`${roomTitle(menu.room)} 的菜单`}
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const room = menu.room;
              closeMenu();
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
              closeMenu();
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
              closeMenu();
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
              closeMenu();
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
              closeMenu();
              onClearRoom(room);
            }}
          >
            清空聊天记录
          </button>
          {(menu.room.kind === "dm" || !menu.room.isMember || menu.room.hidden) && (
            <button
              type="button"
              className="danger"
              role="menuitem"
              onClick={() => {
                const room = menu.room;
                closeMenu();
                onRemoveRecord?.(room);
              }}
            >
              删除会话记录
            </button>
          )}
          {menu.room.kind !== "dm" && menu.room.isMember && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const room = menu.room;
                closeMenu();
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
                closeMenu();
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
