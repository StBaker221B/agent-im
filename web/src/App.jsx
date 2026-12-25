import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, setUnauthorizedHandler } from "./api";
import Sidebar from "./components/Sidebar";
import AppRail from "./components/AppRail";
import CockpitView from "./components/CockpitView";
import ChatView from "./components/ChatView";
import RightPanel from "./components/RightPanel";
import ThreadPanelContent from "./components/panel/ThreadPanelContent";
import AgentActivityContent from "./components/panel/AgentActivityContent";
import RoomSearchPanel from "./components/panel/RoomSearchPanel";
import MessageDetailPanel from "./components/panel/MessageDetailPanel";
import FilePreviewPanel from "./components/panel/FilePreviewPanel";
import TurnTraceModal from "./components/TurnTraceModal";
import AgentsView from "./components/AgentsView";
import ContactsView from "./components/ContactsView";
import AgentSettingsView from "./components/AgentSettingsView";
import ActivityView from "./components/ActivityView";
import AdminRoomsView from "./components/AdminRoomsView";
import OrgNetworkView from "./components/OrgNetworkView";
import InboxView from "./components/InboxView";
import MentionsView from "./components/MentionsView";
import TasksView from "./components/TasksView";
import WorkbenchView from "./components/WorkbenchView";
import TaskModal from "./components/TaskModal";
import NewChatModal from "./components/NewChatModal";
import NewAgentModal from "./components/NewAgentModal";
import TeamModal from "./components/TeamModal";
import IntakeModal from "./components/IntakeModal";
import InviteModal from "./components/InviteModal";
import ProfileModal from "./components/ProfileModal";
import CommandPalette from "./components/CommandPalette";
import LoadingState from "./components/LoadingState";
import SessionsModal from "./components/SessionsModal";
import SearchView from "./components/SearchView";
import SettingsView from "./components/SettingsView";
import LoginView from "./components/LoginView";
import SetupView from "./components/SetupView";
import Icon from "./components/Icon";
import {
  applyAppearance,
  loadAppearance,
  normalizeAppearance,
  saveAppearance,
  systemPrefersDark,
} from "./appearance.mjs";
import {
  PANEL_DEFAULTS,
  clampPanelWidth,
  closePanelTab as closePanelTabState,
  collapsePanel as collapsePanelState,
  effectivePanelWidth,
  attachmentFromMessage,
  emptyPanelState,
  expandPanel as expandPanelState,
  loadPanelWidth,
  openPanelTab as openPanelTabState,
  panelLayoutMode,
  savePanelWidth,
  selectPanelTab as selectPanelTabState,
} from "./lib/right-panel.mjs";
import { countWorkingAgents, deriveAgentOverview } from "./lib/room-activity.mjs";
import { useI18n } from "./i18n-react.js";
import { jumpNoticeFor, loadUntilMessage } from "./lib/search-jump.mjs";
import {
  buildSearchHash,
  clearSearchHistory,
  emptyFilters,
  normalizeFilters,
  parseSearchHash,
} from "./lib/search-filters.mjs";

function isBlockingDialogOpen() {
  if (typeof document === "undefined") return false;
  return [
    ...document.querySelectorAll(
      '[role="dialog"], .modal-backdrop, .image-lightbox, .room-settings-backdrop, .command-backdrop',
    ),
  ].some(
    (node) =>
      !node.closest?.(".right-panel") &&
      node.getClientRects().length > 0 &&
      typeof getComputedStyle === "function" &&
      getComputedStyle(node).visibility !== "hidden",
  );
}

function useMediaQuery(query) {
  const [matches, setMatches] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(query).matches
      : false,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return undefined;
    const media = window.matchMedia(query);
    const onChange = (event) => setMatches(Boolean(event.matches));
    setMatches(Boolean(media.matches));
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", onChange);
      return () => media.removeEventListener("change", onChange);
    }
    media.addListener(onChange);
    return () => media.removeListener(onChange);
  }, [query]);
  return matches;
}

function mergeMessages(prev, next) {
  const ids = new Set(next.map((m) => m.id));
  const extra = prev.filter((m) => !ids.has(m.id));
  if (!extra.length) return next;
  return [...next, ...extra].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
}

function EmptyChat({ onNew }) {
  return (
    <section className="empty-chat">
      <div className="empty-mark" aria-hidden="true" />
      <h2>选择或新建一个会话</h2>
      <p>和 agent 私聊，或者拉几个 agent 建个群。每条人类消息都会被 agent 读到。</p>
      <ol className="empty-steps">
        <li>在 Agents 页创建 agent，或在新建会话里一键创建</li>
        <li>私聊直接说；群聊里 @ 谁，谁会被点名</li>
        <li>agent 会自己判断是否回复；没补充时会安静 PASS</li>
        <li>不确定怎么分工？点「需求顾问」让 intake 推荐单 agent 或小队</li>
      </ol>
      <button type="button" className="primary" onClick={onNew}>
        <Icon name="plus" size={16} />
        新建会话
      </button>
    </section>
  );
}

export default function App() {
  const { t } = useI18n();
  const [data, setData] = useState(null);
  const [auth, setAuth] = useState({ loading: true, enabled: false, user: null, setupRequired: false });

  useEffect(() => {
    if (!auth.enabled || !auth.user) return undefined;
    const beat = () => {
      api.presence(document.visibilityState === "visible" ? "online" : "away").catch(() => {});
    };
    beat();
    const timer = setInterval(beat, 30_000);
    document.addEventListener("visibilitychange", beat);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", beat);
    };
  }, [auth.enabled, auth.user]);
  const [templates, setTemplates] = useState([]);
  const [teams, setTeams] = useState([]);
  const [live, setLive] = useState({});
  const [connected, setConnected] = useState(false);
  const [connectionError, setConnectionError] = useState("");
  const [activeRoomId, setActiveRoomId] = useState(null);
  const [view, setView] = useState("workbench");
  const [workbenchTab, setWorkbenchTab] = useState("tasks");
  const [inboxFilter, setInboxFilter] = useState("all");
  const [settingsAgentId, setSettingsAgentId] = useState(null);
  const [messages, setMessages] = useState([]);
  const [rightPanel, setRightPanel] = useState(() => emptyPanelState());
  const [panelWidth, setPanelWidth] = useState(() => loadPanelWidth());
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth : 1280,
  );
  const [searchFocusNonce, setSearchFocusNonce] = useState(0);
  const panelReturnFocusRef = useRef(null);
  const panelRef = useRef(null);
  // Switching rooms closes the right panel opened in the previous room (width pref survives).
  useEffect(() => {
    setRightPanel(emptyPanelState());
    panelReturnFocusRef.current = null;
  }, [activeRoomId]);
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const [threadCounts, setThreadCounts] = useState({});
  const [threadUnread, setThreadUnread] = useState({});
  const [reactions, setReactions] = useState({});
  const [historyNext, setHistoryNext] = useState(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [modal, setModal] = useState(null); // chat | agent | invite
  const [modalContext, setModalContext] = useState(null);
  const [profile, setProfile] = useState(null);
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchFilters, setSearchFilters] = useState(() => emptyFilters());
  const [focusMessageId, setFocusMessageId] = useState(null);
  const [focusNonce, setFocusNonce] = useState(0);
  const [jumpState, setJumpState] = useState(null);
  const [replyRequest, setReplyRequest] = useState(null);
  const [traceTurnId, setTraceTurnId] = useState(null);
  const jumpSeqRef = useRef(0);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [modalError, setModalError] = useState("");
  const [toast, setToast] = useState("");
  const [orgInvites, setOrgInvites] = useState([]);
  const [mobilePane, setMobilePane] = useState("list");
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [s3SessionsOpen, setS3SessionsOpen] = useState(false);
  const [removedRoomIds, setRemovedRoomIds] = useState(() => {
    try {
      const raw = JSON.parse(localStorage.getItem("agentim.removedRoomIds") || "[]");
      return new Set(Array.isArray(raw) ? raw.map(String) : []);
    } catch {
      return new Set();
    }
  });
  const isMobile = useMediaQuery("(max-width: 860px)");
  const drawerReturnFocusRef = useRef(null);
  const [alertCount, setAlertCount] = useState(0);
  const [workbenchRefresh, setWorkbenchRefresh] = useState(0);
  const [workbenchFocusId, setWorkbenchFocusId] = useState(null);
  const [workbenchFocusNonce, setWorkbenchFocusNonce] = useState(0);
  const [notifications, setNotifications] = useState(
    () =>
      localStorage.getItem("agentim.notifications") === "1" &&
      typeof Notification !== "undefined" &&
      Notification.permission === "granted",
  );
  const [appearance, setAppearance] = useState(() => loadAppearance());
  const [prefersDark, setPrefersDark] = useState(() => systemPrefersDark());
  const [commandOpen, setCommandOpen] = useState(false);
  const appearanceRef = useRef(appearance);
  useEffect(() => {
    appearanceRef.current = appearance;
  }, [appearance]);
  const updateAppearance = useCallback((next) => {
    const normalized = normalizeAppearance({ ...appearanceRef.current, ...next });
    saveAppearance(normalized);
    setAppearance(normalized);
  }, []);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return undefined;
    }
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (event) => setPrefersDark(Boolean(event.matches));
    setPrefersDark(Boolean(media.matches));
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", onChange);
      return () => media.removeEventListener("change", onChange);
    }
    if (typeof media.addListener === "function") {
      media.addListener(onChange);
      return () => media.removeListener(onChange);
    }
    return undefined;
  }, []);
  useEffect(() => {
    // Mount and system-preference changes only apply the theme; persistence is
    // reserved for manual selection in updateAppearance (with explicit marker).
    applyAppearance(appearance, undefined, { prefersDark });
  }, [appearance, prefersDark]);

  useEffect(() => {
    if (appearance.style !== "s3") setS3SessionsOpen(false);
  }, [appearance.style]);

  useEffect(() => {
    if (!isMobile && mobileDrawerOpen) {
      setMobileDrawerOpen(false);
      drawerReturnFocusRef.current = null;
    }
  }, [isMobile, mobileDrawerOpen]);

  const closeMobileDrawer = useCallback(() => {
    setMobileDrawerOpen(false);
  }, []);

  const openMobileDrawer = useCallback((event) => {
    drawerReturnFocusRef.current =
      event?.currentTarget instanceof HTMLElement ? event.currentTarget : document.activeElement;
    setMobileDrawerOpen(true);
  }, []);

  // Mobile drawer: lock body scroll, focus first control, trap Tab, Esc/overlay
  // close and restore focus to the trigger. Only active while the drawer is open.
  useEffect(() => {
    if (!mobileDrawerOpen) return undefined;
    const drawer = document.querySelector(".app .sidebar");
    if (!drawer) return undefined;
    const previousFocus =
      drawerReturnFocusRef.current instanceof HTMLElement
        ? drawerReturnFocusRef.current
        : document.activeElement;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const focusables = () =>
      [
        ...drawer.querySelectorAll(
          'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ].filter(
        (node) =>
          !node.matches(":disabled") && (node.offsetParent !== null || node === document.activeElement),
      );
    focusables()[0]?.focus();
    const onKeyDown = (event) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === "Escape") {
        event.stopPropagation();
        setMobileDrawerOpen(false);
        return;
      }
      if (event.key !== "Tab") return;
      const list = focusables();
      if (!list.length) return;
      const index = list.indexOf(document.activeElement);
      if (index === -1) {
        event.preventDefault();
        (event.shiftKey ? list[list.length - 1] : list[0]).focus();
      } else if (event.shiftKey && index === 0) {
        event.preventDefault();
        list[list.length - 1].focus();
      } else if (!event.shiftKey && index === list.length - 1) {
        event.preventDefault();
        list[0].focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      if (previousFocus instanceof HTMLElement) {
        const restore = () => previousFocus.focus();
        if (typeof window.requestAnimationFrame === "function") {
          window.requestAnimationFrame(restore);
        } else {
          restore();
        }
      }
    };
  }, [mobileDrawerOpen]);
  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        String(event.key).toLowerCase() === "k"
      ) {
        // Never stack the palette over a modal/lightbox (or the palette itself).
        if (isBlockingDialogOpen()) return;
        event.preventDefault();
        setCommandOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      if (!(event.ctrlKey || event.metaKey) || !event.shiftKey || event.altKey) return;
      const key = String(event.key ?? "");
      const searchShortcut = key.toLowerCase() === "f";
      const panelShortcut = event.code === "Backslash" || key === "\\" || key === "|";
      if (!searchShortcut && !panelShortcut) return;
      if (view !== "chat" || !activeRoomId) return;
      if (isBlockingDialogOpen()) return;
      if (searchShortcut) {
        event.preventDefault();
        openPanelContent("search", { focus: true });
        return;
      }
      if (!rightPanel.tabs.length) return;
      event.preventDefault();
      if (rightPanel.open) collapsePanelAction();
      else expandPanelAction();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, activeRoomId, rightPanel]);

  const markKeyRef = useRef("");
  const roomsRef = useRef([]);
  const dmOpeningRef = useRef(new Map());
  const toastRef = useRef({ msg: "", at: 0 });
  const notifiedRef = useRef(null);
  const alertSeenRef = useRef(null);

  const notify = useCallback((msg) => {
    const now = Date.now();
    if (toastRef.current.msg === msg && now - toastRef.current.at < 8000) return;
    toastRef.current = { msg, at: now };
    setToast(msg);
  }, []);

  useEffect(() => {
    let alive = true;
    api
      .authMe()
      .then((res) => {
        if (alive) {
          setAuth({
            loading: false,
            enabled: Boolean(res?.enabled),
            user: res?.user ?? null,
            setupRequired: Boolean(res?.setupRequired),
          });
        }
      })
      .catch(() => {
        // An older server without /api/auth/me means auth is off.
        if (alive) setAuth({ loading: false, enabled: false, user: null, setupRequired: false });
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setAuth((prev) => (prev.enabled ? { ...prev, user: null } : prev));
      setData(null);
      roomsRef.current = [];
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  const authenticated = !auth.loading && (!auth.enabled || Boolean(auth.user));

  const loadBootstrap = useCallback(async () => {
    try {
      const next = await api.bootstrap();
      setData(next);
      roomsRef.current = next?.rooms ?? [];
      setConnected(true);
      setConnectionError("");
      return next;
    } catch (err) {
      setConnected(false);
      if (err.status === 401) {
        setConnectionError("");
        return null;
      }
      const network =
        !err.status ||
        err.name === "TypeError" ||
        /NetworkError|Failed to fetch|fetch failed|load failed/i.test(String(err.message ?? ""));
      setConnectionError(
        network
          ? "无法连接 Agent IM 服务（8790）。请确认服务已启动；页面会每 2.5 秒自动重试。"
          : err.message || "加载失败，正在自动重试。",
      );
      return null;
    }
  }, []);

  const isAdminUser = !auth?.enabled || auth?.user?.role === "admin";
  useEffect(() => {
    if (!authenticated || !isAdminUser) {
      setOrgInvites([]);
      return undefined;
    }
    let alive = true;
    const loadInvites = () =>
      fetch("/api/dec/invitations")
        .then((res) => (res.ok ? res.json() : null))
        .then((body) => {
          if (alive && body) setOrgInvites(Array.isArray(body.invitations) ? body.invitations : []);
        })
        .catch(() => {});
    loadInvites();
    const timer = setInterval(loadInvites, 3000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [authenticated, isAdminUser]);

  async function acceptOrgInvite(invitation) {
    try {
      const res = await fetch(`/api/dec/invitations/${encodeURIComponent(invitation.id)}/accept`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new Error(body?.error || "加入组织失败");
      setOrgInvites((prev) => prev.filter((item) => item.id !== invitation.id));
      await loadBootstrap();
      notify(`已加入组织「${invitation.orgName || invitation.orgId}」`);
    } catch (err) {
      notify(err.message);
    }
  }

  async function declineOrgInvite(invitation) {
    try {
      await fetch(`/api/dec/invitations/${encodeURIComponent(invitation.id)}/decline`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
    } catch {
      // ignore
    }
    setOrgInvites((prev) => prev.filter((item) => item.id !== invitation.id));
    notify("已忽略组织邀请");
  }

  useEffect(() => {
    if (!authenticated) return;
    loadBootstrap();
    const timer = setInterval(loadBootstrap, 2500);
    return () => clearInterval(timer);
  }, [authenticated, loadBootstrap]);

  useEffect(() => {
    if (!authenticated) return;
    api
      .roleTemplates()
      .then((res) => setTemplates(res.templates ?? []))
      .catch(() => {});
    api
      .teamTemplates()
      .then((res) => setTeams(res.teams ?? []))
      .catch(() => {});
  }, [authenticated]);

  useEffect(() => {
    if (!authenticated) return;
    const source = new EventSource("/api/events");
    // EventSource auto-reconnects, but events missed during the gap are not
    // replayed; drop live bubbles instead of leaving stale streams on screen.
    source.onerror = () => setLive({});
    source.onmessage = (e) => {
      let event;
      try {
        event = JSON.parse(e.data);
      } catch {
        return;
      }
      if (!event?.agentId || !event?.roomId) return;
      const key = `${event.roomId}:${event.agentId}`;
      setLive((prev) => {
        const current = prev[key] ?? {
          agentId: event.agentId,
          roomId: event.roomId,
          text: "",
          tools: [],
          active: false,
          startedAt: null,
        };
        const next = { ...current };
        if (event.type === "turn_start") {
          next.text = "";
          next.tools = [];
          next.active = true;
          next.doneAt = null;
          next.startedAt = Date.now();
        } else if (event.type === "text_delta") {
          next.text = (next.text ?? "") + event.text;
          next.active = true;
          if (!next.startedAt) next.startedAt = Date.now();
        } else if (event.type === "tool_use") {
          next.tools = [
            ...(next.tools ?? []),
            { id: event.id ?? null, name: event.name, input: event.input },
          ];
          next.active = true;
          if (!next.startedAt) next.startedAt = Date.now();
        } else if (event.type === "tool_result") {
          next.tools = (next.tools ?? []).map((tool) =>
            tool.id && tool.id === event.toolUseId
              ? { ...tool, output: event.output ?? "", isError: Boolean(event.isError) }
              : tool,
          );
          next.active = true;
        } else if (event.type === "turn_end") {
          next.text = event.text || next.text;
          next.active = false;
          next.doneAt = Date.now();
        } else if (event.type === "skip" || event.type === "turn_failed") {
          const copy = { ...prev };
          delete copy[key];
          return copy;
        }
        return { ...prev, [key]: next };
      });
    };
    return () => source.close();
  }, [authenticated]);

  useEffect(() => {
    const timer = setInterval(() => {
      setLive((prev) => {
        const now = Date.now();
        let changed = false;
        const next = { ...prev };
        for (const [key, item] of Object.entries(prev)) {
          // Keep the streaming preview until the finalized Matrix message is
          // polled in. The liveAgents filter removes it as soon as that message
          // exists; this timer is only a fallback for a turn that sent nothing.
          if (item.doneAt && now - item.doneAt > 10_000) {
            delete next[key];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, 700);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(""), 6000);
    return () => clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (!authenticated) return;
    let alive = true;
    const load = async () => {
      try {
        const res = await api.alerts();
        if (alive) {
          const next =
            (res.approvals?.length ?? 0) +
            (res.pendingApprovals?.length ?? 0) +
            (res.pausedApprovals?.length ?? 0) +
            (res.tasks?.length ?? 0) +
            (res.turns?.length ?? 0) +
            (res.context?.length ?? 0) +
            (res.contextWarn?.length ?? 0) +
            (res.budget?.length ?? 0) +
            (res.issues?.length ?? 0);
          if (
            alertSeenRef.current !== null &&
            next > alertSeenRef.current &&
            notifications &&
            document.hidden
          ) {
            try {
              new Notification("Agent IM 待办", {
                body: `新增 ${next - alertSeenRef.current} 条审批/任务/预算提醒`,
                tag: "agentim-alerts",
              });
            } catch {
              // notifications are best-effort
            }
          }
          alertSeenRef.current = next;
          setAlertCount(next);
        }
      } catch {
        // alerts are advisory
      }
    };
    load();
    const timer = setInterval(load, 5000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [authenticated, notifications]);

  useEffect(() => {
    if (!notifications || !data || !document.hidden) return;
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    const candidates = data.rooms.filter(
      (room) =>
        !room.muted && room.unread > 0 && room.lastMessage && room.lastMessage.sender !== data.human.id,
    );
    if (!candidates.length) return;
    const latest = [...candidates].sort(
      (a, b) => (b.lastMessage.createdAt ?? 0) - (a.lastMessage.createdAt ?? 0),
    )[0];
    if (notifiedRef.current === latest.lastMessage.id) return;
    notifiedRef.current = latest.lastMessage.id;
    try {
      new Notification(`${latest.mentionUnread > 0 ? "@ " : ""}${latest.name}`, {
        body: `${latest.lastMessage.displayName || latest.lastMessage.senderName}: ${String(
          latest.lastMessage.text ?? "",
        ).slice(0, 140)}`,
        tag: latest.id,
      });
    } catch {
      // notification permission may have been revoked
    }
  }, [data, notifications]);

  async function toggleNotifications() {
    if (notifications) {
      setNotifications(false);
      localStorage.setItem("agentim.notifications", "0");
      notify("桌面通知已关闭");
      return;
    }
    if (typeof Notification === "undefined") {
      notify("当前浏览器不支持桌面通知");
      return;
    }
    const permission = await Notification.requestPermission();
    const enabled = permission === "granted";
    setNotifications(enabled);
    localStorage.setItem("agentim.notifications", enabled ? "1" : "0");
    notify(enabled ? "桌面通知已开启" : "未获得通知权限");
  }

  useEffect(() => {
    if (data?.totalMentions) document.title = `(@${data.totalMentions}) Agent IM`;
    else if (data?.totalUnread) document.title = `(${data.totalUnread}) Agent IM`;
    else document.title = "Agent IM";
  }, [data?.totalUnread, data?.totalMentions]);

  useEffect(() => {
    if (!activeRoomId || !authenticated) return;
    let alive = true;
    let first = true;
    setMessages([]);
    setThreadCounts({});
    setThreadUnread({});
    setReactions({});
    setHistoryNext(null);
    const load = async () => {
      try {
        const res = await api.messages(activeRoomId);
        if (alive) {
          setMessages((prev) => mergeMessages(prev, res.messages));
          setReactions((prev) => ({ ...prev, ...(res.reactions ?? {}) }));
          setThreadCounts((prev) => ({ ...prev, ...(res.threadCounts ?? {}) }));
          setThreadUnread((prev) => ({ ...prev, ...(res.threadUnread ?? {}) }));
          if (first) {
            setHistoryNext(res.next ?? null);
            first = false;
          }
        }
      } catch (err) {
        // 401 already signs the user out (unauthorizedHandler); don't flash a
        // toast or keep the previous room polling after the session expired.
        if (alive && err.status !== 401) notify(err.message);
      }
    };
    load();
    const timer = setInterval(load, 1500);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [activeRoomId, authenticated, notify]);

  async function loadOlder() {
    if (!activeRoomId || !historyNext || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const res = await api.messages(activeRoomId, { from: historyNext, limit: 100 });
      setMessages((prev) => mergeMessages(prev, res.messages));
      setReactions((prev) => ({ ...prev, ...(res.reactions ?? {}) }));
      setThreadCounts((prev) => ({ ...prev, ...(res.threadCounts ?? {}) }));
      setThreadUnread((prev) => ({ ...prev, ...(res.threadUnread ?? {}) }));
      setHistoryNext(res.next ?? null);
    } catch (err) {
      notify(err.message);
    } finally {
      setLoadingOlder(false);
    }
  }

  useEffect(() => {
    const target = jumpState;
    if (!target || target.status !== "locating" || target.roomId !== activeRoomId) return undefined;
    let cancelled = false;
    const seq = target.seq;
    const isCurrent = () => !cancelled && seq === jumpSeqRef.current;
    (async () => {
      let latest;
      try {
        latest = await api.messages(target.roomId, { limit: 100 });
      } catch (err) {
        if (isCurrent()) setJumpState({ ...target, status: "error", error: err?.message || String(err) });
        return;
      }
      if (!isCurrent()) return;
      setReactions((prev) => ({ ...prev, ...(latest.reactions ?? {}) }));
      setThreadCounts((prev) => ({ ...prev, ...(latest.threadCounts ?? {}) }));
      setThreadUnread((prev) => ({ ...prev, ...(latest.threadUnread ?? {}) }));
      const rootId = target.threadId || target.messageId;
      let result;
      try {
        result = await loadUntilMessage(target.roomId, rootId, {
          fetchPage: (roomId, from) => api.messages(roomId, { from, limit: 100 }),
          initialMessages: latest.messages ?? [],
          historyNext: latest.next ?? null,
          maxPages: 9,
          isCurrent,
        });
      } catch (err) {
        if (isCurrent()) setJumpState({ ...target, status: "error", error: err?.message || String(err) });
        return;
      }
      if (result.stale || !isCurrent()) return;
      setMessages((prev) => mergeMessages(prev, result.messages));
      setHistoryNext(result.next ?? null);
      const rootMessage = result.messages.find((message) => message.id === rootId) ?? null;
      if (!rootMessage) {
        setJumpState({ ...target, status: "missing" });
        return;
      }
      if (rootMessage.redacted) {
        setJumpState({ ...target, status: "redacted" });
        return;
      }
      if (target.threadId) {
        setRightPanel((prev) =>
          openPanelTabState(prev, "thread", {
            rootMessageId: rootId,
            rootSnapshot: rootMessage,
            focusMessageId: target.messageId,
          }),
        );
      } else {
        setFocusMessageId(target.messageId);
        setFocusNonce((value) => value + 1);
      }
      setJumpState({ ...target, status: "found" });
    })();
    return () => {
      cancelled = true;
    };
  }, [jumpState, activeRoomId]);

  useEffect(() => {
    if (!activeRoomId || !messages.length || view !== "chat" || mobilePane !== "chat") return;
    const last = messages[messages.length - 1];
    const key = `${activeRoomId}:${last.id}`;
    if (markKeyRef.current === key) return;
    markKeyRef.current = key;
    api.read(activeRoomId, last.createdAt, last.id).catch(() => {});
  }, [messages, activeRoomId, view, mobilePane]);

  const agentsById = useMemo(() => new Map((data?.agents ?? []).map((a) => [a.id, a])), [data]);
  const activeRoom = data?.rooms.find((r) => r.id === activeRoomId) ?? null;
  const agentOverview = useMemo(
    () =>
      deriveAgentOverview({
        room: activeRoom,
        agentsById,
        activity: activeRoom?.activity ?? null,
        live,
        messages,
      }),
    [activeRoom, agentsById, live, messages],
  );
  const workingCount = useMemo(() => countWorkingAgents(agentOverview), [agentOverview]);
  const mentionCount = useMemo(
    () => (data?.rooms ?? []).reduce((sum, room) => sum + (room.mentionUnread ?? 0), 0),
    [data?.rooms],
  );

  useEffect(() => {
    const applyHash = () => {
      const rawPath = location.hash.replace(/^#/, "");
      const path = decodeURIComponent(rawPath);
      const match = path.match(/^\/room\/([^/]+)(?:\/message\/(.+))?$/);
      if (match) {
        setRightPanel(emptyPanelState());
        setActiveRoomId(match[1]);
        setFocusMessageId(match[2] ?? null);
        setView("chat");
        setMobilePane("chat");
      } else if (path === "/org") {
        setView("org");
        setMobilePane("chat");
      } else if (/^\/agents\/.+\/settings$/.test(path)) {
        setSettingsAgentId(decodeURIComponent(path.split("/")[2] ?? ""));
        setView("agent-settings");
        setMobilePane("chat");
      } else if (path === "/agents") {
        setView("agents");
        setMobilePane("chat");
      } else if (path === "/contacts") {
        setView("contacts");
        setMobilePane("chat");
      } else if (path === "/settings") {
        setView("settings");
        setMobilePane("chat");
      } else if (path === "/admin/rooms") {
        setView("admin-rooms");
        setMobilePane("chat");
      } else if (path === "/activity") {
        setView("activity");
        setMobilePane("chat");
      } else if (path === "/chat") {
        setView("chat");
        setMobilePane("chat");
      } else if (path.startsWith("/workbench/task/")) {
        setWorkbenchFocusId(decodeURIComponent(path.slice("/workbench/task/".length)));
        setWorkbenchFocusNonce((value) => value + 1);
        setWorkbenchTab("tasks");
        setView("workbench");
        setMobilePane("chat");
      } else if (path === "/cockpit") {
        setView("cockpit");
        setMobilePane("chat");
      } else if (path === "/workbench") {
        setWorkbenchFocusId(null);
        setWorkbenchTab("tasks");
        setView("workbench");
        setMobilePane("chat");
      } else if (path === "/tasks") {
        setView("tasks");
        setMobilePane("chat");
      } else if (path === "/alerts") {
        setInboxFilter("all");
        setView("alerts");
        setMobilePane("chat");
      } else if (path === "/mentions") {
        setView("mentions");
        setMobilePane("chat");
      } else if (rawPath === "/search" || rawPath.startsWith("/search?")) {
        const parsed = parseSearchHash(`#${rawPath}`);
        setSearchQuery(parsed?.q ?? "");
        setSearchFilters(parsed?.filters ?? emptyFilters());
        setView("search");
        setMobilePane("chat");
      }
    };
    applyHash();
    window.addEventListener("hashchange", applyHash);
    return () => window.removeEventListener("hashchange", applyHash);
  }, []);

  function setHash(hash) {
    if (location.hash !== hash) history.replaceState(null, "", hash);
  }

  function openModal(kind, context = null) {
    setModalError("");
    setModal(kind);
    setModalContext(context);
  }

  function openRoom(roomId) {
    // roomsRef is updated synchronously by loadBootstrap, unlike React state.
    // Creation flows await loadBootstrap() and immediately open the new room;
    // reading `data` here would still be stale and misreport it as deleted.
    const targetRoom =
      roomsRef.current.find((room) => room.id === roomId) ?? data?.rooms?.find((room) => room.id === roomId);
    if (roomsRef.current.length && !targetRoom) {
      notify("房间已删除或无权访问");
      return;
    }
    if (targetRoom?.hidden) {
      api
        .updateRoomUi(roomId, { hidden: false })
        .then(loadBootstrap)
        .catch(() => {});
    }
    setActiveRoomId(roomId);
    setView("chat");
    setMobilePane("chat");
    setMessages([]);
    setRightPanel(emptyPanelState());
    setThreadCounts({});
    setReactions({});
    setHistoryNext(null);
    setModal(null);
    setFocusMessageId(null);
    setJumpState(null);
    setReplyRequest(null);
    setHash(`#/room/${encodeURIComponent(roomId)}`);
  }

  function openProfile(member) {
    const id = typeof member === "string" ? member : member?.id;
    if (!id) return;
    const memberInfo = typeof member === "string" ? activeRoom?.members.find((m) => m.id === id) : member;
    const agent = agentsById.get(id);
    const self = !auth?.enabled || auth?.user?.id === id;
    setProfile(
      agent
        ? { ...agent, kind: "agent" }
        : {
            ...(data?.human ?? {}),
            ...(self ? (auth?.user ?? {}) : {}),
            ...memberInfo,
            id,
            kind: memberInfo?.kind ?? "human",
          },
    );
  }

  async function saveDisplayName(displayName) {
    const res = await api.updateMe({ displayName });
    setAuth((prev) => ({ ...prev, user: res.user ?? prev.user }));
    await loadBootstrap();
    notify("显示名已更新");
    return res.user ?? null;
  }

  async function uploadOwnAvatar(file) {
    const res = await api.uploadAvatar(file);
    const avatarUrl = res?.avatarUrl ?? res?.user?.avatarUrl ?? null;
    const nextUser = { ...(res?.user ?? {}), avatarUrl };
    setAuth((prev) => ({ ...prev, user: { ...(prev.user ?? {}), ...nextUser } }));
    setProfile((prev) => (prev && prev.kind !== "agent" ? { ...prev, ...nextUser, avatarUrl } : prev));
    await loadBootstrap();
    if (activeRoomId) await refreshActiveMessages();
    notify("头像已更新");
    return { ...res, avatarUrl };
  }

  async function removeOwnAvatar() {
    const res = await api.removeAvatar();
    const nextUser = { ...(res?.user ?? {}), avatarUrl: null };
    setAuth((prev) => ({ ...prev, user: { ...(prev.user ?? {}), ...nextUser, avatarUrl: null } }));
    setProfile((prev) => (prev && prev.kind !== "agent" ? { ...prev, ...nextUser, avatarUrl: null } : prev));
    await loadBootstrap();
    if (activeRoomId) await refreshActiveMessages();
    notify("头像已移除");
    return res;
  }

  function openSearch(q, filters = null) {
    const trimmed = String(q ?? "").trim();
    const nextFilters = normalizeFilters(filters ?? {});
    setSearchQuery(trimmed);
    setSearchFilters(nextFilters);
    setView("search");
    setMobilePane("chat");
    setHash(buildSearchHash({ q: trimmed, filters: nextFilters }));
  }

  function openSettings() {
    setView("settings");
    setMobilePane("chat");
    setHash("#/settings");
  }

  function openAdminRooms() {
    setView("admin-rooms");
    setMobilePane("chat");
    setHash("#/admin/rooms");
  }

  function openActivity() {
    setView("activity");
    setMobilePane("chat");
    setHash("#/activity");
  }

  function openCockpit() {
    setView("cockpit");
    setMobilePane("chat");
    setHash("#/cockpit");
  }

  function openWorkbench(tab = "tasks") {
    const next =
      ["overview", "tasks", "goals", "leases"].includes(tab) && typeof tab === "string" ? tab : "tasks";
    setWorkbenchTab(next);
    setView("workbench");
    setMobilePane("chat");
    setHash("#/workbench");
  }

  function openTaskFromChat(taskId) {
    if (!taskId) return;
    setWorkbenchTab("tasks");
    setWorkbenchFocusId(taskId);
    setWorkbenchFocusNonce((value) => value + 1);
    setView("workbench");
    setMobilePane("chat");
    setHash(`#/workbench/task/${encodeURIComponent(taskId)}`);
  }

  function openTasks() {
    openWorkbench("tasks");
  }

  function openAlerts(filter = "all") {
    setInboxFilter(typeof filter === "string" ? filter : "all");
    setView("alerts");
    setMobilePane("chat");
    setHash("#/alerts");
  }

  function openMentions() {
    openAlerts("mention");
  }

  function openOrg() {
    setView("org");
    setMobilePane("chat");
    setHash("#/org");
  }

  function backToWorkbench() {
    setView("workbench");
    setMobilePane("list");
    setHash("#/workbench");
  }

  function backToSessionList() {
    setMobilePane("list");
    setHash("#/");
  }

  function openAgentSettings(agentId) {
    setSettingsAgentId(agentId);
    setView("agent-settings");
    setMobilePane("chat");
    setHash(`#/agents/${encodeURIComponent(agentId)}/settings`);
  }

  function backToAgents() {
    setView("agents");
    setMobilePane("chat");
    setHash("#/agents");
  }

  async function updateRoomUi(roomId, patch) {
    try {
      await api.updateRoomUi(roomId, patch);
      await loadBootstrap();
    } catch (err) {
      notify(err.message);
    }
  }

  async function setRoomPaused(roomId, paused) {
    try {
      await api.pauseRoom(roomId, paused);
      notify(paused ? "群聊已暂停，agent 不会响应新消息" : "群聊已继续");
      await loadBootstrap();
    } catch (err) {
      notify(err.message);
    }
  }

  async function interruptAgent(roomId, agentId) {
    try {
      const result = await api.interruptRoom(roomId, "main", agentId);
      const stalled = result?.externalInterrupted?.length ?? 0;
      notify(
        result.ok || stalled
          ? `已停止该 agent 当前 turn${stalled ? "（已通知外部桥接取消）" : ""}`
          : "该 agent 当前没有运行中的 turn",
      );
      await loadBootstrap();
    } catch (err) {
      notify(err.message);
    }
  }

  async function interruptRoom(roomId, reason = "user_escape") {
    try {
      const result = await api.interruptRoom(roomId, "main", null, { reason });
      const localCount = result?.interruptedAgents?.length ?? 0;
      const externalCount = result?.externalInterrupted?.length ?? 0;
      const count = localCount + externalCount;
      notify(
        count
          ? `已急停 ${count} 个 Agent${externalCount ? "（已通知外部桥接取消，宿主可能需配合停止）" : ""}`
          : "当前会话没有运行中的 Agent",
      );
      await loadBootstrap();
    } catch (err) {
      notify(err.message || String(err));
    }
  }

  async function emergencyStopAll() {
    if (
      !window.confirm("急停全部 Agent？将立即中断所有运行中的 Agent 并暂停投递，需要手动恢复后才会继续响应。")
    )
      return;
    try {
      const result = await api.emergencyStop({ reason: "manual emergency stop" });
      const count = (result?.interrupted?.length ?? 0) + (result?.externalInterrupted?.length ?? 0);
      notify(count ? `已急停全部 Agent（${count} 个活动项）` : "已开启全局急停");
      await loadBootstrap();
    } catch (err) {
      notify(err.message || String(err));
    }
  }

  async function resumeEmergencyStop() {
    try {
      await api.resumeEmergencyStop();
      notify("已解除全局急停，Agent 可继续响应");
      await loadBootstrap();
    } catch (err) {
      notify(err.message || String(err));
    }
  }

  async function deleteRoomById(roomId) {
    try {
      await api.deleteRoom(roomId);
      if (activeRoomId === roomId) {
        setActiveRoomId(null);
        setMessages([]);
        markKeyRef.current = "";
        setHash("#/");
        setMobilePane("list");
      }
      await loadBootstrap();
    } catch (err) {
      notify(err.message);
    }
  }

  async function refreshActiveMessages() {
    if (!activeRoomId) return;
    try {
      const res = await api.messages(activeRoomId);
      setMessages(res.messages ?? []);
      setReactions((prev) => ({ ...prev, ...(res.reactions ?? {}) }));
      setThreadCounts((prev) => ({ ...prev, ...(res.threadCounts ?? {}) }));
      setThreadUnread((prev) => ({ ...prev, ...(res.threadUnread ?? {}) }));
    } catch (err) {
      notify(err.message);
    }
  }

  async function editMessageById(messageId, text) {
    if (!activeRoomId) return;
    try {
      await api.editMessage(activeRoomId, messageId, text);
      await refreshActiveMessages();
    } catch (err) {
      notify(err.message);
    }
  }

  async function deleteMessageById(messageId) {
    if (!activeRoomId) return;
    try {
      await api.deleteMessage(activeRoomId, messageId);
      await refreshActiveMessages();
    } catch (err) {
      notify(err.message);
    }
  }

  async function clearRoomHistory(room) {
    const label = room.kind === "dm" ? room.name : room.name;
    if (!window.confirm(`清空「${label}」的聊天记录？仅对你隐藏历史，不影响其他成员；此操作无法撤销。`))
      return;
    try {
      await api.clearRoomHistory(room.id);
      if (activeRoomId === room.id) {
        setMessages([]);
        setReactions({});
        setThreadCounts({});
        setThreadUnread({});
        setHistoryNext(null);
      }
      await loadBootstrap();
      notify("聊天记录已清空（仅自己）");
    } catch (err) {
      notify(err.message);
    }
  }

  async function leaveStaleRoom(roomId) {
    if (activeRoomId === roomId) {
      setActiveRoomId(null);
      setMessages([]);
      markKeyRef.current = "";
      setHash("#/");
      setMobilePane("list");
    }
    await loadBootstrap();
  }

  async function leaveRoomById(roomId) {
    const room = data?.rooms?.find((item) => item.id === roomId);
    const humanCount = (room?.members ?? []).filter((member) => member.kind === "human").length;
    if (humanCount === 1) {
      const ok = window.confirm(
        "你是这个房间最后一个人类。退出后房间会保留但自动暂停（只剩 agent），管理员可在管理台恢复或解散。继续退出？",
      );
      if (!ok) return;
    }
    try {
      const res = await api.leaveRoom(roomId);
      if (res?.lastHuman) notify("已退出；没有人类成员，房间已自动暂停");
      if (activeRoomId === roomId) {
        setActiveRoomId(null);
        setMessages([]);
        markKeyRef.current = "";
        setHash("#/");
        setMobilePane("list");
      }
      await loadBootstrap();
    } catch (err) {
      notify(err.message);
    }
  }

  async function hideRoomFromList(room) {
    const peer = room.members?.find((m) => m.kind === "agent");
    const label = room.kind === "dm" ? peer?.displayName || room.name : room.name;
    if (!window.confirm(`隐藏「${label}」？不会退出或删除聊天记录；新消息会重新显示。`)) return;
    try {
      await api.updateRoomUi(room.id, { hidden: true });
      if (activeRoomId === room.id) {
        setActiveRoomId(null);
        setMessages([]);
        markKeyRef.current = "";
        setHash("#/");
        setMobilePane("list");
      }
      await loadBootstrap();
    } catch (err) {
      notify(err.message);
    }
  }

  async function leaveRoomFromList(room) {
    const peer = room.members?.find((m) => m.kind === "agent");
    const label = room.kind === "dm" ? peer?.displayName || room.name : room.name;
    if (window.confirm(`退出「${label}」？会离开成员列表，房间仍对其他成员保留。`))
      await leaveRoomById(room.id);
  }

  async function deleteRoomFromList(room) {
    const peer = room.members?.find((m) => m.kind === "agent");
    const label = room.kind === "dm" ? peer?.displayName || room.name : room.name;
    if (window.confirm(`删除房间「${label}」？所有成员都会失去这个房间，消息与成员关系无法恢复。`))
      await deleteRoomById(room.id);
  }

  async function removeSessionRecord(room) {
    const peer = room.members?.find((m) => m.kind === "agent");
    const label = room.kind === "dm" ? peer?.displayName || room.name : room.name;
    const message =
      room.kind === "dm"
        ? `删除与「${label}」的会话记录？会话会从你的列表彻底移除，且无法恢复。`
        : `删除「${label}」的会话记录？会从你的列表彻底移除，其他成员不受影响；此操作无法恢复。`;
    if (!window.confirm(message)) return;
    try {
      if (room.kind === "dm") {
        await api.leaveRoom(room.id);
      } else if (room.isMember) {
        await api.updateRoomUi(room.id, { hidden: true });
      }
      setRemovedRoomIds((previous) => {
        const next = new Set(previous);
        next.add(room.id);
        try {
          localStorage.setItem("agentim.removedRoomIds", JSON.stringify([...next]));
        } catch {
          // localStorage may be unavailable; the session still hides for this view.
        }
        return next;
      });
      if (activeRoomId === room.id) {
        setActiveRoomId(null);
        setMessages([]);
        markKeyRef.current = "";
        setHash("#/");
        setMobilePane("list");
      }
      await loadBootstrap();
      notify("会话记录已删除");
    } catch (err) {
      notify(err.message);
    }
  }

  async function approveRoom(message) {
    const spec = message?.room;
    if (!spec) return;
    const requester = message.sender;
    const agentIds = [...new Set([requester, ...(spec.agentIds ?? [])])];
    const name = spec.name || (spec.kind === "dm" ? "私聊" : "群聊");
    try {
      const res = await api.createGroup(name, agentIds);
      await loadBootstrap();
      openRoom(res.room.id);
    } catch (err) {
      notify(err.message);
    }
  }

  async function dismissDecision(messageId, roomId = activeRoomId) {
    if (!roomId) return;
    try {
      const res = await api.dismissDecision(roomId, messageId);
      setData((prev) =>
        prev
          ? {
              ...prev,
              rooms: (prev.rooms ?? []).map((room) =>
                room.id === roomId
                  ? { ...room, dismissedDecisions: res.dismissedDecisions ?? room.dismissedDecisions ?? [] }
                  : room,
              ),
            }
          : prev,
      );
    } catch (err) {
      notify(err.message);
    }
  }

  async function dismissDecisions(messageIds, roomId = activeRoomId) {
    if (!roomId || !Array.isArray(messageIds) || !messageIds.length) return false;
    try {
      const res = await api.dismissDecisions(roomId, messageIds);
      setData((prev) =>
        prev
          ? {
              ...prev,
              rooms: (prev.rooms ?? []).map((room) =>
                room.id === roomId
                  ? { ...room, dismissedDecisions: res.dismissedDecisions ?? room.dismissedDecisions ?? [] }
                  : room,
              ),
            }
          : prev,
      );
      return true;
    } catch (err) {
      notify(err.message);
      return false;
    }
  }

  async function restoreDecisions(roomId = activeRoomId) {
    if (!roomId) return false;
    try {
      const res = await api.restoreDecisions(roomId);
      setData((prev) =>
        prev
          ? {
              ...prev,
              rooms: (prev.rooms ?? []).map((room) =>
                room.id === roomId
                  ? { ...room, dismissedDecisions: res.dismissedDecisions ?? room.dismissedDecisions ?? [] }
                  : room,
              ),
            }
          : prev,
      );
      return true;
    } catch (err) {
      notify(err.message);
      return false;
    }
  }

  async function approveTool(agentId, tool, roomId = activeRoomId, messageId = null) {
    if (!roomId) return;
    try {
      await api.approveTool(agentId, tool, roomId, messageId);
      await loadBootstrap();
    } catch (err) {
      notify(err.message);
    }
  }

  async function restoreDecisionInvalidation(messageId, roomId = activeRoomId) {
    if (!roomId) return;
    try {
      const res = await api.restoreDecisionInvalidation(roomId, messageId);
      setMessages((prev) =>
        prev.map((message) => {
          if (message.id !== messageId) return message;
          if (res.decision) return { ...message, decision: res.decision };
          const rest = { ...message };
          delete rest.decision;
          return rest;
        }),
      );
    } catch (err) {
      notify(err.message);
    }
  }

  async function createWorktree(agentId, repoPath) {
    try {
      await api.createWorktree(agentId, repoPath);
      await loadBootstrap();
      notify("worktree 已创建");
    } catch (err) {
      notify(err.message);
    }
  }

  async function mergeWorktree(agentId) {
    if (
      !window.confirm(
        "把这个 agent 的 worktree 分支合并到仓库当前分支？主工作区必须干净；冲突需要你手动处理。",
      )
    ) {
      return;
    }
    try {
      await api.mergeWorktree(agentId);
      await loadBootstrap();
      notify("worktree 已合并");
    } catch (err) {
      notify(err.message);
    }
  }

  async function removeWorktree(agentId) {
    try {
      await api.removeWorktree(agentId);
      await loadBootstrap();
      notify("worktree 已移除");
    } catch (err) {
      notify(err.message);
    }
  }

  async function denyTool(message, roomId = activeRoomId) {
    if (!roomId) return;
    const tool = message.tool ?? "这个工具";
    try {
      await api.send(roomId, `@${message.senderName} 拒绝 ${tool}，先用现有工具继续。`, null);
      notify("已拒绝工具请求");
      await loadBootstrap();
    } catch (err) {
      notify(err.message);
    }
  }

  async function denyRoom(message, roomId = activeRoomId) {
    if (!roomId) return;
    try {
      await api.send(roomId, `@${message.senderName} 拒绝创建房间，先不要建。`, null);
      notify("已拒绝房间请求");
      await loadBootstrap();
    } catch (err) {
      notify(err.message);
    }
  }

  async function updateTaskFromAlert(taskId, status) {
    try {
      await api.updateTask(taskId, { status });
      await loadBootstrap();
    } catch (err) {
      notify(err.message);
    }
  }

  async function unreactToMessage(reactionId) {
    if (!activeRoomId) return;
    try {
      await api.unreact(activeRoomId, reactionId);
      const res = await api.messages(activeRoomId);
      setReactions((prev) => ({ ...prev, ...(res.reactions ?? {}) }));
    } catch (err) {
      notify(err.message);
    }
  }

  async function reactToMessage(messageId, key = "👍") {
    if (!activeRoomId) return;
    try {
      await api.react(activeRoomId, messageId, key);
      const res = await api.messages(activeRoomId);
      setReactions((prev) => ({ ...prev, ...(res.reactions ?? {}) }));
    } catch (err) {
      notify(err.message);
    }
  }

  function rememberPanelTrigger() {
    const active = typeof document !== "undefined" ? document.activeElement : null;
    if (
      active instanceof HTMLElement &&
      active !== document.body &&
      active !== document.documentElement &&
      active.id !== "main" &&
      active.matches?.("button, a[href], input, select, textarea, [tabindex]")
    ) {
      panelReturnFocusRef.current = active;
    } else {
      panelReturnFocusRef.current = null;
    }
  }

  function restorePanelFocus() {
    requestAnimationFrame(() => {
      const trigger = panelReturnFocusRef.current;
      if (
        trigger instanceof HTMLElement &&
        trigger.isConnected &&
        trigger !== document.body &&
        trigger.getClientRects().length > 0
      ) {
        trigger.focus();
        return;
      }
      const toggle = document.querySelector("[data-panel-toggle]");
      if (toggle && toggle.getClientRects().length > 0) {
        toggle.focus();
        return;
      }
      const search = document.querySelector("[data-panel-search]");
      if (search && search.getClientRects().length > 0) {
        search.focus();
        return;
      }
      document.getElementById("main")?.focus();
    });
  }

  function openPanelContent(type, payload = {}) {
    rememberPanelTrigger();
    setRightPanel((prev) => openPanelTabState(prev, type, payload));
    if (type === "search") setSearchFocusNonce((value) => value + 1);
  }

  function selectPanel(type) {
    setRightPanel((prev) => selectPanelTabState(prev, type));
  }

  function closePanel(type) {
    const wasActive = rightPanel.activeTabId === type;
    const currentIndex = rightPanel.tabs.findIndex((tab) => tab.type === type);
    const remaining = rightPanel.tabs.filter((tab) => tab.type !== type);
    setRightPanel((prev) => closePanelTabState(prev, type));
    if (!wasActive) return;
    if (!remaining.length) {
      restorePanelFocus();
      return;
    }
    const nextIndex =
      currentIndex >= 0 && currentIndex < remaining.length ? currentIndex : Math.max(0, remaining.length - 1);
    const nextType = remaining[nextIndex]?.type;
    requestAnimationFrame(() => {
      const tabButton = nextType ? document.querySelector(`#rp-tab-${nextType}`) : null;
      if (tabButton && tabButton.getClientRects().length > 0) {
        tabButton.focus();
        return;
      }
      const title = document.getElementById("right-panel-title");
      if (title && title.getClientRects().length > 0) {
        title.focus();
        return;
      }
      restorePanelFocus();
    });
  }

  function collapsePanelAction() {
    setRightPanel((prev) => (prev.open ? collapsePanelState(prev) : prev));
    requestAnimationFrame(() => {
      const toggle = document.querySelector("[data-panel-toggle]");
      if (toggle && toggle.getClientRects().length > 0) {
        toggle.focus();
        return;
      }
      const search = document.querySelector("[data-panel-search]");
      if (search && search.getClientRects().length > 0) search.focus();
    });
  }

  function expandPanelAction() {
    setRightPanel((prev) => expandPanelState(prev));
  }

  function togglePanelAction() {
    if (!rightPanel.tabs.length) return;
    if (rightPanel.open) collapsePanelAction();
    else expandPanelAction();
  }

  function openActivityPanel() {
    if (rightPanel.open && rightPanel.activeTabId === "activity") {
      closePanel("activity");
      return;
    }
    openPanelContent("activity", {});
  }

  function openInRoomSearch() {
    openPanelContent("search", { focus: true });
  }

  function jumpFromPanelSearch(result) {
    if (!result?.room?.id || !result?.message?.id) return;
    if (panelLayout !== "docked") {
      setRightPanel((prev) => (prev.open ? { ...prev, open: false } : prev));
    }
    openSearchResult(result.room.id, result.message.id, result);
  }

  function openThread(message) {
    if (!message?.id) return;
    openPanelContent("thread", { rootMessageId: message.id, rootSnapshot: message });
  }

  function openThreadFromMessage(message) {
    if (!message?.id) return;
    if (message.threadId && message.threadId !== "main") {
      const root = messages.find((item) => item.id === message.threadId) ?? null;
      openPanelContent("thread", {
        rootMessageId: message.threadId,
        rootSnapshot: root,
        focusMessageId: message.id,
      });
      return;
    }
    openThread(message);
  }

  function openMessageDetail(message) {
    if (!message?.id) return;
    openPanelContent("message", { messageId: message.id, snapshot: message });
  }

  function openFilePreview(messageOrAttachment) {
    const attachment = messageOrAttachment?.url
      ? attachmentFromMessage(messageOrAttachment)
      : messageOrAttachment;
    if (!attachment?.url) return;
    openPanelContent("file", {
      messageId: messageOrAttachment?.id ?? null,
      attachment,
    });
  }

  function replyFromDetail(message) {
    if (!message) return;
    if (panelLayout !== "docked") {
      setRightPanel((prev) => (prev.open ? { ...prev, open: false } : prev));
    }
    setReplyRequest({ message, nonce: Date.now() });
  }

  function jumpFromDetail(messageId) {
    if (!activeRoomId || !messageId) return;
    const snapshot = messages.find((item) => item.id === messageId) ?? null;
    openSearchResult(activeRoomId, messageId, snapshot);
  }

  async function sendThreadMessage(rootId, text) {
    if (!activeRoomId || !rootId) return false;
    try {
      await api.send(activeRoomId, text, null, rootId);
      loadBootstrap();
      return true;
    } catch (err) {
      notify(err.message);
      return false;
    }
  }

  function openSearchResult(roomId, messageId, message = null) {
    if (!roomId || !messageId) return;
    const seq = jumpSeqRef.current + 1;
    jumpSeqRef.current = seq;
    const threadId = message?.threadId && message.threadId !== "main" ? message.threadId : null;
    if (activeRoomId !== roomId) {
      openRoom(roomId);
    } else {
      setView("chat");
      setMobilePane("chat");
      setModal(null);
      setHash(`#/room/${encodeURIComponent(roomId)}/message/${encodeURIComponent(messageId)}`);
    }
    setFocusMessageId(messageId);
    setJumpState({ status: "locating", seq, roomId, messageId, threadId });
  }

  function retryJump() {
    if (!jumpState) return;
    const seq = jumpSeqRef.current + 1;
    jumpSeqRef.current = seq;
    setJumpState({ ...jumpState, status: "locating", seq, error: "" });
  }

  async function copyMessageLink(message) {
    if (!activeRoomId) return;
    const url = `${location.origin}${location.pathname}#/room/${encodeURIComponent(
      activeRoomId,
    )}/message/${encodeURIComponent(message.id)}`;
    try {
      await navigator.clipboard.writeText(url);
      notify("消息链接已复制");
    } catch {
      notify(url);
    }
  }

  async function pauseAll(paused) {
    if (paused && !window.confirm("暂停所有 agent？当前轮会结束，下一轮不再跑；可随时恢复。")) return;
    try {
      await api.pauseAll(paused);
      await loadBootstrap();
      notify(paused ? "所有 agent 已暂停" : "所有 agent 已恢复");
    } catch (err) {
      notify(err.message);
    }
  }

  async function updatePolicy(policy) {
    try {
      await api.updateSettings(policy);
      await loadBootstrap();
      notify("自治策略已保存");
    } catch (err) {
      notify(err.message);
    }
  }

  async function hardKill(kill) {
    if (
      kill &&
      !window.confirm("硬 kill 会停止所有 agent 的 Matrix sync 并关闭 runtime；当前 turn 可能被中断。确认？")
    ) {
      return;
    }
    try {
      await api.kill(kill);
      await loadBootstrap();
      notify(kill ? "已硬 kill：sync/runtime 已停止" : "已恢复：sync/runtime 已重启");
    } catch (err) {
      notify(err.message);
    }
  }

  async function deleteAgentById(agentId) {
    const target = agentsById.get(agentId) ?? data?.agents?.find((agent) => agent.id === agentId);
    if (
      !window.confirm(
        `删除 Agent「${target?.displayName ?? target?.name ?? agentId}」？它会退出所有房间并从列表隐藏；Matrix 历史保留，账号不回收。`,
      )
    ) {
      return;
    }
    try {
      await api.deleteAgent(agentId);
      setActiveRoomId(null);
      setMessages([]);
      markKeyRef.current = "";
      await loadBootstrap();
      backToAgents();
      notify("agent 已删除");
    } catch (err) {
      notify(err.message);
    }
  }

  async function resetAgentSession(agentId) {
    if (
      !window.confirm(
        "重启这个 agent 的会话？会清空 native 上下文并从新会话开始；任务、文件和房间历史不受影响。",
      )
    ) {
      return false;
    }
    try {
      await api.resetSession(agentId);
      notify("agent 会话已重启");
      await loadBootstrap();
      return true;
    } catch (err) {
      notify(err.message);
      return false;
    }
  }

  async function saveAgent(agentId, payload) {
    try {
      await api.updateAgent(agentId, payload);
      await loadBootstrap();
      notify("设置已保存");
      return true;
    } catch (err) {
      notify(err.message);
      return false;
    }
  }

  async function toggleAgentPause(agent) {
    const paused = Boolean(agent.paused) || agent.status === "paused";
    const next = paused ? "active" : "paused";
    try {
      await api.updateAgent(agent.id, { status: next });
      await loadBootstrap();
      notify(
        next === "paused" ? `${agent.displayName} 已暂停；当前 turn 会跑完` : `${agent.displayName} 已启用`,
      );
      return true;
    } catch (err) {
      notify(err.message);
      return false;
    }
  }

  async function handleSend(text, replyTo = null) {
    if (!activeRoomId) return false;
    const roomId = activeRoomId;
    try {
      const res = await api.send(roomId, text, replyTo);
      setMessages((prev) => mergeMessages(prev, [res.message]));
      // Pull the engine activity (floor/queue) right away so the UI shows the
      // real "thinking" state instead of guessing from messages.
      loadBootstrap();
      return true;
    } catch (err) {
      notify(err.message);
      if (err.code === "left_room") await leaveStaleRoom(roomId);
      return false;
    }
  }

  async function handleUpload(file, text = "") {
    if (!activeRoomId || !file) return false;
    const roomId = activeRoomId;
    setUploading(true);
    let uploadId = null;
    try {
      const init = await api.uploadInit(roomId, {
        filename: file.name,
        contentType: file.type || "application/octet-stream",
        size: file.size,
        text,
      });
      uploadId = init.uploadId;
      const chunkBytes = Number(init.chunkBytes) || 4 * 1024 * 1024;
      let offset = 0;
      while (offset < file.size) {
        const chunk = await file.slice(offset, Math.min(file.size, offset + chunkBytes)).arrayBuffer();
        const res = await api.uploadChunk(roomId, uploadId, offset, chunk);
        offset = Number(res?.received ?? offset + chunk.byteLength);
      }
      const res = await api.uploadComplete(roomId, uploadId, { text });
      uploadId = null;
      setMessages((prev) => mergeMessages(prev, [res.message]));
      loadBootstrap();
      return true;
    } catch (err) {
      if (uploadId) await api.uploadCancel(roomId, uploadId);
      notify(err.message);
      if (err.code === "left_room") await leaveStaleRoom(roomId);
      return false;
    } finally {
      setUploading(false);
    }
  }

  async function runModal(action) {
    setBusy(true);
    setModalError("");
    try {
      await action();
    } catch (err) {
      setModalError(err.message);
      notify(err.message);
    } finally {
      setBusy(false);
    }
  }

  const handleCreateDm = (target) => {
    const key =
      typeof target === "string"
        ? `agent:${target}`
        : target?.kind === "human"
          ? `human:${target.id}`
          : target?.agentId
            ? `agent:${target.agentId}`
            : `human:${target?.humanId ?? target?.id ?? ""}`;
    const pending = dmOpeningRef.current.get(key);
    if (pending) return pending;
    const task = runModal(async () => {
      const res = await api.createDm(target);
      if (res?.room?.id) {
        roomsRef.current = roomsRef.current.some((room) => room.id === res.room.id)
          ? roomsRef.current
          : [res.room, ...roomsRef.current];
        setData((prev) => {
          if (!prev || (prev.rooms ?? []).some((room) => room.id === res.room.id)) return prev;
          return { ...prev, rooms: [res.room, ...(prev.rooms ?? [])] };
        });
        openRoom(res.room.id);
      } else if (res?.pending) {
        notify("已发送私聊申请，等待对方 agent 的 owner 许可");
      }
      await loadBootstrap();
    }).finally(() => {
      dmOpeningRef.current.delete(key);
    });
    dmOpeningRef.current.set(key, task);
    return task;
  };

  const handleCreateGroup = (name, agentIds, userIds = []) =>
    runModal(async () => {
      const trimmed = name.trim();
      const duplicate = roomsRef.current.some((room) => room.kind === "group" && room.name === trimmed);
      if (duplicate && !window.confirm(`已有同名群「${trimmed}」。仍要创建一个新群吗？`)) return;
      const res = await api.createGroup(trimmed, agentIds, userIds);
      await loadBootstrap();
      if (res.existing) notify(`已存在同名同成员群「${trimmed}」，已打开`);
      openRoom(res.room.id);
    });

  const handleCreateAgent = (payload) =>
    runModal(async () => {
      const agent = await api.createAgent(payload);
      const res = await api.createDm(agent.id);
      await loadBootstrap();
      openRoom(res.room.id);
    });

  const handleCreateTeam = (payload) =>
    runModal(async () => {
      const res = await api.createTeam(payload.teamId, {
        prefix: payload.prefix,
        groupName: payload.groupName,
      });
      await loadBootstrap();
      openRoom(res.group.room.id);
    });

  const handleIntake = (problem) =>
    runModal(async () => {
      const res = await api.intake(problem);
      await loadBootstrap();
      openRoom(res.room.id);
    });

  const handleCreateTask = (payload) =>
    runModal(async () => {
      await api.createTask(payload);
      setModal(null);
      setView("workbench");
      setMobilePane("chat");
      setHash("#/workbench");
      setWorkbenchRefresh((value) => value + 1);
    });

  const handleInvite = (agentIds, userIds = []) =>
    runModal(async () => {
      if (!activeRoomId) return;
      await api.invite(activeRoomId, agentIds, userIds);
      await loadBootstrap();
      setModal(null);
    });

  async function handleRemoveMember(agentId) {
    if (!activeRoomId) return;
    try {
      await api.removeMember(activeRoomId, agentId);
      await loadBootstrap();
      notify("成员已移除");
    } catch (err) {
      notify(err.message);
    }
  }

  const handleNewAgent = () => {
    setModalError("");
    setModal("agent");
  };

  function handleLogin(user) {
    setAuth({ loading: false, enabled: true, user });
  }

  async function handleLogout() {
    try {
      await api.logout();
    } catch {
      // Clear the local session even if the request failed.
    }
    setAuth((prev) => ({ ...prev, user: null }));
    setData(null);
    setActiveRoomId(null);
    setMessages([]);
    setRightPanel(emptyPanelState());
    setSearchQuery("");
    setSearchFilters(emptyFilters());
    clearSearchHistory();
    setView("chat");
    setMobilePane("list");
    setHash("#/");
  }

  if (auth.loading) {
    return (
      <div className="login-page">
        <div className="login-card login-loading" role="status" aria-busy="true">
          <span>正在加载…</span>
          <div className="skeleton skeleton-line" aria-hidden="true" />
          <div className="skeleton skeleton-line" aria-hidden="true" />
        </div>
      </div>
    );
  }

  if (auth.setupRequired) {
    return <SetupView onSuccess={handleLogin} />;
  }

  if (auth.enabled && !auth.user) {
    return <LoginView onSuccess={handleLogin} />;
  }

  const isAdmin = !auth?.enabled || auth.user?.role === "admin";
  const paletteCommands = [
    {
      id: "workbench",
      label: "工作台",
      hint: "工作台 / 任务 / 目标",
      icon: "tasks",
      run: openWorkbench,
    },
    { id: "tasks", label: "任务", hint: "任务列表与看板", icon: "tasks", run: openTasks },
    {
      id: "alerts",
      label: "收件箱·待办",
      hint: "请求、审批、告警与系统问题",
      icon: "alert",
      run: openAlerts,
    },
    { id: "mentions", label: "提到我", hint: "@ 我的消息", icon: "at", run: openMentions },
    {
      id: "agents",
      label: "Agents",
      hint: "Agent 列表、配置与新建",
      icon: "agent",
      keywords: ["agent"],
      run: () => {
        setView("agents");
        setMobilePane("chat");
        setHash("#/agents");
      },
    },
    {
      id: "contacts",
      label: "通讯录",
      hint: "成员与公开 Agent",
      icon: "users",
      keywords: ["contacts", "联系人"],
      run: () => {
        setView("contacts");
        setMobilePane("chat");
        setHash("#/contacts");
      },
    },
    { id: "org", label: "组织网络", hint: "联邦组织与组织账本", icon: "org", run: openOrg },
    ...(isAdmin
      ? [
          {
            id: "emergency-stop",
            label: "急停全部 Agent",
            hint: "立即中断所有运行中的 Agent 并暂停投递（Ctrl+Shift+X）",
            icon: "stop",
            keywords: ["emergency", "stop", "急停", "刹车"],
            run: emergencyStopAll,
          },
          ...(data?.emergencyStop?.active
            ? [
                {
                  id: "emergency-resume",
                  label: "恢复 Agent 运行",
                  hint: "解除全局急停",
                  icon: "play",
                  keywords: ["resume", "恢复", "急停"],
                  run: resumeEmergencyStop,
                },
              ]
            : []),
          { id: "admin-rooms", label: "管理台", hint: "房间与成员管理", icon: "users", run: openAdminRooms },
          {
            id: "activity",
            label: "活动与审计",
            hint: "Agent 活动与审计事件",
            icon: "activity",
            run: openActivity,
          },
        ]
      : []),
    { id: "settings", label: "设置", hint: "系统、成员、自动化与备份", icon: "settings", run: openSettings },
    {
      id: "new-chat",
      label: "新建会话",
      hint: "私聊、群聊或新建 Agent",
      icon: "plus",
      keywords: ["new", "chat"],
      run: () => openModal("chat"),
    },
  ];

  const activeChat = view === "chat" && Boolean(activeRoom);
  const panelLayout = panelLayoutMode(viewportWidth);
  const panelEffectiveWidth = effectivePanelWidth(panelWidth, viewportWidth);
  const panelOpen = rightPanel.open && rightPanel.tabs.length > 0;
  const activePanelTab = rightPanel.tabs.find((tab) => tab.type === rightPanel.activeTabId) ?? null;
  let threadRootAuthor = "";
  if (activePanelTab?.type === "thread") {
    const rootId = activePanelTab.payload?.rootMessageId;
    const rootMessage =
      messages.find((message) => message.id === rootId) ?? activePanelTab.payload?.rootSnapshot;
    threadRootAuthor = rootMessage?.displayName || rootMessage?.senderName || "";
  }
  const renderPanelTab = (tab, { active }) => {
    if (!activeRoom || !tab) return null;
    if (tab.type === "thread") {
      const rootId = tab.payload?.rootMessageId;
      const root = messages.find((message) => message.id === rootId) ?? tab.payload?.rootSnapshot ?? null;
      return (
        <ThreadPanelContent
          key={`${activeRoom.id}:${rootId ?? ""}`}
          room={activeRoom}
          root={root}
          human={data.human}
          active={active}
          focusMessageId={tab.payload?.focusMessageId ?? null}
          onSend={(text) => sendThreadMessage(rootId, text)}
        />
      );
    }
    if (tab.type === "activity") {
      return (
        <AgentActivityContent
          rows={agentOverview}
          workingCount={workingCount}
          onInterruptAgent={(agentId) => interruptAgent(activeRoom.id, agentId)}
        />
      );
    }
    if (tab.type === "search") {
      return (
        <RoomSearchPanel
          roomId={activeRoom.id}
          roomName={activeRoom.name}
          active={active}
          focusNonce={searchFocusNonce}
          onJumpResult={jumpFromPanelSearch}
          onOpenDetail={openMessageDetail}
          jumpNotice={jumpState && jumpState.roomId === activeRoom.id ? jumpNoticeFor(jumpState) : null}
          onRetryJump={retryJump}
        />
      );
    }
    if (tab.type === "message") {
      const messageId = tab.payload?.messageId ?? null;
      const live = messageId ? messages.find((item) => item.id === messageId) : null;
      const message = live ?? tab.payload?.snapshot ?? null;
      const parentMessage = message?.replyTo
        ? (messages.find((item) => item.id === message.replyTo) ?? null)
        : null;
      const reactionList = message ? (reactions?.[message.id] ?? []) : [];
      return (
        <MessageDetailPanel
          room={activeRoom}
          message={message}
          snapshot={!live && Boolean(message)}
          agentsById={agentsById}
          parentMessage={parentMessage}
          reactionList={reactionList}
          onCopyLink={copyMessageLink}
          onJump={jumpFromDetail}
          onReply={replyFromDetail}
          onOpenThread={openThreadFromMessage}
          onOpenTask={openTaskFromChat}
          onOpenFilePreview={openFilePreview}
          onOpenTrace={(turnId) => setTraceTurnId(turnId)}
          onClose={() => closePanel("message")}
        />
      );
    }
    if (tab.type === "file") {
      return <FilePreviewPanel attachment={tab.payload?.attachment ?? null} active={active} />;
    }
    return <p className="muted rp-placeholder">该内容类型将在后续迭代开放。</p>;
  };
  const showMobileAppbar = isMobile && mobilePane === "chat" && !activeChat;
  const showMobileBottomNav = isMobile && !(mobilePane === "chat" && activeChat);
  const inboxBadge = alertCount + mentionCount;
  const mobileViewTitles = {
    cockpit: t("nav.cockpit"),
    workbench: t("nav.workbench"),
    alerts: t("nav.alerts"),
    settings: t("nav.settings"),
    agents: t("nav.agents"),
    contacts: t("nav.contacts"),
    org: t("nav.org"),
    "admin-rooms": t("nav.admin"),
    activity: t("nav.activity"),
    search: t("nav.search"),
    mentions: t("nav.inbox"),
    "agent-settings": "Agent Settings",
    tasks: t("nav.workbench"),
  };
  const mobileTitle = mobileViewTitles[view] ?? "Agent IM";
  const mobileNavActive = mobileDrawerOpen
    ? "more"
    : mobilePane === "list"
      ? "sessions"
      : view === "workbench" || view === "tasks"
        ? "workbench"
        : view === "alerts"
          ? "inbox"
          : "more";

  return (
    <div
      className={`app${mobilePane === "chat" ? " mobile-chat" : " mobile-list"}${activeChat ? " chat-view" : ""}${mobileDrawerOpen ? " drawer-open" : ""}${showMobileAppbar ? " has-mobile-appbar" : ""}${s3SessionsOpen ? " s3-sessions-open" : ""}`}
      data-style={appearance.style}
    >
      <a
        className="skip-link"
        href="#main"
        onClick={(e) => {
          e.preventDefault();
          document.getElementById("main")?.focus();
        }}
      >
        跳到主要内容
      </a>
      {connectionError && (
        <div className="connection-banner" role="alert">
          <strong>连接失败</strong>
          <span>{connectionError}</span>
          <button type="button" className="ghost small" onClick={() => loadBootstrap()}>
            重试
          </button>
        </div>
      )}
      {data?.emergencyStop?.active ? (
        <div className="emergency-stop-banner" role="alert">
          <strong>全局急停中</strong>
          <span>
            所有 Agent 已停止并暂停投递
            {data.emergencyStop.by ? `（操作者：${data.emergencyStop.by}）` : ""}
            {data.emergencyStop.at
              ? ` · ${new Date(data.emergencyStop.at).toLocaleTimeString("zh-CN", { hour12: false })}`
              : ""}
          </span>
          {isAdmin ? (
            <button type="button" className="primary small" onClick={resumeEmergencyStop}>
              恢复 Agent 运行
            </button>
          ) : (
            <span className="muted">等待管理员恢复</span>
          )}
        </div>
      ) : null}
      {orgInvites.length > 0 && (
        <div
          style={{
            position: "fixed",
            top: 12,
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: 200,
            display: "flex",
            flexDirection: "column",
            gap: 8,
            maxWidth: "90vw",
          }}
        >
          {orgInvites.map((invitation) => (
            <div
              key={invitation.id}
              role="alert"
              style={{
                background: "var(--panel)",
                border: "1px solid var(--line-strong)",
                borderRadius: 8,
                boxShadow: "var(--shadow)",
                padding: "10px 14px",
                display: "flex",
                alignItems: "center",
                gap: 10,
                flexWrap: "wrap",
              }}
            >
              <span>
                <strong>
                  {invitation.inviter?.displayName || invitation.inviter?.hostName || "局域网主机"}
                </strong>{" "}
                邀请你加入组织「{invitation.orgName || invitation.orgId}」
              </span>
              <button type="button" className="primary small" onClick={() => acceptOrgInvite(invitation)}>
                接受并加入
              </button>
              <button type="button" className="ghost small" onClick={() => declineOrgInvite(invitation)}>
                忽略
              </button>
            </div>
          ))}
        </div>
      )}
      {isMobile && mobileDrawerOpen ? (
        <div className="mobile-drawer-overlay" role="presentation" onClick={closeMobileDrawer} />
      ) : null}
      {appearance.style !== "s1" ? (
        <AppRail
          variant={appearance.style}
          data={data}
          view={view}
          connected={connected}
          alertCount={alertCount}
          mentionCount={mentionCount}
          isAdmin={isAdmin}
          onCockpit={openCockpit}
          onWorkbench={() => openWorkbench("tasks")}
          onSessions={() => {
            if (appearance.style === "s3") setS3SessionsOpen((open) => !open);
            else {
              setView("chat");
              setMobilePane("list");
            }
          }}
          onAlerts={() => openAlerts("all")}
          onAgents={() => {
            setView("agents");
            setMobilePane("chat");
            setHash("#/agents");
          }}
          onContacts={() => {
            setView("contacts");
            setMobilePane("chat");
            setHash("#/contacts");
          }}
          onOrg={data ? openOrg : null}
          onAdmin={
            isAdmin
              ? () => {
                  openAdminRooms();
                }
              : null
          }
          onActivity={
            isAdmin
              ? () => {
                  openActivity();
                }
              : null
          }
          onSettings={openSettings}
          onProfile={(member) => openProfile(member)}
          onOpenPalette={() => setCommandOpen(true)}
        />
      ) : null}
      <Sidebar
        data={data}
        activeRoomId={activeRoomId}
        view={view}
        connected={connected}
        onSelectRoom={(roomId) => {
          closeMobileDrawer();
          setS3SessionsOpen(false);
          openRoom(roomId);
        }}
        onNew={() => {
          closeMobileDrawer();
          openModal("chat");
        }}
        onWorkbench={() => {
          closeMobileDrawer();
          openWorkbench();
        }}
        onAgents={() => {
          closeMobileDrawer();
          setView("agents");
          setMobilePane("chat");
          setHash("#/agents");
        }}
        onContacts={() => {
          closeMobileDrawer();
          setView("contacts");
          setMobilePane("chat");
          setHash("#/contacts");
        }}
        onSettings={() => {
          closeMobileDrawer();
          openSettings();
        }}
        onAdmin={
          isAdmin
            ? () => {
                closeMobileDrawer();
                openAdminRooms();
              }
            : null
        }
        onOrg={() => {
          closeMobileDrawer();
          openOrg();
        }}
        onActivity={
          isAdmin
            ? () => {
                closeMobileDrawer();
                openActivity();
              }
            : null
        }
        onOpenPalette={() => {
          closeMobileDrawer();
          setCommandOpen(true);
        }}
        isAdmin={isAdmin}
        onEmergencyStop={isAdmin ? emergencyStopAll : null}
        emergencyStopActive={Boolean(data?.emergencyStop?.active)}
        onResumeEmergencyStop={isAdmin ? resumeEmergencyStop : null}
        onTasks={() => {
          closeMobileDrawer();
          openTasks();
        }}
        onAlerts={(...args) => {
          closeMobileDrawer();
          openAlerts(...args);
        }}
        alertCount={alertCount}
        onMentions={() => {
          closeMobileDrawer();
          openMentions();
        }}
        mentionCount={mentionCount}
        onSearch={(query) => {
          closeMobileDrawer();
          openSearch(query);
        }}
        onProfile={(member) => {
          closeMobileDrawer();
          openProfile(member);
        }}
        onDeleteRoom={deleteRoomFromList}
        onLeaveRoom={leaveRoomFromList}
        onHideRoom={hideRoomFromList}
        onClearRoom={clearRoomHistory}
        onUpdateRoomUi={updateRoomUi}
        onRemoveRecord={removeSessionRecord}
        removedRoomIds={removedRoomIds}
        drawerOpen={isMobile && mobileDrawerOpen}
        onOpenDrawer={openMobileDrawer}
        onCloseDrawer={closeMobileDrawer}
      />

      <main className="main" id="main" tabIndex={-1}>
        {authenticated && !data && !connectionError ? (
          <div className="app-loading-overlay" role="status" aria-busy="true">
            <LoadingState label="正在加载工作区…" rows={3} cards />
            <div className="skeleton skeleton-line" aria-hidden="true" />
            <div className="skeleton skeleton-line" aria-hidden="true" />
          </div>
        ) : null}
        {showMobileAppbar ? (
          <div className="mobile-appbar">
            <button
              type="button"
              className="icon-btn"
              onClick={openMobileDrawer}
              aria-label="打开抽屉菜单"
              aria-expanded={mobileDrawerOpen}
              title="菜单"
            >
              <span aria-hidden="true">☰</span>
            </button>
            <strong>{mobileTitle}</strong>
          </div>
        ) : null}
        <div className="main-inner">
          {view === "cockpit" ? (
            <CockpitView
              data={data}
              live={live}
              onOpenRoom={openRoom}
              onOpenWorkbench={openWorkbench}
              onAlerts={openAlerts}
              onAgents={() => {
                setView("agents");
                setMobilePane("chat");
                setHash("#/agents");
              }}
            />
          ) : view === "workbench" ? (
            <WorkbenchView
              data={data}
              onOpenRoom={openRoom}
              onAlerts={(...args) => {
                closeMobileDrawer();
                openAlerts(...args);
              }}
              onNewTask={(goalId) => openModal("task", goalId ? { goalId } : null)}
              onPauseAll={pauseAll}
              refreshSignal={workbenchRefresh}
              focusTaskId={workbenchFocusId}
              focusNonce={workbenchFocusNonce}
              section={workbenchTab}
              onSectionChange={setWorkbenchTab}
            />
          ) : view === "agent-settings" ? (
            <AgentSettingsView
              agent={settingsAgentId ? agentsById.get(settingsAgentId) : null}
              templates={templates}
              peers={data?.nodePeers ?? []}
              orgHosts={data?.orgHosts ?? []}
              onSave={saveAgent}
              onCreateWorktree={createWorktree}
              onMergeWorktree={mergeWorktree}
              onRemoveWorktree={removeWorktree}
              onDelete={deleteAgentById}
              onBack={backToAgents}
            />
          ) : view === "activity" ? (
            !auth?.enabled || auth.user?.role === "admin" ? (
              <ActivityView data={data} onBack={backToSessionList} />
            ) : (
              <section className="settings-view">
                <header className="view-head">
                  <div className="view-title">
                    <h2>无权访问</h2>
                    <p>活动 / 审计只对管理员开放。</p>
                  </div>
                </header>
                <div className="settings-section">
                  <button type="button" className="ghost" onClick={openSettings}>
                    返回设置
                  </button>
                </div>
              </section>
            )
          ) : view === "mentions" ? (
            <MentionsView onOpenMessage={openSearchResult} onBack={backToSessionList} />
          ) : view === "alerts" ? (
            <InboxView
              onOpenRoom={openRoom}
              onOpenMessage={openSearchResult}
              onOpenTask={openTaskFromChat}
              onTasks={() => openWorkbench("tasks")}
              onApproveTool={approveTool}
              onApproveRoom={approveRoom}
              onDenyTool={denyTool}
              onDenyRoom={denyRoom}
              onUpdateTask={updateTaskFromAlert}
              onBack={backToSessionList}
              filter={inboxFilter}
              onFilterChange={setInboxFilter}
            />
          ) : view === "tasks" ? (
            <TasksView
              data={data}
              onNew={() => openModal("task")}
              onOpenRoom={openRoom}
              onBack={backToSessionList}
            />
          ) : view === "agents" ? (
            <AgentsView
              agents={data?.agents ?? []}
              goals={data?.goals ?? []}
              peers={data?.nodePeers ?? []}
              orgHosts={data?.orgHosts ?? []}
              isAdmin={!auth?.enabled || auth.user?.role === "admin"}
              onNew={() => openModal("agent")}
              onNewTeam={() => openModal("team")}
              onIntake={() => openModal("intake")}
              onDm={handleCreateDm}
              onConfigure={openAgentSettings}
              onTogglePause={toggleAgentPause}
              onProfile={(member) => {
                closeMobileDrawer();
                openProfile(member);
              }}
              onBack={backToSessionList}
            />
          ) : view === "contacts" ? (
            <ContactsView
              data={data}
              onDm={handleCreateDm}
              onNew={() => openModal("chat")}
              onBack={backToSessionList}
              onNotify={notify}
            />
          ) : view === "search" ? (
            <SearchView
              query={searchQuery}
              filters={searchFilters}
              rooms={data?.rooms ?? []}
              humans={data?.humans ?? []}
              agents={data?.agents ?? []}
              onSearch={(query, filters) => {
                closeMobileDrawer();
                openSearch(query, filters);
              }}
              onOpenResult={openSearchResult}
              onBack={backToSessionList}
            />
          ) : view === "settings" ? (
            <SettingsView
              data={data}
              auth={auth}
              appearance={appearance}
              prefersDark={prefersDark}
              onAppearanceChange={updateAppearance}
              notifications={notifications}
              onToggleNotifications={toggleNotifications}
              onPauseAll={pauseAll}
              onUpdatePolicy={updatePolicy}
              onHardKill={hardKill}
              onRefresh={loadBootstrap}
              onLogout={handleLogout}
              onActivity={openActivity}
              onOrg={() => {
                closeMobileDrawer();
                openOrg();
              }}
              onBack={backToSessionList}
            />
          ) : view === "admin-rooms" ? (
            <AdminRoomsView onOpenRoom={openRoom} onBack={backToSessionList} />
          ) : view === "org" ? (
            <OrgNetworkView canAdmin={isAdmin} onBack={backToWorkbench} onOpenSettings={openSettings} />
          ) : activeRoom ? (
            <div
              className={`chat-wrap${panelOpen ? ` has-panel ${panelLayout}` : ""}`}
              style={{ "--rp-width": `${panelEffectiveWidth}px` }}
            >
              <ChatView
                key={activeRoom.id}
                room={activeRoom}
                messages={messages}
                human={data.human}
                agentsById={agentsById}
                activity={activeRoom.activity}
                presence={data?.presence}
                live={live}
                reactions={reactions}
                threadCounts={threadCounts}
                threadUnread={threadUnread}
                hasMore={Boolean(historyNext)}
                loadingOlder={loadingOlder}
                onLoadMore={loadOlder}
                onReact={reactToMessage}
                onUnreact={unreactToMessage}
                onEditMessage={editMessageById}
                onDeleteMessage={deleteMessageById}
                onOpenThread={openThread}
                onOpenMessageDetail={openMessageDetail}
                onOpenFilePreview={openFilePreview}
                replyRequest={replyRequest}
                onCopyLink={copyMessageLink}
                sending={busy || uploading}
                uploading={uploading}
                uploadMaxMb={data?.upload?.maxMb ?? 25}
                focusId={focusMessageId}
                focusNonce={focusNonce}
                jumpNotice={jumpState && jumpState.roomId === activeRoomId ? jumpNoticeFor(jumpState) : null}
                onRetryJump={retryJump}
                onSend={handleSend}
                onTyping={(typing) => api.typing(activeRoom.id, typing).catch(() => {})}
                onUpload={handleUpload}
                onPause={() => setRoomPaused(activeRoom.id, true)}
                onResume={() => setRoomPaused(activeRoom.id, false)}
                onInterruptAgent={(agentId) => interruptAgent(activeRoom.id, agentId)}
                onInterruptRoom={() => interruptRoom(activeRoom.id)}
                onOpenActivityTab={openActivityPanel}
                onOpenInRoomSearch={openInRoomSearch}
                onTogglePanel={togglePanelAction}
                panelState={{
                  open: panelOpen,
                  activeTabId: rightPanel.activeTabId,
                  tabCount: rightPanel.tabs.length,
                }}
                agentOverview={agentOverview}
                onInvite={() => openModal("invite")}
                onApproveTool={approveTool}
                onDismissDecision={dismissDecision}
                onDismissDecisions={dismissDecisions}
                onRestoreDecisions={restoreDecisions}
                onRestoreDecisionInvalidation={
                  !auth?.enabled || auth.user?.role === "admin" ? restoreDecisionInvalidation : undefined
                }
                onApproveRoom={approveRoom}
                onDenyTool={denyTool}
                onDenyRoom={denyRoom}
                onDelete={() => deleteRoomById(activeRoom.id)}
                onLeave={() => leaveRoomById(activeRoom.id)}
                onHide={() => hideRoomFromList(activeRoom)}
                canDelete={
                  !auth?.enabled || auth.user?.role === "admin" || activeRoom.ownerId === auth.user?.id
                }
                onProfile={(member) => {
                  closeMobileDrawer();
                  openProfile(member);
                }}
                onBack={backToSessionList}
                onRoomSaved={loadBootstrap}
                onOpenTask={openTaskFromChat}
              />
              <RightPanel
                mode={panelLayout}
                open={panelOpen}
                width={panelEffectiveWidth}
                minWidth={PANEL_DEFAULTS.minWidth}
                maxWidth={PANEL_DEFAULTS.maxWidth}
                tabs={rightPanel.tabs}
                activeTabId={rightPanel.activeTabId}
                room={activeRoom}
                panelRef={panelRef}
                renderTab={renderPanelTab}
                workingCount={workingCount}
                threadRootAuthor={threadRootAuthor}
                searchFocusNonce={searchFocusNonce}
                onSelectTab={selectPanel}
                onCloseTab={closePanel}
                onCollapse={collapsePanelAction}
                onWidthChange={(next) => setPanelWidth(clampPanelWidth(next))}
                onWidthCommit={(next) => {
                  const clamped = clampPanelWidth(next);
                  setPanelWidth(clamped);
                  savePanelWidth(clamped);
                }}
              />
            </div>
          ) : (
            <EmptyChat onNew={() => openModal("chat")} />
          )}
        </div>
      </main>
      {showMobileBottomNav ? (
        <nav className="mobile-bottom-nav" aria-label="移动端主导航">
          <button
            type="button"
            className={`mobile-nav-item${mobileNavActive === "sessions" ? " active" : ""}`}
            aria-current={mobileNavActive === "sessions" ? "page" : undefined}
            onClick={() => {
              closeMobileDrawer();
              setView("chat");
              setMobilePane("list");
              setRightPanel(emptyPanelState());
              setHash("#/");
            }}
          >
            <Icon name="users" size={20} />
            <span>会话</span>
          </button>
          <button
            type="button"
            className={`mobile-nav-item${mobileNavActive === "workbench" ? " active" : ""}`}
            aria-current={mobileNavActive === "workbench" ? "page" : undefined}
            onClick={() => {
              closeMobileDrawer();
              openWorkbench("tasks");
            }}
          >
            <Icon name="tasks" size={20} />
            <span>工作台</span>
          </button>
          <button
            type="button"
            className={`mobile-nav-item${mobileNavActive === "inbox" ? " active" : ""}`}
            aria-current={mobileNavActive === "inbox" ? "page" : undefined}
            onClick={() => {
              closeMobileDrawer();
              openAlerts("all");
            }}
          >
            <Icon name="alert" size={20} />
            <span>收件箱</span>
            <span className="mobile-nav-badge">{inboxBadge > 99 ? "99+" : inboxBadge}</span>
          </button>
          <button
            type="button"
            className={`mobile-nav-item mobile-nav-more${mobileNavActive === "more" ? " active" : ""}`}
            aria-expanded={mobileDrawerOpen}
            onClick={openMobileDrawer}
          >
            <Icon name="settings" size={20} />
            <span>更多</span>
          </button>
        </nav>
      ) : null}

      {commandOpen && (
        <CommandPalette
          open
          rooms={data?.rooms ?? []}
          commands={paletteCommands}
          onClose={() => setCommandOpen(false)}
          onOpenRoom={(roomId) => {
            setCommandOpen(false);
            openRoom(roomId);
          }}
          onSearch={(query) => {
            setCommandOpen(false);
            openSearch(query);
          }}
        />
      )}

      {modal === "chat" && (
        <NewChatModal
          agents={data?.agents ?? []}
          humans={data?.humans ?? []}
          busy={busy}
          error={modalError}
          onClose={() => {
            if (!busy) setModal(null);
          }}
          onCreateDm={handleCreateDm}
          onCreateGroup={handleCreateGroup}
          onNewAgent={handleNewAgent}
        />
      )}

      {modal === "agent" && (
        <NewAgentModal
          templates={templates}
          peers={data?.nodePeers ?? []}
          orgHosts={data?.orgHosts ?? []}
          busy={busy}
          error={modalError}
          onClose={() => {
            if (!busy) setModal(null);
          }}
          onCreateAgent={handleCreateAgent}
        />
      )}

      {modal === "team" && (
        <TeamModal
          teams={teams}
          templates={templates}
          busy={busy}
          error={modalError}
          onClose={() => {
            if (!busy) setModal(null);
          }}
          onCreate={handleCreateTeam}
        />
      )}

      {modal === "intake" && (
        <IntakeModal
          busy={busy}
          error={modalError}
          onClose={() => {
            if (!busy) setModal(null);
          }}
          onSubmit={handleIntake}
        />
      )}

      {modal === "task" && (
        <TaskModal
          agents={data?.agents ?? []}
          rooms={data?.rooms ?? []}
          goals={data?.goals ?? []}
          initialGoalId={modalContext?.goalId ?? ""}
          busy={busy}
          error={modalError}
          onClose={() => {
            if (!busy) setModal(null);
          }}
          onCreate={handleCreateTask}
        />
      )}

      {modal === "invite" && activeRoom && (
        <InviteModal
          room={activeRoom}
          agents={data?.agents ?? []}
          humans={data?.humans ?? []}
          humanId={data?.human?.id}
          busy={busy}
          error={modalError}
          onClose={() => {
            if (!busy) setModal(null);
          }}
          onInvite={handleInvite}
          onRemove={handleRemoveMember}
        />
      )}

      {profile && (
        <ProfileModal
          profile={profile}
          auth={auth}
          notifications={notifications}
          peers={data?.nodePeers ?? []}
          orgHosts={data?.orgHosts ?? []}
          onToggleNotifications={toggleNotifications}
          onUpdateProfile={saveDisplayName}
          onAvatarUpload={uploadOwnAvatar}
          onAvatarRemove={removeOwnAvatar}
          onSessions={() => {
            setProfile(null);
            setSessionsOpen(true);
          }}
          onOpenSettings={() => {
            setProfile(null);
            openSettings();
          }}
          onLogout={
            auth?.enabled
              ? () => {
                  setProfile(null);
                  handleLogout();
                }
              : null
          }
          onClose={() => setProfile(null)}
          onDm={
            profile.kind === "agent"
              ? (agentId) => {
                  setProfile(null);
                  handleCreateDm(agentId);
                }
              : null
          }
          onConfigure={
            profile.kind === "agent"
              ? (agentId) => {
                  setProfile(null);
                  openAgentSettings(agentId);
                }
              : null
          }
          onResetSession={profile.kind === "agent" ? resetAgentSession : null}
        />
      )}

      {traceTurnId ? <TurnTraceModal turnId={traceTurnId} onClose={() => setTraceTurnId(null)} /> : null}

      {sessionsOpen ? (
        <SessionsModal
          onClose={() => setSessionsOpen(false)}
          onLogout={
            auth?.enabled
              ? () => {
                  setSessionsOpen(false);
                  handleLogout();
                }
              : null
          }
        />
      ) : null}

      {toast && (
        <div className="toast" role="status" aria-live="polite">
          {toast}
        </div>
      )}
    </div>
  );
}
