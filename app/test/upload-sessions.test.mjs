import test from "node:test";
import assert from "node:assert/strict";
import { UploadSessionStore } from "../upload-sessions.mjs";

test("upload session store sweeps expired sessions on a timer", async () => {
  let clock = 1_000;
  const store = new UploadSessionStore({
    ttlMs: 1_000,
    sweepMs: 50,
    maxSessions: 5,
    maxPerUser: 5,
    now: () => clock,
  });
  try {
    const created = store.create({ id: "old", senderId: "alice", roomId: "r" });
    assert.equal(created.ok, true);
    assert.equal(store.size, 1);
    clock = 3_000;
    // No API call here: the periodic sweep must prune without traffic.
    await new Promise((resolve) => setTimeout(resolve, 160));
    assert.equal(store.size, 0, "timer prunes expired sessions");
  } finally {
    store.close();
  }
});

test("upload session store enforces per-user and total quotas without evicting others", () => {
  const store = new UploadSessionStore({
    ttlMs: 60_000,
    sweepMs: 60_000,
    maxSessions: 3,
    maxPerUser: 2,
    now: () => 1_000,
  });
  try {
    assert.equal(store.create({ id: "a1", senderId: "alice", roomId: "r" }).ok, true);
    assert.equal(store.create({ id: "a2", senderId: "alice", roomId: "r" }).ok, true);
    const thirdAlice = store.create({ id: "a3", senderId: "alice", roomId: "r" });
    assert.equal(thirdAlice.ok, false);
    assert.equal(thirdAlice.status, 429);
    assert.ok(store.get("a1"));
    assert.ok(store.get("a2"));

    assert.equal(store.create({ id: "b1", senderId: "bob", roomId: "r" }).ok, true);
    const carol = store.create({ id: "c1", senderId: "carol", roomId: "r" });
    assert.equal(carol.ok, false);
    assert.equal(carol.status, 429);
    assert.equal(store.size, 3);
    // Existing sessions (including another user's) are never evicted by a
    // rejected/new session.
    assert.ok(store.get("a1"));
    assert.ok(store.get("a2"));
    assert.ok(store.get("b1"));

    store.delete("a1");
    assert.equal(store.create({ id: "c2", senderId: "carol", roomId: "r" }).ok, true);
    assert.ok(store.get("b1"));
    assert.equal(store.size, 3);
  } finally {
    store.close();
  }
});
