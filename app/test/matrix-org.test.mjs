import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStore } from "../auth.mjs";
import { buildMatrixAgentCards, buildOrgView, normalizeOrgName } from "../matrix-org.mjs";
import { DecentralizedHost } from "../decentralized/host.mjs";
import { createIdentity } from "../../engine/src/decentralized/crypto.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "agentim-matrix-org-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("Matrix org view projects tenant members and admins", (t) => {
  const dataDir = tempDir(t);
  const auth = new AuthStore({ dataDir });
  const { user: admin } = auth.ensureAdmin({
    id: "@admin:localhost",
    username: "admin",
    password: "admin-password-123",
    displayName: "Admin",
    tenantId: "acme",
  });
  auth.createUser({
    username: "alice",
    password: "alice-password-123",
    displayName: "Alice",
    tenantId: "acme",
  });
  auth.createUser({ username: "bob", password: "bob-password-123", displayName: "Bob", tenantId: "other" });
  const store = {
    human: { id: admin.matrixId, tenantId: "acme" },
    tenant: (id) =>
      id === "acme" ? { id: "acme", name: "Acme Org", kind: "company", registrationPolicy: "invite" } : null,
  };
  const view = buildOrgView({ auth, store, user: { tenantId: "acme" } });
  assert.equal(view.org.name, "Acme Org");
  assert.equal(view.org.id, "acme");
  assert.deepEqual(view.org.members.map((m) => m.username).sort(), ["admin", "alice"]);
  assert.deepEqual(view.org.admins, [admin.id]);
  assert.equal(view.org.members.find((m) => m.username === "alice").role, "member");
});

test("Matrix org role changes guard the last active admin", (t) => {
  const dataDir = tempDir(t);
  const auth = new AuthStore({ dataDir });
  const { user: admin } = auth.ensureAdmin({
    id: "@admin:localhost",
    username: "admin",
    password: "admin-password-123",
    displayName: "Admin",
    tenantId: "default",
  });
  const { user: alice } = auth.createUser({
    username: "alice",
    password: "alice-password-123",
    displayName: "Alice",
    tenantId: "default",
  });
  assert.throws(() => auth.setUserRole(admin.id, "member"), /last active admin/);
  assert.equal(auth.setUserRole(alice.id, "admin"), true);
  assert.equal(auth.listUsers().find((u) => u.id === alice.id).role, "admin");
  assert.equal(auth.setUserRole(admin.id, "member"), true);
  assert.equal(auth.listUsers().find((u) => u.id === admin.id).role, "member");
  assert.equal(normalizeOrgName("  Acme  "), "Acme");
});

test("Matrix public agents map to directory cards and private agents are excluded", () => {
  const store = {
    agents: [
      {
        id: "@pub:localhost",
        name: "pub",
        displayName: "Public Agent",
        visibility: "public",
        runtime: "claude",
      },
      { id: "@team:localhost", name: "team", visibility: "team", teams: ["core"] },
      { id: "@priv:localhost", name: "priv", visibility: "private" },
      { id: "@gone:localhost", name: "gone", visibility: "public", status: "deleted" },
    ],
  };
  const cards = buildMatrixAgentCards(store);
  assert.deepEqual(cards.map((c) => c.agentId).sort(), ["@pub:localhost", "@team:localhost"]);
  assert.equal(cards.find((c) => c.agentId === "@pub:localhost").displayName, "Public Agent");
  assert.deepEqual(cards.find((c) => c.agentId === "@team:localhost").teams, ["core"]);
});

test("Matrix agents publish into a signed org directory snapshot", async (t) => {
  const dir = tempDir(t);
  const master = createIdentity("user", { name: "Master" });
  const host = new DecentralizedHost({ dataDir: dir, name: "Matrix Host", master });
  const endpoint = await host.listen({ port: 0, bind: "127.0.0.1" });
  t.after(() => host.close());
  assert.ok(endpoint.startsWith("http://127.0.0.1:"));
  const orgId = host.createOrganization("Matrix Org");
  const cards = buildMatrixAgentCards({
    agents: [
      { id: "@pub:localhost", name: "pub", displayName: "Public Agent", visibility: "public" },
      { id: "@priv:localhost", name: "priv", visibility: "private" },
    ],
  });
  const snapshot = host.publishDirectory(orgId, cards);
  assert.equal(snapshot.agents.length, 1);
  assert.equal(snapshot.agents[0].agentId, "@pub:localhost");
  const listed = host.directoryAgents(orgId);
  assert.equal(
    listed.some((card) => card.agentId === "@pub:localhost"),
    true,
  );
  assert.equal(
    listed.some((card) => card.agentId === "@priv:localhost"),
    false,
  );
});
