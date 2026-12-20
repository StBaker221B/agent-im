import test from "node:test";
import assert from "node:assert/strict";
import {
  actorFromAgent,
  actorFromAutomation,
  actorFromTask,
  actorFromUser,
  controlActorLine,
  defaultSystemDisplayName,
  normalizeSystemIdentity,
  resolveControlIdentityMode,
  resolveSystemLocalpart,
  validateSystemIdentityConfig,
} from "../system-identity.mjs";
import { stripSecrets, hydrateState } from "../secrets.mjs";
import { createMatrixAdmin } from "../matrix-admin.mjs";
import { needsSystemForLastHumanLeave } from "../room-lifecycle.mjs";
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
