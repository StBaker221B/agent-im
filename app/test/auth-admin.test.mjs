import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStore, LoginLimiter } from "../auth.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "agentim-auth-admin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function adminStore(t) {
  const dataDir = tempDir(t);
  const store = new AuthStore({ dataDir });
  const { user } = store.ensureAdmin({
    id: "@admin:localhost",
    username: "admin",
    password: "correct horse battery",
    displayName: "Admin",
    tenantId: "default",
  });
  return { dataDir, store, user };
}

test("createUser validates and lists status", (t) => {
  const { store } = adminStore(t);
  const { user, created } = store.createUser({
    username: "alice",
    password: "alice-password",
    displayName: "Alice",
    tenantId: "acme",
  });
  assert.equal(created, true);
  assert.equal(user.username, "alice");
  assert.equal(user.role, "member");
  assert.equal(user.status, "active");
  assert.equal(store.userCount, 2);
  assert.throws(
    () => store.createUser({ username: "alice", password: "another password" }),
    /already exists/,
  );
  assert.throws(() => store.createUser({ username: "bob", password: "short" }), /at least 8/);
});

test("changePassword keeps the current session and revokes others", (t) => {
  const { store, user } = adminStore(t);
  const first = store.login("admin", "correct horse battery");
  const second = store.login("admin", "correct horse battery");

  assert.equal(
    store.changePassword(user.id, "wrong password", "new password 123", {
      keepToken: first.token,
    }),
    false,
  );
  assert.throws(() =>
    store.changePassword(user.id, "correct horse battery", "short", {
      keepToken: first.token,
    }),
  );

  assert.equal(
    store.changePassword(user.id, "correct horse battery", "new password 123", {
      keepToken: first.token,
    }),
    true,
  );
  assert.equal(store.verify(first.token).username, "admin");
  assert.equal(store.verify(second.token), null);
  assert.equal(store.login("admin", "correct horse battery"), null);
  assert.equal(store.login("admin", "new password 123").user.username, "admin");
});

test("resetPassword revokes all sessions", (t) => {
  const { store, user } = adminStore(t);
  const session = store.login("admin", "correct horse battery");
  assert.equal(store.resetPassword(user.id, "admin reset password"), true);
  assert.equal(store.verify(session.token), null);
  assert.equal(store.login("admin", "admin reset password").user.username, "admin");
});

test("listSessions marks the current session and revokeAll keeps it", (t) => {
  const { store, user } = adminStore(t);
  const first = store.login("admin", "correct horse battery");
  const second = store.login("admin", "correct horse battery");
  const sessions = store.listSessions(user.id, { currentToken: first.token });
  assert.equal(sessions.length, 2);
  assert.equal(sessions.filter((s) => s.current).length, 1);
  assert.equal(sessions.find((s) => s.current).id.length > 20, true);

  assert.equal(store.revokeAllSessions(user.id, { keepToken: first.token }), 1);
  assert.equal(store.verify(first.token).username, "admin");
  assert.equal(store.verify(second.token), null);
});

test("disabled users cannot login or verify, and deletion revokes sessions", (t) => {
  const { store } = adminStore(t);
  const { user: alice } = store.createUser({
    username: "alice",
    password: "alice-password",
    tenantId: "default",
  });
  const session = store.login("alice", "alice-password");
  assert.equal(session.user.username, "alice");

  assert.equal(store.setUserStatus(alice.id, "disabled"), true);
  assert.equal(store.verify(session.token), null);
  assert.equal(store.login("alice", "alice-password"), null);
  assert.equal(store.listUsers().find((u) => u.username === "alice").status, "disabled");

  assert.equal(store.setUserStatus(alice.id, "active"), true);
  const again = store.login("alice", "alice-password");
  assert.equal(again.user.username, "alice");
  assert.equal(store.deleteUser(alice.id), true);
  assert.equal(store.verify(again.token), null);
  assert.equal(store.login("alice", "alice-password"), null);
});

test("LoginLimiter blocks after five failures and resets on success", () => {
  let clock = Date.now();
  const limiter = new LoginLimiter({ maxFailures: 5, windowMs: 60_000, now: () => clock });
  for (let i = 0; i < 5; i += 1) {
    assert.equal(limiter.check("admin").allowed, true);
    limiter.fail("admin");
  }
  const blocked = limiter.check("admin");
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterMs > 0);
  clock += 60_001;
  assert.equal(limiter.check("admin").allowed, true);
  limiter.success("admin");
  assert.equal(limiter.check("admin").allowed, true);
});

test("matrixId is stored and exposed without token refs", (t) => {
  const { store } = adminStore(t);
  const { user } = store.createUser({
    username: "alice",
    password: "alice-password",
    displayName: "Alice",
  });
  assert.equal(user.matrixId, null);
  assert.equal(store.setMatrixId(user.id, "@alice:localhost"), true);
  const listed = store.listUsers().find((item) => item.id === user.id);
  assert.equal(listed.matrixId, "@alice:localhost");
  const reloaded = new store.constructor({ dataDir: store.dataDir });
  assert.equal(reloaded.listUsers().find((item) => item.id === user.id).matrixId, "@alice:localhost");
});
