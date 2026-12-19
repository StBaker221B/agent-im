// Agent API tokens for external/resident agents (S1).
//
// Plaintext format: aim_agt_<12-char id>_<43-char base64url secret>. Only the
// SHA-256 hash is persisted; the plaintext is returned once on creation.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";

export const AGENT_TOKEN_SCOPES = ["agent:read", "agent:send"];
export const AGENT_TOKEN_RE = /^aim_agt_([A-Za-z0-9]{12})_([A-Za-z0-9_-]{32,64})$/;
const MAX_ACTIVE_TOKENS = 20;
const DEFAULT_EXPIRES_DAYS = 30;
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function tokenError(message, status, code) {
  return Object.assign(new Error(message), { status, code });
}

function newTokenId() {
  const bytes = randomBytes(12);
  let id = "";
  for (const byte of bytes) id += ALNUM[byte % ALNUM.length];
  return id;
}

function publicToken(record) {
  return {
    id: record.id,
    name: record.name,
    prefix: record.prefix,
    scopes: [...(record.scopes ?? [])],
    createdAt: record.createdAt,
    createdBy: record.createdBy ?? null,
    expiresAt: record.expiresAt,
    lastUsedAt: record.lastUsedAt ?? null,
    revokedAt: record.revokedAt ?? null,
  };
}

export class AgentTokenStore {
  constructor(path, { now = () => Date.now() } = {}) {
    this.path = path;
    this.now = now;
    this.tokens = [];
    this.load();
  }

  load() {
    if (!existsSync(this.path)) {
      this.tokens = [];
      return;
    }
    let raw;
    try {
      raw = JSON.parse(readFileSync(this.path, "utf8"));
    } catch {
      throw new Error(`invalid agent token store: ${this.path}`);
    }
    if (!raw || !Array.isArray(raw.tokens)) {
      throw new Error(`invalid agent token store: ${this.path}`);
    }
    this.tokens = raw.tokens;
  }

  save() {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileAtomic(this.path, `${JSON.stringify({ version: 1, tokens: this.tokens }, null, 2)}\n`);
    try {
      chmodSync(this.path, 0o600);
    } catch {
      // best effort on platforms without POSIX modes
    }
  }

  activeTokens(agentId, now = this.now()) {
    return this.tokens.filter(
      (record) => record.agentId === agentId && !record.revokedAt && Number(record.expiresAt) > now,
    );
  }

  create(agent, { name, scopes, expiresInDays, createdBy = null } = {}) {
    const cleanName = typeof name === "string" ? name.trim() : "";
    if (!cleanName || cleanName.length > 64) {
      throw tokenError("name must be 1-64 characters", 400, "invalid_name");
    }
    let nextScopes = [...AGENT_TOKEN_SCOPES];
    if (scopes !== undefined) {
      if (!Array.isArray(scopes) || !scopes.length) {
        throw tokenError("invalid scope", 400, "invalid_scope");
      }
      const requested = [...new Set(scopes.map((item) => String(item)))];
      if (requested.some((item) => !AGENT_TOKEN_SCOPES.includes(item))) {
        throw tokenError("invalid scope", 400, "invalid_scope");
      }
      nextScopes = requested;
    }
    let days = DEFAULT_EXPIRES_DAYS;
    if (expiresInDays !== undefined) {
      const value = Number(expiresInDays);
      if (!Number.isInteger(value) || value < 1 || value > 90) {
        throw tokenError("expiresInDays must be an integer between 1 and 90", 400, "invalid_expiry");
      }
      days = value;
    }
    const now = this.now();
    if (this.activeTokens(agent.id, now).length >= MAX_ACTIVE_TOKENS) {
      throw tokenError("too many active tokens for agent", 409, "too_many_tokens");
    }
    let id = newTokenId();
    const ids = new Set(this.tokens.map((record) => record.id));
    while (ids.has(id)) id = newTokenId();
    const secret = randomBytes(32).toString("base64url");
    const token = `aim_agt_${id}_${secret}`;
    const record = {
      id,
      agentId: agent.id,
      tenantId: agent.tenantId ?? "default",
      name: cleanName,
      tokenHash: sha256(token),
      prefix: token.slice(0, 12),
      scopes: nextScopes,
      createdAt: now,
      createdBy,
      expiresAt: now + days * 24 * 60 * 60 * 1000,
      lastUsedAt: null,
      revokedAt: null,
    };
    this.tokens.push(record);
    this.save();
    return {
      record: publicToken(record),
      token,
    };
  }

  list(agentId) {
    return this.tokens
      .filter((record) => record.agentId === agentId)
      .sort((left, right) => Number(left.createdAt) - Number(right.createdAt))
      .map(publicToken);
  }

  revoke(agentId, tokenId) {
    const record = this.tokens.find((item) => item.agentId === agentId && item.id === tokenId);
    if (!record) throw tokenError("token not found", 404, "token_not_found");
    if (!record.revokedAt) {
      record.revokedAt = this.now();
      this.save();
    }
    return { id: record.id, revokedAt: record.revokedAt };
  }

  verify(token, now = this.now()) {
    const match = AGENT_TOKEN_RE.exec(String(token ?? ""));
    if (!match) return null;
    const id = match[1];
    const record = this.tokens.find((item) => item.id === id);
    if (!record) return null;
    if (record.revokedAt) return null;
    if (!(Number(record.expiresAt) > now)) return null;
    const expected = Buffer.from(String(record.tokenHash ?? ""), "hex");
    const actual = Buffer.from(sha256(token), "hex");
    if (!expected.length || expected.length !== actual.length) return null;
    if (!timingSafeEqual(expected, actual)) return null;
    return record;
  }

  touch(recordId, now = this.now()) {
    const record = this.tokens.find((item) => item.id === recordId);
    if (!record) return null;
    const last = Number(record.lastUsedAt ?? 0);
    if (!last || now - last >= 60_000) {
      record.lastUsedAt = now;
      this.save();
    }
    return record;
  }
}
