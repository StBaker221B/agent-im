// One-time hub join invitations created by an organization admin.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";

const FILE = "hub-invites.json";
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

function hashSecret({ orgId, inviteId, code }) {
  return createHash("sha256")
    .update(["agentim-hub-invite-v1", orgId, inviteId, code].join("\n"))
    .digest("hex");
}

export class HubInviteStore {
  constructor({ dataDir, now = Date.now } = {}) {
    if (!dataDir) throw new Error("HubInviteStore requires dataDir");
    this.filePath = join(dataDir, FILE);
    this.now = now;
    this.data = this.#read();
  }
  #read() {
    if (!existsSync(this.filePath)) return { version: 1, invites: {} };
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8"));
      return { version: 1, invites: raw?.invites && typeof raw.invites === "object" ? raw.invites : {} };
    } catch {
      return { version: 1, invites: {} };
    }
  }
  #save() {
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileAtomic(this.filePath, JSON.stringify(this.data, null, 2) + "\n");
  }
  create({ orgId, orgName = "", endpoint = "", createdBy = null, ttlMs = DEFAULT_TTL_MS } = {}) {
    if (!orgId) throw Object.assign(new Error("orgId is required"), { code: "invalid_invite", status: 400 });
    const ttl = Number(ttlMs);
    const now = this.now();
    const expiresAt =
      now + Math.max(60_000, Math.min(Number.isFinite(ttl) ? ttl : DEFAULT_TTL_MS, 30 * 24 * 60 * 60 * 1000));
    const inviteId = `hbi_${randomBytes(8).toString("hex")}`;
    const code = randomBytes(18).toString("base64url");
    this.data.invites[inviteId] = {
      inviteId,
      orgId: String(orgId).slice(0, 200),
      orgName: String(orgName).slice(0, 200),
      endpoint: String(endpoint).slice(0, 500),
      createdBy: createdBy ? String(createdBy).slice(0, 200) : null,
      codeHash: hashSecret({ orgId: String(orgId), inviteId, code }),
      createdAt: now,
      expiresAt,
      usedAt: null,
      usedByHubId: null,
      revokedAt: null,
    };
    this.#save();
    return { inviteId, code, orgId, orgName: String(orgName), endpoint: String(endpoint), expiresAt };
  }
  list() {
    return Object.values(this.data.invites).map(({ codeHash: _hash, ...row }) => ({ ...row }));
  }
  revoke(inviteId) {
    const row = this.data.invites[inviteId];
    if (!row) return null;
    row.revokedAt = row.revokedAt ?? this.now();
    this.#save();
    return { ...row, codeHash: undefined };
  }
  verify({ inviteId, code, orgId }) {
    const row = this.data.invites[inviteId];
    if (!row || row.orgId !== orgId) return { ok: false, code: "invite_invalid" };
    if (row.revokedAt) return { ok: false, code: "invite_revoked" };
    if (row.usedAt) return { ok: false, code: "invite_used" };
    if (row.expiresAt <= this.now()) return { ok: false, code: "invite_expired" };
    const expected = Buffer.from(row.codeHash, "hex");
    const actual = Buffer.from(hashSecret({ orgId, inviteId, code: String(code ?? "") }), "hex");
    if (expected.length !== actual.length || !expected.equals(actual))
      return { ok: false, code: "invite_invalid" };
    return {
      ok: true,
      invite: { inviteId: row.inviteId, orgId: row.orgId, orgName: row.orgName, endpoint: row.endpoint },
    };
  }
  accept({ inviteId, code, orgId, hubId }) {
    const checked = this.verify({ inviteId, code, orgId });
    if (!checked.ok) return checked;
    const row = this.data.invites[inviteId];
    row.usedAt = this.now();
    row.usedByHubId = hubId ? String(hubId).slice(0, 128) : null;
    this.#save();
    return { ok: true, invite: checked.invite };
  }
}
