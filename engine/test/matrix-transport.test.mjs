import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { MatrixClient } from "../src/matrix-transport.mjs";

const API = "/_matrix/client/v3";

function startMock({ redaction = false } = {}) {
  const state = { sends: [], byTxn: new Map(), requests: [], searchRequests: [], presence: null };
  const msg = (id, body, ts, extra = {}) => ({
    type: "m.room.message",
    event_id: id,
    sender: "@admin:test",
    origin_server_ts: ts,
    content: { msgtype: "m.text", body, ...extra },
  });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const p = url.pathname;
    state.requests.push(`${req.method} ${p}`);
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      const json = (code, obj) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.method === "GET" && p === `${API}/sync`) {
        if (!url.searchParams.get("since")) {
          const events = [
            msg("$m1", "hello", 1700000000000, {
              "m.mentions": { user_ids: ["@claude-dev:test"] },
              "m.relates_to": {
                rel_type: "m.thread",
                event_id: "$root",
                "m.in_reply_to": { event_id: "$m0" },
              },
              "com.agentim.intent": "proposal",
              "com.agentim.schema": "1",
              "com.agentim.correlation_id": "$m0",
              "com.agentim.automation": { id: "auto-1", runId: "arun-1" },
            }),
          ];
          if (redaction) {
            events.push({
              type: "m.room.redaction",
              event_id: "$r1",
              sender: "@admin:test",
              redacts: "$m1",
              origin_server_ts: 1700000000500,
            });
          }
          return json(200, {
            next_batch: "s1",
            presence: {
              events: [
                {
                  type: "m.presence",
                  sender: "@admin:test",
                  content: { presence: "online", currently_active: true },
                },
              ],
            },
            rooms: {
              join: {
                "!r:test": {
                  timeline: { events },
                },
              },
            },
          });
        }
        return json(200, { next_batch: "s2", rooms: { join: {} } });
      }
      if (req.method === "PUT" && p.includes("/presence/") && p.endsWith("/status")) {
        state.presence = body?.presence ?? null;
        return json(200, {});
      }
      if (req.method === "PUT" && p.includes("/send/m.room.message/")) {
        const txn = decodeURIComponent(p.split("/").at(-1));
        if (state.byTxn.has(txn)) return json(200, { event_id: state.byTxn.get(txn) });
        const eventId = `$sent${state.sends.length + 1}`;
        state.byTxn.set(txn, eventId);
        state.sends.push({ txn, body });
        return json(200, { event_id: eventId });
      }
      if (req.method === "GET" && p.endsWith("/joined_members")) {
        return json(200, { joined: { "@admin:test": {}, "@claude-dev:test": {} } });
      }
      if (req.method === "POST" && p === `${API}/search`) {
        state.searchRequests.push({ query: Object.fromEntries(url.searchParams), body });
        return json(200, {
          search_categories: {
            room_events: {
              count: 2,
              next_batch: "search-2",
              results: [
                { result: { ...msg("$s1", "agent result", 4000), room_id: "!r:test" } },
                { result: { ...msg("$s2", "second result", 3000), room_id: "!r:test" } },
              ],
            },
          },
        });
      }
      if (req.method === "GET" && p.endsWith("/messages")) {
        return json(200, {
          chunk: [msg("$m3", "third", 3000), msg("$m2", "second", 2000), msg("$m1", "first", 1000)],
        });
      }
      if (req.method === "GET" && p.includes("/event/")) {
        const id = decodeURIComponent(p.split("/event/").at(-1));
        return json(200, msg(id, "root message", 500));
      }
      if (req.method === "GET" && p.startsWith(`${API}/directory/room/`)) {
        return json(200, { room_id: "!r:test" });
      }
      if (req.method === "POST" && p.startsWith(`${API}/join/`)) {
        return json(200, { room_id: "!r:test" });
      }
      if (req.method === "PUT" && p.includes("/typing/")) return json(200, {});
      if (req.method === "GET" && p === `${API}/account/whoami`)
        return json(200, { user_id: "@claude-dev:test" });
      return json(404, { errcode: "M_NOT_FOUND", error: p });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, state, port: server.address().port }));
  });
}

function clientFor(port) {
  return new MatrixClient({
    homeserver: `http://127.0.0.1:${port}`,
    userId: "@claude-dev:test",
    accessToken: "test-token",
    kinds: new Map([["@claude-dev:test", "agent"]]),
  });
}

test("sync normalizes thread, mentions, reply, intent and sender kind", async () => {
  const { server, port } = await startMock();
  try {
    const client = clientFor(port);
    const { events, nextToken, rooms, presence } = await client.sync(undefined, { timeoutMs: 10 });
    assert.equal(nextToken, "s1");
    assert.deepEqual(rooms, ["!r:test"]);
    assert.equal(events.length, 1);
    assert.equal(presence.length, 1);
    assert.equal(presence[0].userId, "@admin:test");
    assert.equal(presence[0].presence, "online");
    assert.equal(presence[0].currentlyActive, true);
    const ev = events[0];
    assert.equal(ev.id, "$m1");
    assert.equal(ev.roomId, "!r:test");
    assert.equal(ev.threadId, "$root");
    assert.equal(ev.replyTo, "$m0");
    assert.equal(ev.sender, "@admin:test");
    assert.equal(ev.senderKind, "human");
    assert.equal(ev.intent, "proposal");
    assert.equal(ev.schemaVersion, "1");
    assert.equal(ev.correlationId, "$m0");
    assert.deepEqual(ev.automation, { id: "auto-1", runId: "arun-1" });
    assert.deepEqual(ev.mentions, ["@claude-dev:test"]);
    assert.equal(ev.createdAt, 1700000000000);
  } finally {
    server.close();
  }
});

test("send builds thread/mention/intent content and is idempotent by txn id", async () => {
  const { server, state, port } = await startMock();
  try {
    const client = clientFor(port);
    const first = await client.send("!r:test", {
      threadId: "$root",
      text: "hi @admin",
      mentions: ["@admin:test"],
      intent: "proposal",
      schemaVersion: "1",
      correlationId: "$m0",
      automation: { id: "auto-1", runId: "arun-1" },
      txnId: "tx-1",
    });
    assert.equal(first.eventId, "$sent1");
    assert.equal(first.txnId, "tx-1");
    assert.equal(state.sends.length, 1);
    const body = state.sends[0].body;
    assert.equal(body.msgtype, "m.text");
    assert.equal(body.body, "hi @admin");
    assert.deepEqual(body["m.mentions"].user_ids, ["@admin:test"]);
    assert.equal(body["m.relates_to"].rel_type, "m.thread");
    assert.equal(body["m.relates_to"].event_id, "$root");
    assert.equal(body["com.agentim.intent"], "proposal");
    assert.equal(body["com.agentim.schema"], "1");
    assert.equal(body["com.agentim.correlation_id"], "$m0");
    assert.deepEqual(body["com.agentim.automation"], { id: "auto-1", runId: "arun-1" });

    const second = await client.send("!r:test", { text: "retry", txnId: "tx-1" });
    assert.equal(second.eventId, "$sent1");
    assert.equal(state.sends.length, 1, "same txn id must not create a second event");
  } finally {
    server.close();
  }
});

test("getMessages reverses to chronological and normalizes", async () => {
  const { server, port } = await startMock();
  try {
    const client = clientFor(port);
    const messages = await client.getMessages("!r:test", { limit: 3 });
    assert.deepEqual(
      messages.map((m) => m.id),
      ["$m1", "$m2", "$m3"],
    );
  } finally {
    server.close();
  }
});

test("members, joinRoom, resolveAlias, getEvent, whoami, typing", async () => {
  const { server, port } = await startMock();
  try {
    const client = clientFor(port);
    assert.deepEqual(await client.members("!r:test"), ["@admin:test", "@claude-dev:test"]);
    assert.equal(await client.joinRoom("#r:test"), "!r:test");
    assert.equal(await client.resolveAlias("#r:test"), "!r:test");
    const root = await client.getEvent("!r:test", "$root");
    assert.equal(root.id, "$root");
    assert.equal(root.text, "root message");
    assert.equal((await client.whoami()).user_id, "@claude-dev:test");
    await client.setTyping("!r:test", true);
  } finally {
    server.close();
  }
});

test("search returns normalized messages and a next_batch cursor", async () => {
  const { server, port } = await startMock();
  const client = clientFor(port);
  try {
    const result = await client.search({ term: "agent", limit: 2 });
    assert.equal(result.count, 2);
    assert.equal(result.nextBatch, "search-2");
    assert.equal(result.events.length, 2);
    assert.equal(result.events[0].text, "agent result");
    assert.equal(result.events[0].roomId, "!r:test");
  } finally {
    server.close();
  }
});

test("search sends filter.limit/rooms/senders and order_by with next_batch in query", async () => {
  const { server, state, port } = await startMock();
  const client = clientFor(port);
  try {
    await client.search({
      term: "agent",
      limit: 3,
      nextBatch: "cursor-1",
      rooms: ["!r:test"],
      senders: ["@alice:test"],
      orderBy: "recent",
    });
    assert.equal(state.searchRequests.length, 1);
    const sent = state.searchRequests[0];
    assert.equal(sent.query.next_batch, "cursor-1");
    assert.equal(sent.query.limit, undefined, "limit must not be sent in query");
    const roomEvents = sent.body.search_categories.room_events;
    assert.deepEqual(roomEvents.event_types, ["m.room.message"]);
    assert.equal(roomEvents.order_by, "recent");
    assert.equal(roomEvents.filter.limit, 3);
    assert.deepEqual(roomEvents.filter.rooms, ["!r:test"]);
    assert.deepEqual(roomEvents.filter.senders, ["@alice:test"]);
  } finally {
    server.close();
  }
});

test("sync normalizes m.room.redaction as a redaction event", async () => {
  const { server, port } = await startMock({ redaction: true });
  try {
    const client = clientFor(port);
    const { events } = await client.sync(undefined, { timeoutMs: 10 });
    const redaction = events.find((event) => event.kind === "redaction");
    assert.deepEqual(
      {
        id: redaction.id,
        roomId: redaction.roomId,
        sender: redaction.sender,
        senderKind: redaction.senderKind,
        targetId: redaction.targetId,
        createdAt: redaction.createdAt,
      },
      {
        id: "$r1",
        roomId: "!r:test",
        sender: "@admin:test",
        senderKind: "human",
        targetId: "$m1",
        createdAt: 1700000000500,
      },
    );
  } finally {
    server.close();
  }
});

test("setPresence writes the Matrix presence status", async () => {
  const { server, state, port } = await startMock();
  try {
    const client = clientFor(port);
    await client.setPresence("unavailable");
    assert.equal(state.presence, "unavailable");
    await client.setPresence("not-a-status");
    assert.equal(state.presence, "online");
  } finally {
    server.close();
  }
});

test("sync keeps a redacted message as a tombstone even without content.msgtype", async () => {
  const responses = [
    {
      next_batch: "s1",
      rooms: {
        join: {
          "!r:test": {
            timeline: {
              events: [
                {
                  type: "m.room.message",
                  event_id: "$gone",
                  sender: "@admin:test",
                  origin_server_ts: 1700000000000,
                  content: {},
                  unsigned: { redacted_because: { type: "m.room.redaction", event_id: "$red" } },
                },
                {
                  type: "m.room.redaction",
                  event_id: "$red",
                  sender: "@admin:test",
                  redacts: "$gone",
                  origin_server_ts: 1700000000100,
                  content: { reason: "recalled" },
                },
              ],
            },
          },
        },
      },
    },
  ];
  const client = new MatrixClient({
    homeserver: "http://127.0.0.1:1",
    userId: "@claude-dev:test",
    accessToken: "tok",
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(responses.shift()) }),
  });
  const { events } = await client.sync(undefined, { timeoutMs: 10 });
  const gone = events.find((ev) => ev.id === "$gone");
  assert.ok(gone, "redacted message is kept");
  assert.equal(gone.redacted, true);
  assert.equal(gone.text, "");
  assert.equal(gone.msgtype, "m.text");
  assert.ok(events.some((ev) => ev.kind === "redaction" && ev.targetId === "$gone"));
});
