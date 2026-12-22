// Pure state/geometry helpers for the three-pane right panel
// (R-UI-THREEPANE-01 S1). No DOM/React dependencies so node tests can import
// them directly and browser code can share the exact same rules.

export const PANEL_TYPES = Object.freeze(["thread", "activity", "message", "file", "search"]);

export const PANEL_DEFAULTS = Object.freeze({
  width: 380,
  minWidth: 320,
  maxWidth: 560,
});

export const PANEL_STORAGE_KEY = "agentim.rightPanel.width";

export const PANEL_BREAKPOINTS = Object.freeze({
  docked: 1120,
  sheet: 860,
});

const SIDEBAR_WIDTH = 328;
const RESIZER_WIDTH = 6;
const MIN_CHAT_WIDTH = 380;

function isPanelType(type) {
  return PANEL_TYPES.includes(type);
}

export function emptyPanelState() {
  return { open: false, tabs: [], activeTabId: null };
}

function normalizeState(state) {
  if (!state || typeof state !== "object") return emptyPanelState();
  const seen = new Set();
  const tabs = [];
  for (const tab of Array.isArray(state.tabs) ? state.tabs : []) {
    const type = tab?.type;
    if (!isPanelType(type) || seen.has(type)) continue;
    seen.add(type);
    tabs.push({ type, payload: tab.payload && typeof tab.payload === "object" ? tab.payload : {} });
  }
  if (!tabs.length) return emptyPanelState();
  const activeTabId = tabs.some((tab) => tab.type === state.activeTabId) ? state.activeTabId : tabs[0].type;
  return { open: state.open !== false, tabs, activeTabId };
}

/** Open (or replace+activate) one content tab. Tabs are single-instance by type. */
export function openPanelTab(state, type, payload = {}) {
  if (!isPanelType(type)) return normalizeState(state);
  const current = normalizeState(state);
  const nextPayload = payload && typeof payload === "object" ? payload : {};
  const index = current.tabs.findIndex((tab) => tab.type === type);
  const nextTabs =
    index >= 0
      ? current.tabs.map((tab, tabIndex) => (tabIndex === index ? { type, payload: nextPayload } : tab))
      : [...current.tabs, { type, payload: nextPayload }];
  return { open: true, tabs: nextTabs, activeTabId: type };
}

/** Close one tab: active close activates the right neighbor, else the left neighbor. */
export function closePanelTab(state, type) {
  const current = normalizeState(state);
  const index = current.tabs.findIndex((tab) => tab.type === type);
  if (index < 0) return current;
  const nextTabs = current.tabs.filter((tab) => tab.type !== type);
  if (!nextTabs.length) return emptyPanelState();
  let nextActive = current.activeTabId;
  if (current.activeTabId === type) {
    const rightNeighbor = nextTabs[index] ?? null;
    const leftNeighbor = nextTabs[index - 1] ?? null;
    nextActive = (rightNeighbor ?? leftNeighbor).type;
  }
  return { open: current.open, tabs: nextTabs, activeTabId: nextActive };
}

export function selectPanelTab(state, type) {
  const current = normalizeState(state);
  if (!isPanelType(type) || !current.tabs.some((tab) => tab.type === type)) return current;
  return { ...current, activeTabId: type };
}

export function collapsePanel(state) {
  return { ...normalizeState(state), open: false };
}

export function expandPanel(state) {
  const current = normalizeState(state);
  if (!current.tabs.length) return current;
  return { ...current, open: true, activeTabId: current.activeTabId ?? current.tabs[0].type };
}

export function clampPanelWidth(
  value,
  {
    minWidth = PANEL_DEFAULTS.minWidth,
    maxWidth = PANEL_DEFAULTS.maxWidth,
    fallback = PANEL_DEFAULTS.width,
  } = {},
) {
  if (
    value === null ||
    value === undefined ||
    typeof value === "boolean" ||
    (typeof value === "string" && value.trim() === "")
  ) {
    return fallback;
  }
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  const min = Number.isFinite(Number(minWidth)) ? Number(minWidth) : PANEL_DEFAULTS.minWidth;
  const max = Number.isFinite(Number(maxWidth)) ? Number(maxWidth) : PANEL_DEFAULTS.maxWidth;
  const upper = Math.max(min, max);
  return Math.min(upper, Math.max(min, numeric));
}

export function loadPanelWidth(storage = globalThis.localStorage) {
  try {
    const raw = storage?.getItem?.(PANEL_STORAGE_KEY);
    if (raw === null || raw === undefined || String(raw).trim() === "") return PANEL_DEFAULTS.width;
    const numeric = Number(raw);
    if (!Number.isFinite(numeric)) return PANEL_DEFAULTS.width;
    return clampPanelWidth(numeric);
  } catch {
    return PANEL_DEFAULTS.width;
  }
}

export function savePanelWidth(width, storage = globalThis.localStorage) {
  const clamped = clampPanelWidth(width);
  try {
    storage?.setItem?.(PANEL_STORAGE_KEY, String(Math.round(clamped)));
  } catch {
    // localStorage unavailable (private mode/quota): keep in-memory value
  }
  return Math.round(clamped);
}

/**
 * Largest usable docked width while keeping the main chat >= minChatWidth:
 * clamp(viewport - sidebar - resizer - minChat, 320, 560).
 */
export function effectiveMaxWidth(
  viewportWidth,
  {
    sidebarWidth = SIDEBAR_WIDTH,
    resizerWidth = RESIZER_WIDTH,
    minChatWidth = MIN_CHAT_WIDTH,
    minWidth = PANEL_DEFAULTS.minWidth,
    maxWidth = PANEL_DEFAULTS.maxWidth,
  } = {},
) {
  const viewport = Number(viewportWidth);
  const min = Number.isFinite(Number(minWidth)) ? Number(minWidth) : PANEL_DEFAULTS.minWidth;
  const max = Math.max(min, Number.isFinite(Number(maxWidth)) ? Number(maxWidth) : PANEL_DEFAULTS.maxWidth);
  if (!Number.isFinite(viewport)) return max;
  const candidate = viewport - Number(sidebarWidth) - Number(resizerWidth) - Number(minChatWidth);
  return Math.max(min, Math.min(max, candidate));
}

export function effectivePanelWidth(storedWidth, viewportWidth, opts = {}) {
  const {
    minWidth = PANEL_DEFAULTS.minWidth,
    maxWidth = PANEL_DEFAULTS.maxWidth,
    fallback = PANEL_DEFAULTS.width,
  } = opts;
  const clampedStored = clampPanelWidth(storedWidth, { minWidth, maxWidth, fallback });
  const max = effectiveMaxWidth(viewportWidth, { ...opts, minWidth, maxWidth });
  return Math.min(max, Math.max(minWidth, clampedStored));
}

export function stepPanelWidth(currentWidth, delta, viewportWidth, opts = {}) {
  const {
    minWidth = PANEL_DEFAULTS.minWidth,
    maxWidth = PANEL_DEFAULTS.maxWidth,
    fallback = PANEL_DEFAULTS.width,
  } = opts;
  const base = clampPanelWidth(currentWidth, { minWidth, maxWidth, fallback });
  const max = effectiveMaxWidth(viewportWidth, { ...opts, minWidth, maxWidth });
  const next = base + (Number(delta) || 0);
  return Math.min(max, Math.max(minWidth, next));
}

/**
 * Coalesce pointermove width updates to at most one DOM apply per animation
 * frame. The drag path uses this so host/content components never re-render
 * while the pointer moves; flush() applies the latest pending width
 * synchronously on pointerup before the committed React update.
 */
export function createDragWidthScheduler({ apply, scheduleFrame, cancelFrame } = {}) {
  if (typeof apply !== "function") throw new TypeError("createDragWidthScheduler requires apply");
  const schedule =
    scheduleFrame ??
    ((callback) => (typeof requestAnimationFrame === "function" ? requestAnimationFrame(callback) : null));
  const cancel =
    cancelFrame ??
    ((handle) => {
      if (handle != null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(handle);
    });
  let frame = null;
  let pending = null;
  let disposed = false;

  const run = () => {
    frame = null;
    if (disposed) return;
    const next = pending;
    pending = null;
    if (next != null) apply(next);
  };

  return {
    schedule(width) {
      if (disposed) return;
      pending = width;
      if (frame != null) return;
      const handle = schedule(run);
      frame = handle == null ? null : handle;
      // Fallback environments without rAF apply immediately instead of dropping.
      if (frame == null) run();
    },
    flush() {
      if (disposed) return;
      if (frame != null) {
        cancel(frame);
        frame = null;
      }
      const next = pending;
      pending = null;
      if (next != null) apply(next);
    },
    cancel() {
      if (frame != null) {
        cancel(frame);
        frame = null;
      }
      pending = null;
    },
    dispose() {
      this.cancel();
      disposed = true;
    },
    pending() {
      return pending;
    },
  };
}

export function panelLayoutMode(viewportWidth) {
  const width = Number(viewportWidth);
  if (!Number.isFinite(width)) return "docked";
  if (width >= PANEL_BREAKPOINTS.docked) return "docked";
  if (width > PANEL_BREAKPOINTS.sheet) return "overlay";
  return "sheet";
}

const BLOCKED_MIME = new Set(["text/html", "application/xhtml+xml", "image/svg+xml"]);
const BLOCKED_EXT = new Set([".html", ".htm", ".xhtml", ".svg"]);
const TEXT_MIME = new Set(["application/json", "application/xml", "application/yaml", "application/x-yaml"]);
const TEXT_EXT = new Set([
  ".md",
  ".markdown",
  ".txt",
  ".log",
  ".json",
  ".csv",
  ".tsv",
  ".yaml",
  ".yml",
  ".xml",
  ".ini",
  ".conf",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".jsx",
  ".py",
  ".sh",
  ".ps1",
  ".sql",
  ".css",
  ".toml",
]);

function extensionOf(name) {
  const clean = String(name ?? "")
    .trim()
    .toLowerCase()
    .split(/[?#]/)[0];
  const dot = clean.lastIndexOf(".");
  return dot >= 0 ? clean.slice(dot) : "";
}

/**
 * Classify an m.file attachment for the preview panel (S2 contract, table in
 * design §7.5): HTML/SVG are never previewed, PDF uses iframe, text <=512KiB
 * renders as plain text, everything else falls back to download.
 */
export function resolvePreviewKind({
  mimetype = "",
  name = "",
  size = null,
  maxTextBytes = 512 * 1024,
} = {}) {
  const mime = String(mimetype ?? "")
    .trim()
    .toLowerCase()
    .split(";")[0]
    .trim();
  const ext = extensionOf(name);
  if (BLOCKED_MIME.has(mime) || BLOCKED_EXT.has(ext)) return "blocked";
  if (mime === "application/pdf" || ext === ".pdf") return "pdf";
  const numericSize = size === null || size === undefined || size === "" ? NaN : Number(size);
  if (Number.isFinite(numericSize) && numericSize > Number(maxTextBytes)) return "download-only";
  if (mime.startsWith("text/") || TEXT_MIME.has(mime) || TEXT_EXT.has(ext)) return "text";
  return "download-only";
}

export function isPreviewableKind(kind) {
  return kind === "text" || kind === "pdf";
}

/** Build the file-preview attachment payload from a messageView. */
export function attachmentFromMessage(message) {
  if (!message?.url) return null;
  const name = message.fileInfo?.name || message.text || "文件";
  return {
    url: message.url,
    name,
    mimetype: message.fileInfo?.mimetype ?? "",
    size: message.fileInfo?.size ?? null,
  };
}
