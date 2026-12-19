// Human accounts and API sessions for the Agent IM control plane.
//
// Auth is opt-in (AGENT_IM_AUTH=enabled). This module owns password hashing,
// session tokens and cookie helpers; server.mjs only wires the HTTP surface.
// Passwords use scrypt with a per-user salt. Session tokens are returned once
// to the caller and persisted only as SHA-256 hashes.

import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";

export const SESSION_COOKIE = "agentim_session";
export const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_SESSIONS_PER_USER = 50;

export function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(String(password), salt, 64);
  return `scrypt$${salt.toString("base64")}$${hash.toString("base64")}`;
}

export function verifyPassword(password, stored) {
  const [scheme, saltB64, hashB64] = String(stored ?? "").split("$");
  if (scheme !== "scrypt" || !saltB64 || !hashB64) return false;
  try {
    const salt = Buffer.from(saltB64, "base64");
    const expected = Buffer.from(hashB64, "base64");
    if (!salt.length || !expected.length) return false;
    const actual = scryptSync(String(password), salt, expected.length);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

const DUMMY_HASH = hashPassword("agentim-dummy-password");

export function hashToken(token) {
  return createHash("sha256").update(String(token)).digest("hex");
}

export function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    tenantId: user.tenantId,
    status: user.status ?? "active",
    matrixId: user.matrixId ?? null,
    createdAt: user.createdAt,
  };
}

function validatePassword(password) {
  if (String(password ?? "").length < 8) throw new Error("password must be at least 8 characters");
}

function validateUsername(username) {
  const clean = String(username ?? "").trim();
  if (!clean || clean.length > 64 || /\s/.test(clean)) {
    throw new Error("username must be 1-64 characters without whitespace");
  }
  return clean;
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      out[key] = part.slice(index + 1).trim();
    }
  }
  return out;
}

export function sessionCookie(token, { maxAgeSeconds = DEFAULT_SESSION_TTL_MS / 1000, secure = false } = {}) {
  const age = Math.max(0, Math.floor(Number(maxAgeSeconds) || 0));
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? "; Secure" : ""}`;
}

export function clearSessionCookie({ secure = false } = {}) {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
}

export function isPublicApi(method, pathname) {
  if (method === "GET" && pathname === "/api/health") return true;
  if (method === "GET" && pathname === "/api/auth/me") return true;
  if (method === "GET" && pathname === "/api/auth/config") return true;
  if (method === "POST" && pathname === "/api/auth/login") return true;
  if (method === "POST" && pathname === "/api/auth/register") return true;
  if (method === "POST" && pathname === "/api/feedback") return true;
  if (method === "POST" && pathname === "/api/node/pair") return true;
  if (
    method === "POST" &&
    ["/api/peer/ping", "/api/peer/turn", "/api/peer/events", "/api/peer/unpair"].includes(pathname)
  ) {
    return true;
  }
  if (method === "POST" && /^\/api\/hosts\/[^/]+\/heartbeat$/.test(pathname)) return true;
  if (method === "GET" && /^\/api\/hosts\/[^/]+\/turns\/next$/.test(pathname)) return true;
  if (method === "GET" && /^\/api\/hosts\/[^/]+\/control-events$/.test(pathname)) return true;
  if (method === "POST" && /^\/api\/hosts\/[^/]+\/turns\/[^/]+\/events$/.test(pathname)) return true;
  if (method === "POST" && pathname === "/api/agent-tools/gate") return true;
  if (method === "POST" && /^\/api\/automation-hooks\/[A-Za-z0-9_-]{1,120}$/.test(pathname)) return true;
  return false;
}

export function tokenFromHeaders(headers = {}) {
  const match = String(headers.authorization ?? "").match(/^Bearer\s+(.+)$/i);
  if (match) return match[1].trim();
  return parseCookies(headers.cookie)[SESSION_COOKIE] ?? null;
}

export class AuthStore {
  constructor({ dataDir, sessionTtlMs = DEFAULT_SESSION_TTL_MS, now = Date.now }) {
    if (!dataDir) throw new Error("AuthStore requires dataDir");
    this.dataDir = dataDir;
    const requestedTtl = Number(sessionTtlMs);
    this.sessionTtlMs =
      requestedTtl === 0
        ? 0 // no server-side expiry
        : Math.min(720 * 60 * 60 * 1000, Math.max(1_000, requestedTtl || DEFAULT_SESSION_TTL_MS));
    this.now = now;
    this.path = join(dataDir, "auth.json");
    mkdirSync(dataDir, { recursive: true });
    this.data = this.#read();
    this.pruneExpired();
  }

  get userCount() {
    return this.data.users.length;
  }

  get cookieMaxAgeSeconds() {
    return this.sessionTtlMs > 0 ? Math.floor(this.sessionTtlMs / 1000) : 365 * 24 * 60 * 60;
  }

  #read() {
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8"));
      if (Array.isArray(raw?.users) && Array.isArray(raw?.sessions)) {
        return { version: 1, users: raw.users, sessions: raw.sessions };
      }
    } catch {
      // first run or corrupt file: start empty, never overwrite silently
    }
    return { version: 1, users: [], sessions: [] };
  }

  #save() {
    writeFileAtomic(this.path, JSON.stringify(this.data, null, 2) + "\n");
    try {
      chmodSync(this.path, 0o600);
    } catch {
      // Windows may not support POSIX modes; local ACLs still apply.
    }
  }

  #userById(id) {
    return this.data.users.find((user) => user.id === id) ?? null;
  }

  #userByUsername(username) {
    const wanted = String(username ?? "")
      .trim()
      .toLowerCase();
    return this.data.users.find((user) => String(user.username).toLowerCase() === wanted) ?? null;
  }

  ensureAdmin({ id, username, password, displayName, tenantId, role = "admin" }) {
    if (this.data.users.length > 0) {
      return { user: publicUser(this.data.users[0]), created: false };
    }
    const cleanUsername = validateUsername(username);
    if (!id) throw new Error("admin id is required");
    validatePassword(password);
    const user = {
      id,
      username: cleanUsername,
      displayName: String(displayName ?? "").trim() || cleanUsername,
      passwordHash: hashPassword(password),
      role,
      tenantId: tenantId ?? "default",
      status: "active",
      createdAt: new Date(this.now()).toISOString(),
    };
    this.data.users.push(user);
    this.#save();
    return { user: publicUser(user), created: true };
  }

  login(username, password, { userAgent = null, ip = null } = {}) {
    this.pruneExpired();
    const user = this.#userByUsername(username);
    // Always run scrypt so a missing user is not faster than a wrong password.
    const valid = verifyPassword(String(password ?? ""), user?.passwordHash ?? DUMMY_HASH);
    if (!user || !valid || (user.status ?? "active") !== "active") return null;

    const token = randomBytes(32).toString("base64url");
    const now = this.now();
    const session = {
      tokenHash: hashToken(token),
      userId: user.id,
      createdAt: new Date(now).toISOString(),
      lastSeenAt: new Date(now).toISOString(),
      expiresAt: this.sessionTtlMs > 0 ? now + this.sessionTtlMs : null,
      userAgent: userAgent ? String(userAgent).slice(0, 240) : null,
      ip: ip ? String(ip).slice(0, 64) : null,
    };
    this.data.sessions.push(session);
    const mine = this.data.sessions.filter((item) => item.userId === user.id);
    if (mine.length > MAX_SESSIONS_PER_USER) {
      const drop = new Set(
        mine
          .sort(
            (a, b) =>
              Number(a.expiresAt ?? Number.MAX_SAFE_INTEGER) - Number(b.expiresAt ?? Number.MAX_SAFE_INTEGER),
          )
          .slice(0, mine.length - MAX_SESSIONS_PER_USER)
          .map((item) => item.tokenHash),
      );
      this.data.sessions = this.data.sessions.filter((item) => !drop.has(item.tokenHash));
    }
    this.#save();
    return { token, user: publicUser(user), expiresAt: session.expiresAt };
  }

  verify(token) {
    if (!token) return null;
    this.pruneExpired();
    const tokenHash = hashToken(token);
    const session = this.data.sessions.find((item) => item.tokenHash === tokenHash);
    if (!session) return null;
    const user = this.#userById(session.userId);
    if (!user || (user.status ?? "active") !== "active") {
      this.data.sessions = this.data.sessions.filter((item) => item.tokenHash !== tokenHash);
      this.#save();
      return null;
    }
    const seen = Date.parse(session.lastSeenAt ?? "");
    if (!Number.isFinite(seen) || this.now() - seen > 60_000) {
      session.lastSeenAt = new Date(this.now()).toISOString();
      this.#save();
    }
    return publicUser(user);
  }

  logout(token) {
    if (!token) return false;
    const tokenHash = hashToken(token);
    const before = this.data.sessions.length;
    this.data.sessions = this.data.sessions.filter((item) => item.tokenHash !== tokenHash);
    if (this.data.sessions.length === before) return false;
    this.#save();
    return true;
  }

  #assertDisplayNameAvailable(tenantId, displayName, exceptUserId = null) {
    const wanted = String(displayName ?? "")
      .trim()
      .toLowerCase();
    if (!wanted) return;
    for (const user of this.data.users) {
      if (!user || user.id === exceptUserId || user.status === "deleted") continue;
      if ((user.tenantId ?? "default") !== (tenantId ?? "default")) continue;
      const otherUsername = String(user.username ?? "")
        .trim()
        .toLowerCase();
      const otherDisplay = String(user.displayName ?? "")
        .trim()
        .toLowerCase();
      if (wanted === otherUsername || wanted === otherDisplay) {
        throw new Error("display name is already in use by another member");
      }
    }
  }

  createUser({ username, password, displayName, role = "member", tenantId = "default" }) {
    const cleanUsername = validateUsername(username);
    validatePassword(password);
    if (this.#userByUsername(cleanUsername)) throw new Error(`user already exists: ${cleanUsername}`);
    const cleanDisplayName = String(displayName ?? "").trim() || cleanUsername;
    if (cleanDisplayName.length > 64) throw new Error("display name must be at most 64 characters");
    this.#assertDisplayNameAvailable(tenantId, cleanDisplayName, null);
    const user = {
      id: `usr_${randomBytes(12).toString("hex")}`,
      username: cleanUsername,
      displayName: cleanDisplayName,
      passwordHash: hashPassword(password),
      role: ["admin", "member"].includes(role) ? role : "member",
      tenantId: tenantId || "default",
      status: "active",
      matrixId: null,
      createdAt: new Date(this.now()).toISOString(),
    };
    this.data.users.push(user);
    this.#save();
    return { user: publicUser(user), created: true };
  }

  changePassword(userId, currentPassword, newPassword, { keepToken = null } = {}) {
    const user = this.#userById(userId);
    if (!user || !verifyPassword(String(currentPassword ?? ""), user.passwordHash)) return false;
    validatePassword(newPassword);
    user.passwordHash = hashPassword(newPassword);
    const keepHash = keepToken ? hashToken(keepToken) : null;
    this.data.sessions = this.data.sessions.filter(
      (session) => session.userId !== userId || session.tokenHash === keepHash,
    );
    this.#save();
    return true;
  }

  resetPassword(userId, newPassword) {
    const user = this.#userById(userId);
    if (!user) return false;
    validatePassword(newPassword);
    user.passwordHash = hashPassword(newPassword);
    this.data.sessions = this.data.sessions.filter((session) => session.userId !== userId);
    this.#save();
    return true;
  }

  revokeAllSessions(userId, { keepToken = null } = {}) {
    const keepHash = keepToken ? hashToken(keepToken) : null;
    const before = this.data.sessions.length;
    this.data.sessions = this.data.sessions.filter(
      (session) => session.userId !== userId || session.tokenHash === keepHash,
    );
    const removed = before - this.data.sessions.length;
    if (removed > 0) this.#save();
    return removed;
  }

  revokeSession(userId, sessionId) {
    const before = this.data.sessions.length;
    this.data.sessions = this.data.sessions.filter(
      (session) => !(session.userId === userId && session.tokenHash === sessionId),
    );
    if (this.data.sessions.length === before) return false;
    this.#save();
    return true;
  }

  listSessions(userId, { currentToken = null } = {}) {
    const currentHash = currentToken ? hashToken(currentToken) : null;
    return this.data.sessions
      .filter((session) => session.userId === userId)
      .map((session) => ({
        id: session.tokenHash,
        createdAt: session.createdAt,
        lastSeenAt: session.lastSeenAt ?? session.createdAt,
        expiresAt: session.expiresAt ?? null,
        userAgent: session.userAgent ?? null,
        ip: session.ip ?? null,
        current: session.tokenHash === currentHash,
      }))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  #activeAdminCount(tenantId = null) {
    return this.data.users.filter(
      (user) =>
        user.role === "admin" &&
        (user.status ?? "active") === "active" &&
        (tenantId === null || (user.tenantId ?? "default") === tenantId),
    ).length;
  }

  setMatrixId(userId, matrixId) {
    const user = this.#userById(userId);
    if (!user) return false;
    user.matrixId = matrixId ? String(matrixId) : null;
    this.#save();
    return true;
  }

  setDisplayName(userId, displayName) {
    const user = this.#userById(userId);
    if (!user) return null;
    const clean = [...String(displayName ?? "")]
      .filter((ch) => {
        const code = ch.codePointAt(0);
        return code >= 32 && code !== 127;
      })
      .join("")
      .trim();
    if (!clean) throw new Error("display name is required");
    if (clean.length > 64) throw new Error("display name must be at most 64 characters");
    this.#assertDisplayNameAvailable(user.tenantId ?? "default", clean, userId);
    user.displayName = clean;
    this.#save();
    return clean;
  }

  setUserStatus(userId, status) {
    if (!["active", "disabled", "deleted"].includes(status)) {
      throw new Error("status must be active, disabled or deleted");
    }
    const user = this.#userById(userId);
    if (!user) return false;
    if (
      status !== "active" &&
      user.role === "admin" &&
      this.#activeAdminCount(user.tenantId ?? "default") <= 1
    ) {
      throw new Error("cannot disable the last active admin");
    }
    user.status = status;
    if (status !== "active") {
      this.data.sessions = this.data.sessions.filter((session) => session.userId !== userId);
    }
    this.#save();
    return true;
  }

  setUserRole(userId, role) {
    if (!["admin", "member"].includes(role)) {
      throw new Error("role must be admin or member");
    }
    const user = this.#userById(userId);
    if (!user) return false;
    if (
      role === "member" &&
      user.role === "admin" &&
      (user.status ?? "active") === "active" &&
      this.#activeAdminCount(user.tenantId ?? "default") <= 1
    ) {
      throw new Error("cannot demote the last active admin");
    }
    user.role = role;
    this.#save();
    return true;
  }

  deleteUser(userId) {
    return this.setUserStatus(userId, "deleted");
  }

  listUsers() {
    return this.data.users.map(publicUser);
  }

  pruneExpired() {
    const now = this.now();
    const before = this.data.sessions.length;
    this.data.sessions = this.data.sessions.filter(
      (session) => session.expiresAt == null || Number(session.expiresAt) > now,
    );
    const removed = before - this.data.sessions.length;
    if (removed > 0) this.#save();
    return removed;
  }
}

export class LoginLimiter {
  constructor({ maxFailures = 5, windowMs = 10 * 60 * 1000, now = Date.now } = {}) {
    this.maxFailures = maxFailures;
    this.windowMs = windowMs;
    this.now = now;
    this.entries = new Map();
  }

  #entry(key) {
    const now = this.now();
    const entry = this.entries.get(key);
    if (!entry || entry.resetAt <= now) {
      const fresh = { count: 0, resetAt: now + this.windowMs };
      this.entries.set(key, fresh);
      return fresh;
    }
    return entry;
  }

  check(key) {
    const entry = this.#entry(key);
    if (entry.count < this.maxFailures) return { allowed: true, retryAfterMs: 0 };
    return { allowed: false, retryAfterMs: Math.max(1, entry.resetAt - this.now()) };
  }

  fail(key) {
    const entry = this.#entry(key);
    entry.count += 1;
    entry.resetAt = this.now() + this.windowMs;
  }

  success(key) {
    this.entries.delete(key);
  }
}
