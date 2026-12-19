import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DecentralizedHost } from "../decentralized/host.mjs";
import { createIdentity } from "../../engine/src/decentralized/crypto.mjs";
import { createRoomMessageEvent } from "../../engine/src/decentralized/room-log.mjs";

function descriptor(identity) {
  return {
    id: identity.id,
    kind: "user",
    publicKey: identity.publicKey,
    displayName: identity.name ?? "user",
  };
}

async function startHost({
  name,
  master = null,
  dataDir = null,
  fetchImpl = undefined,
  syncChunkBytes = undefined,
} = {}) {
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), "agent-im-sync-inc-"));
  const host = new DecentralizedHost({
    dataDir: dir,
    name,
    master,
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(syncChunkBytes ? { syncChunkBytes } : {}),
  });
  const endpoint = await host.listen({ port: 0, bind: "127.0.0.1" });
  return { host, dir, endpoint, ownedDir: !dataDir };
}

function cleanupHost(ctx) {
  return ctx.host.close().then(() => {
    if (ctx.ownedDir) rmSync(ctx.dir, { recursive: true, force: true });
  });
}

function snapshotEventCount(body) {
  let count = 0;
  for (const stream of ["orgs", "rooms", "tasks"]) {
    for (const list of Object.values(body?.[stream] ?? {})) count += Array.isArray(list) ? list.length : 0;
  }
  count += Array.isArray(body?.directory) ? body.directory.length : 0;
  return count;
}

test("incremental sync sends only unacknowledged events, converges, and persists cursors", async (t) => {
  const alice = createIdentity("user", { name: "Alice" });
  const bob = createIdentity("user", { name: "Bob" });
  const capture = [];
  const wrappedFetch = async (url, init) => {
    if (String(url).includes("/api/net/sync")) {
      capture.push({ body: String(init?.body ?? ""), bytes: Buffer.byteLength(init?.body ?? "") });
    }
    return fetch(url, init);
  };
  const a = await startHost({ name: "Inc A", master: alice });
  let b = await startHost({ name: "Inc B", master: bob, fetchImpl: wrappedFetch });
  t.after(async () => {
    await cleanupHost(a);
    await cleanupHost(b);
  });
  const orgId = a.host.createOrganization("Inc Org");
  const invite = a.host.createInvite(orgId, bob, { code: "424242" });
  await b.host.joinOrganization({ orgId, inviteId: invite.inviteId, code: "424242", endpoint: a.endpoint });
  const { roomId } = a.host.createRoom({
    name: "Inc room",
    tenantId: orgId,
    members: [descriptor(alice), descriptor(bob)],
  });
  await b.host.syncWithPeer(a.endpoint);
  assert.ok(b.host.roomState(roomId));
  a.host.sendRoomMessage(roomId, "first");
  await b.host.syncWithPeer(a.endpoint);
  assert.equal(b.host.roomState(roomId).messages.length, 1);

  // Steady-state sync: nothing new in either direction, so requests carry no
  // snapshot events and are tiny compared to the full export.
  capture.length = 0;
  const steady = await b.host.syncWithPeer(a.endpoint);
  assert.equal(steady.sync.incremental, true);
  assert.equal(capture.length >= 1, true);
  for (const item of capture) {
    const body = JSON.parse(item.body);
    assert.equal(snapshotEventCount(body), 0, "steady-state delta must not resend acknowledged events");
    assert.equal(body.sync.version, 2);
  }
  const fullBytes = Buffer.byteLength(JSON.stringify(a.host.exportSnapshot({ forHostId: b.host.hostId })));
  assert.ok(
    Math.max(...capture.map((item) => item.bytes)) < fullBytes / 2,
    "incremental request must be smaller than the full snapshot",
  );

  // One new event on A: B's request stays empty, A's response is a delta.
  a.host.sendRoomMessage(roomId, "second");
  const delta = await b.host.syncWithPeer(a.endpoint);
  assert.equal(delta.rooms.accepted.length, 1, "only the new room event is accepted");
  assert.equal(delta.rooms.rejected.length, 0, "no duplicate history is resent");
  assert.deepEqual(
    b.host.roomState(roomId).messages.map((m) => m.text),
    ["first", "second"],
  );

  // Acks/cursors survive a host restart: no full resend after reopening.
  const dirB = b.dir;
  const ownB = b.ownedDir;
  await b.host.close();
  b = await startHost({ name: "Inc B", dataDir: dirB, fetchImpl: wrappedFetch });
  b.ownedDir = ownB;
  capture.length = 0;
  const afterRestart = await b.host.syncWithPeer(a.endpoint);
  assert.equal(afterRestart.rooms.accepted.length, 0);
  for (const item of capture) {
    assert.equal(snapshotEventCount(JSON.parse(item.body)), 0, "persisted cursor avoids full resend");
  }
});

test("oversized sync snapshots are chunked below 4MiB and raw >4MiB bodies return 413", async (t) => {
  const alice = createIdentity("user", { name: "Chunk Alice" });
  const bob = createIdentity("user", { name: "Chunk Bob" });
  const capture = [];
  const wrappedFetch = async (url, init) => {
    if (String(url).includes("/api/net/sync")) {
      capture.push({ bytes: Buffer.byteLength(init?.body ?? "") });
    }
    return fetch(url, init);
  };
  const a = await startHost({ name: "Chunk A", master: alice, fetchImpl: wrappedFetch });
  const b = await startHost({ name: "Chunk B", master: bob });
  t.after(async () => {
    await cleanupHost(a);
    await cleanupHost(b);
  });
  const orgId = a.host.createOrganization("Chunk Org");
  const invite = a.host.createInvite(orgId, bob, { code: "434343" });
  await b.host.joinOrganization({ orgId, inviteId: invite.inviteId, code: "434343", endpoint: a.endpoint });
  const { roomId } = a.host.createRoom({
    name: "Big room",
    tenantId: orgId,
    members: [descriptor(alice), descriptor(bob)],
  });

  // Append enough valid room events directly to exceed the 4MiB snapshot cap
  // without paying for one full state save per message.
  const eventsMap = a.host.roomEvents.get(roomId);
  const baseState = a.host.roomState(roomId);
  let lamport = Number(baseState.lamport) || 0;
  let heads = baseState.heads ?? [];
  const text = "x".repeat(20000);
  const eventCount = 230;
  for (let i = 0; i < eventCount; i += 1) {
    const state = { roomId, lamport, heads, members: baseState.members };
    const event = createRoomMessageEvent(alice, state, { text }, { ts: Date.now() + i });
    eventsMap.set(event.id, event);
    lamport = event.lamport;
    heads = [event.id];
  }
  const fullSnapshotBytes = Buffer.byteLength(
    JSON.stringify(a.host.exportSnapshot({ forHostId: b.host.hostId })),
  );
  assert.ok(
    fullSnapshotBytes > 4 * 1024 * 1024,
    `full snapshot should exceed 4MiB (got ${fullSnapshotBytes})`,
  );

  // A is the sender of the >4MiB snapshot: its outgoing sync must be split
  // into multiple request bodies, each under the 4MiB cap.
  const result = await a.host.syncWithPeer(b.endpoint);
  assert.equal(result.sync.incremental, true);
  assert.ok(capture.length >= 2, `expected chunked sync, got ${capture.length} request(s)`);
  for (const item of capture) {
    assert.ok(item.bytes <= 4 * 1024 * 1024, `chunk ${item.bytes} must stay under the 4MiB body cap`);
  }
  assert.equal(b.host.roomState(roomId).messages.length, eventCount);

  // A raw request above the body cap is rejected explicitly with 413.
  const oversized = await fetch(`${a.endpoint}/api/net/sync`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "a".repeat(4 * 1024 * 1024 + 100),
  });
  assert.equal(oversized.status, 413);
  const payload = await oversized.json();
  assert.match(String(payload.error ?? ""), /too large.*4194304/);
});
