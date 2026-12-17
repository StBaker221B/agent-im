import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScriptPeer, scripts } from "../src/script-peer.mjs";
import { createGatewayFromConfig } from "./helpers/supervisor.mjs";

const API = "/_matrix/client/v3";
const HUMAN = "@admin:other.test";
const PEER = "@helper:local.test";
const ROOM = "!fedroom:other.test";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, label, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return;
    await sleep(10);
  }
  throw new Error(`timeout waiting for ${label}`);
}

function startMock({ failJoins = 1 } = {}) {
  const state = {
    rooms: new Map(),
    invites: new Map([[PEER, new Map([[ROOM, HUMAN]])]]),
    joinAttempts: 0,
    failJoins,
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const p = url.pathname;
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const json = (code, obj) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      const userId = req.headers.authorization?.replace("Bearer tok-", "").replace("tok-", "");
      const user = req.headers.authorization === "Bearer tok-peer" ? PEER : userId;
      if (req.method === "GET" && p === `${API}/sync`) {
        const join = {};
        for (const [roomId, members] of state.rooms) {
          if (!members.has(user)) continue;
          join[roomId] = { timeline: { events: [] } };
        }
        const invite = {};
        for (const [roomId, inviter] of state.invites.get(user) ?? []) {
          invite[roomId] = {
            invite_state: {
              events: [
                {
                  type: "m.room.member",
                  state_key: user,
                  sender: inviter,
                  content: { membership: "invite" },
                },
              ],
            },
          };
        }
        return json(200, { next_batch: String(state.joinAttempts), rooms: { join, invite } });
      }
      if (req.method === "POST" && p.startsWith(`${API}/join/`)) {
        if (user !== PEER) return json(403, { errcode: "M_FORBIDDEN" });
        state.joinAttempts += 1;
        if (state.joinAttempts <= state.failJoins) {
          return json(403, { errcode: "M_FORBIDDEN", error: "room not ready yet" });
        }
        const roomId = decodeURIComponent(p.split("/join/")[1]);
        if (!state.rooms.has(roomId)) state.rooms.set(roomId, new Set());
        state.rooms.get(roomId).add(PEER);
        state.invites.get(PEER)?.delete(roomId);
        return json(200, { room_id: roomId });
      }
      if (req.method === "GET" && p.endsWith("/joined_members")) {
        const roomId = decodeURIComponent(p.split("/rooms/")[1].split("/")[0]);
        const members = state.rooms.get(roomId);
        if (!members) return json(403, { errcode: "M_FORBIDDEN" });
        return json(200, { joined: Object.fromEntries([...members].map((m) => [m, {}])) });
      }
      if (req.method === "GET" && p.endsWith("/messages")) return json(200, { chunk: [], start: "s" });
      if (req.method === "GET" && p === `${API}/account/whoami`) return json(200, { user_id: user });
      return json(404, { errcode: "M_NOT_FOUND", error: p });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, state, port: server.address().port }));
  });
}

function makeConfig(port, dir) {
  return {
    transport: "matrix",
    matrix: { homeserver: `http://127.0.0.1:${port}` },
    rooms: [],
    humans: [HUMAN],
    quietWindowMs: 50,
    maxTurnMs: 1000,
    syncTimeoutMs: 30,
    tickMs: 20,
    statePath: join(dir, "state.json"),
    auditPath: join(dir, "audit.jsonl"),
    agents: [{ id: PEER, runtime: "script", script: "reviewer", accessToken: "tok-peer" }],
  };
}

test("gateway accepts a trusted federated invite and retries a racing join", async () => {
  const { server, state, port } = await startMock({ failJoins: 1 });
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gwinvite-"));
  try {
    const calls = [];
    const built = await createGatewayFromConfig(makeConfig(port, dir), {
      runtimes: new Map([[PEER, new ScriptPeer({ agentId: PEER, handler: scripts.reviewer })]]),
      log: () => {},
      onInviteReceived: ({ agentId, roomId, sender }) => {
        calls.push({ agentId, roomId, sender });
        return sender === HUMAN;
      },
    });
    await built.gateway.start();
    await waitFor(() => built.engine.rooms.has(ROOM), "invited room joined after retry", 8000);
    assert.equal(calls.length, 1, "invite policy is consulted once, not on every retry");
    assert.deepEqual(calls[0], { agentId: PEER, roomId: ROOM, sender: HUMAN });
    assert.equal(state.joinAttempts, 2, "first join was rejected and retried");
    await built.gateway.stop();
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gateway ignores an invite from an untrusted sender", async () => {
  const { server, state, port } = await startMock({ failJoins: 0 });
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gwinvite-"));
  try {
    const built = await createGatewayFromConfig(makeConfig(port, dir), {
      runtimes: new Map([[PEER, new ScriptPeer({ agentId: PEER, handler: scripts.reviewer })]]),
      log: () => {},
      onInviteReceived: () => false,
    });
    await built.gateway.start();
    await sleep(200);
    assert.equal(state.joinAttempts, 0);
    assert.equal(built.engine.rooms.has(ROOM), false);
    await built.gateway.stop();
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
