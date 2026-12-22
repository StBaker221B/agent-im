// Pure helpers for R-SEARCH-01 S1 (`GET /api/search`).
// No IO and no store access: parameter parsing, classification, matching,
// cursor encoding/decoding, and page merging live here so they can be unit tested.

import { createHash } from "node:crypto";

export const SEARCH_LIMIT_DEFAULT = 50;
export const SEARCH_LIMIT_MAX = 100;
export const HARD_RESULTS_MAX = 100;
export const SCAN_SUPPLEMENT_MAX = 20;
export const MATRIX_UPSTREAM_MAX_CALLS = 4;
export const MATRIX_DEADLINE_MS = 2000;
export const SCAN_PAGES_MAX = 5;
export const SCAN_ROOMS_MAX = 50;
export const SCAN_CONCURRENCY = 4;
export const SCAN_DEADLINE_MS = 1500;
export const SEARCH_RATE_LIMIT = 120;
export const SEARCH_CONCURRENCY = 2;
export const CURSOR_MAX_LEN = 4096;
export const QUERY_MAX_LEN = 256;
// S0 V1 on Tuwunel 2.0.0 confirmed order_by:"recent" + next_batch pagination.
export const MATRIX_ORDER_RECENT = true;

export const SEARCH_TYPES = Object.freeze(["text", "task", "approval", "request", "attachment"]);
const REQUEST_INTENTS = new Set(["tool_request", "room_request"]);
const APPROVAL_INTENTS = new Set(["ask_human", "proposal", "decision"]);
const ATTACHMENT_MSGTYPES = new Set(["m.image", "m.file", "m.audio", "m.video"]);
const SENDER_RE = /^@[^:\s]+:\S+$/;
const CURSOR_RE = /^[A-Za-z0-9_-]+$/;

function paramOf(params, name) {
  if (!params) return null;
  if (typeof params.get === "function") return params.get(name);
  if (typeof params === "object") {
    const value = params[name];
    return Array.isArray(value) ? (value[0] ?? null) : (value ?? null);
  }
  return null;
}

function clampInt(raw, fallback, min, max) {
  if (raw === null || raw === undefined || String(raw).trim() === "") return fallback;
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n)) return fallback;
  if (n === 0) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function parseTime(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return { ok: true, value: null };
  if (!/^\d+$/.test(value)) return { ok: false };
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) return { ok: false };
  return { ok: true, value: n };
}

/**
 * Validate and normalize non-roomId query parameters.
 * Returns { ok: true, query } or { ok: false, code }.
 */
export function parseSearchQuery(params) {
  const q = String(paramOf(params, "q") ?? "").trim();
  if ([...q].length > QUERY_MAX_LEN) return { ok: false, code: "invalid_query" };

  const senderRaw = String(paramOf(params, "sender") ?? "").trim();
  let sender = null;
  if (senderRaw) {
    if (senderRaw.length > 255 || !SENDER_RE.test(senderRaw)) {
      return { ok: false, code: "invalid_sender" };
    }
    sender = senderRaw;
  }

  const fromParsed = parseTime(paramOf(params, "from"));
  const toParsed = parseTime(paramOf(params, "to"));
  if (!fromParsed.ok || !toParsed.ok) return { ok: false, code: "invalid_time_range" };
  const from = fromParsed.value;
  const to = toParsed.value;
  if (from !== null && to !== null && from > to) return { ok: false, code: "invalid_time_range" };

  const typeRaw = String(paramOf(params, "type") ?? "").trim();
  let types = [];
  if (typeRaw && typeRaw.toLowerCase() !== "all") {
    const tokens = typeRaw
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
    if (tokens.includes("all")) {
      if (tokens.length > 1) return { ok: false, code: "invalid_type" };
      types = [];
    } else {
      for (const token of tokens) {
        if (!SEARCH_TYPES.includes(token)) return { ok: false, code: "invalid_type" };
      }
      types = [...new Set(tokens)];
    }
  }

  const cursorRaw = String(paramOf(params, "cursor") ?? "").trim();
  const cursor = cursorRaw || null;
  if (cursor && cursor.length > CURSOR_MAX_LEN) return { ok: false, code: "invalid_cursor" };

  const limit = clampInt(paramOf(params, "limit"), SEARCH_LIMIT_DEFAULT, 1, SEARCH_LIMIT_MAX);
  const pages = clampInt(paramOf(params, "pages"), 1, 1, SCAN_PAGES_MAX);
  return {
    ok: true,
    query: { q, sender, from, to, types, cursor, limit, pages },
  };
}

export function normalizeSearchText(value) {
  return String(value ?? "")
    .normalize("NFC")
    .toLowerCase();
}

export function matchesSearch(message, term) {
  const needle = normalizeSearchText(term);
  if (!needle) return false;
  return normalizeSearchText(message?.text).includes(needle);
}

function nonEmpty(value) {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return Boolean(value);
}

/** Mutually exclusive category, evaluated in priority order. */
export function classifyMessage(message) {
  const msg = message ?? {};
  const hasUrl = typeof msg.url === "string" ? msg.url.trim().length > 0 : Boolean(msg.url);
  if (hasUrl || ATTACHMENT_MSGTYPES.has(msg.msgtype) || nonEmpty(msg.fileInfo)) {
    return "attachment";
  }
  if (REQUEST_INTENTS.has(msg.intent)) return "request";
  if (APPROVAL_INTENTS.has(msg.intent) || nonEmpty(msg.question) || nonEmpty(msg.options)) {
    return "approval";
  }
  if (nonEmpty(msg.taskId) || msg.intent === "task") return "task";
  return "text";
}

export function messageMatchesFilters(message, filters = {}, clearedAt = 0) {
  const createdAt = Number(message?.createdAt ?? 0) || 0;
  if (createdAt <= (Number(clearedAt) || 0)) return false;
  if (filters.sender && message?.sender !== filters.sender) return false;
  if (filters.from !== null && filters.from !== undefined && createdAt < filters.from) return false;
  if (filters.to !== null && filters.to !== undefined && createdAt > filters.to) return false;
  if (Array.isArray(filters.types) && filters.types.length > 0) {
    if (!filters.types.includes(classifyMessage(message))) return false;
  }
  return true;
}

export function resultKey(item) {
  const roomId = item?.room?.id ?? item?.roomId ?? "";
  const messageId = item?.message?.id ?? item?.id ?? "";
  return roomId && messageId ? `${roomId}|${messageId}` : "";
}

export function compareTimeKeysDesc(a, b) {
  const at = Number(a?.[0] ?? 0) || 0;
  const bt = Number(b?.[0] ?? 0) || 0;
  if (at !== bt) return bt - at;
  const ai = String(a?.[1] ?? "");
  const bi = String(b?.[1] ?? "");
  if (ai === bi) return 0;
  return ai < bi ? 1 : -1;
}

export function compareResultsDesc(a, b) {
  return compareTimeKeysDesc(
    [Number(a?.message?.createdAt ?? 0) || 0, String(a?.message?.id ?? "")],
    [Number(b?.message?.createdAt ?? 0) || 0, String(b?.message?.id ?? "")],
  );
}

export function sortResults(results = []) {
  return [...results].sort(compareResultsDesc);
}

export function isOlderThan(timeKey, boundary) {
  if (!Array.isArray(boundary) || boundary.length < 2) return true;
  const t = Number(timeKey?.[0] ?? 0) || 0;
  const id = String(timeKey?.[1] ?? "");
  const bt = Number(boundary[0]) || 0;
  const bid = String(boundary[1] ?? "");
  return t < bt || (t === bt && id < bid);
}

export function messageTimeKey(item) {
  return [Number(item?.message?.createdAt ?? 0) || 0, String(item?.message?.id ?? "")];
}

export function fingerprintFor({
  principalKey,
  tenantId,
  q,
  roomId = null,
  sender = null,
  from = null,
  to = null,
  types = [],
} = {}) {
  const typeCsv = Array.isArray(types) ? [...types].sort().join(",") : String(types ?? "");
  const payload = [
    principalKey ?? "",
    tenantId ?? "default",
    q ?? "",
    roomId ?? "",
    sender ?? "",
    from ?? "",
    to ?? "",
    typeCsv,
  ].join("\n");
  return createHash("sha256").update(payload, "utf8").digest().subarray(0, 16).toString("base64url");
}

export function encodeCursor(cursor) {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function validTimeKey(value) {
  return (
    Array.isArray(value) &&
    value.length >= 2 &&
    typeof value[0] === "number" &&
    Number.isFinite(value[0]) &&
    value[0] >= 0 &&
    typeof value[1] === "string" &&
    value[1].length > 0
  );
}

/** Decode the composite cursor. Malformed / unknown versions return {ok:false}. */
export function decodeCursor(raw) {
  const text = String(raw ?? "").trim();
  if (!text || text.length > CURSOR_MAX_LEN || !CURSOR_RE.test(text)) {
    return { ok: false, code: "invalid_cursor" };
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
  } catch {
    return { ok: false, code: "invalid_cursor" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, code: "invalid_cursor" };
  }
  if (parsed.v !== 1 || typeof parsed.fp !== "string" || !parsed.fp) {
    return { ok: false, code: "invalid_cursor" };
  }
  if (parsed.mode === "m") {
    if (typeof parsed.bs !== "string" || !parsed.bs || parsed.bs.length > 2048) {
      return { ok: false, code: "invalid_cursor" };
    }
    if (parsed.bt !== undefined && !validTimeKey(parsed.bt)) {
      return { ok: false, code: "invalid_cursor" };
    }
    if (
      parsed.rx !== undefined &&
      (!Array.isArray(parsed.rx) ||
        parsed.rx.length > SCAN_SUPPLEMENT_MAX ||
        parsed.rx.some((item) => typeof item !== "string" || !item || item.length > 512))
    ) {
      return { ok: false, code: "invalid_cursor" };
    }
    return {
      ok: true,
      cursor: {
        v: 1,
        fp: parsed.fp,
        mode: "m",
        bs: parsed.bs,
        ...(parsed.bt ? { bt: [parsed.bt[0], parsed.bt[1]] } : {}),
        ...(parsed.rx ? { rx: [...parsed.rx] } : {}),
      },
    };
  }
  if (parsed.mode === "s") {
    if (!validTimeKey(parsed.sk)) return { ok: false, code: "invalid_cursor" };
    return { ok: true, cursor: { v: 1, fp: parsed.fp, mode: "s", sk: [parsed.sk[0], parsed.sk[1]] } };
  }
  return { ok: false, code: "invalid_cursor" };
}

// Legacy raw Matrix next_batch cursors returned by the pre-S1 handler were
// numeric on Tuwunel (e.g. "331"); also accept simple "<letters>-<digits>"
// sync tokens from test/local mocks. Never run a local scan for a legacy cursor.
export function isLegacyCursor(raw) {
  return /^(?:\d{1,256}|[A-Za-z]{1,64}-\d{1,64})$/.test(String(raw ?? "").trim());
}

export function orderRoomsForScan(rooms = [], maxRooms = SCAN_ROOMS_MAX) {
  const sorted = [...rooms].sort((a, b) => {
    const score = (room) => {
      const reads = room?.readBy && typeof room.readBy === "object" ? Object.values(room.readBy) : [];
      const readMax = reads.reduce((max, value) => Math.max(max, Number(value) || 0), 0);
      return Math.max(Number(room?.lastReadTs) || 0, readMax, Number(room?.createdAt) || 0);
    };
    return score(b) - score(a);
  });
  const limit = Math.max(1, Number(maxRooms) || SCAN_ROOMS_MAX);
  return { rooms: sorted.slice(0, limit), truncated: sorted.length > limit };
}

/**
 * Merge home-page Matrix hits with bounded scan supplement hits.
 * Matrix entries always win; scan versions replace same-key messages; extra
 * scan hits only fill remaining room up to hardMax.
 */
export function mergeHomePage({
  matrixHits = [],
  scanHits = [],
  hardMax = HARD_RESULTS_MAX,
  supplementMax = SCAN_SUPPLEMENT_MAX,
} = {}) {
  const matrixSorted = sortResults(matrixHits);
  const matrixByKey = new Map();
  for (const item of matrixSorted) {
    const key = resultKey(item);
    if (key && !matrixByKey.has(key)) matrixByKey.set(key, item);
  }
  const scanSorted = sortResults(scanHits);
  let capped = scanSorted.length > supplementMax;
  const supplementCandidates = scanSorted.slice(0, supplementMax);
  const deliveredSupplement = [];
  const extras = [];
  for (const hit of supplementCandidates) {
    const key = resultKey(hit);
    if (!key) continue;
    if (matrixByKey.has(key)) {
      const target = matrixByKey.get(key);
      target.room = hit.room ?? target.room;
      target.message = hit.message;
      target.category = hit.category ?? classifyMessage(hit.message);
      deliveredSupplement.push(hit);
    } else {
      extras.push(hit);
    }
  }
  const remaining = Math.max(0, Math.max(0, hardMax) - matrixSorted.length);
  const keptExtras = extras.slice(0, remaining);
  if (keptExtras.length < extras.length) capped = true;
  for (const hit of keptExtras) deliveredSupplement.push(hit);
  const results = sortResults([...matrixSorted, ...keptExtras]);
  const rx = [...new Set(deliveredSupplement.map(resultKey).filter(Boolean))].slice(0, supplementMax);
  let bt = null;
  for (const item of matrixSorted) {
    const key = messageTimeKey(item);
    if (!bt || isOlderThan(key, bt)) bt = key;
  }
  return { results, rx, bt, capped };
}

export function emptySearchResponse({ limit, pages, filters } = {}) {
  return {
    query: "",
    results: [],
    total: 0,
    totalExact: true,
    visible: 0,
    nextCursor: null,
    hasMore: false,
    pages: pages ?? 1,
    source: "matrix+scan",
    limit: limit ?? SEARCH_LIMIT_DEFAULT,
    degraded: false,
    filters: {
      roomId: filters?.roomId ?? null,
      sender: filters?.sender ?? null,
      from: filters?.from ?? null,
      to: filters?.to ?? null,
      type: Array.isArray(filters?.types) ? [...filters.types] : [],
    },
    warnings: [],
    scanned: { rooms: 0, pages: 0, events: 0 },
  };
}
