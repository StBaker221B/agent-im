import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStore } from "../auth.mjs";

function makeStore(t) {
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-auth-naming-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const auth = new AuthStore({ dataDir });
  auth.ensureAdmin({
    id: "usr_admin",
    username: "admin",
    password: "admin-password",
    displayName: "Admin",
    tenantId: "default",
  });
  return auth;
}

test("display names stay unique within a tenant on create, update and username collisions", (t) => {
  const auth = makeStore(t);
  const { user: alice } = auth.createUser({
    username: "alice",
    password: "alice-password",
    displayName: "Alice",
    tenantId: "default",
  });
  assert.throws(
    () =>
      auth.createUser({
        username: "alice2",
        password: "alice-password",
        displayName: "alice",
        tenantId: "default",
      }),
    /display name is already in use/,
  );
  assert.throws(
    () =>
      auth.createUser({
        username: "alice3",
        password: "alice-password",
        displayName: "ALICE",
        tenantId: "default",
      }),
    /display name is already in use/,
  );
  // Another tenant may reuse the name.
  const { user: otherTenant } = auth.createUser({
    username: "alice-other",
    password: "alice-password",
    displayName: "Alice",
    tenantId: "tenant-b",
  });
  assert.equal(otherTenant.tenantId, "tenant-b");

  // Renaming to a taken display name or another member's username fails.
  assert.throws(() => auth.setDisplayName(alice.id, "Admin"), /display name is already in use/);
  auth.createUser({
    username: "bob",
    password: "bob-password",
    displayName: "Bob",
    tenantId: "default",
  });
  assert.throws(() => auth.setDisplayName(alice.id, "bob"), /display name is already in use/);
  // Keeping/renaming to a free name works; own name is not treated as conflict.
  assert.equal(auth.setDisplayName(alice.id, "Alice Cooper"), "Alice Cooper");
  assert.equal(auth.setDisplayName(alice.id, "Alice Cooper"), "Alice Cooper");
});
