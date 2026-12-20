// Distributed tenant/organization ledger.
//
// Every member host keeps the full signed event DAG and derives the same
// organization state locally. There is no authority host: the genesis event
// is signed by the founder, admin-set changes carry a strict-majority quorum
// certificate, and ordinary organization changes are signed by a current
// admin at the active epoch.

import { validateLedgerSystemMatrixId } from "../../../app/system-identity.mjs";
import {
  canonicalJson,
  compareEvents,
  idForKey,
  sha256Hex,
  publicIdentity,
  sealEvent,
  sealMultisigEvent,
  signText,
  verifyEvent,
  verifyIdentityKey,
  verifyMultisigEvent,
  verifyText,
} from "./crypto.mjs";

const HOST_CERT_PREFIX = "agentim-host-cert-v1\n";

function clonePublic(identity, nameOverride) {
  const pub = publicIdentity(identity);
  if (nameOverride !== undefined) pub.name = String(nameOverride ?? "");
  return pub;
}

function adminThreshold(adminCount) {
  return Math.floor(adminCount / 2) + 1;
}

export function createHostCert(
  masterIdentity,
  hostIdentity,
  { endpoint = "", name = "", issuedAt = Date.now() } = {},
) {
  const payload = {
    v: 1,
    masterId: masterIdentity.id,
    hostId: hostIdentity.id,
    hostPublicKey: hostIdentity.publicKey,
    endpoint: String(endpoint ?? ""),
    name: String(name ?? ""),
    issuedAt,
  };
  return {
    ...payload,
    sig: signText(masterIdentity.privateKey, HOST_CERT_PREFIX + canonicalJson(payload)),
  };
}

export function verifyHostCert(cert, masterPublicKey) {
  if (!cert || typeof cert !== "object" || cert.v !== 1) return false;
  if (!cert.hostId || !cert.hostPublicKey || !cert.masterId) return false;
  if (cert.hostId !== idForKey(cert.hostPublicKey, "host")) return false;
  if (!masterPublicKey || cert.masterId !== idForKey(masterPublicKey, "user")) return false;
  const { sig, ...payload } = cert;
  return verifyText(masterPublicKey, HOST_CERT_PREFIX + canonicalJson(payload), sig);
}

export function createOrgGenesis(founder, { name = "", admins = [], policy = {}, ts = Date.now() } = {}) {
  if (!verifyIdentityKey(founder) || !String(founder.id).startsWith("user_")) {
    throw new Error("org founder must be a user/master identity");
  }
  const founderPub = clonePublic(founder);
  const initialAdmins = [];
  for (const item of [founder, ...admins]) {
    const pub = clonePublic(item);
    if (!verifyIdentityKey(pub) || !pub.id.startsWith("user_")) {
      throw new Error("org admin must be a user/master identity");
    }
    if (!initialAdmins.some((admin) => admin.id === pub.id)) initialAdmins.push(pub);
  }
  return sealEvent(
    founder,
    {
      type: "org.genesis",
      lamport: 1,
      data: {
        name: String(name ?? "").trim() || "organization",
        founder: founderPub,
        admins: initialAdmins,
        policy: {
          registration: "invite",
          ...(policy && typeof policy === "object" ? policy : {}),
        },
      },
    },
    { ts },
  );
}

function genesisOrgId(event) {
  return event?.id;
}

/** Create a normal single-signer org event at the current epoch. */
export function createOrgEvent(identity, state, type, data = {}, { ts = Date.now(), parents } = {}) {
  if (!state?.orgId) throw new Error("org state required");
  const lamport = Number(state.lamport ?? 0) + 1;
  return sealEvent(
    identity,
    {
      orgId: state.orgId,
      type,
      epoch: state.epoch ?? 0,
      lamport,
      parents: parents ?? state.heads ?? [],
      data,
    },
    { ts },
  );
}

export function inviteCodeHash(orgId, inviteeId, code) {
  return sha256Hex(`agentim-invite-v1\n${orgId}\n${inviteeId}\n${String(code ?? "")}`);
}

export function createInviteEvent(
  admin,
  state,
  invitee,
  { expiresAt = Date.now() + 24 * 60 * 60 * 1000, role = "member", ts, name, code } = {},
) {
  if (!state?.admins?.[admin.id]) throw new Error("only an active admin can invite");
  if (!verifyIdentityKey(invitee) || !invitee.id.startsWith("user_")) {
    throw new Error("invitee must be a user/master identity");
  }
  const pub = clonePublic(invitee, name);
  return createOrgEvent(
    admin,
    state,
    "org.invite",
    {
      invitee: pub,
      role: role === "admin" ? "admin" : "member",
      expiresAt,
      ...(code !== undefined && code !== null && String(code) !== ""
        ? { inviteCodeHash: inviteCodeHash(state.orgId, invitee.id, code) }
        : {}),
    },
    { ts },
  );
}

function endpointList(endpoint, endpoints) {
  return [
    ...new Set([endpoint, ...(Array.isArray(endpoints) ? endpoints : [])].map(String).filter(Boolean)),
  ].slice(0, 16);
}

function matrixHostFields(source = {}) {
  const serverName = String(source?.matrixServerName ?? "")
    .trim()
    .toLowerCase();
  const caCert = String(source?.matrixCaCert ?? "").trim();
  const masterMatrixId = String(source?.masterMatrixId ?? "").trim();
  const systemMatrixId = String(source?.systemMatrixId ?? "").trim();
  const validSystemMatrixId = validateLedgerSystemMatrixId({
    systemMatrixId,
    matrixServerName: serverName,
  });
  const port = Number(source?.matrixPort);
  return {
    ...(serverName && /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(serverName)
      ? { matrixServerName: serverName }
      : {}),
    ...(Number.isInteger(port) && port > 0 && port <= 65535 ? { matrixPort: port } : {}),
    ...(/-----BEGIN CERTIFICATE-----[\s\S]*-----END CERTIFICATE-----/.test(caCert)
      ? { matrixCaCert: caCert }
      : {}),
    ...(/^@[^:]+:[^:]+$/.test(masterMatrixId) ? { masterMatrixId } : {}),
    ...(validSystemMatrixId.ok ? { systemMatrixId: validSystemMatrixId.systemMatrixId } : {}),
  };
}

export function createJoinEvent(
  master,
  state,
  {
    inviteId,
    host,
    endpoint = "",
    endpoints = [],
    hostName = "",
    ts,
    code,
    matrixServerName = "",
    matrixPort = 0,
    matrixCaCert = "",
    masterMatrixId = "",
    systemMatrixId = "",
  } = {},
) {
  if (!state?.orgId) throw new Error("org state required");
  if (!verifyIdentityKey(master) || !master.id.startsWith("user_"))
    throw new Error("master identity required");
  if (!verifyIdentityKey(host) || !host.id.startsWith("host_")) throw new Error("host identity required");
  const hostCert = createHostCert(master, host, { endpoint, name: hostName, issuedAt: ts ?? Date.now() });
  const invite = state.invites?.[inviteId];
  if (!invite) throw new Error("invite not found");
  if (invite.used) throw new Error("invite already used");
  if (invite.inviteeId !== master.id) throw new Error("invite is for another master");
  if (invite.codeHash) {
    if (!code || inviteCodeHash(state.orgId, master.id, code) !== invite.codeHash) {
      throw new Error("invalid invite code");
    }
  }
  return sealEvent(
    master,
    {
      orgId: state.orgId,
      type: "org.member.join",
      epoch: state.epoch ?? 0,
      lamport: Number(state.lamport ?? 0) + 1,
      parents: [...new Set([...(state.heads ?? []), inviteId])],
      data: {
        inviteId,
        member: clonePublic(master),
        ...(invite.codeHash ? { inviteCodeHash: invite.codeHash } : {}),
        host: {
          hostId: host.id,
          publicKey: host.publicKey,
          endpoint: String(endpoint ?? ""),
          endpoints: endpointList(endpoint, endpoints),
          name: String(hostName ?? ""),
          ...matrixHostFields({
            matrixServerName,
            matrixPort,
            matrixCaCert,
            masterMatrixId,
            systemMatrixId,
          }),
        },
        hostCert,
      },
    },
    { ts },
  );
}

export function createBindHostEvent(
  master,
  state,
  host,
  {
    endpoint = "",
    endpoints = [],
    hostName = "",
    ts,
    matrixServerName = "",
    matrixPort = 0,
    matrixCaCert = "",
    masterMatrixId = "",
    systemMatrixId = "",
  } = {},
) {
  const member = state?.members?.[master.id];
  if (!member || member.status !== "active") throw new Error("active member required");
  if (!verifyIdentityKey(host) || !host.id.startsWith("host_")) throw new Error("host identity required");
  const hostCert = createHostCert(master, host, { endpoint, name: hostName, issuedAt: ts ?? Date.now() });
  return createOrgEvent(
    master,
    state,
    "org.host.bind",
    {
      memberId: master.id,
      host: {
        hostId: host.id,
        publicKey: host.publicKey,
        endpoint: String(endpoint ?? ""),
        endpoints: endpointList(endpoint, endpoints),
        name: String(hostName ?? ""),
        ...matrixHostFields({
          matrixServerName,
          matrixPort,
          matrixCaCert,
          masterMatrixId,
          systemMatrixId,
        }),
      },
      hostCert,
    },
    { ts },
  );
}

/** Update an already-bound host's advertised endpoint/name/Matrix metadata. */
export function createHostUpdateEvent(
  master,
  state,
  host,
  {
    endpoint = "",
    endpoints = [],
    hostName = "",
    ts,
    matrixServerName = "",
    matrixPort = 0,
    matrixCaCert = "",
    masterMatrixId = "",
    systemMatrixId = "",
  } = {},
) {
  const member = state?.members?.[master.id];
  if (!member || member.status !== "active") throw new Error("active member required");
  if (!verifyIdentityKey(host) || !host.id.startsWith("host_")) throw new Error("host identity required");
  const existing = state?.hosts?.[host.id];
  if (!existing || existing.status !== "active") throw new Error("host not bound");
  if (existing.masterId !== master.id || existing.publicKey !== host.publicKey) {
    throw new Error("host belongs to another member");
  }
  const hostCert = createHostCert(master, host, { endpoint, name: hostName, issuedAt: ts ?? Date.now() });
  return createOrgEvent(
    master,
    state,
    "org.host.update",
    {
      memberId: master.id,
      host: {
        hostId: host.id,
        publicKey: host.publicKey,
        endpoint: String(endpoint ?? ""),
        endpoints: endpointList(endpoint, endpoints),
        name: String(hostName ?? ""),
        ...matrixHostFields({
          matrixServerName,
          matrixPort,
          matrixCaCert,
          masterMatrixId,
          systemMatrixId,
        }),
      },
      hostCert,
    },
    { ts },
  );
}

/** Update the acting member's public profile (displayName / username) in the ledger. */
export function createMemberUpdateEvent(master, state, { displayName, name, ts } = {}) {
  const member = state?.members?.[master.id];
  if (!member || member.status !== "active") throw new Error("active member required");
  const data = { memberId: master.id };
  if (displayName !== undefined)
    data.displayName = String(displayName ?? "")
      .trim()
      .slice(0, 120);
  if (name !== undefined)
    data.name = String(name ?? "")
      .trim()
      .slice(0, 64);
  if (data.displayName === undefined && data.name === undefined) {
    throw new Error("displayName or name required");
  }
  return createOrgEvent(master, state, "org.member.update", data, { ts });
}

export function createLeaveEvent(master, state, { ts } = {}) {
  return createOrgEvent(master, state, "org.member.leave", { memberId: master.id }, { ts });
}

export function createRemoveMemberEvent(admin, state, memberId, { ts } = {}) {
  return createOrgEvent(admin, state, "org.member.remove", { memberId: String(memberId) }, { ts });
}

export function createRemoveHostEvent(admin, state, hostId, { ts } = {}) {
  return createOrgEvent(admin, state, "org.host.remove", { hostId: String(hostId) }, { ts });
}

export function createTeamEvent(admin, state, type, data, { ts } = {}) {
  const allowed = new Set([
    "org.team.create",
    "org.team.rename",
    "org.team.delete",
    "org.team.member.add",
    "org.team.member.remove",
  ]);
  if (!allowed.has(type)) throw new Error("unsupported team event");
  return createOrgEvent(admin, state, type, data, { ts });
}

export function createPolicyEvent(admin, state, policy, { ts } = {}) {
  return createOrgEvent(
    admin,
    state,
    "org.policy.update",
    { policy: policy && typeof policy === "object" ? policy : {} },
    { ts },
  );
}

export function createDissolveEvent(admin, state, { reason = "", ts } = {}) {
  if (!state?.admins?.[admin.id]) throw new Error("only an active admin can dissolve the organization");
  return createOrgEvent(
    admin,
    state,
    "org.dissolved",
    { reason: String(reason ?? "").slice(0, 500) },
    { ts },
  );
}

export function createAdminSetEvent(signers, state, admins, { reason = "", ts } = {}) {
  const list = Array.isArray(signers) ? signers : [signers];
  if (!state?.orgId) throw new Error("org state required");
  if (!list.length) throw new Error("admin change needs signers");
  const threshold = adminThreshold(Object.keys(state.admins ?? {}).length);
  if (new Set(list.map((item) => item.id)).size < threshold) {
    throw new Error(`admin change needs ${threshold} distinct admin signature(s)`);
  }
  for (const signer of list) {
    if (!state.admins?.[signer.id]) throw new Error("signer is not a current admin");
    if (!verifyIdentityKey(signer)) throw new Error("invalid signer identity");
  }
  const nextAdmins = [];
  for (const item of admins ?? []) {
    const pub = clonePublic(item, item?.name);
    const member = state.members?.[pub.id];
    if (!member || member.status !== "active") throw new Error(`admin must be an active member: ${pub.id}`);
    const record = { ...pub, name: pub.name || member.displayName || member.name || "" };
    if (!nextAdmins.some((admin) => admin.id === record.id)) nextAdmins.push(record);
  }
  if (!nextAdmins.length) throw new Error("at least one admin required");
  return sealMultisigEvent(
    list,
    {
      orgId: state.orgId,
      type: "org.admin.set",
      epoch: Number(state.epoch ?? 0) + 1,
      lamport: Number(state.lamport ?? 0) + 1,
      parents: state.heads ?? [],
      data: { admins: nextAdmins, reason: String(reason ?? "") },
    },
    { ts },
  );
}

function initialEmptyState(genesis) {
  const data = genesis.data ?? {};
  const orgId = genesisOrgId(genesis);
  return {
    orgId,
    name: String(data.name ?? "organization"),
    founder: data.founder ?? null,
    policy: { registration: "invite", ...(data.policy ?? {}) },
    epoch: 0,
    lamport: Number(genesis.lamport ?? 1),
    admins: {},
    members: {},
    hosts: {},
    teams: {},
    invites: {},
    events: [genesis],
    heads: [genesis.id],
    errors: [],
    dissolved: false,
    dissolvedAt: null,
    dissolvedBy: null,
    dissolveReason: "",
  };
}

function recomputeHeads(state) {
  const referenced = new Set();
  for (const event of state.events) {
    for (const parent of event.parents ?? []) referenced.add(parent);
  }
  state.heads = state.events.filter((event) => !referenced.has(event.id)).map((event) => event.id);
}

function sortTopologically(events) {
  const byId = new Map();
  for (const event of events) {
    if (event?.id) byId.set(event.id, event);
  }
  const state = new Map(); // id -> 0 unvisited, 1 visiting, 2 done
  const ordered = [];
  const pendingIds = [];
  function visit(event) {
    const mark = state.get(event.id);
    if (mark === 2) return true;
    if (mark === 1) return false; // cycle
    state.set(event.id, 1);
    for (const parent of event.parents ?? []) {
      const parentEvent = byId.get(parent);
      if (!parentEvent) return false; // parent not present yet: defer
      if (!visit(parentEvent)) return false;
    }
    state.set(event.id, 2);
    ordered.push(event);
    return true;
  }
  const sorted = [...byId.values()].sort(compareEvents);
  for (const event of sorted) {
    if (state.get(event.id) === 2) continue;
    const before = ordered.length;
    const ok = visit(event);
    if (!ok) {
      // Revert any partial traversal by retrying later; simplest is to abort and
      // treat unresolved nodes as pending for the caller.
      for (let i = before; i < ordered.length; i += 1) state.set(ordered[i].id, 0);
      ordered.length = before;
      pendingIds.push(event.id);
    }
  }
  // Retry pending events until no progress (handles dependencies discovered later).
  let progressed = true;
  while (progressed && pendingIds.length) {
    progressed = false;
    for (let i = 0; i < pendingIds.length;) {
      const event = byId.get(pendingIds[i]);
      const idx = ordered.length;
      const ok = visit(event);
      if (ok) {
        pendingIds.splice(i, 1);
        progressed = true;
      } else {
        for (let j = idx; j < ordered.length; j += 1) state.set(ordered[j].id, 0);
        ordered.length = idx;
        i += 1;
      }
    }
  }
  return { ordered, pending: pendingIds };
}

function memberLookup(state, memberId) {
  const member = state.members[memberId];
  return member && member.status === "active" ? member : null;
}

function activeAdminKeys(state) {
  const out = {};
  for (const id of Object.keys(state.admins)) {
    const member = state.members[id];
    if (member?.status === "active" && member.publicKey) out[id] = member.publicKey;
  }
  return out;
}

function applyGenesis(genesis) {
  const data = genesis.data ?? {};
  if (!data.founder || !verifyIdentityKey(data.founder)) throw new Error("invalid founder");
  if (!verifyEvent(genesis, data.founder.publicKey)) throw new Error("invalid genesis signature");
  const state = initialEmptyState(genesis);
  const founder = data.founder;
  const addMember = (pub) => {
    state.members[pub.id] = {
      id: pub.id,
      publicKey: pub.publicKey,
      displayName: pub.name ?? pub.displayName ?? "",
      name: pub.name ?? "",
      status: "active",
      hosts: [],
      joinedAt: genesis.ts ?? 0,
    };
  };
  addMember(founder);
  const admins = Array.isArray(data.admins) && data.admins.length ? data.admins : [founder];
  if (!admins.some((item) => item.id === founder.id && item.publicKey === founder.publicKey)) {
    throw new Error("genesis admins must include founder");
  }
  for (const admin of admins) {
    if (!verifyIdentityKey(admin)) throw new Error("invalid genesis admin identity");
    if (!state.members[admin.id]) addMember(admin);
    state.admins[admin.id] = {
      id: admin.id,
      publicKey: admin.publicKey,
      displayName: admin.name ?? admin.displayName ?? "",
    };
  }
  return state;
}

function applyEvent(state, event) {
  if (!event || typeof event !== "object") throw new Error("invalid event");
  if (event.type === "org.genesis") throw new Error("duplicate genesis");
  if (event.orgId !== state.orgId) throw new Error("event belongs to another org");
  if (state.dissolved && event.type !== "org.dissolved") throw new Error("organization is dissolved");

  if (event.type === "org.admin.set") {
    const keys = activeAdminKeys(state);
    const signers = verifyMultisigEvent(event, keys);
    if (!signers) throw new Error("invalid admin change signature");
    const activeAdmins = Object.keys(state.admins);
    const threshold = adminThreshold(activeAdmins.length);
    if (signers.length < threshold) throw new Error("admin change quorum not met");
    if (Number(event.epoch) !== Number(state.epoch) + 1)
      throw new Error("admin change must target next epoch");
    const nextAdmins = event.data?.admins;
    if (!Array.isArray(nextAdmins) || !nextAdmins.length) throw new Error("at least one admin required");
    const next = {};
    for (const admin of nextAdmins) {
      if (!verifyIdentityKey(admin)) throw new Error("invalid admin identity");
      const member = memberLookup(state, admin.id);
      if (!member) throw new Error("admin must be an active member");
      next[admin.id] = { id: admin.id, publicKey: member.publicKey, displayName: member.displayName };
    }
    state.admins = next;
    state.epoch = Number(event.epoch);
    return;
  }

  const isJoin = event.type === "org.member.join";
  let actorMember = null;
  let actorKey = null;
  if (isJoin) {
    const member = event.data?.member;
    if (!member || !verifyIdentityKey(member) || !member.id.startsWith("user_")) {
      throw new Error("join needs a valid member identity");
    }
    if (event.actor !== member.id) throw new Error("join actor must be the member");
    actorKey = member.publicKey;
  } else {
    actorMember = memberLookup(state, event.actor);
    if (!actorMember) throw new Error("actor is not an active member");
    actorKey = actorMember.publicKey;
  }
  if (!verifyEvent(event, actorKey)) throw new Error("invalid event signature");
  const admin = Boolean(state.admins[event.actor]);

  switch (event.type) {
    case "org.invite": {
      if (!admin) throw new Error("only an admin can invite");
      const invitee = event.data?.invitee;
      if (!invitee || !verifyIdentityKey(invitee) || !invitee.id.startsWith("user_")) {
        throw new Error("invalid invitee");
      }
      if (state.members[invitee.id]?.status === "active") throw new Error("invitee is already a member");
      state.invites[event.id] = {
        id: event.id,
        inviter: event.actor,
        inviteeId: invitee.id,
        inviteePublicKey: invitee.publicKey,
        inviteeName: invitee.name ?? "",
        expiresAt: Number(event.data?.expiresAt ?? 0),
        codeHash: event.data?.inviteCodeHash ?? null,
        createdAt: event.ts ?? 0,
        used: false,
        usedBy: null,
        event: event.id,
      };
      break;
    }
    case "org.member.join": {
      const inviteId = event.data?.inviteId;
      const invite = state.invites[inviteId];
      if (!invite) throw new Error("invite not found");
      if (invite.used) throw new Error("invite already used");
      if (invite.inviteeId !== event.actor) throw new Error("invite does not match member");
      const member = event.data.member;
      if (invite.inviteePublicKey && invite.inviteePublicKey !== member.publicKey) {
        throw new Error("invite key mismatch");
      }
      if (invite.expiresAt && Number(event.ts ?? 0) > invite.expiresAt) throw new Error("invite expired");
      if (invite.codeHash && event.data?.inviteCodeHash !== invite.codeHash) {
        throw new Error("invite code mismatch");
      }
      const existing = state.members[event.actor];
      if (existing && existing.status === "active") throw new Error("member already active");
      const host = event.data?.host;
      const cert = event.data?.hostCert;
      if (!host?.hostId || !host?.publicKey || host.hostId !== idForKey(host.publicKey, "host")) {
        throw new Error("invalid host");
      }
      if (!verifyHostCert(cert, member.publicKey)) throw new Error("invalid host certificate");
      if (cert.hostId !== host.hostId || cert.masterId !== member.id)
        throw new Error("host certificate mismatch");
      const bound = state.hosts[host.hostId];
      if (bound && bound.status === "active") throw new Error("host already bound");
      state.members[event.actor] = {
        id: member.id,
        publicKey: member.publicKey,
        displayName: member.name ?? member.displayName ?? "",
        name: member.name ?? "",
        status: "active",
        hosts: [...new Set([...(existing?.hosts ?? []), host.hostId])],
        joinedAt: event.ts ?? 0,
      };
      state.hosts[host.hostId] = {
        hostId: host.hostId,
        publicKey: host.publicKey,
        masterId: member.id,
        name: String(host.name ?? ""),
        endpoint: String(host.endpoint ?? ""),
        endpoints: endpointList(host.endpoint, host.endpoints),
        status: "active",
        joinedAt: event.ts ?? 0,
        ...matrixHostFields(host),
      };
      invite.used = true;
      invite.usedBy = event.actor;
      invite.usedAt = event.ts ?? 0;
      break;
    }
    case "org.host.bind": {
      const member = memberLookup(state, event.actor);
      if (!member) throw new Error("active member required");
      const host = event.data?.host;
      const cert = event.data?.hostCert;
      if (!host?.hostId || !host?.publicKey || host.hostId !== idForKey(host.publicKey, "host")) {
        throw new Error("invalid host");
      }
      if (!verifyHostCert(cert, member.publicKey)) throw new Error("invalid host certificate");
      if (cert.hostId !== host.hostId || cert.masterId !== member.id)
        throw new Error("host certificate mismatch");
      if (state.hosts[host.hostId]?.status === "active") throw new Error("host already bound");
      state.hosts[host.hostId] = {
        hostId: host.hostId,
        publicKey: host.publicKey,
        masterId: member.id,
        name: String(host.name ?? ""),
        endpoint: String(host.endpoint ?? ""),
        endpoints: endpointList(host.endpoint, host.endpoints),
        status: "active",
        joinedAt: event.ts ?? 0,
        ...matrixHostFields(host),
      };
      member.hosts = [...new Set([...(member.hosts ?? []), host.hostId])];
      break;
    }
    case "org.host.update": {
      const member = memberLookup(state, event.actor);
      if (!member) throw new Error("active member required");
      const host = event.data?.host;
      const cert = event.data?.hostCert;
      if (!host?.hostId || !host?.publicKey || host.hostId !== idForKey(host.publicKey, "host")) {
        throw new Error("invalid host");
      }
      if (!verifyHostCert(cert, member.publicKey)) throw new Error("invalid host certificate");
      if (cert.hostId !== host.hostId || cert.masterId !== member.id)
        throw new Error("host certificate mismatch");
      const existing = state.hosts?.[host.hostId];
      if (!existing || existing.status !== "active") throw new Error("host not bound");
      if (existing.masterId !== member.id || existing.publicKey !== host.publicKey) {
        throw new Error("host belongs to another member");
      }
      const nextHost = {
        ...existing,
        name: String(host.name ?? existing.name ?? ""),
        endpoint: String(host.endpoint ?? existing.endpoint ?? ""),
        endpoints: endpointList(host.endpoint ?? existing.endpoint, host.endpoints ?? existing.endpoints),
        ...matrixHostFields(host),
      };
      // host.update carries the complete advertised metadata snapshot: fields
      // omitted by the new event (e.g. a cleared systemMatrixId) must not be
      // inherited from the previous record.
      for (const key of [
        "matrixServerName",
        "matrixPort",
        "matrixCaCert",
        "masterMatrixId",
        "systemMatrixId",
      ]) {
        if (!Object.prototype.hasOwnProperty.call(matrixHostFields(host), key)) delete nextHost[key];
      }
      state.hosts[host.hostId] = nextHost;
      break;
    }
    case "org.member.update": {
      const memberId = String(event.data?.memberId ?? event.actor);
      if (memberId !== event.actor) throw new Error("can only update your own profile");
      const target = state.members[memberId];
      if (!target || target.status !== "active") throw new Error("member not active");
      if (event.data?.displayName !== undefined) {
        target.displayName = String(event.data.displayName ?? "")
          .trim()
          .slice(0, 120);
      }
      if (event.data?.name !== undefined) {
        target.name = String(event.data.name ?? "")
          .trim()
          .slice(0, 64);
      }
      const adminRecord = state.admins[memberId];
      if (adminRecord) adminRecord.displayName = target.displayName;
      break;
    }
    case "org.host.remove": {
      if (!admin) throw new Error("only an admin can remove a host");
      const hostId = String(event.data?.hostId ?? "");
      const host = state.hosts[hostId];
      if (!host) throw new Error("host not found");
      host.status = "removed";
      host.removedAt = event.ts ?? 0;
      const owner = state.members[host.masterId];
      if (owner) owner.hosts = (owner.hosts ?? []).filter((id) => id !== hostId);
      break;
    }
    case "org.member.remove": {
      if (!admin) throw new Error("only an admin can remove a member");
      const memberId = String(event.data?.memberId ?? "");
      const target = state.members[memberId];
      if (!target) throw new Error("member not found");
      if (state.admins[memberId]) throw new Error("revoke admin role before removing an admin");
      target.status = "removed";
      target.removedAt = event.ts ?? 0;
      for (const hostId of target.hosts ?? []) {
        if (state.hosts[hostId]) {
          state.hosts[hostId].status = "removed";
          state.hosts[hostId].removedAt = event.ts ?? 0;
        }
      }
      break;
    }
    case "org.member.leave": {
      if (String(event.data?.memberId ?? event.actor) !== event.actor)
        throw new Error("can only leave as yourself");
      if (state.admins[event.actor]) throw new Error("revoke admin role before leaving");
      const target = state.members[event.actor];
      if (!target || target.status !== "active") throw new Error("member not active");
      target.status = "left";
      target.leftAt = event.ts ?? 0;
      for (const hostId of target.hosts ?? []) {
        if (state.hosts[hostId]) {
          state.hosts[hostId].status = "removed";
          state.hosts[hostId].removedAt = event.ts ?? 0;
        }
      }
      break;
    }
    case "org.team.create": {
      if (!admin) throw new Error("only an admin can create a team");
      const teamId = String(event.data?.teamId ?? "").trim();
      if (!teamId) throw new Error("teamId required");
      if (state.teams[teamId]) throw new Error("team already exists");
      state.teams[teamId] = {
        id: teamId,
        name: String(event.data?.name ?? teamId),
        members: [],
        createdAt: event.ts ?? 0,
      };
      break;
    }
    case "org.team.rename": {
      if (!admin) throw new Error("only an admin can rename a team");
      const team = state.teams[String(event.data?.teamId ?? "")];
      if (!team) throw new Error("team not found");
      team.name = String(event.data?.name ?? team.name);
      break;
    }
    case "org.team.delete": {
      if (!admin) throw new Error("only an admin can delete a team");
      delete state.teams[String(event.data?.teamId ?? "")];
      break;
    }
    case "org.team.member.add": {
      if (!admin) throw new Error("only an admin can change teams");
      const team = state.teams[String(event.data?.teamId ?? "")];
      if (!team) throw new Error("team not found");
      const memberId = String(event.data?.memberId ?? "");
      if (!memberLookup(state, memberId)) throw new Error("member not active");
      if (!team.members.includes(memberId)) team.members.push(memberId);
      break;
    }
    case "org.team.member.remove": {
      if (!admin) throw new Error("only an admin can change teams");
      const team = state.teams[String(event.data?.teamId ?? "")];
      if (!team) throw new Error("team not found");
      team.members = team.members.filter((id) => id !== String(event.data?.memberId ?? ""));
      break;
    }
    case "org.policy.update": {
      if (!admin) throw new Error("only an admin can update policy");
      state.policy = { ...state.policy, ...(event.data?.policy ?? {}) };
      break;
    }
    case "org.dissolved": {
      if (!admin) throw new Error("only an admin can dissolve the organization");
      state.dissolved = true;
      state.dissolvedAt = event.ts ?? 0;
      state.dissolvedBy = event.actor;
      state.dissolveReason = String(event.data?.reason ?? "").slice(0, 500);
      break;
    }
    default:
      throw new Error(`unsupported org event: ${event.type}`);
  }
}

function rejectedHostSystemMatrix(event) {
  if (event.type !== "org.member.join" && event.type !== "org.host.bind") return null;
  const host = event.data?.host;
  const raw = typeof host?.systemMatrixId === "string" ? host.systemMatrixId.trim() : "";
  if (!raw) return null;
  const result = validateLedgerSystemMatrixId({
    systemMatrixId: raw,
    matrixServerName: host.matrixServerName,
  });
  if (result.ok) return null;
  return { hostId: host.hostId ?? null, systemMatrixId: raw, reason: result.reason };
}

/**
 * Derive organization state from a set of signed events. Unknown/out-of-order
 * events whose parents are missing are returned in `pending` instead of being
 * applied. Invalid events are listed in `rejected` and do not affect state.
 * `onHostSystemMatrixRejected` lets the caller audit invalid `systemMatrixId`
 * ledger metadata (the host record itself drops the field).
 */
export function reduceOrg(events = [], { onHostSystemMatrixRejected = null } = {}) {
  const list = Array.isArray(events) ? events.filter(Boolean) : [];
  const genesis = list.find((event) => event.type === "org.genesis");
  if (!genesis) throw new Error("org genesis event required");
  const orgId = genesisOrgId(genesis);
  const state = applyGenesis(genesis);
  const all = list.filter((event) => event.id === genesis.id || event.orgId === orgId);
  const { ordered, pending } = sortTopologically(all);
  const rejected = [];
  for (const event of ordered) {
    if (event.id === genesis.id) continue;
    if (event.type === "org.admin.set" && event.orgId !== state.orgId) {
      rejected.push({ id: event.id, error: "wrong org" });
      continue;
    }
    // Track DAG lamport independently of reducer-specific ordering.
    state.events.push(event);
    try {
      applyEvent(state, event);
      const hostRejection = rejectedHostSystemMatrix(event);
      if (hostRejection) onHostSystemMatrixRejected?.(hostRejection);
      state.lamport = Math.max(Number(state.lamport ?? 0), Number(event.lamport ?? 0));
      recomputeHeads(state);
    } catch (err) {
      state.events.pop();
      rejected.push({ id: event.id, error: String(err?.message ?? err) });
    }
  }
  recomputeHeads(state);
  return {
    ...state,
    eventIds: new Set(state.events.map((event) => event.id)),
    pending: pending.filter((id) => id !== genesis.id),
    rejected,
  };
}

/** Public snapshot safe to render or send as a directory summary. */
export function publicOrgState(state) {
  if (!state?.orgId || state.rejected === undefined) return null;
  return {
    orgId: state.orgId,
    name: state.name,
    founder: state.founder,
    epoch: state.epoch,
    admins: Object.values(state.admins).map((admin) => ({ ...admin })),
    members: Object.values(state.members)
      .filter((member) => member.status === "active")
      .map((member) => ({
        id: member.id,
        name: member.name ?? "",
        displayName: member.displayName,
        publicKey: member.publicKey,
        hosts: [...(member.hosts ?? [])],
      })),
    hosts: Object.values(state.hosts)
      .filter((host) => host.status === "active")
      .map((host) => ({ ...host })),
    teams: Object.values(state.teams).map((team) => ({ ...team, members: [...team.members] })),
    policy: { ...state.policy },
    dissolved: Boolean(state.dissolved),
    dissolvedAt: state.dissolvedAt ?? null,
    dissolvedBy: state.dissolvedBy ?? null,
    dissolveReason: state.dissolveReason ?? "",
  };
}

export function orgAdminThreshold(adminCount) {
  return adminThreshold(adminCount);
}
