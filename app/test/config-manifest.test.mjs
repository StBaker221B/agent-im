import test from "node:test";
import assert from "node:assert/strict";
import {
  CONFIG_MANIFEST_SCHEMA_VERSION,
  buildConfigManifest,
  computeConfigManifestDigest,
  diffConfigManifests,
  nextGeneration,
  validateGenerationTransition,
} from "../config-manifest.mjs";

const AGENTS = [
  {
    id: "@arch-coder:localhost",
    name: "arch-coder",
    displayName: "架构师",
    runtime: "claude",
    templateId: "coder",
    visibility: "team",
    ownerId: "usr_owner",
    hostId: "local",
    toolsMode: "template",
    approvedTools: ["Write", "Read"],
    roles: ["coder", "architect"],
    domains: ["backend", "infra"],
    accessToken: "syt_agent_token_value",
    password: "agent-password-value",
    secrets: { accessToken: "matrix.agents.arch-coder.accessToken" },
    systemPrompt: "private system prompt text",
    agentHome: "C:\\secret\\agents\\arch-coder",
  },
  {
    id: "@reviewer:localhost",
    name: "reviewer",
    runtime: "claude",
    templateId: "reviewer",
    visibility: "private",
    ownerId: "usr_owner",
    hostId: "local",
    toolsMode: "off",
    roles: ["reviewer"],
    domains: [],
  },
];

const ROOMS = [
  {
    id: "!room1:localhost",
    name: "Agent IM 群聊",
    kind: "group",
    visibility: "private",
    ownerId: "usr_owner",
    memberIds: ["@reviewer:localhost", "@arch-coder:localhost", "@human:localhost"],
    tenantId: "default",
  },
  {
    id: "!dm1:localhost",
    name: "arch-coder 私聊",
    kind: "dm",
    visibility: "private",
    ownerId: "usr_owner",
    memberIds: ["@human:localhost", "@arch-coder:localhost"],
  },
];

const TEAMS = [
  {
    id: "team_1",
    name: "软件小队",
    memberIds: ["@reviewer:localhost", "@arch-coder:localhost"],
    tenantId: "default",
  },
];

const WORKSPACES = [
  {
    id: "ws_1",
    kind: "agent",
    name: "arch-coder home",
    path: "C:\\secret\\workspaces\\arch-coder",
    ownerId: "usr_owner",
    hostId: "local",
    quotaBytes: 123,
    tenantId: "default",
  },
];

function source(patch = {}) {
  return {
    agents: AGENTS,
    rooms: ROOMS,
    teams: TEAMS,
    workspaces: WORKSPACES,
    human: { id: "@human:localhost", accessToken: "syt_human_token_value" },
    registrationToken: "registration-token-value",
    ...patch,
  };
}

function reversed(items) {
  return [...items].reverse();
}

test("manifest output is deterministic regardless of record and list order", () => {
  const first = buildConfigManifest(source(), { generation: 5 });
  const shuffled = buildConfigManifest(
    source({
      agents: reversed(AGENTS).map((agent) => ({
        ...agent,
        approvedTools: reversed(agent.approvedTools ?? []),
        roles: reversed(agent.roles ?? []),
        domains: reversed(agent.domains ?? []),
      })),
      rooms: reversed(ROOMS).map((room) => ({ ...room, memberIds: reversed(room.memberIds) })),
      teams: reversed(TEAMS).map((team) => ({ ...team, memberIds: reversed(team.memberIds) })),
      workspaces: reversed(WORKSPACES),
    }),
    { generation: 5 },
  );

  assert.deepEqual(shuffled, first);
  assert.equal(JSON.stringify(shuffled), JSON.stringify(first));
  assert.deepEqual(Object.keys(first), [
    "schemaVersion",
    "generation",
    "agents",
    "rooms",
    "teams",
    "workspaces",
    "digest",
  ]);
  assert.equal(first.schemaVersion, CONFIG_MANIFEST_SCHEMA_VERSION);
  assert.equal(first.generation, 5);
  assert.deepEqual(
    first.agents.map((agent) => agent.id),
    ["@arch-coder:localhost", "@reviewer:localhost"],
  );
  assert.deepEqual(first.agents[0].capabilities, {
    toolsMode: "template",
    approvedTools: ["Read", "Write"],
    roles: ["architect", "coder"],
    domains: ["backend", "infra"],
  });
  assert.deepEqual(first.rooms.find((room) => room.id === "!room1:localhost").memberIds, [
    "@arch-coder:localhost",
    "@human:localhost",
    "@reviewer:localhost",
  ]);
  assert.match(first.digest, /^[0-9a-f]{64}$/);
  assert.equal(first.digest, computeConfigManifestDigest(first));
});

test("manifest drops secrets, tokens, passwords, prompts and paths", () => {
  const manifest = buildConfigManifest(source(), { generation: 1 });
  const json = JSON.stringify(manifest);
  for (const value of [
    "syt_agent_token_value",
    "agent-password-value",
    "matrix.agents.arch-coder.accessToken",
    "private system prompt text",
    "syt_human_token_value",
    "registration-token-value",
    "C:\\secret",
  ]) {
    assert.equal(json.includes(value), false, value);
  }
  for (const key of ["accessToken", "password", "secrets", "systemPrompt", "agentHome", "path"]) {
    assert.equal(json.includes(`"${key}"`), false, key);
  }
  assert.equal(manifest.digest.includes("syt_"), false);
  assert.deepEqual(Object.keys(manifest.agents[0]), [
    "id",
    "name",
    "runtime",
    "template",
    "visibility",
    "owner",
    "hostId",
    "capabilities",
  ]);
});

test("diff reports added, removed and changed entities by kind and field", () => {
  const base = buildConfigManifest(source(), { generation: 1 });
  const next = buildConfigManifest(
    source({
      agents: [
        { ...AGENTS[0], runtime: "codex" },
        {
          id: "@qa:localhost",
          name: "qa",
          runtime: "script",
          templateId: "qa",
          visibility: "public",
          ownerId: "usr_owner",
          hostId: "local",
          toolsMode: "off",
          roles: ["qa"],
          domains: [],
        },
      ],
      rooms: [
        { ...ROOMS[0], name: "Renamed room", memberIds: [...ROOMS[0].memberIds, "@qa:localhost"] },
        {
          id: "!room3:localhost",
          name: "New room",
          kind: "group",
          visibility: "public",
          ownerId: "usr_owner",
          memberIds: ["@human:localhost"],
        },
      ],
      teams: [{ ...TEAMS[0], memberIds: ["@arch-coder:localhost"] }],
    }),
    { generation: 2 },
  );

  assert.deepEqual(diffConfigManifests(base, next), {
    added: [
      { kind: "agent", id: "@qa:localhost" },
      { kind: "room", id: "!room3:localhost" },
    ],
    removed: [
      { kind: "agent", id: "@reviewer:localhost" },
      { kind: "room", id: "!dm1:localhost" },
    ],
    changed: [
      { kind: "agent", id: "@arch-coder:localhost", fields: ["runtime"] },
      { kind: "room", id: "!room1:localhost", fields: ["memberIds", "name"] },
      { kind: "team", id: "team_1", fields: ["memberIds"] },
    ],
  });
  assert.notEqual(base.digest, next.digest);
  assert.deepEqual(diffConfigManifests(base, base), { added: [], removed: [], changed: [] });

  const sameConfig = buildConfigManifest(source(), { generation: 9 });
  assert.deepEqual(diffConfigManifests(base, sameConfig), { added: [], removed: [], changed: [] });
  assert.notEqual(base.digest, sameConfig.digest);
});

test("generation increments monotonically and rejects skipped moves and rollbacks", () => {
  const previous = buildConfigManifest(source(), { generation: 4 });
  const next = buildConfigManifest(source(), { generation: 5 });
  const skipped = buildConfigManifest(source(), { generation: 7 });

  assert.equal(nextGeneration(null), 1);
  assert.equal(nextGeneration(4), 5);
  assert.equal(nextGeneration(previous), 5);
  assert.throws(() => nextGeneration(0), /positive integer/);
  assert.throws(() => nextGeneration({}), /positive integer/);

  assert.deepEqual(validateGenerationTransition({ previous: null, next: 1 }), { ok: true });
  assert.deepEqual(validateGenerationTransition({ previous, next }), { ok: true });
  assert.deepEqual(validateGenerationTransition({ previous, next: skipped }), {
    ok: false,
    reason: "generation must increase by exactly 1 (4 -> 7)",
  });

  const equal = validateGenerationTransition({ previous: next, next });
  assert.equal(equal.ok, false);
  assert.match(equal.reason, /must be newer/);

  const rollback = validateGenerationTransition({ previous: next, next: previous });
  assert.equal(rollback.ok, false);
  assert.match(rollback.reason, /rollback requires allowRollback/);

  assert.deepEqual(validateGenerationTransition({ previous: next, next: previous, allowRollback: true }), {
    ok: true,
  });
  assert.equal(validateGenerationTransition({ previous: next, next, allowRollback: true }).ok, false);
  assert.equal(validateGenerationTransition({ previous, next: skipped, allowRollback: true }).ok, false);
});
