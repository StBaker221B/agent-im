// Pure frontend model for R-SEARCH-01 S2 global search: URL hash, filters,
// local search history, time presets, labels and degraded banner copy.

export const HISTORY_KEY = "agentim.search.history";
export const HISTORY_MAX = 10;
export const SEARCH_TYPES = ["text", "task", "approval", "request", "attachment"];
export const TYPE_CHOICES = [
  { value: "all", label: "全部" },
  { value: "text", label: "文本" },
  { value: "task", label: "任务" },
  { value: "approval", label: "审批" },
  { value: "request", label: "请求" },
  { value: "attachment", label: "附件" },
];
export const TIME_PRESETS = [
  { value: "all", label: "不限" },
  { value: "today", label: "今天" },
  { value: "7d", label: "近 7 天" },
  { value: "30d", label: "近 30 天" },
  { value: "custom", label: "自定义" },
];
const CATEGORY_LABELS = {
  text: "",
  task: "任务",
  approval: "审批",
  request: "请求",
  attachment: "附件",
};
const WARNING_MESSAGES = {
  matrix_failed: "服务端搜索暂不可用，仅显示最近消息",
  matrix_budget: "服务端搜索结果较多，本次仅返回部分结果",
  scan_budget: "本地历史扫描超时，结果可能不完整",
  scan_partial: "部分房间历史读取失败",
  scan_truncated: "会话较多，仅扫描了最近活跃的部分房间",
  scan_supplement_capped: "本地补充结果过多，仅显示最近部分",
  order_not_recent: "结果排序不可靠，仅显示当前结果，可缩小时间/筛选范围",
  search_unavailable: "搜索服务暂不可用，请稍后重试",
  edit_unresolved: "部分编辑消息的原文未能解析",
  legacy_cursor: "当前结果使用了旧版游标",
};
const ERROR_MESSAGES = {
  invalid_query: "搜索词过长，请缩短后重试",
  invalid_sender: "发送者格式不正确",
  invalid_time_range: "起始时间不能晚于结束时间",
  invalid_type: "消息类型筛选无效",
  invalid_cursor: "搜索分页已失效，请重新搜索",
  rate_limited: "搜索过于频繁，请稍后重试",
  search_busy: "搜索过于频繁，请稍后重试",
};
const IDENTITY_RE = /^@[^:\s]+:\S+$/;

function normalizeTypeList(value) {
  const raw = Array.isArray(value) ? value : String(value ?? "").split(",");
  const out = [];
  for (const item of raw) {
    const token = String(item ?? "")
      .trim()
      .toLowerCase();
    if (!token || token === "all") continue;
    if (!SEARCH_TYPES.includes(token) || out.includes(token)) continue;
    out.push(token);
  }
  return out;
}

function parseNonNegativeInt(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.trunc(n);
}

export function emptyFilters() {
  return { roomId: null, sender: null, from: null, to: null, type: [] };
}

export function normalizeFilters(input = {}) {
  const roomId = String(input?.roomId ?? "").trim() || null;
  const senderRaw = String(input?.sender ?? "").trim();
  const sender = senderRaw || null;
  const from = parseNonNegativeInt(input?.from);
  const to = parseNonNegativeInt(input?.to);
  return {
    roomId,
    sender,
    from,
    to,
    type: normalizeTypeList(input?.type),
  };
}

export function hasActiveFilters(filters = {}) {
  const f = normalizeFilters(filters);
  return Boolean(f.roomId || f.sender || f.from !== null || f.to !== null || f.type.length);
}

export function parseSearchHash(hash = "") {
  const raw = String(hash ?? "").replace(/^#/, "");
  if (raw !== "/search" && !raw.startsWith("/search?")) return null;
  const index = raw.indexOf("?");
  const params = new URLSearchParams(index >= 0 ? raw.slice(index + 1) : "");
  const q = String(params.get("q") ?? "").trim();
  const filters = normalizeFilters({
    roomId: params.get("room") ?? params.get("roomId") ?? "",
    sender: params.get("sender") ?? "",
    from: params.get("from") ?? "",
    to: params.get("to") ?? "",
    type: params.get("type") ?? "",
  });
  return { q, filters };
}

export function buildSearchHash({ q = "", filters = {} } = {}) {
  const f = normalizeFilters(filters);
  const parts = [];
  const add = (key, value) => {
    if (value === null || value === undefined || value === "") return;
    parts.push(`${key}=${encodeURIComponent(String(value))}`);
  };
  add("q", String(q ?? "").trim());
  add("room", f.roomId);
  add("sender", f.sender);
  add("from", f.from);
  add("to", f.to);
  if (f.type.length) add("type", f.type.join(","));
  return parts.length ? `#/search?${parts.join("&")}` : "#/search";
}

export function readSearchHistory(storage = globalThis.localStorage) {
  try {
    const raw = storage?.getItem?.(HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      storage?.removeItem?.(HISTORY_KEY);
      return [];
    }
    const out = [];
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const term = item.trim();
      if (!term || out.includes(term)) continue;
      out.push(term);
      if (out.length >= HISTORY_MAX) break;
    }
    return out;
  } catch {
    try {
      storage?.removeItem?.(HISTORY_KEY);
    } catch {
      // ignore storage failures
    }
    return [];
  }
}

export function writeSearchHistory(list, storage = globalThis.localStorage) {
  const clean = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (typeof item !== "string") continue;
    const term = item.trim();
    if (!term || clean.includes(term)) continue;
    clean.push(term);
    if (clean.length >= HISTORY_MAX) break;
  }
  try {
    storage?.setItem?.(HISTORY_KEY, JSON.stringify(clean));
  } catch {
    // localStorage may be unavailable; history is best-effort.
  }
  return clean;
}

export function addSearchHistory(term, storage = globalThis.localStorage) {
  const clean = String(term ?? "").trim();
  if (!clean) return readSearchHistory(storage);
  const existing = readSearchHistory(storage);
  return writeSearchHistory([clean, ...existing.filter((item) => item !== clean)], storage);
}

export function clearSearchHistory(storage = globalThis.localStorage) {
  try {
    storage?.removeItem?.(HISTORY_KEY);
  } catch {
    // ignore
  }
}

function startOfLocalDay(ts) {
  const d = new Date(ts);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
}

function endOfLocalDay(ts) {
  const d = new Date(ts);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999).getTime();
}

export function timePresetRange(preset, now = Date.now()) {
  if (preset === "today") return { from: startOfLocalDay(now), to: endOfLocalDay(now) };
  if (preset === "7d" || preset === "30d") {
    const days = preset === "7d" ? 7 : 30;
    const start = new Date(now);
    start.setDate(start.getDate() - (days - 1));
    return { from: startOfLocalDay(start.getTime()), to: endOfLocalDay(now) };
  }
  return { from: null, to: null };
}

export function localDateInputValue(ms) {
  if (ms === null || ms === undefined || ms === "") return "";
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return "";
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

export function dateRangeFromInputs(fromDate, toDate) {
  const parseDate = (value, endOfDay) => {
    const text = String(value ?? "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
    const [year, month, day] = text.split("-").map(Number);
    const d = new Date(year, month - 1, day);
    if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) return null;
    return endOfDay
      ? new Date(year, month - 1, day, 23, 59, 59, 999).getTime()
      : new Date(year, month - 1, day, 0, 0, 0, 0).getTime();
  };
  return { from: parseDate(fromDate, false), to: parseDate(toDate, true) };
}

export function presetForFilters(filters = {}, now = Date.now()) {
  const f = normalizeFilters(filters);
  if (f.from === null && f.to === null) return "all";
  for (const preset of ["today", "7d", "30d"]) {
    const range = timePresetRange(preset, now);
    if (f.from === range.from && f.to === range.to) return preset;
  }
  return "custom";
}

export function senderCandidates({ rooms = [], humans = [], agents = [], roomId = null } = {}) {
  let source;
  if (roomId) {
    const room = (rooms ?? []).find((item) => item.id === roomId);
    source = room?.members ?? [];
  } else {
    source = [...(humans ?? []), ...(agents ?? [])];
  }
  const seen = new Set();
  const out = [];
  for (const person of source) {
    const id = person?.id ?? person?.matrixId ?? null;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (!IDENTITY_RE.test(String(id))) continue;
    const local = String(id).slice(1).split(":")[0];
    const display = String(person.displayName || person.name || person.username || local).trim();
    out.push({
      id,
      label: display && display !== local ? `${display} (@${local})` : `@${local}`,
    });
  }
  out.sort((a, b) => a.label.localeCompare(b.label, "zh-CN"));
  return out;
}

export function filterSummary(filters = {}, rooms = []) {
  const f = normalizeFilters(filters);
  const parts = [];
  if (f.roomId) {
    const room = (rooms ?? []).find((item) => item.id === f.roomId);
    parts.push(`房间: ${room?.name || f.roomId}`);
  }
  if (f.sender) parts.push(`发送者: ${f.sender}`);
  if (f.from !== null || f.to !== null) {
    parts.push(
      `时间: ${f.from !== null ? localDateInputValue(f.from) : "最早"} ~ ${
        f.to !== null ? localDateInputValue(f.to) : "最新"
      }`,
    );
  }
  if (f.type.length) {
    parts.push(`类型: ${f.type.map((type) => CATEGORY_LABELS[type] || type).join("、")}`);
  }
  return parts;
}

export function categoryLabel(category) {
  return CATEGORY_LABELS[category] ?? "";
}

export function displayText(message) {
  if (!message) return "";
  const text = String(message.text ?? "");
  if (message.msgtype === "m.image") return `[图片] ${text}`.trim();
  if (message.msgtype === "m.audio") return `[音频] ${text}`.trim();
  if (message.msgtype === "m.video") return `[视频] ${text}`.trim();
  if (message.msgtype === "m.file") return `[文件] ${text}`.trim();
  return text;
}

export function degradedNotice(warnings = []) {
  const messages = [];
  for (const code of Array.isArray(warnings) ? warnings : []) {
    const message = WARNING_MESSAGES[code];
    if (message && !messages.includes(message)) messages.push(message);
  }
  return messages.join("；");
}

export function searchErrorMessage(error) {
  const code = String(error?.code || error?.message || "").trim();
  if (ERROR_MESSAGES[code]) return ERROR_MESSAGES[code];
  if (code === "room not found" || error?.status === 404) return "会话不存在或无权访问";
  if (error?.status === 429) return "搜索过于频繁，请稍后重试";
  return code || "搜索失败";
}
