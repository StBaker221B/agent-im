import test from "node:test";
import assert from "node:assert/strict";
import {
  ACTOR_KEYS,
  ACTOR_KINDS,
  PENDING_ROTATION_MODES,
  SYSTEM_EVENT_TYPES,
  SYSTEM_LOCALPART_RE,
  buildControlMetadata,
  classifySenderKind,
  collectRemoteSystemIds,
  filterParticipantIds,
  isSystemLocalpart,
  isSystemMatrixId,
  normalizeActor,
  normalizePendingRotation,
  normalizeSystemEvent,
  parseControlMetadata,
  parseMatrixId,
  rotationRecoveryPlan,
  validateLedgerSystemMatrixId,
} from "../system-identity.mjs";

test("reserved localpart namespace matches only agentim-system names", () => {
  assert.equal(SYSTEM_LOCALPART_RE.test("agentim-system"), true);
  assert.equal(SYSTEM_LOCALPART_RE.test("agentim-system-node-a"), true);
  assert.equal(SYSTEM_LOCALPART_RE.test("agentim-system-abc.def=1_2"), true);
  for (const localpart of [
    "notifications",
    "agentim-system-",
    "agentim-system-A",
    "agentim-system-a b",
    "",
  ]) {
    assert.equal(isSystemLocalpart(localpart), false, localpart);
  }
  assert.equal(isSystemLocalpart("agentim-system"), true);
  assert.deepEqual(parseMatrixId("@agentim-system:node-a.test"), {
    localpart: "agentim-system",
    domain: "node-a.test",
  });
  assert.equal(parseMatrixId("agentim-system"), null);
  assert.equal(parseMatrixId("@agentim-system:node-a.test:8448")?.domain, "node-a.test:8448");
  assert.equal(isSystemLocalpart(parseMatrixId("@agentim-system:node-a.test")?.localpart), true);
});

test("classifySenderKind trusts kinds first, then reserved localpart, then human", () => {
  const kinds = new Map([
    ["@alice:test", "human"],
    ["@agentim-system:test", "system"],
    ["@agentim-system-fake:test", "agent"],
  ]);
  assert.equal(classifySenderKind({ senderId: "@alice:test", kinds }), "human");
  assert.equal(classifySenderKind({ senderId: "@agentim-system:test", kinds }), "system");
  assert.equal(classifySenderKind({ senderId: "@agentim-system-fake:test", kinds }), "agent");
  assert.equal(classifySenderKind({ senderId: "@agentim-system-fake:other", kinds }), "unknown");
  assert.equal(classifySenderKind({ senderId: "@agentim-system:other", kinds }), "unknown");
  assert.equal(classifySenderKind({ senderId: "@bob:test", kinds }), "human");
  assert.equal(classifySenderKind({ senderId: "human", kinds }), "human");
  assert.equal(
    classifySenderKind({
      senderId: "@agentim-system-fake:test",
      kinds: { "@agentim-system-fake:test": "human" },
    }),
    "human",
  );
  assert.equal(
    classifySenderKind({
      senderId: "@agentim-system-fake:test",
      kinds: new Map([["@agentim-system-fake:test", { kind: "agent" }]]),
    }),
    "agent",
  );
  assert.deepEqual(
    filterParticipantIds(["@alice:test", "@agentim-system:test", "@bob:test"], ["@agentim-system:test"]),
    ["@alice:test", "@bob:test"],
  );
  assert.equal(isSystemMatrixId("@agentim-system:test", new Set(["@agentim-system:test"])), true);
  assert.equal(isSystemMatrixId("@agentim-system:test", ["@other:test"]), false);
});

test("actor and control metadata stay closed to id/kind/name and ignore non-system senders", () => {
  assert.deepEqual(ACTOR_KEYS, ["id", "kind", "name"]);
  assert.deepEqual(ACTOR_KINDS, ["agent", "human", "automation", "system"]);
  assert.ok(SYSTEM_EVENT_TYPES.includes("task_dispatch"));
  assert.ok(SYSTEM_EVENT_TYPES.includes("automation_message"));
  assert.deepEqual(normalizeActor({ id: " agent-1 ", kind: "agent", name: "Agent", ownerId: "admin" }), {
    id: "agent-1",
    kind: "agent",
    name: "Agent",
  });
  assert.equal(normalizeActor({ id: "a", kind: "owner", name: "Bad" }), null);
  assert.equal(normalizeActor({ kind: "agent", name: "No id" }), null);
  assert.equal(normalizeActor(null), null);
  assert.equal(normalizeActor([]), null);
  const longActor = normalizeActor({ id: "x".repeat(300), kind: "human", name: "n".repeat(100) });
  assert.equal(longActor.id.length, 255);
  assert.equal(longActor.name.length, 80);
  assert.deepEqual(Object.keys(longActor), ["id", "kind", "name"]);

  assert.equal(normalizeSystemEvent("task_notify"), "task_notify");
  assert.equal(normalizeSystemEvent("unknown_event"), null);
  assert.equal(normalizeSystemEvent("x".repeat(41)), null);
  assert.equal(normalizeSystemEvent(" automation_message "), "automation_message");

  const built = buildControlMetadata({
    event: "task_dispatch",
    actor: { id: "task-agent", kind: "agent", name: "Task Agent", ownerId: "leak" },
  });
  assert.deepEqual(built, {
    systemEvent: "task_dispatch",
    actor: { id: "task-agent", kind: "agent", name: "Task Agent" },
  });
  assert.deepEqual(buildControlMetadata({ event: "bogus", actor: null }), {
    systemEvent: null,
    actor: null,
  });

  const content = {
    "com.agentim.system_event": "task_notify",
    "com.agentim.actor": { id: "admin", kind: "human", name: "Admin", ownerId: "extra" },
  };
  assert.deepEqual(parseControlMetadata(content, { senderKind: "human" }), {
    systemEvent: null,
    actor: null,
  });
  assert.deepEqual(parseControlMetadata(content, { senderKind: "agent" }), {
    systemEvent: null,
    actor: null,
  });
  assert.deepEqual(parseControlMetadata(content, { senderKind: "unknown" }), {
    systemEvent: null,
    actor: null,
  });
  assert.deepEqual(parseControlMetadata(content, { senderKind: "system" }), {
    systemEvent: "task_notify",
    actor: { id: "admin", kind: "human", name: "Admin" },
  });
  assert.deepEqual(
    parseControlMetadata(
      {
        "com.agentim.system_event": "not_real",
        "com.agentim.actor": { id: "x", kind: "bogus", name: "X" },
      },
      { senderKind: "system" },
    ),
    { systemEvent: null, actor: null },
  );
});

test("normalizePendingRotation validates each mode and field combination", () => {
  assert.deepEqual(PENDING_ROTATION_MODES, ["rotate_token", "rotate_password", "reset"]);
  const tokenOnly = normalizePendingRotation({
    accessToken: "T1",
    deviceId: "D1",
    mode: "rotate_token",
    stagedAt: 123,
    extra: "drop-me",
  });
  assert.deepEqual(tokenOnly, {
    mode: "rotate_token",
    accessToken: "T1",
    deviceId: "D1",
    stagedAt: 123,
  });
  assert.equal(Object.hasOwn(tokenOnly, "password"), false);
  assert.deepEqual(
    normalizePendingRotation(
      JSON.stringify({
        accessToken: "T2",
        password: "P2",
        deviceId: "D2",
        mode: "rotate_password",
        stagedAt: "2026-12-20T00:00:00.000Z",
      }),
    ),
    {
      mode: "rotate_password",
      accessToken: "T2",
      deviceId: "D2",
      password: "P2",
      stagedAt: "2026-12-20T00:00:00.000Z",
    },
  );
  assert.equal(
    normalizePendingRotation({ accessToken: "T3", password: "P3", deviceId: "D3", mode: "reset" }).password,
    "P3",
  );

  assert.throws(
    () => normalizePendingRotation({ accessToken: "T", deviceId: "D", mode: "rotate_token", password: "P" }),
    /password is forbidden/,
  );
  assert.throws(
    () =>
      normalizePendingRotation({
        accessToken: "T",
        deviceId: "D",
        mode: "rotate_token",
        password: undefined,
      }),
    /password is forbidden/,
  );
  assert.throws(
    () => normalizePendingRotation({ accessToken: "T", deviceId: "D", mode: "rotate_password" }),
    /password required/,
  );
  assert.throws(
    () =>
      normalizePendingRotation({ accessToken: "T", deviceId: "D", mode: "rotate_password", password: "" }),
    /password required/,
  );
  assert.throws(
    () => normalizePendingRotation({ accessToken: "T", deviceId: "D", mode: "reset" }),
    /password required/,
  );
  assert.throws(
    () => normalizePendingRotation({ accessToken: "T", deviceId: "D", mode: "bogus" }),
    /invalid mode/,
  );
  assert.throws(
    () => normalizePendingRotation({ deviceId: "D", mode: "rotate_token" }),
    /accessToken required/,
  );
  assert.throws(
    () => normalizePendingRotation({ accessToken: "T", mode: "rotate_token" }),
    /deviceId required/,
  );
  assert.throws(
    () => normalizePendingRotation({ accessToken: "T", deviceId: "D", mode: "rotate_token", stagedAt: {} }),
    /invalid stagedAt/,
  );
  assert.throws(() => normalizePendingRotation("{not json"), /malformed json/);
  assert.throws(() => normalizePendingRotation(null), /object required/);
});

test("rotationRecoveryPlan keeps token-only rotation away from password probes/change", () => {
  const tokenPlan = rotationRecoveryPlan(
    { accessToken: "T", deviceId: "D", mode: "rotate_token" },
    { hasOldToken: true },
  );
  assert.equal(tokenPlan.skipPassword, true);
  assert.deepEqual(tokenPlan.passwordProbes, []);
  assert.equal(tokenPlan.changePassword, false);
  assert.deepEqual(tokenPlan.commit, { accessToken: true, password: false });
  assert.equal(tokenPlan.revokeOldToken, true);
  assert.equal(tokenPlan.cleanupDevices, true);

  const passwordPlan = rotationRecoveryPlan(
    { accessToken: "T", deviceId: "D", mode: "rotate_password", password: "P" },
    { hasOldToken: false },
  );
  assert.equal(passwordPlan.skipPassword, false);
  assert.deepEqual(passwordPlan.passwordProbes, ["new", "old"]);
  assert.equal(passwordPlan.changePassword, true);
  assert.deepEqual(passwordPlan.commit, { accessToken: true, password: true });
  assert.equal(passwordPlan.revokeOldToken, false);

  const resetPlan = rotationRecoveryPlan(
    { accessToken: "T", deviceId: "D", mode: "reset", password: "P" },
    { hasOldToken: true },
  );
  assert.equal(resetPlan.skipPassword, false);
  assert.deepEqual(resetPlan.passwordProbes, ["new"]);
  assert.equal(resetPlan.changePassword, false);
  assert.deepEqual(resetPlan.commit, { accessToken: true, password: true });
});

test("ledger systemMatrixId validation enforces domain, reserved localpart and local kinds", () => {
  assert.deepEqual(
    validateLedgerSystemMatrixId({
      systemMatrixId: "@agentim-system-node-a:node-a.test",
      matrixServerName: "Node-A.Test",
    }),
    {
      ok: true,
      systemMatrixId: "@agentim-system-node-a:node-a.test",
      localpart: "agentim-system-node-a",
      domain: "node-a.test",
    },
  );
  assert.equal(
    validateLedgerSystemMatrixId({
      systemMatrixId: "@agentim-system-node-a:node-a.test",
      matrixServerName: "node-b.test",
    }).reason,
    "domain_mismatch",
  );
  assert.equal(
    validateLedgerSystemMatrixId({
      systemMatrixId: "@notifications:node-a.test",
      matrixServerName: "node-a.test",
    }).reason,
    "invalid_localpart",
  );
  assert.equal(
    validateLedgerSystemMatrixId({
      systemMatrixId: "not-a-matrix-id",
      matrixServerName: "node-a.test",
    }).reason,
    "invalid_matrix_id",
  );
  assert.equal(
    validateLedgerSystemMatrixId({
      systemMatrixId: "@agentim-system:node-a.test",
      matrixServerName: "",
    }).reason,
    "missing_matrix_server",
  );
  assert.equal(
    validateLedgerSystemMatrixId({
      systemMatrixId: "@agentim-system:node-a.test",
      matrixServerName: "node-a.test",
      kinds: new Map([["@agentim-system:node-a.test", "human"]]),
    }).reason,
    "local_kind_conflict",
  );

  const rejected = [];
  const hosts = [
    {
      hostId: "host-a",
      status: "active",
      matrixServerName: "node-a.test",
      systemMatrixId: "@agentim-system-node-a:node-a.test",
    },
    {
      hostId: "host-b",
      status: "active",
      matrixServerName: "node-b.test",
      systemMatrixId: "@notifications:node-b.test",
    },
    {
      hostId: "host-c",
      status: "active",
      matrixServerName: "node-c.test",
      systemMatrixId: "@agentim-system-c:node-other.test",
    },
    {
      hostId: "host-d",
      status: "active",
      matrixServerName: "node-d.test",
      systemMatrixId: "@agentim-system-d:node-d.test",
    },
    {
      hostId: "host-e",
      status: "removed",
      matrixServerName: "node-e.test",
      systemMatrixId: "@agentim-system-e:node-e.test",
    },
  ];
  const collected = collectRemoteSystemIds(hosts, {
    kinds: new Map([["@agentim-system-d:node-d.test", "agent"]]),
    onRejected: (entry) => rejected.push(entry),
  });
  assert.deepEqual(collected.systemIds, ["@agentim-system-node-a:node-a.test"]);
  assert.deepEqual(
    collected.rejected.map((entry) => [entry.hostId, entry.reason]),
    [
      ["host-b", "invalid_localpart"],
      ["host-c", "domain_mismatch"],
      ["host-d", "local_kind_conflict"],
    ],
  );
  assert.deepEqual(rejected, collected.rejected);
});
