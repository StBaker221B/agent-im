import { test } from "node:test";
import assert from "node:assert/strict";
import {
  canAccessRoom,
  canDiscoverRoom,
  canDmAgent,
  canInviteAgent,
  canManageAgent,
  canSeeAgent,
  canSeeArtifact,
  canSeeTask,
  canUseAgent,
  sameTenant,
  scopeToTenant,
} from "../visibility.mjs";

const owner = { id: "@admin:localhost", role: "admin", tenantId: "acme" };
const other = { id: "@other:localhost", role: "member", tenantId: "acme" };
const stranger = { id: "@stranger:localhost", role: "member", tenantId: "other" };

function agent(overrides = {}) {
  return {
    id: "@bot:localhost",
    tenantId: "acme",
    ownerId: owner.id,
    visibility: "private",
    status: "active",
    ...overrides,
  };
}

test("private agents are visible to their owner only", () => {
  assert.equal(canSeeAgent(owner, agent()), true);
  assert.equal(canSeeAgent(other, agent()), false);
  assert.equal(canSeeAgent(owner, agent({ visibility: "private", ownerId: other.id })), true);
  assert.equal(
    canSeeAgent({ ...owner, role: "member" }, agent({ visibility: "private", ownerId: other.id })),
    false,
  );
});

test("team and public agents are visible within the same tenant", () => {
  assert.equal(canSeeAgent(other, agent({ visibility: "team" })), true);
  assert.equal(
    canSeeAgent({ ...other, teamIds: ["t1"] }, agent({ visibility: "team", teamIds: ["t1"] })),
    true,
  );
  assert.equal(
    canSeeAgent({ ...other, teamIds: ["t2"] }, agent({ visibility: "team", teamIds: ["t1"] })),
    false,
  );
  assert.equal(canSeeAgent(other, agent({ visibility: "public" })), true);
  assert.equal(canSeeAgent(stranger, agent({ visibility: "public" })), false);
});

test("deleted, unknown-visibility, missing or cross-tenant agents are hidden", () => {
  assert.equal(canSeeAgent(owner, agent({ status: "deleted" })), false);
  assert.equal(canSeeAgent(owner, agent({ visibility: "mystery" })), true);
  assert.equal(canSeeAgent({ ...owner, role: "member" }, agent({ visibility: "mystery" })), false);
  assert.equal(canSeeAgent(owner, agent({ tenantId: "other" })), false);
  assert.equal(canSeeAgent(null, agent()), false);
  assert.equal(canSeeAgent(owner, null), false);
});

test("rooms require tenant and membership", () => {
  const room = { id: "!room:localhost", tenantId: "acme", memberIds: [owner.id] };
  assert.equal(canAccessRoom(owner, room), true);
  assert.equal(canAccessRoom(other, room), false);
  assert.equal(canAccessRoom(stranger, room), false);
  assert.equal(canAccessRoom(null, room), false);
  assert.equal(canAccessRoom(owner, null), false);
  assert.equal(canAccessRoom(other, { ...room, memberIds: [other.id] }), true);
  assert.equal(canAccessRoom(owner, { id: "!legacy:localhost", tenantId: "acme" }), false);
});

test("ordinary room directory shows joined rooms plus public rooms only", () => {
  const privateRoom = {
    id: "!private:localhost",
    tenantId: "acme",
    visibility: "private",
    memberIds: [owner.id],
  };
  const publicRoom = {
    id: "!public:localhost",
    tenantId: "acme",
    visibility: "public",
    memberIds: [owner.id],
  };
  assert.equal(canDiscoverRoom(owner, privateRoom), true);
  assert.equal(canDiscoverRoom(other, privateRoom), false);
  // Admins use /api/admin/rooms for the full directory.
  assert.equal(canDiscoverRoom({ ...owner, role: "admin" }, { ...privateRoom, memberIds: [] }), false);
  assert.equal(canDiscoverRoom(other, publicRoom), true);
  assert.equal(canDiscoverRoom(stranger, publicRoom), false);
  assert.equal(canDiscoverRoom(null, publicRoom), false);
  assert.equal(canDiscoverRoom(owner, null), false);
  assert.equal(canDiscoverRoom(owner, { ...privateRoom, tenantId: "other" }), false);
});

test("tasks require an accessible room and visible owner", () => {
  const room = { id: "!room:localhost", tenantId: "acme", memberIds: [owner.id] };
  const ownerAgent = agent();
  assert.equal(canSeeTask(owner, { owner: ownerAgent.id }, { agent: ownerAgent, room }), true);
  assert.equal(canSeeTask(other, { owner: ownerAgent.id }, { agent: ownerAgent, room }), false);
  assert.equal(
    canSeeTask(owner, { owner: ownerAgent.id }, { agent: agent({ tenantId: "other" }), room }),
    false,
  );
  assert.equal(canSeeTask(owner, { owner: owner.id }, {}), true);
  assert.equal(canSeeTask(other, { owner: owner.id }, {}), false);
});

test("grant capabilities control dm/invite/use/manage", () => {
  const privateAgent = agent({ visibility: "private", ownerId: owner.id });
  assert.equal(canDmAgent(other, privateAgent), false);
  assert.equal(canInviteAgent(other, privateAgent), false);
  assert.equal(canUseAgent(other, privateAgent), false);
  assert.equal(canManageAgent(other, privateAgent), false);

  const dmGrant = agent({
    visibility: "private",
    grants: [{ subjectId: other.id, capability: "dm" }],
  });
  assert.equal(canDmAgent(other, dmGrant), true);
  assert.equal(canInviteAgent(other, dmGrant), false);
  assert.equal(canUseAgent(other, dmGrant), false);

  const adminGrant = agent({
    visibility: "private",
    grants: [{ subjectId: other.id, capability: "admin" }],
  });
  assert.equal(canDmAgent(other, adminGrant), true);
  assert.equal(canInviteAgent(other, adminGrant), true);
  assert.equal(canUseAgent(other, adminGrant), true);
  assert.equal(canManageAgent(other, adminGrant), true);

  const publicAgent = agent({ visibility: "public" });
  assert.equal(canDmAgent(other, publicAgent), true);
  assert.equal(canInviteAgent(other, publicAgent), true);
  assert.equal(canUseAgent(other, publicAgent), true);
  assert.equal(canManageAgent(other, publicAgent), false);

  assert.equal(canDmAgent(stranger, publicAgent), false);
  assert.equal(canManageAgent(stranger, privateAgent), false);
});

test("artifacts require the tenant before the admin shortcut", () => {
  const room = { id: "!room:localhost", tenantId: "acme", memberIds: [owner.id] };
  assert.equal(canSeeArtifact(owner, { tenantId: "acme", room }), true);
  // An admin may not read another tenant's artifacts.
  assert.equal(canSeeArtifact(owner, { tenantId: "other" }), false);
  // An artifact whose tenant cannot be resolved is hidden.
  assert.equal(canSeeArtifact(owner, { tenantId: null }), false);
  assert.equal(canSeeArtifact(null, { tenantId: "acme" }), false);
  assert.equal(canSeeArtifact(other, { tenantId: "acme", room: { ...room, memberIds: [other.id] } }), true);
  assert.equal(canSeeArtifact(other, { tenantId: "acme", room }), false);
  assert.equal(canSeeArtifact(stranger, { tenantId: "acme", room }), false);

  const ownerAgent = {
    id: "@owner-agent:localhost",
    tenantId: "acme",
    ownerId: owner.id,
    visibility: "private",
    status: "active",
  };
  assert.equal(
    canSeeArtifact(owner, {
      tenantId: "acme",
      task: { owner: ownerAgent.id },
      taskAgent: ownerAgent,
      taskRoom: room,
    }),
    true,
  );
  assert.equal(
    canSeeArtifact(other, {
      tenantId: "acme",
      task: { owner: ownerAgent.id },
      taskAgent: ownerAgent,
      taskRoom: room,
    }),
    false,
  );
  assert.equal(canSeeArtifact(other, { tenantId: "acme", agent: agent({ visibility: "team" }) }), true);
  assert.equal(canSeeArtifact(other, { tenantId: "acme", agent: agent({ visibility: "private" }) }), false);
});

test("workspace quota can be updated and rejects negative values", async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { Store } = await import("../store.mjs");
  const dir = mkdtempSync(join(tmpdir(), "agentim-ws-store-"));
  try {
    const path = join(dir, "workspace");
    mkdirSync(path);
    writeFileSync(
      join(dir, "state.json"),
      JSON.stringify({
        version: 1,
        homeserver: "http://127.0.0.1:8008",
        serverName: "localhost",
        human: {
          id: "@admin:localhost",
          name: "admin",
          displayName: "Admin",
          accessToken: "test-access-token",
        },
        agents: [],
        rooms: [],
      }),
    );
    const store = new Store({ dataDir: dir });
    const workspace = store.addWorkspace({ kind: "agent", name: "ws", path, quotaBytes: 1024 });
    assert.equal(workspace.quotaBytes, 1024);
    assert.equal(store.updateWorkspace(workspace.id, { quotaBytes: 2048 }).quotaBytes, 2048);
    assert.throws(() => store.updateWorkspace(workspace.id, { quotaBytes: -1 }), /bad quotaBytes/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("admin lists are scoped to the viewer tenant", () => {
  const users = [owner, other, stranger];
  assert.deepEqual(
    scopeToTenant(users, owner).map((user) => user.id),
    [owner.id, other.id],
  );
  assert.deepEqual(
    scopeToTenant(users, null).map((user) => user.id),
    users.map((user) => user.id),
  );
  assert.equal(sameTenant(owner, other), true);
  assert.equal(sameTenant(owner, stranger), false);
});
