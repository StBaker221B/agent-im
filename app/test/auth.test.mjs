import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AuthStore,
  SESSION_COOKIE,
  clearSessionCookie,
  hashPassword,
  hashToken,
  isPublicApi,
  parseCookies,
  sessionCookie,
  tokenFromHeaders,
  verifyPassword,
} from "../auth.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "agentim-auth-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function adminStore(t, options = {}) {
  const dataDir = tempDir(t);
  const store = new AuthStore({ dataDir, ...options });
  const { user } = store.ensureAdmin({
    id: "@admin:localhost",
    username: "admin",
    password: "correct horse battery",
    displayName: "Admin",
    tenantId: "default",
  });
  return { dataDir, store, user };
}

test("hashPassword salts each hash and verifyPassword checks it", () => {
  const first = hashPassword("correct horse battery");
  const second = hashPassword("correct horse battery");
  assert.match(first, /^scrypt\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
  assert.notEqual(first, second);
  assert.equal(verifyPassword("correct horse battery", first), true);
  assert.equal(verifyPassword("wrong password", first), false);
  assert.equal(verifyPassword("correct horse battery", "not-a-hash"), false);
  assert.equal(verifyPassword("correct horse battery", ""), false);
});

test("ensureAdmin creates one admin bound to the human identity", (t) => {
  const { dataDir, store, user } = adminStore(t);
  assert.equal(store.userCount, 1);
  assert.equal(user.id, "@admin:localhost");
  assert.equal(user.username, "admin");
  assert.equal(user.role, "admin");
  assert.equal(user.tenantId, "default");
  const raw = readFileSync(join(dataDir, "auth.json"), "utf8");
  assert.ok(!raw.includes("correct horse battery"));
  assert.ok(raw.includes("scrypt$"));
});

test("ensureAdmin is idempotent once a user exists", (t) => {
  const { store } = adminStore(t);
  const again = store.ensureAdmin({
    id: "@other:localhost",
    username: "other",
    password: "another password",
    displayName: "Other",
    tenantId: "default",
  });
  assert.equal(again.created, false);
  assert.equal(store.userCount, 1);
});

test("setDisplayName trims, sanitizes, persists, and validates", (t) => {
  const { dataDir, store } = adminStore(t);
  assert.equal(store.setDisplayName("@admin:localhost", "  Admin Renamed  "), "Admin Renamed");
  assert.equal(store.listUsers()[0].displayName, "Admin Renamed");
  assert.equal(store.setDisplayName("@admin:localhost", "Admin\u0000 Renamed"), "Admin Renamed");
  const raw = readFileSync(join(dataDir, "auth.json"), "utf8");
  assert.ok(raw.includes("Admin Renamed"));
  assert.throws(() => store.setDisplayName("@admin:localhost", "   "), /required/);
  assert.throws(() => store.setDisplayName("@admin:localhost", "x".repeat(65)), /64/);
  assert.equal(store.setDisplayName("@missing:localhost", "Nobody"), null);
});

test("login returns a token that is only stored hashed", (t) => {
  const { dataDir, store } = adminStore(t);
  const session = store.login("admin", "correct horse battery");
  assert.ok(session?.token);
  assert.ok(session.expiresAt > Date.now());
  assert.equal(session.user.username, "admin");

  const raw = readFileSync(join(dataDir, "auth.json"), "utf8");
  assert.ok(!raw.includes(session.token));
  assert.ok(raw.includes(hashToken(session.token)));

  const verified = store.verify(session.token);
  assert.equal(verified.username, "admin");
  assert.equal(verified.passwordHash, undefined);
});

test("login rejects a wrong password or unknown user", (t) => {
  const { store } = adminStore(t);
  assert.equal(store.login("admin", "wrong password"), null);
  assert.equal(store.login("nobody", "correct horse battery"), null);
});

test("verify rejects unknown tokens and prunes expired sessions", (t) => {
  let clock = Date.now();
  const dataDir = tempDir(t);
  const store = new AuthStore({ dataDir, sessionTtlMs: 1_000, now: () => clock });
  store.ensureAdmin({
    id: "@admin:localhost",
    username: "admin",
    password: "correct horse battery",
    displayName: "Admin",
    tenantId: "default",
  });
  const session = store.login("admin", "correct horse battery");
  assert.equal(store.verify("not-a-token"), null);
  clock += 1_001;
  assert.equal(store.verify(session.token), null);
  const raw = JSON.parse(readFileSync(join(dataDir, "auth.json"), "utf8"));
  assert.equal(raw.sessions.length, 0);
});

test("logout invalidates the session", (t) => {
  const { store } = adminStore(t);
  const session = store.login("admin", "correct horse battery");
  assert.equal(store.logout(session.token), true);
  assert.equal(store.verify(session.token), null);
  assert.equal(store.logout(session.token), false);
});

test("listUsers never exposes password hashes", (t) => {
  const { store } = adminStore(t);
  const users = store.listUsers();
  assert.equal(users.length, 1);
  assert.equal(users[0].username, "admin");
  assert.equal(users[0].passwordHash, undefined);
});

test("parseCookies handles multiple cookies and encoded values", () => {
  assert.deepEqual(parseCookies("a=1; b=hello%20world; " + SESSION_COOKIE + "=abc"), {
    a: "1",
    b: "hello world",
    [SESSION_COOKIE]: "abc",
  });
  assert.deepEqual(parseCookies(""), {});
  assert.deepEqual(parseCookies(undefined), {});
});

test("session cookies are HttpOnly, SameSite=Lax and optionally Secure", () => {
  const plain = sessionCookie("token", { maxAgeSeconds: 60 });
  assert.match(plain, new RegExp(`^${SESSION_COOKIE}=token;`));
  assert.match(plain, /HttpOnly/);
  assert.match(plain, /SameSite=Lax/);
  assert.match(plain, /Max-Age=60/);
  assert.ok(!/Secure/.test(plain));
  assert.match(sessionCookie("token", { maxAgeSeconds: 60, secure: true }), /; Secure/);
  assert.match(clearSessionCookie(), /Max-Age=0/);
});

test("tokenFromHeaders prefers Bearer and falls back to the session cookie", () => {
  assert.equal(tokenFromHeaders({ authorization: "Bearer abc123" }), "abc123");
  assert.equal(tokenFromHeaders({ authorization: "bearer abc123" }), "abc123");
  assert.equal(tokenFromHeaders({ cookie: `${SESSION_COOKIE}=cookie-token` }), "cookie-token");
  assert.equal(
    tokenFromHeaders({ authorization: "Bearer header-token", cookie: `${SESSION_COOKIE}=cookie-token` }),
    "header-token",
  );
  assert.equal(tokenFromHeaders({}), null);
  assert.equal(tokenFromHeaders({ authorization: "Basic abc" }), null);
});

test("isPublicApi allows health, auth entrypoints and host protocol only", () => {
  assert.equal(isPublicApi("GET", "/api/health"), true);
  assert.equal(isPublicApi("GET", "/api/auth/me"), true);
  assert.equal(isPublicApi("GET", "/api/auth/config"), true);
  assert.equal(isPublicApi("POST", "/api/auth/login"), true);
  assert.equal(isPublicApi("POST", "/api/auth/register"), true);
  assert.equal(isPublicApi("POST", "/api/feedback"), true);
  assert.equal(isPublicApi("POST", "/api/automation-hooks/awh_abcdefghijklmnop"), true);
  assert.equal(isPublicApi("GET", "/api/automation-hooks/awh_abcdefghijklmnop"), false);
  assert.equal(isPublicApi("POST", "/api/automation-hooks/awh_bad/path"), false);
  assert.equal(isPublicApi("POST", "/api/agent-tools/gate"), true);
  assert.equal(isPublicApi("POST", "/api/hosts/host_1/heartbeat"), true);
  assert.equal(isPublicApi("GET", "/api/hosts/host_1/turns/next"), true);
  assert.equal(isPublicApi("GET", "/api/hosts/host_1/control-events"), true);
  assert.equal(isPublicApi("POST", "/api/hosts/host_1/turns/t1/events"), true);
  assert.equal(isPublicApi("GET", "/api/hosts/host_1/heartbeat"), false);
  assert.equal(isPublicApi("POST", "/api/hosts/host_1/turns/t1/events/extra"), false);
  assert.equal(isPublicApi("GET", "/api/auth/login"), false);
  assert.equal(isPublicApi("GET", "/api/bootstrap"), false);
  assert.equal(isPublicApi("GET", "/api/events"), false);
  assert.equal(isPublicApi("POST", "/api/auth/logout"), false);
});

test("zero TTL keeps sessions alive and uses a one-year cookie", (t) => {
  let clock = Date.now();
  const dataDir = tempDir(t);
  const store = new AuthStore({ dataDir, sessionTtlMs: 0, now: () => clock });
  store.ensureAdmin({
    id: "@admin:localhost",
    username: "admin",
    password: "correct horse battery",
    displayName: "Admin",
    tenantId: "default",
  });
  const session = store.login("admin", "correct horse battery");
  assert.equal(session.expiresAt, null);
  assert.equal(store.cookieMaxAgeSeconds, 365 * 24 * 60 * 60);
  clock += 10 * 365 * 24 * 60 * 60 * 1000;
  assert.equal(store.verify(session.token).username, "admin");
  const raw = JSON.parse(readFileSync(join(dataDir, "auth.json"), "utf8"));
  assert.equal(raw.sessions.length, 1);
});

test("sessions expose last activity, UA and IP without leaking the token", (t) => {
  let clock = 1_000_000;
  const { store, user } = adminStore(t, { now: () => clock });
  const session = store.login("admin", "correct horse battery", {
    userAgent: "TestBrowser/1.0",
    ip: "127.0.0.1",
  });
  let listed = store.listSessions(user.id, { currentToken: session.token });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].userAgent, "TestBrowser/1.0");
  assert.equal(listed[0].ip, "127.0.0.1");
  assert.equal(listed[0].lastSeenAt, new Date(clock).toISOString());
  assert.equal(listed[0].current, true);
  assert.equal(listed[0].token, undefined);
  assert.equal(listed[0].tokenHash, undefined);

  clock += 61_000;
  store.verify(session.token);
  listed = store.listSessions(user.id, { currentToken: session.token });
  assert.equal(listed[0].lastSeenAt, new Date(clock).toISOString());
});
