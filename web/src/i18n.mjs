// Lightweight UI localization (zh/en). Components subscribe through
// i18n-react.js (useSyncExternalStore); no server state is involved.

export const LANGUAGES = [
  { id: "zh", label: "简体中文" },
  { id: "en", label: "English" },
];
export const DEFAULT_LANGUAGE = "zh";
export const LANGUAGE_KEY = "agentim.lang";

const MESSAGES = {
  zh: {
    "common.retry": "重试",
    "common.close": "关闭",
    "common.loading": "加载中…",
    "common.search": "搜索",
    "common.clear": "清空",
    "common.copy": "复制",
    "common.download": "下载",
    "common.back": "返回",
    "common.backToSessions": "返回会话列表",
    "nav.cockpit": "指挥台",
    "nav.workbench": "工作台",
    "nav.sessions": "会话",
    "nav.inbox": "收件箱",
    "nav.alerts": "收件箱·待办",
    "nav.agents": "Agents",
    "nav.contacts": "通讯录",
    "nav.org": "组织网络",
    "nav.admin": "管理台",
    "nav.activity": "活动与审计",
    "nav.settings": "设置",
    "nav.profile": "我的资料",
    "nav.search": "搜索",
    "nav.command": "搜索与命令",
    "nav.newChat": "新建会话",
    "nav.searchMessages": "搜索聊天记录",
    "nav.connected": "本地已连接",
    "nav.disconnected": "连接中断",
    "nav.group.work": "工作",
    "nav.group.collab": "协作",
    "nav.group.admin": "管理",
    "nav.main": "主导航",
    "appearance.language": "语言 / Language",
    "appearance.style": "风格",
    "appearance.theme": "主题",
    "appearance.skin": "皮肤",
    "appearance.followSystem": "跟随系统（当前：{theme}）",
    "appearance.systemHint": "跟随系统偏好：当前显示为{theme}，系统切换时实时生效",
    "appearance.light": "浅色",
    "appearance.dark": "深色",
    "appearance.warm": "暖色 · 青",
    "appearance.theme.light": "浅色",
    "appearance.theme.light.desc": "明亮清爽的浅色界面",
    "appearance.theme.dark": "深色",
    "appearance.theme.dark.desc": "低光环境下更舒适",
    "appearance.theme.warm": "暖色 · 青",
    "appearance.theme.warm.desc": "暖灰底色搭配青色强调",
    "appearance.skin.default": "默认",
    "appearance.skin.default.desc": "蓝色强调 / 标准密度",
    "appearance.skin.cyan": "青蓝",
    "appearance.skin.cyan.desc": "青蓝强调色",
    "appearance.skin.rose": "玫红",
    "appearance.skin.rose.desc": "玫红强调色",
    "appearance.skin.compact": "紧凑",
    "appearance.skin.compact.desc": "更紧凑的间距与字号",
    "appearance.style.s1": "S1 经典 IM 优先",
    "appearance.style.s1.desc": "左分组侧栏 + 会话列表 + 主聊天区（默认）",
    "appearance.style.s2": "S2 三栏工作台优先",
    "appearance.style.s2.desc": "左侧图标导航栏 + 会话列表列 + 主工作区",
    "appearance.style.s3": "S3 Agent 指挥台",
    "appearance.style.s3.desc": "侧边导航 + 指挥台总览（Agent/目标/会话/快速入口）",
    "appearance.note":
      "风格、主题、皮肤与语言即时生效并保存在本机浏览器（localStorage）。S1 经典 IM、S2 三栏工作台、S3 Agent 指挥台均可实时切换；现有入口在三种风格中均可到达。",
    "sidebar.searchPlaceholder": "过滤会话，回车搜消息",
    "sidebar.searchAria": "搜索会话或消息",
    "sidebar.searchMessages": "搜索消息「{q}」",
    "sidebar.emptyNoMatch": "没有匹配的会话",
    "sidebar.emptyNone": "还没有会话",
    "sidebar.emptyNoMatchDesc": "没有找到与「{q}」匹配的会话，试试其他关键词。",
    "sidebar.emptyDesc": "新建一个会话开始聊天，或等待其他成员发来消息。",
    "sidebar.emptyDescHidden": "还没有会话；可开启下方「显示已隐藏会话」或新建一个会话。",
    "sidebar.clearFilter": "清空过滤",
    "sidebar.newChat": "新建会话",
    "sidebar.hiddenToggle": "显示已隐藏会话",
    "sidebar.pinned": "置顶",
    "sidebar.ungrouped": "未分组",
    "sidebar.noMessages": "还没有消息",
    "sidebar.pin": "已置顶",
    "sidebar.mentionTitle": "{n} 条 @/请求",
    "sidebar.navAria": "工作、协作与管理",
    "sidebar.you": "你",
    "search.title": "搜索消息",
    "search.subtitle": "查找历史聊天记录，支持房间、发送者、时间与类型筛选",
    "search.placeholder": "输入关键词，回车搜索",
    "search.inputAria": "搜索消息",
    "search.button": "搜索",
    "search.deep": "每次加载 50 条",
    "search.filters": "筛选",
    "search.room": "房间",
    "search.roomAria": "按房间筛选",
    "search.allRooms": "全部房间",
    "search.sender": "发送者",
    "search.senderAria": "按发送者筛选",
    "search.allSenders": "全部发送者",
    "search.time": "时间",
    "search.timeAria": "时间范围",
    "search.preset.all": "不限",
    "search.preset.today": "今天",
    "search.preset.7d": "近 7 天",
    "search.preset.30d": "近 30 天",
    "search.preset.custom": "自定义",
    "search.startDate": "开始日期",
    "search.endDate": "结束日期",
    "search.to": "至",
    "search.type": "类型",
    "search.type.all": "全部",
    "search.type.text": "文本",
    "search.type.task": "任务",
    "search.type.approval": "审批",
    "search.type.request": "请求",
    "search.type.attachment": "附件",
    "search.clearFilters": "清除筛选",
    "search.clearSearch": "清空搜索",
    "search.summaryIdle":
      "Matrix 全文搜索与最近历史扫描；{mode}。搜索覆盖当前可访问房间中已同步到本服务的历史消息；更早或未同步的远端历史可能不在结果中。",
    "search.summary50": "每次加载 50 条",
    "search.summary20": "每次加载 20 条",
    "search.searching": "搜索中…",
    "search.shown": "已显示 {n} 条",
    "search.shownExact": "已显示 {n} 条（共 {total} 条）",
    "search.moreAvailable": " · 还有更多",
    "search.errorTitle": "搜索失败",
    "search.error.invalid_query": "搜索词过长，请缩短后重试",
    "search.error.invalid_sender": "发送者格式不正确",
    "search.error.invalid_time_range": "起始时间不能晚于结束时间",
    "search.error.invalid_type": "消息类型筛选无效",
    "search.error.invalid_cursor": "搜索分页已失效，请重新搜索",
    "search.error.rate_limited": "搜索过于频繁，请稍后重试",
    "search.error.search_busy": "搜索过于频繁，请稍后重试",
    "search.error.room_not_found": "会话不存在或无权访问",
    "search.error.generic": "搜索失败，请稍后重试",
    "search.recent": "最近搜索",
    "search.clearHistory": "清除搜索历史",
    "search.idleHint": "输入关键词开始搜索；最近搜索会保存在本机浏览器中。",
    "search.emptyTitle": "没有找到包含「{q}」的消息",
    "search.emptyFilterDesc": "当前筛选：{summary}。可以清除筛选或换一个关键词。",
    "search.emptyDesc": "试试更短的关键词、调整筛选条件，或清空搜索返回。",
    "search.resultsIncomplete": "搜索结果可能不完整",
    "search.thread": "讨论",
    "search.loadMore": "加载更多",
    "search.copy": "复制",
    "search.warning.matrix_failed": "服务端搜索暂不可用，仅显示最近消息",
    "search.warning.matrix_budget": "服务端搜索结果较多，本次仅返回部分结果",
    "search.warning.scan_budget": "本地历史扫描超时，结果可能不完整",
    "search.warning.scan_partial": "部分房间历史读取失败",
    "search.warning.scan_truncated": "会话较多，仅扫描了最近活跃的部分房间",
    "search.warning.scan_supplement_capped": "本地补充结果过多，仅显示最近部分",
    "search.warning.order_not_recent": "结果排序不可靠，仅显示当前结果，可缩小时间/筛选范围",
    "search.warning.search_unavailable": "搜索服务暂不可用，请稍后重试",
    "search.warning.edit_unresolved": "部分编辑消息的原文未能解析",
    "search.warning.legacy_cursor": "当前结果使用了旧版游标",
    "roomSearch.placeholder": "在会话内搜索…",
    "roomSearch.aria": "在会话内搜索",
    "roomSearch.clearAria": "清空搜索",
    "roomSearch.search": "搜索",
    "roomSearch.clear": "清空",
    "roomSearch.hint": "仅搜索当前会话的可见历史（最多每次 20 条）",
    "roomSearch.searching": "搜索中…",
    "roomSearch.empty": "没有找到包含「{q}」的消息。结果来自服务端搜索与最近消息扫描。",
    "roomSearch.idle": "输入关键词搜索「{room}」的可见历史。",
    "roomSearch.resultsAria": "会话内搜索结果",
    "roomSearch.shown": "已显示 {n} 条{more}",
    "roomSearch.more": " · 还有更多",
    "roomSearch.loadMore": "加载更多",
    "roomSearch.noMore": "已显示最近 {n} 条匹配；更早历史由服务端搜索索引覆盖。",
    "roomSearch.senderFallback": "发送者",
    "roomSearch.detail": "详情",
    "roomSearch.detailAria": "查看消息详情",
    "cockpit.title": "指挥台",
    "cockpit.subtitle": "Agent 队伍 · 目标 · 任务流 · 实时活动",
    "cockpit.running": " · {n} 个运行中",
    "cockpit.allIdle": " · 当前全部空闲",
    "cockpit.overview": "工作台概览",
    "cockpit.tasks": "任务",
    "cockpit.team": "Agent 队伍",
    "cockpit.noAgents": "还没有 Agent。可在 Agents 页面创建。",
    "cockpit.manageAgents": "管理 Agents",
    "cockpit.working": "进行中",
    "cockpit.idle": "空闲",
    "cockpit.waiting": "等待消息",
    "cockpit.processing": "正在处理…",
    "cockpit.tool": "工具：{name}",
    "cockpit.goals": "目标",
    "cockpit.noGoals": "暂无目标。",
    "cockpit.untitledGoal": "未命名目标",
    "cockpit.recentRooms": "最近会话",
    "cockpit.noRooms": "暂无会话。",
    "cockpit.quick": "快速入口",
    "cockpit.quickTasks": "任务列表",
    "cockpit.quickGoals": "目标管理",
    "cockpit.quickLeases": "工作区与租约",
    "cockpit.quickInbox": "收件箱",
    "settings.title": "设置",
    "settings.searchPlaceholder": "搜索设置项…",
    "settings.searchAria": "搜索设置项",
    "settings.noMatch": "没有匹配的设置项",
    "settings.noMatchDesc": "试试其他关键词，或清空过滤查看全部设置分区。",
    "settings.clearFilter": "清空过滤",
    "settings.appearance": "外观",
    "settings.appearanceLoading": "外观偏好由界面加载。",
  },
  en: {
    "common.retry": "Retry",
    "common.close": "Close",
    "common.loading": "Loading…",
    "common.search": "Search",
    "common.clear": "Clear",
    "common.copy": "Copy",
    "common.download": "Download",
    "common.back": "Back",
    "common.backToSessions": "Back to conversations",
    "nav.cockpit": "Cockpit",
    "nav.workbench": "Workbench",
    "nav.sessions": "Sessions",
    "nav.inbox": "Inbox",
    "nav.alerts": "Inbox · To-do",
    "nav.agents": "Agents",
    "nav.contacts": "Contacts",
    "nav.org": "Organization",
    "nav.admin": "Admin",
    "nav.activity": "Activity & Audit",
    "nav.settings": "Settings",
    "nav.profile": "My profile",
    "nav.search": "Search",
    "nav.command": "Search & commands",
    "nav.newChat": "New conversation",
    "nav.searchMessages": "Search messages",
    "nav.connected": "Connected locally",
    "nav.disconnected": "Disconnected",
    "nav.group.work": "Work",
    "nav.group.collab": "Collaborate",
    "nav.group.admin": "Manage",
    "nav.main": "Main navigation",
    "appearance.language": "Language / 语言",
    "appearance.style": "Style",
    "appearance.theme": "Theme",
    "appearance.skin": "Skin",
    "appearance.followSystem": "Follow system (currently: {theme})",
    "appearance.systemHint":
      "Follows system preference: currently {theme}; updates live when the system changes",
    "appearance.light": "Light",
    "appearance.dark": "Dark",
    "appearance.warm": "Warm · Teal",
    "appearance.theme.light": "Light",
    "appearance.theme.light.desc": "Bright and clean light interface",
    "appearance.theme.dark": "Dark",
    "appearance.theme.dark.desc": "More comfortable in low light",
    "appearance.theme.warm": "Warm · Teal",
    "appearance.theme.warm.desc": "Warm gray surfaces with teal accents",
    "appearance.skin.default": "Default",
    "appearance.skin.default.desc": "Blue accent / standard density",
    "appearance.skin.cyan": "Cyan",
    "appearance.skin.cyan.desc": "Cyan-blue accent",
    "appearance.skin.rose": "Rose",
    "appearance.skin.rose.desc": "Rose accent",
    "appearance.skin.compact": "Compact",
    "appearance.skin.compact.desc": "Tighter spacing and typography",
    "appearance.style.s1": "S1 Classic IM first",
    "appearance.style.s1.desc": "Grouped sidebar + conversation list + main chat (default)",
    "appearance.style.s2": "S2 Three-column workbench first",
    "appearance.style.s2.desc": "Icon rail + conversation list column + main workspace",
    "appearance.style.s3": "S3 Agent cockpit",
    "appearance.style.s3.desc": "Side navigation + cockpit overview (agents/goals/rooms/quick links)",
    "appearance.note":
      "Style, theme, skin and language apply immediately and persist in this browser (localStorage). S1 Classic IM, S2 Three-column workbench and S3 Agent cockpit can be switched live; all existing entries remain reachable in all three styles.",
    "sidebar.searchPlaceholder": "Filter conversations, Enter to search messages",
    "sidebar.searchAria": "Search conversations or messages",
    "sidebar.searchMessages": "Search messages for “{q}”",
    "sidebar.emptyNoMatch": "No matching conversations",
    "sidebar.emptyNone": "No conversations yet",
    "sidebar.emptyNoMatchDesc": "No conversations match “{q}”. Try another keyword.",
    "sidebar.emptyDesc": "Start a new conversation, or wait for another member to send a message.",
    "sidebar.emptyDescHidden":
      "No conversations yet; enable “Show hidden conversations” below or start a new one.",
    "sidebar.clearFilter": "Clear filter",
    "sidebar.newChat": "New conversation",
    "sidebar.hiddenToggle": "Show hidden conversations",
    "sidebar.pinned": "Pinned",
    "sidebar.ungrouped": "Ungrouped",
    "sidebar.noMessages": "No messages yet",
    "sidebar.pin": "Pinned",
    "sidebar.mentionTitle": "{n} mentions/requests",
    "sidebar.navAria": "Work, collaboration and administration",
    "sidebar.you": "You",
    "search.title": "Search messages",
    "search.subtitle": "Search chat history with room, sender, time and type filters",
    "search.placeholder": "Enter keywords and press Enter",
    "search.inputAria": "Search messages",
    "search.button": "Search",
    "search.deep": "Load 50 per page",
    "search.filters": "Filters",
    "search.room": "Room",
    "search.roomAria": "Filter by room",
    "search.allRooms": "All rooms",
    "search.sender": "Sender",
    "search.senderAria": "Filter by sender",
    "search.allSenders": "All senders",
    "search.time": "Time",
    "search.timeAria": "Time range",
    "search.preset.all": "Any time",
    "search.preset.today": "Today",
    "search.preset.7d": "Last 7 days",
    "search.preset.30d": "Last 30 days",
    "search.preset.custom": "Custom",
    "search.startDate": "Start date",
    "search.endDate": "End date",
    "search.to": "to",
    "search.type": "Type",
    "search.type.all": "All",
    "search.type.text": "Text",
    "search.type.task": "Task",
    "search.type.approval": "Approval",
    "search.type.request": "Request",
    "search.type.attachment": "Attachment",
    "search.clearFilters": "Clear filters",
    "search.clearSearch": "Clear search",
    "search.summaryIdle":
      "Matrix full-text search + recent history scan; {mode}. Searches history synced to this service in accessible rooms; earlier or unsynced remote history may be missing.",
    "search.summary50": "loads 50 per page",
    "search.summary20": "loads 20 per page",
    "search.searching": "Searching…",
    "search.shown": "Showing {n}",
    "search.shownExact": "Showing {n} (of {total})",
    "search.moreAvailable": " · more available",
    "search.errorTitle": "Search failed",
    "search.error.invalid_query": "Search query is too long; shorten it and retry",
    "search.error.invalid_sender": "Invalid sender format",
    "search.error.invalid_time_range": "Start time cannot be later than end time",
    "search.error.invalid_type": "Invalid message type filter",
    "search.error.invalid_cursor": "Search pagination expired; search again",
    "search.error.rate_limited": "Searching too frequently; try again shortly",
    "search.error.search_busy": "Searching too frequently; try again shortly",
    "search.error.room_not_found": "Conversation does not exist or is not accessible",
    "search.error.generic": "Search failed; try again shortly",
    "search.recent": "Recent searches",
    "search.clearHistory": "Clear search history",
    "search.idleHint": "Enter keywords to search; recent searches are stored locally in this browser.",
    "search.emptyTitle": "No messages found for “{q}”",
    "search.emptyFilterDesc": "Current filters: {summary}. Clear filters or try another keyword.",
    "search.emptyDesc": "Try a shorter keyword, adjust filters, or clear the search.",
    "search.resultsIncomplete": "Search results may be incomplete",
    "search.thread": "Thread",
    "search.loadMore": "Load more",
    "search.copy": "Copy",
    "search.warning.matrix_failed": "Server search is unavailable; showing recent messages only",
    "search.warning.matrix_budget": "Server search returned many results; only partial results are returned",
    "search.warning.scan_budget": "Local history scan timed out; results may be incomplete",
    "search.warning.scan_partial": "Some rooms failed to read history",
    "search.warning.scan_truncated": "Many rooms; only recently active rooms were scanned",
    "search.warning.scan_supplement_capped":
      "Too many local supplemental hits; only the most recent are shown",
    "search.warning.order_not_recent":
      "Result ordering is unreliable; only current results are shown—narrow time/filters",
    "search.warning.search_unavailable": "Search service is temporarily unavailable; retry later",
    "search.warning.edit_unresolved": "Some edited messages could not resolve their original text",
    "search.warning.legacy_cursor": "Results use a legacy cursor",
    "roomSearch.placeholder": "Search in this conversation…",
    "roomSearch.aria": "Search in conversation",
    "roomSearch.clearAria": "Clear search",
    "roomSearch.search": "Search",
    "roomSearch.clear": "Clear",
    "roomSearch.hint": "Search visible history of this conversation only (up to 20 per page)",
    "roomSearch.searching": "Searching…",
    "roomSearch.empty":
      "No messages found for “{q}”. Results come from server search and recent message scan.",
    "roomSearch.idle": "Enter keywords to search “{room}” visible history.",
    "roomSearch.resultsAria": "In-conversation search results",
    "roomSearch.shown": "Showing {n}{more}",
    "roomSearch.more": " · more available",
    "roomSearch.loadMore": "Load more",
    "roomSearch.noMore":
      "Showing the latest {n} matches; earlier history is covered by the server search index.",
    "roomSearch.senderFallback": "Sender",
    "roomSearch.detail": "Details",
    "roomSearch.detailAria": "View message details",
    "cockpit.title": "Cockpit",
    "cockpit.subtitle": "Agent team · Goals · Task flow · Live activity",
    "cockpit.running": " · {n} running",
    "cockpit.allIdle": " · all idle",
    "cockpit.overview": "Workbench overview",
    "cockpit.tasks": "Tasks",
    "cockpit.team": "Agent team",
    "cockpit.noAgents": "No agents yet. Create one on the Agents page.",
    "cockpit.manageAgents": "Manage Agents",
    "cockpit.working": "Working",
    "cockpit.idle": "Idle",
    "cockpit.waiting": "Waiting for messages",
    "cockpit.processing": "Processing…",
    "cockpit.tool": "Tool: {name}",
    "cockpit.goals": "Goals",
    "cockpit.noGoals": "No goals yet.",
    "cockpit.untitledGoal": "Untitled goal",
    "cockpit.recentRooms": "Recent conversations",
    "cockpit.noRooms": "No conversations yet.",
    "cockpit.quick": "Quick links",
    "cockpit.quickTasks": "Task list",
    "cockpit.quickGoals": "Goals",
    "cockpit.quickLeases": "Workspaces & leases",
    "cockpit.quickInbox": "Inbox",
    "settings.title": "Settings",
    "settings.searchPlaceholder": "Search settings…",
    "settings.searchAria": "Search settings",
    "settings.noMatch": "No matching settings",
    "settings.noMatchDesc": "Try another keyword, or clear the filter to see all sections.",
    "settings.clearFilter": "Clear filter",
    "settings.appearance": "Appearance",
    "settings.appearanceLoading": "Appearance preferences are loading.",
  },
};

let currentLanguage = DEFAULT_LANGUAGE;
const listeners = new Set();

export function normalizeLanguage(value) {
  const id = String(value ?? "")
    .trim()
    .toLowerCase();
  if (!id) return DEFAULT_LANGUAGE;
  if (id.startsWith("en")) return "en";
  if (id.startsWith("zh")) return "zh";
  return LANGUAGES.some((item) => item.id === id) ? id : DEFAULT_LANGUAGE;
}

function storageOf(storage) {
  if (storage !== undefined) return storage;
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function loadLanguage(storage = undefined) {
  const store = storageOf(storage);
  try {
    const stored = store?.getItem?.(LANGUAGE_KEY);
    if (!stored) return DEFAULT_LANGUAGE;
    // Accept zh-CN / en-US style values as aliases.
    const alias = String(stored).toLowerCase().startsWith("en")
      ? "en"
      : String(stored).toLowerCase().startsWith("zh")
        ? "zh"
        : stored;
    return normalizeLanguage(alias);
  } catch {
    return DEFAULT_LANGUAGE;
  }
}

export function saveLanguage(language, storage = undefined) {
  const normalized = normalizeLanguage(language);
  try {
    storageOf(storage)?.setItem?.(LANGUAGE_KEY, normalized);
  } catch {
    // localStorage may be unavailable; language still applies this session.
  }
  return normalized;
}

export function applyLanguage(language, root = undefined) {
  const normalized = normalizeLanguage(language);
  const element = root === undefined ? globalThis.document?.documentElement : root;
  if (element) {
    element.lang = normalized === "en" ? "en" : "zh-CN";
    if (element.dataset) element.dataset.lang = normalized;
  }
  return normalized;
}

export function getLanguage() {
  return currentLanguage;
}

export function initLanguage({ storage = undefined, root = undefined } = {}) {
  currentLanguage = loadLanguage(storage);
  applyLanguage(currentLanguage, root);
  return currentLanguage;
}

export function setLanguage(language, { storage = undefined, root = undefined } = {}) {
  currentLanguage = normalizeLanguage(language);
  saveLanguage(currentLanguage, storage);
  applyLanguage(currentLanguage, root);
  for (const listener of listeners) {
    try {
      listener(currentLanguage);
    } catch {
      // listeners are UI hooks; ignore individual failures
    }
  }
  return currentLanguage;
}

export function subscribeLanguage(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function t(key, vars = {}, language = currentLanguage) {
  const lang = normalizeLanguage(language);
  const template = MESSAGES[lang]?.[key] ?? MESSAGES[DEFAULT_LANGUAGE]?.[key] ?? key;
  if (!vars || typeof vars !== "object") return template;
  return String(template).replace(/\{(\w+)\}/g, (match, name) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match,
  );
}
