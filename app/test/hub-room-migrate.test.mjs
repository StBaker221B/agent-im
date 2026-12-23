import test from "node:test";
import assert from "node:assert/strict";
import { exportRoomBundle, importRoomBundle } from "../../scripts/hub-room-migrate.mjs";

function mockMatrix(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method: init.method ?? "GET", path: parsed.pathname, body });
    const result = await handler({ method: init.method ?? "GET", path: parsed.pathname, body });
    return {
      ok: result.status >= 200 && result.status < 300,
      status: result.status,
      async json() {
        return result.json;
      },
    };
  };
  return { fetchImpl, calls };
}

test("hub room migration: export Matrix room bundle from Tuwunel client API", async () => {
  const mock = mockMatrix(({ path }) => {
    if (path.includes("/messages"))
      return {
        status: 200,
        json: {
          chunk: [
            {
              event_id: "$e1",
              type: "m.room.message",
              sender: "@a:x",
              origin_server_ts: 10,
              content: { msgtype: "m.text", body: "hi" },
            },
          ],
          end: undefined,
        },
      };
    if (path.includes("/joined_members"))
      return { status: 200, json: { joined: { "@a:x": { display_name: "A" } } } };
    return { status: 404, json: {} };
  });
  const orig = globalThis.fetch;
  globalThis.fetch = mock.fetchImpl;
  try {
    const bundle = await exportRoomBundle({ homeserver: "http://hs", token: "tok", roomId: "!r:x" });
    assert.equal(bundle.kind, "agentim-matrix-room-bundle");
    assert.equal(bundle.messages.length, 1);
    assert.equal(bundle.messages[0].body, "hi");
    assert.equal(bundle.members[0].userId, "@a:x");
  } finally {
    globalThis.fetch = orig;
  }
});

test("hub room migration: import creates room and replays messages idempotently by txnId", async () => {
  const mock = mockMatrix(({ method, path, body }) => {
    if (path.endsWith("/createRoom")) return { status: 200, json: { room_id: "!new:hs" } };
    if (path.includes("/send/m.room.message/")) return { status: 200, json: { event_id: "$new" } };
    return { status: 404, json: {} };
  });
  const orig = globalThis.fetch;
  globalThis.fetch = mock.fetchImpl;
  try {
    const bundle = {
      kind: "agentim-matrix-room-bundle",
      roomId: "!r:x",
      messages: [
        { eventId: "$e1", msgtype: "m.text", body: "hi" },
        { eventId: "$e2", msgtype: "m.text", body: "yo" },
      ],
    };
    const res = await importRoomBundle(bundle, {
      homeserver: "http://hs",
      token: "tok",
      roomName: "migrated",
    });
    assert.equal(res.roomId, "!new:hs");
    assert.equal(res.sent, 2);
    assert.ok(mock.calls.some((c) => c.method === "PUT" && c.path.includes("mig-_e1")));
  } finally {
    globalThis.fetch = orig;
  }
});
