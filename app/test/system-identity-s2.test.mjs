import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKeyedSerialQueue, needsSystemForLastHumanLeave } from "../room-lifecycle.mjs";
import { OperatorNotifier } from "../notify.mjs";
import { DecentralizedHost } from "../decentralized/host.mjs";
import { createIdentity } from "../../engine/src/decentralized/crypto.mjs";
import {
  actorFromAgent,
  actorFromAutomation,
  actorFromTask,
  actorFromUser,
  collectOrgSystemIds,
  controlActorLine,
  defaultSystemDisplayName,
  normalizeSystemIdentity,
  resolveControlIdentityMode,
  resolveSystemLocalpart,
  validateSystemIdentityConfig,
} from "../system-identity.mjs";
import { stripSecrets, hydrateState } from "../secrets.mjs";
import { createMatrixAdmin } from "../matrix-admin.mjs";
import { runSystemIdentityCommand } from "../../scripts/system-identity.mjs";

function memorySecretStore(initial = {}) {
  const data = { ...initial };
  return {
    data,
    get: (ref) => (typeof data[ref] === "string" ? data[ref] : null),
    set: (ref, value) => {
      if (!value) delete data[ref];
      else data[ref] = value;
    },
    delete: (ref) => {
      delete data[ref];
    },
    has: (ref) => typeof data[ref] === "string",
  };
}

function memoryStore(systemIdentity = null, extra = {}) {
  const store = {
    state: {
      homeserver: "http://matrix.test",
      serverName: "matrix.test",
      human: { id: "@admin:matrix.test", name: "admin", displayName: "Admin" },
      agents: [],
      rooms: [],
      registrationToken: "reg-token",
      ...(systemIdentity ? { systemIdentity } : {}),
    },
    get homeserver() {
      return this.state.homeserver;
    },
    get registrationToken() {
      return this.state.registrationToken;
    },
    get human() {
      return this.state.human;
    },
    save() {
      this.saved = (this.saved ?? 0) + 1;
    },
    ...extra,
  };
  return store;
}

function fakeAdmin() {
  const calls = [];
  const tokens = new Map();
  let deviceSeq = 0;
  const admin = {
    calls,
    tokens,
    async login({ username, password }) {
      calls.push({ method: "login", username });
      if (password) {
        const n = ++deviceSeq;
        const token = `token-${username}-${n}`;
        tokens.set(token, { userId: `@${username}:matrix.test`, devices: new Set([`new-device-${n}`]) });
        return { access_token: token, user_id: `@${username}:matrix.test`, device_id: `new-device-${n}` };
      }
      return null;
    },
    async register({ username }) {
      calls.push({ method: "register", username });
      deviceSeq += 1;
      const token = `token-${username}-${deviceSeq}`;
      tokens.set(token, {
        userId: `@${username}:matrix.test`,
        devices: new Set([`new-device-${deviceSeq}`]),
      });
      return {
        access_token: token,
        user_id: `@${username}:matrix.test`,
        device_id: `new-device-${deviceSeq}`,
      };
    },
    async setDisplayName(token, userId, displayName) {
      calls.push({ method: "setDisplayName", token, userId, displayName });
      return true;
    },
    async whoami(token) {
      calls.push({ method: "whoami", token });
      const entry = tokens.get(token);
      return entry ? { user_id: entry.userId } : null;
    },
    async logout(token) {
      calls.push({ method: "logout", token });
      tokens.delete(token);
      return { ok: true };
    },
    async devices(token) {
      calls.push({ method: "devices", token });
      const entry = tokens.get(token);
      if (!entry) throw new Error("unauthorized");
      return [...entry.devices].map((device_id) => ({ device_id }));
    },
    async deleteDevice(token, deviceId) {
      calls.push({ method: "deleteDevice", token, deviceId });
      const entry = tokens.get(token);
      entry?.devices.delete(deviceId);
      return true;
    },
    async changePassword(token, body) {
      calls.push({ method: "changePassword", token, body });
      return true;
    },
    async invite(token, roomId, userId) {
      calls.push({ method: "invite", token, roomId, userId });
    },
    async join(token, roomId) {
      calls.push({ method: "join", token, roomId });
      return roomId;
    },
    async leave(token, roomId) {
      calls.push({ method: "leave", token, roomId });
      return true;
    },
    async members(token, roomId) {
      calls.push({ method: "members", token, roomId });
      return ["@admin:matrix.test", "@agentim-system:matrix.test"];
    },
  };
  return admin;
}

test("S2 system identity config helpers validate namespace and defaults", () => {
  assert.equal(
    validateSystemIdentityConfig({ id: "@agentim-system:matrix.test", localpart: "agentim-system" })
      .localpart,
    "agentim-system",
  );
  assert.throws(
    () => validateSystemIdentityConfig({ id: "@robots:matrix.test", localpart: "robots" }),
    /reserved/,
  );
  assert.throws(
    () =>
      validateSystemIdentityConfig({ id: "@agentim-system:matrix.test", localpart: "agentim-system-other" }),
    /does not match/,
  );
  assert.equal(resolveSystemLocalpart({ nodeName: "host-a", sharedHomeserver: false }), "agentim-system");
  assert.equal(
    resolveSystemLocalpart({ nodeName: "Host-A", sharedHomeserver: true }),
    "agentim-system-host-a",
  );
  assert.equal(
    resolveSystemLocalpart({ env: { AGENT_IM_SYSTEM_LOCALPART: "agentim-system-custom" } }),
    "agentim-system-custom",
  );
  assert.throws(
    () => resolveSystemLocalpart({ env: { AGENT_IM_SYSTEM_LOCALPART: "not-system" } }),
    /reserved/,
  );
  assert.equal(defaultSystemDisplayName({}), "系统通知（Agent IM）");
  assert.equal(defaultSystemDisplayName({ hostName: "host-a" }), "系统通知（Agent IM · host-a）");
  assert.equal(defaultSystemDisplayName({ env: { AGENT_IM_SYSTEM_DISPLAY_NAME: "Control" } }), "Control");
  const sys = normalizeSystemIdentity({
    id: "@agentim-system:matrix.test",
    localpart: "agentim-system",
    displayName: "系统通知",
    enabled: true,
    secrets: { accessToken: "system.accessToken", password: "system.password" },
    extra: "drop",
  });
  assert.equal(Object.hasOwn(sys, "extra"), false);
  assert.equal(sys.version, 1);
  assert.equal(resolveControlIdentityMode({ env: {}, systemIdentity: sys }).mode, "system");
  assert.deepEqual(
    resolveControlIdentityMode({ env: { AGENT_IM_CONTROL_IDENTITY: "off" }, systemIdentity: sys }),
    {
      mode: "legacy",
      reason: "disabled",
    },
  );
  assert.equal(
    resolveControlIdentityMode({ env: {}, systemIdentity: null }).reason,
    "system_identity_not_configured",
  );
  assert.throws(() => resolveControlIdentityMode({ env: { AGENT_IM_CONTROL_IDENTITY: "bogus" } }), /invalid/);
});

test("S2 actor helpers keep closed actor shape and resolve task origin", () => {
  assert.deepEqual(actorFromUser({ id: "u1", matrixId: "@u1:matrix.test", displayName: "User One" }), {
    id: "@u1:matrix.test",
    kind: "human",
    name: "User One",
  });
  assert.deepEqual(actorFromAgent({ id: "@a1:matrix.test", displayName: "Agent One" }), {
    id: "@a1:matrix.test",
    kind: "agent",
    name: "Agent One",
  });
  assert.deepEqual(actorFromAutomation({ id: "r1", name: "Rule One" }), {
    id: "automation:r1",
    kind: "automation",
    name: "Rule One",
  });
  const rules = [{ id: "r1", name: "Rule One" }];
  assert.deepEqual(
    actorFromTask({ origin: { kind: "automation", ruleId: "r1" } }, { automationRules: rules }),
    { id: "automation:r1", kind: "automation", name: "Rule One" },
  );
  assert.deepEqual(
    actorFromTask(
      { createdBy: "u1" },
      { authUsers: [{ id: "u1", matrixId: "@u1:matrix.test", displayName: "User One" }] },
    ),
    { id: "@u1:matrix.test", kind: "human", name: "User One" },
  );
  assert.equal(controlActorLine({ id: "a", kind: "agent", name: "A" }), "发起人：A");
  assert.equal(
    controlActorLine({ id: "automation:r1", kind: "automation", name: "Rule" }),
    "自动化规则：Rule",
  );
  assert.equal(controlActorLine(null), "");
});

test("secrets strip/hydrate handles systemIdentity refs without exposing credentials", () => {
  const store = memorySecretStore();
  const state = {
    human: { id: "@admin:test", accessToken: "H", password: "HP" },
    agents: [],
    systemIdentity: {
      version: 1,
      id: "@agentim-system:test",
      localpart: "agentim-system",
      displayName: "系统通知",
      enabled: true,
      accessToken: "ST",
      password: "SP",
    },
  };
  const stripped = stripSecrets(state, store);
  assert.equal(stripped.systemIdentity.accessToken, undefined);
  assert.equal(stripped.systemIdentity.password, undefined);
  assert.deepEqual(stripped.systemIdentity.secrets, {
    accessToken: "system.accessToken",
    password: "system.password",
  });
  assert.equal(store.get("system.accessToken"), "ST");
  assert.equal(store.get("system.password"), "SP");
  const hydratedState = structuredClone(stripped);
  const hydrated = hydrateState(hydratedState, store);
  assert.equal(hydratedState.systemIdentity.accessToken, "ST");
  assert.equal(hydratedState.systemIdentity.password, "SP");
  assert.ok(hydrated.hydrated.includes("system.accessToken"));
  assert.deepEqual(hydrated.missing, []);
});

test("matrix-admin new S2 endpoints use standard Matrix paths and bearer tokens", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({
      url,
      method: init.method,
      auth: init.headers?.Authorization,
      body: init.body ? JSON.parse(init.body) : null,
    });
    if (url.endsWith("/account/whoami"))
      return new Response(JSON.stringify({ user_id: "@agentim-system:test" }), { status: 200 });
    if (url.endsWith("/devices"))
      return new Response(JSON.stringify({ devices: [{ device_id: "D1" }, { device_id: "D2" }] }), {
        status: 200,
      });
    if (url.includes("/account/password")) return new Response(JSON.stringify({}), { status: 200 });
    return new Response(JSON.stringify({}), { status: 200 });
  };
  const admin = createMatrixAdmin({ homeserver: "http://matrix.test", fetchImpl });
  assert.equal((await admin.whoami("tok")).user_id, "@agentim-system:test");
  assert.equal((await admin.devices("tok"))[0].device_id, "D1");
  await admin.deleteDevice("tok", "D2");
  await admin.logout("tok");
  await admin.changePassword("tok", { username: "agentim-system", oldPassword: "old", newPassword: "new" });
  const paths = calls.map((call) => `${call.method} ${call.url.replace("http://matrix.test", "")}`);
  assert.deepEqual(paths, [
    "GET /_matrix/client/v3/account/whoami",
    "GET /_matrix/client/v3/devices",
    "DELETE /_matrix/client/v3/devices/D2",
    "POST /_matrix/client/v3/logout",
    "POST /_matrix/client/v3/account/password",
  ]);
  assert.equal(
    calls.every((call) => call.auth === "Bearer tok"),
    true,
  );
  assert.deepEqual(calls.at(-1).body.auth.identifier, { type: "m.id.user", user: "agentim-system" });
  assert.equal(calls.at(-1).body.new_password, "new");
});

test("S2 script init is idempotent and refuses non-reserved locals", async () => {
  const store = memoryStore();
  const secrets = memorySecretStore();
  const admin = fakeAdmin();
  const logs = [];
  await assert.rejects(
    () =>
      runSystemIdentityCommand({
        argv: ["init", "--localpart", "not-system"],
        store,
        secretStore: secrets,
        admin,
        audit: () => {},
        log: (line) => logs.push(line),
      }),
    /reserved/,
  );
  const first = await runSystemIdentityCommand({
    argv: ["init", "--localpart", "agentim-system", "--display-name", "系统通知"],
    store,
    secretStore: secrets,
    admin,
    audit: () => {},
    log: (line) => logs.push(line),
  });
  assert.equal(first.systemId, "@agentim-system:matrix.test");
  assert.equal(store.state.systemIdentity.id, "@agentim-system:matrix.test");
  assert.equal(
    admin.calls.some((call) => call.method === "register"),
    true,
  );
  assert.equal(secrets.get("system.accessToken"), first.systemId ? secrets.get("system.accessToken") : null);
  assert.equal(secrets.has("system.password"), true);
  assert.equal(logs.join("\n").includes(secrets.get("system.accessToken")), false);
  assert.equal(logs.join("\n").includes(secrets.get("system.password")), false);
  const second = await runSystemIdentityCommand({
    argv: ["init", "--localpart", "agentim-system"],
    store,
    secretStore: secrets,
    admin,
    audit: () => {},
    log: () => {},
  });
  assert.equal(second.reused, true);
  assert.equal(second.systemId, first.systemId);
});

test("S2 script rotate stages pending and recover token-only never probes password/changePassword", async () => {
  const sys = {
    version: 1,
    id: "@agentim-system:matrix.test",
    localpart: "agentim-system",
    displayName: "系统通知",
    enabled: true,
    password: "old-pw",
    secrets: { accessToken: "system.accessToken", password: "system.password" },
  };
  const store = memoryStore(sys);
  const secrets = memorySecretStore({
    "system.accessToken": "old-token",
    "system.password": "old-pw",
  });
  const admin = fakeAdmin();
  admin.tokens.set("old-token", { userId: sys.id, devices: new Set(["old-device"]) });
  await runSystemIdentityCommand({
    argv: ["rotate"],
    store,
    secretStore: secrets,
    admin,
    audit: () => {},
    log: () => {},
  });
  assert.equal(secrets.has("system.pending"), false);
  assert.equal(
    admin.calls.some((call) => call.method === "changePassword"),
    false,
  );
  assert.equal(store.state.systemIdentity.password, "old-pw");
  assert.notEqual(secrets.get("system.accessToken"), "old-token");
  assert.equal(
    admin.calls.some((call) => call.method === "logout" && call.token === "old-token"),
    true,
  );

  const pending = {
    mode: "rotate_token",
    accessToken: "pending-token",
    deviceId: "pending-device",
    stagedAt: "2026-12-20T00:00:00.000Z",
  };
  admin.tokens.set("pending-token", { userId: sys.id, devices: new Set(["pending-device", "extra-device"]) });
  admin.tokens.set(secrets.get("system.accessToken"), { userId: sys.id, devices: new Set(["old-device-2"]) });
  secrets.set("system.pending", JSON.stringify(pending));
  const beforeRecover = admin.calls.length;
  const result = await runSystemIdentityCommand({
    argv: ["recover"],
    store,
    secretStore: secrets,
    admin,
    audit: () => {},
    log: () => {},
  });
  assert.equal(result.recovered, true);
  assert.equal(result.mode, "rotate_token");
  const recoverCalls = admin.calls.slice(beforeRecover);
  assert.equal(
    recoverCalls.some((call) => call.method === "login"),
    false,
  );
  assert.equal(
    recoverCalls.some((call) => call.method === "changePassword"),
    false,
  );
  assert.equal(
    recoverCalls.some((call) => call.method === "deleteDevice" && call.deviceId === "extra-device"),
    true,
  );
  assert.equal(secrets.get("system.accessToken"), "pending-token");
  assert.equal(store.state.systemIdentity.password, "old-pw");
  assert.equal(secrets.has("system.pending"), false);
});

test("S2 script rotate --password stages and commits new password", async () => {
  const sys = {
    version: 1,
    id: "@agentim-system:matrix.test",
    localpart: "agentim-system",
    displayName: "系统通知",
    enabled: true,
    secrets: { accessToken: "system.accessToken", password: "system.password" },
  };
  const store = memoryStore(sys);
  const secrets = memorySecretStore({
    "system.accessToken": "old-token",
    "system.password": "old-pw",
  });
  const admin = fakeAdmin();
  admin.tokens.set("old-token", { userId: sys.id, devices: new Set(["old-device"]) });
  const result = await runSystemIdentityCommand({
    argv: ["rotate", "--password"],
    store,
    secretStore: secrets,
    admin,
    audit: () => {},
    log: () => {},
  });
  assert.equal(result.passwordRotated, true);
  assert.equal(
    admin.calls.some((call) => call.method === "changePassword"),
    true,
  );
  assert.equal(store.state.systemIdentity.password !== "old-pw", true);
  assert.equal(secrets.get("system.password"), store.state.systemIdentity.password);
  assert.equal(secrets.has("system.pending"), false);
});

test("S2 last-human leave guard detects when no other active human remains", () => {
  const users = [
    { id: "u1", matrixId: "@u1:test", status: "active" },
    { id: "u2", matrixId: "@u2:test", status: "active" },
  ];
  const group = { kind: "group", memberIds: ["@u1:test", "@u2:test"] };
  assert.equal(needsSystemForLastHumanLeave({ room: group, users, leavingMatrixId: "@u1:test" }), false);
  assert.equal(
    needsSystemForLastHumanLeave({
      room: { kind: "group", memberIds: ["@u1:test"] },
      users,
      leavingMatrixId: "@u1:test",
    }),
    true,
  );
  assert.equal(
    needsSystemForLastHumanLeave({
      room: { kind: "dm", memberIds: ["@u1:test"] },
      users,
      leavingMatrixId: "@u1:test",
    }),
    true,
  );
});

test("matrix-admin whoami requires 401 AND M_UNKNOWN_TOKEN to treat a token as revoked", async () => {
  for (const [status, errcode] of [
    [500, "M_UNKNOWN_TOKEN"],
    [401, "M_FORBIDDEN"],
    [403, "M_FORBIDDEN"],
    [500, "M_UNKNOWN"],
  ]) {
    const admin = createMatrixAdmin({
      homeserver: "http://matrix.test",
      fetchImpl: async () => new Response(JSON.stringify({ errcode, error: "boom" }), { status }),
    });
    await assert.rejects(() => admin.whoami("tok"), /whoami failed/);
  }
  const revoked = createMatrixAdmin({
    homeserver: "http://matrix.test",
    fetchImpl: async () => new Response(JSON.stringify({ errcode: "M_UNKNOWN_TOKEN" }), { status: 401 }),
  });
  assert.equal(await revoked.whoami("tok"), null);
});

function rotationFixture() {
  const sys = {
    version: 1,
    id: "@agentim-system:matrix.test",
    localpart: "agentim-system",
    displayName: "系统通知",
    enabled: true,
    password: "old-pw",
    secrets: { accessToken: "system.accessToken", password: "system.password" },
  };
  const store = memoryStore(sys);
  const secrets = memorySecretStore({
    "system.accessToken": "old-token",
    "system.password": "old-pw",
  });
  const admin = fakeAdmin();
  admin.tokens.set("old-token", { userId: sys.id, devices: new Set(["old-device"]) });
  const audits = [];
  const logs = [];
  return {
    store,
    secrets,
    admin,
    audits,
    logs,
    run: (argv, extra = {}) =>
      runSystemIdentityCommand({
        argv,
        store,
        secretStore: secrets,
        admin,
        audit: (entry) => audits.push(entry),
        log: (line) => logs.push(line),
        ...extra,
      }),
  };
}

test("rotate failure injection keeps pending and old credentials on logout/device/whoami errors", async () => {
  {
    const fx = rotationFixture();
    fx.admin.logout = async () => {
      throw new Error("logout HTTP 500");
    };
    await assert.rejects(() => fx.run(["rotate"]), /logout HTTP 500/);
    assert.equal(fx.secrets.has("system.pending"), true);
    assert.equal(fx.secrets.get("system.accessToken"), "old-token");
    assert.equal(fx.secrets.get("system.password"), "old-pw");
    assert.equal(
      fx.audits.some((e) => e.kind === "control_identity_rotate_failed"),
      true,
    );
  }
  {
    const fx = rotationFixture();
    fx.admin.devices = async () => [{ device_id: "keep" }, { device_id: "extra" }];
    fx.admin.deleteDevice = async () => {
      throw new Error("delete device failed");
    };
    await assert.rejects(() => fx.run(["rotate"]), /delete device failed/);
    assert.equal(fx.secrets.has("system.pending"), true);
    assert.equal(fx.secrets.get("system.accessToken"), "old-token");
    const partial = fx.audits.find((e) => e.kind === "control_identity_rotate_partial");
    assert.equal(partial?.stage, "delete_devices");
  }
  {
    const fx = rotationFixture();
    const originalWhoami = fx.admin.whoami.bind(fx.admin);
    fx.admin.whoami = async (token) => {
      if (token === "old-token") throw new Error("whoami HTTP 500");
      return originalWhoami(token);
    };
    await assert.rejects(() => fx.run(["rotate"]), /whoami HTTP 500/);
    assert.equal(fx.secrets.has("system.pending"), true);
    assert.equal(fx.secrets.get("system.accessToken"), "old-token");
    assert.equal(
      fx.audits.some((e) => e.kind === "control_identity_rotate_failed"),
      true,
    );
  }
});

test("recover rejects invalid or unverifiable pending rotation without committing", async () => {
  {
    const fx = rotationFixture();
    fx.secrets.set(
      "system.pending",
      JSON.stringify({
        mode: "rotate_token",
        accessToken: "pending-token",
        password: "must-not-exist",
        deviceId: "D1",
      }),
    );
    await assert.rejects(() => fx.run(["recover"]), /invalid pending rotation/);
    assert.equal(fx.secrets.has("system.pending"), true);
    assert.equal(fx.secrets.get("system.accessToken"), "old-token");
  }
  {
    const fx = rotationFixture();
    fx.secrets.set(
      "system.pending",
      JSON.stringify({
        mode: "rotate_token",
        accessToken: "pending-token",
        deviceId: "D1",
      }),
    );
    fx.admin.whoami = async () => {
      throw new Error("whoami HTTP 500");
    };
    await assert.rejects(() => fx.run(["recover"]), /whoami HTTP 500/);
    assert.equal(fx.secrets.has("system.pending"), true);
    assert.equal(fx.secrets.get("system.accessToken"), "old-token");
  }
});

test("reset consumes stdin temp password, stages new credential, and never stores/logs the temp password", async () => {
  const fx = rotationFixture();
  const result = await fx.run(["reset", "--password-stdin"], { stdin: "temp-pw\n" });
  assert.equal(result.systemId, "@agentim-system:matrix.test");
  assert.equal(fx.secrets.has("system.pending"), false);
  assert.notEqual(fx.secrets.get("system.password"), "temp-pw");
  assert.notEqual(fx.secrets.get("system.password"), "old-pw");
  assert.equal(
    fx.admin.calls.some((c) => c.method === "changePassword"),
    true,
  );
  assert.equal(
    fx.audits.some((e) => e.kind === "control_identity_reset"),
    true,
  );
  const serialized = JSON.stringify({
    state: fx.store.state,
    secrets: fx.secrets.data,
    audits: fx.audits,
    logs: fx.logs,
  });
  assert.equal(serialized.includes("temp-pw"), false);
});

test("operator notifier forwards actor/event context via third arg without breaking string callbacks", async () => {
  const seen = [];
  const notifier = new OperatorNotifier({
    getPolicy: () => ({ operator: { roomId: "!ops:test" } }),
    sendRoom: async (roomId, text, meta) => seen.push({ roomId, text, meta }),
  });
  await notifier.notify({
    title: "T",
    text: "B",
    actor: { id: "@agent:test", kind: "agent", name: "Agent" },
    event: "operator_notify",
  });
  assert.equal(seen[0].text, "[medium] T\nB");
  assert.deepEqual(seen[0].meta, {
    actor: { id: "@agent:test", kind: "agent", name: "Agent" },
    event: "operator_notify",
  });
});

test("keyed serial queue closes concurrent last-human leave races", async () => {
  const queue = createKeyedSerialQueue();
  const state = { humans: ["u1", "u2"], systemInRoom: false };
  const guardCalls = [];
  const leave = (id, failGuard = false) =>
    queue("room", async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const remaining = state.humans.filter((item) => item !== id);
      if (remaining.length === 0 && !state.systemInRoom) {
        guardCalls.push(id);
        if (failGuard) throw new Error("system identity join failed");
        state.systemInRoom = true;
      }
      state.humans = remaining;
    });
  const results = await Promise.allSettled([leave("u1"), leave("u2", true)]);
  assert.equal(results[0].status, "fulfilled");
  assert.equal(results[1].status, "rejected");
  assert.deepEqual(guardCalls, ["u2"]);
  assert.deepEqual(state.humans, ["u2"]);
  assert.equal(state.systemInRoom, false);
});

test("remote system whitelist skips dissolved organizations and rejects invalid entries", () => {
  const activeHost = {
    hostId: "host-a",
    status: "active",
    matrixServerName: "node-a.test",
    systemMatrixId: "@agentim-system:node-a.test",
  };
  const dissolvedOrgHost = {
    hostId: "host-b",
    status: "active",
    matrixServerName: "node-b.test",
    systemMatrixId: "@agentim-system:node-b.test",
  };
  const badHost = {
    hostId: "host-c",
    status: "active",
    matrixServerName: "node-c.test",
    systemMatrixId: "@agentim-system:node-c.test",
    // deliberately overridden below with a wrong domain
  };
  badHost.systemMatrixId = "@agentim-system:node-other.test";
  const rejected = [];
  const collected = collectOrgSystemIds(
    [
      { dissolved: true, hosts: [dissolvedOrgHost] },
      { dissolved: false, hosts: [activeHost] },
      { hosts: [badHost] },
    ],
    { onRejected: (entry) => rejected.push(entry) },
  );
  assert.deepEqual(collected.systemIds, ["@agentim-system:node-a.test"]);
  assert.deepEqual(rejected, [
    {
      hostId: "host-c",
      systemMatrixId: "@agentim-system:node-other.test",
      reason: "domain_mismatch",
    },
  ]);
});

test("decentralized host publishes configured systemMatrixId into org host records", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-org-system-matrix-"));
  try {
    const master = createIdentity("user", { name: "admin" });
    const host = new DecentralizedHost({
      dataDir: dir,
      name: "Host A",
      master,
      matrix: {
        serverName: "node-a.test",
        port: 8448,
        masterMatrixId: "@admin:node-a.test",
        systemMatrixId: "@agentim-system:node-a.test",
      },
    });
    const orgId = host.createOrganization("Org A");
    const state = host.orgState(orgId);
    assert.equal(state.hosts[host.host.id].systemMatrixId, "@agentim-system:node-a.test");
    assert.equal(state.hosts[host.host.id].matrixServerName, "node-a.test");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("existing active orgs receive a signed host.update event when systemMatrixId is enabled later", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-org-system-matrix-upgrade-"));
  try {
    const master = createIdentity("user", { name: "admin" });
    const host = new DecentralizedHost({
      dataDir: dir,
      name: "Host A",
      master,
      matrix: {
        serverName: "node-a.test",
        port: 8448,
        masterMatrixId: "@admin:node-a.test",
      },
    });
    const orgId = host.createOrganization("Org A");
    assert.equal(host.orgState(orgId).hosts[host.host.id].systemMatrixId ?? null, null);
    host.setMatrixInfo({ systemMatrixId: "@agentim-system:node-a.test" });
    assert.equal(host.orgState(orgId).hosts[host.host.id].systemMatrixId, "@agentim-system:node-a.test");
    const events = host.orgEventsFor(orgId);
    const update = events.find((event) => event.type === "org.host.update");
    assert.equal(update?.data?.host?.systemMatrixId, "@agentim-system:node-a.test");
    // A separate peer reducer accepts the signed update event.
    const peer = new DecentralizedHost({
      dataDir: join(dir, "peer"),
      name: "Host B",
      master: createIdentity("user", { name: "peer-admin" }),
    });
    peer.receiveOrgEvents(events);
    const peerOrg = [...peer.listOrgs()].find((org) => org.orgId === orgId);
    assert.equal(
      peer.orgState(peerOrg.orgId).hosts[host.host.id].systemMatrixId,
      "@agentim-system:node-a.test",
    );

    // Clearing and re-enabling the system id must propagate the explicit
    // absence (no stale whitelist entry) to both local and peer ledgers.
    host.setMatrixInfo({ systemMatrixId: "" });
    assert.equal(host.orgState(orgId).hosts[host.host.id].systemMatrixId, undefined);
    peer.receiveOrgEvents(host.orgEventsFor(orgId));
    assert.equal(peer.orgState(peerOrg.orgId).hosts[host.host.id].systemMatrixId, undefined);

    host.setMatrixInfo({ systemMatrixId: "@agentim-system:node-a.test" });
    assert.equal(host.orgState(orgId).hosts[host.host.id].systemMatrixId, "@agentim-system:node-a.test");
    peer.receiveOrgEvents(host.orgEventsFor(orgId));
    assert.equal(
      peer.orgState(peerOrg.orgId).hosts[host.host.id].systemMatrixId,
      "@agentim-system:node-a.test",
    );
    const updates = host
      .orgEventsFor(orgId)
      .filter((event) => event.type === "org.host.update")
      .map((event) => event.data?.host?.systemMatrixId ?? null);
    assert.deepEqual(updates, ["@agentim-system:node-a.test", null, "@agentim-system:node-a.test"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
