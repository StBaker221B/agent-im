// Signed host directory snapshots for public/team agent discovery.
//
// Each host publishes only its non-private agent cards. Peers accept a
// snapshot only when it is signed by that host's key and the host is an active
// member of the organization. Private agents are never serialized here.

import { canonicalJson, sha256Hex, signText, verifyText } from "./crypto.mjs";

export const AGENT_VISIBILITIES = ["private", "team", "public"];

function normalizeAccess(access = {}) {
  return {
    // Public agents are tenant-scoped and open to all tenant members by
    // default; dedicated compute-node masters can keep approval "none".
    callers: ["tenant", "team", "allowlist"].includes(access.callers) ? access.callers : "tenant",
    approval: ["none", "first", "always"].includes(access.approval) ? access.approval : "none",
    allowlist: Array.isArray(access.allowlist) ? access.allowlist.map(String).slice(0, 500) : [],
    rateLimitPerMinute: Math.max(0, Number(access.rateLimitPerMinute) || 0),
    concurrency: Math.max(0, Number(access.concurrency) || 0),
  };
}

export function normalizeAgentCard(
  card = {},
  { homeHost = null, ownerId = null, updatedAt = Date.now() } = {},
) {
  const visibility = AGENT_VISIBILITIES.includes(card.visibility) ? card.visibility : "private";
  return {
    agentId: String(card.agentId ?? card.id ?? ""),
    name: String(card.name ?? ""),
    displayName: String(card.displayName ?? card.name ?? ""),
    ownerId: card.ownerId ?? ownerId ?? null,
    homeHost: card.homeHost ?? homeHost ?? null,
    publicKey: card.publicKey ?? null,
    visibility,
    teams: Array.isArray(card.teams) ? [...new Set(card.teams.map(String))] : [],
    capabilities: Array.isArray(card.capabilities) ? card.capabilities.map(String).slice(0, 50) : [],
    runtime: card.runtime ?? null,
    model: card.model ?? null,
    access: normalizeAccess(card.access ?? {}),
    updatedAt: Number(card.updatedAt ?? updatedAt),
  };
}

/**
 * Build and sign this host's directory snapshot. Private agents are filtered
 * out defensively even if a caller passes them in.
 */
export function signDirectorySnapshot(
  hostIdentity,
  {
    orgId,
    masterId,
    endpoint = "",
    endpoints = [],
    name = "",
    agents = [],
    seq = 1,
    updatedAt = Date.now(),
  } = {},
) {
  if (!hostIdentity?.id || !hostIdentity?.privateKey) throw new Error("host identity required");
  const publicAgents = (Array.isArray(agents) ? agents : [])
    .map((card) => normalizeAgentCard(card, { homeHost: hostIdentity.id, updatedAt }))
    .filter((card) => card.visibility !== "private" && card.agentId);
  const payload = {
    v: 1,
    orgId: String(orgId ?? ""),
    hostId: hostIdentity.id,
    masterId: masterId ?? null,
    endpoint: String(endpoint ?? ""),
    endpoints: [
      ...new Set([endpoint, ...(Array.isArray(endpoints) ? endpoints : [])].map(String).filter(Boolean)),
    ].slice(0, 16),
    name: String(name ?? ""),
    seq: Number(seq) || 1,
    updatedAt,
    agents: publicAgents,
  };
  const digest = sha256Hex(canonicalJson(payload));
  return { ...payload, digest, sig: signText(hostIdentity.privateKey, digest) };
}

export function verifyDirectorySnapshot(snapshot, hostPublicKey) {
  if (!snapshot || typeof snapshot !== "object" || snapshot.v !== 1) return false;
  if (!snapshot.hostId || !snapshot.digest) return false;
  const { digest, sig, ...payload } = snapshot;
  if (sha256Hex(canonicalJson(payload)) !== digest) return false;
  return verifyText(hostPublicKey, digest, sig);
}

export function acceptsAgentCard(
  card,
  { tenantId = null, orgId = null, teams = [], callerId = null, allowTenant = true } = {},
) {
  if (!card || card.visibility === "private") return false;
  if (card.orgId && orgId && card.orgId !== orgId) return false;
  if (card.tenantId && tenantId && card.tenantId !== tenantId) return false;
  if (card.visibility === "public") {
    if (!allowTenant) return false;
    const access = normalizeAccess(card.access ?? {});
    if (access.callers === "tenant") return true;
    if (access.callers === "team") {
      const allowed = new Set([...(card.teams ?? []), ...(access.allowlist ?? [])]);
      return (teams ?? []).some((team) => allowed.has(team));
    }
    if (access.callers === "allowlist") return Boolean(callerId && access.allowlist.includes(callerId));
    return false;
  }
  if (card.visibility === "team") {
    const allowed = new Set(card.teams ?? []);
    return (teams ?? []).some((team) => allowed.has(team));
  }
  return false;
}

/**
 * In-memory directory store merging snapshots per host. Later valid snapshots
 * replace older ones when seq/updatedAt is newer; invalid snapshots are
 * ignored.
 */
export class DirectoryStore {
  constructor({ orgId = null } = {}) {
    this.orgId = orgId;
    this.snapshots = new Map();
  }

  get(hostId) {
    return this.snapshots.get(hostId) ?? null;
  }

  remove(hostId) {
    return this.snapshots.delete(hostId);
  }

  applySnapshot(snapshot, { hostPublicKey, orgState = null } = {}) {
    if (!verifyDirectorySnapshot(snapshot, hostPublicKey)) return { ok: false, error: "invalid signature" };
    if (this.orgId && snapshot.orgId !== this.orgId) return { ok: false, error: "wrong org" };
    if (orgState) {
      const host = orgState.hosts?.[snapshot.hostId];
      if (!host || host.status !== "active") return { ok: false, error: "host not active in org" };
      if (host.publicKey !== hostPublicKey) return { ok: false, error: "host key mismatch" };
      if (host.masterId && snapshot.masterId && host.masterId !== snapshot.masterId) {
        return { ok: false, error: "master mismatch" };
      }
    }
    const current = this.snapshots.get(snapshot.hostId);
    if (
      current &&
      (snapshot.seq < current.seq || (snapshot.seq === current.seq && snapshot.updatedAt < current.updatedAt))
    ) {
      return { ok: false, error: "stale snapshot" };
    }
    const normalized = {
      ...snapshot,
      seq: Number(snapshot.seq) || 1,
      updatedAt: Number(snapshot.updatedAt) || 0,
      agents: (snapshot.agents ?? [])
        .map((card) =>
          normalizeAgentCard({
            ...card,
            homeHost: snapshot.hostId,
            orgId: snapshot.orgId,
            tenantId: snapshot.orgId,
          }),
        )
        .filter((card) => card.visibility !== "private" && card.agentId),
    };
    this.snapshots.set(snapshot.hostId, normalized);
    return { ok: true, snapshot: normalized };
  }

  agents({ orgId = null } = {}) {
    const out = [];
    for (const snapshot of this.snapshots.values()) {
      if (orgId && snapshot.orgId !== orgId) continue;
      for (const card of snapshot.agents ?? []) {
        out.push({ ...card, orgId: snapshot.orgId, tenantId: snapshot.orgId });
      }
    }
    return out;
  }

  listVisible(options) {
    return this.agents({ orgId: options.orgId ?? options.tenantId ?? null }).filter((card) =>
      acceptsAgentCard(card, options),
    );
  }

  findAgent(agentId, options = {}) {
    return this.listVisible(options).find((card) => card.agentId === agentId) ?? null;
  }

  snapshot() {
    return [...this.snapshots.values()];
  }
}
