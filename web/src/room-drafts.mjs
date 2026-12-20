export const ROOM_DRAFT_STORAGE_PREFIX = "agentim.roomDraft.v1:";
export const MAX_ROOM_DRAFT_CHARS = 4000;

// Fallback when localStorage is unavailable, blocked, or full. Keeping the
// latest text in memory still preserves drafts across room switches in the
// current session and never blocks sending.
const memoryDrafts = new Map();

function resolveStorage(storage) {
  if (storage !== undefined) return storage;
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function normalizeDraft(text) {
  if (typeof text !== "string") return "";
  return text.length > MAX_ROOM_DRAFT_CHARS ? text.slice(0, MAX_ROOM_DRAFT_CHARS) : text;
}

export function roomDraftKey(roomId, humanId = "") {
  return `${ROOM_DRAFT_STORAGE_PREFIX}${encodeURIComponent(String(humanId ?? ""))}:${encodeURIComponent(String(roomId ?? ""))}`;
}

export function readRoomDraft(roomId, humanId = "", storage = undefined) {
  if (!roomId) return "";
  const key = roomDraftKey(roomId, humanId);
  const store = resolveStorage(storage);
  let raw = null;
  let readable = false;
  try {
    if (store) {
      raw = store.getItem(key);
      readable = true;
    }
  } catch {
    readable = false;
  }
  if (readable && typeof raw === "string" && raw.length > 0) {
    const draft = normalizeDraft(raw);
    if (draft) memoryDrafts.set(key, { value: draft, persisted: true });
    else memoryDrafts.delete(key);
    return draft;
  }
  if (readable && typeof raw === "string") {
    memoryDrafts.delete(key);
    return "";
  }
  const fallback = memoryDrafts.get(key);
  if (fallback && (!fallback.persisted || !readable)) return fallback.value;
  if (readable && raw === null) memoryDrafts.delete(key);
  return "";
}

export function writeRoomDraft(roomId, text, humanId = "", storage = undefined) {
  if (!roomId) return "";
  const draft = normalizeDraft(text);
  if (!draft) {
    removeRoomDraft(roomId, humanId, storage);
    return "";
  }
  const key = roomDraftKey(roomId, humanId);
  const store = resolveStorage(storage);
  let persisted = false;
  try {
    if (store) {
      store.setItem(key, draft);
      persisted = true;
    }
  } catch {
    persisted = false;
  }
  memoryDrafts.set(key, { value: draft, persisted });
  return draft;
}

export function removeRoomDraft(roomId, humanId = "", storage = undefined) {
  if (!roomId) return;
  const key = roomDraftKey(roomId, humanId);
  memoryDrafts.delete(key);
  try {
    resolveStorage(storage)?.removeItem(key);
  } catch {
    // Storage may be unavailable; the in-memory entry is already removed.
  }
}
