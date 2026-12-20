import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_ROOM_DRAFT_CHARS,
  ROOM_DRAFT_STORAGE_PREFIX,
  readRoomDraft,
  removeRoomDraft,
  roomDraftKey,
  writeRoomDraft,
} from "../../web/src/room-drafts.mjs";

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem(key) {
      return data.has(key) ? data.get(key) : null;
    },
    setItem(key, value) {
      data.set(key, String(value));
    },
    removeItem(key) {
      data.delete(key);
    },
  };
}

test("room drafts persist per room and per human, and clear on explicit removal", () => {
  const storage = memoryStorage();
  const alice = "human-a";
  const bob = "human-b";
  assert.equal(readRoomDraft("room-a", alice, storage), "");
  writeRoomDraft("room-a", "草稿 A", alice, storage);
  writeRoomDraft("room-b", "draft B", alice, storage);
  writeRoomDraft("room-a", "bob draft", bob, storage);

  assert.equal(readRoomDraft("room-a", alice, storage), "草稿 A");
  assert.equal(readRoomDraft("room-b", alice, storage), "draft B");
  assert.equal(readRoomDraft("room-a", bob, storage), "bob draft");
  assert.equal(readRoomDraft("room-b", bob, storage), "");
  assert.equal(storage.data.size, 3);
  assert.ok(
    [...storage.data.keys()].every((key) => key.startsWith(ROOM_DRAFT_STORAGE_PREFIX)),
    JSON.stringify([...storage.data.keys()]),
  );
  assert.equal(
    roomDraftKey("room-a", alice),
    `${ROOM_DRAFT_STORAGE_PREFIX}${encodeURIComponent(alice)}:${encodeURIComponent("room-a")}`,
  );

  // Clearing text deletes only that room/human draft.
  writeRoomDraft("room-a", "", alice, storage);
  assert.equal(readRoomDraft("room-a", alice, storage), "");
  assert.equal(readRoomDraft("room-b", alice, storage), "draft B");
  assert.equal(readRoomDraft("room-a", bob, storage), "bob draft");
  assert.equal(storage.data.has(roomDraftKey("room-a", alice)), false);

  removeRoomDraft("room-b", alice, storage);
  assert.equal(readRoomDraft("room-b", alice, storage), "");
  assert.equal(storage.data.size, 1);

  storage.setItem(roomDraftKey("room-empty", alice), "");
  assert.equal(readRoomDraft("room-empty", alice, storage), "");
});

test("room drafts cap stored text and survive a fresh reader using the same storage", () => {
  const storage = memoryStorage();
  const long = "x".repeat(MAX_ROOM_DRAFT_CHARS + 25);
  const stored = writeRoomDraft("room-cap", long, "human-a", storage);
  assert.equal(stored.length, MAX_ROOM_DRAFT_CHARS);
  assert.equal(readRoomDraft("room-cap", "human-a", storage).length, MAX_ROOM_DRAFT_CHARS);
  assert.equal(readRoomDraft("room-cap", "human-a", storage), long.slice(0, MAX_ROOM_DRAFT_CHARS));

  writeRoomDraft("room-reload", "line one\nline two", "human-a", storage);
  const reopened = memoryStorage(Object.fromEntries(storage.data.entries()));
  assert.equal(readRoomDraft("room-reload", "human-a", reopened), "line one\nline two");
  assert.equal(readRoomDraft("room-missing", "human-a", reopened), "");
  assert.equal(readRoomDraft("", "human-a", reopened), "");
  writeRoomDraft("", "ignored", "human-a", reopened);
  assert.equal(storage.data.has(roomDraftKey("", "human-a")), false);
});

test("room drafts safely degrade when storage throws and keep in-memory fallback", () => {
  const broken = {
    getItem() {
      throw new Error("storage blocked");
    },
    setItem() {
      throw new Error("quota exceeded");
    },
    removeItem() {
      throw new Error("storage blocked");
    },
  };
  assert.doesNotThrow(() => writeRoomDraft("room-offline", "kept in memory", "human-a", broken));
  assert.equal(readRoomDraft("room-offline", "human-a", broken), "kept in memory");
  assert.doesNotThrow(() => writeRoomDraft("room-offline", "", "human-a", broken));
  assert.equal(readRoomDraft("room-offline", "human-a", broken), "");

  const quotaStorage = {
    value: null,
    getItem() {
      return this.value;
    },
    setItem() {
      throw new Error("QuotaExceededError");
    },
    removeItem() {
      this.value = null;
    },
  };
  assert.doesNotThrow(() => writeRoomDraft("room-quota", "memory fallback", "human-a", quotaStorage));
  assert.equal(readRoomDraft("room-quota", "human-a", quotaStorage), "memory fallback");
  removeRoomDraft("room-quota", "human-a", quotaStorage);
  assert.equal(readRoomDraft("room-quota", "human-a", quotaStorage), "");
});
