// Decentralized room event log.
//
// A room is a signed causal event DAG replicated in full on every member
// host. There is no primary copy: membership changes, settings, messages,
// edits, reactions, receipts and dissolution are all events, and every host
// derives the same projection deterministically.

import {
  compareEvents,
  idForKey,
  publicIdentity,
  sealEvent,
  verifyEvent,
  verifyIdentityKey,
} from "./crypto.mjs";

const MEMBER_KIND_PREFIX = { human: "user", agent: "agent" };

function memberDescriptor(identity, { kind = null, displayName = "", homeHost = null } = {}) {
  const prefix = identity?.id?.split("_")[0];
  const resolvedKind = kind ?? (prefix === "agent" ? "agent" : "human");
  const expectedPrefix = MEMBER_KIND_PREFIX[resolvedKind] ?? "user";
  if (!verifyIdentityKey(identity) || !String(identity.id).startsWith(`${expectedPrefix}_`)) {
    throw new Error(`invalid ${resolvedKind} member identity`);
  }
  return {
    id: identity.id,
    kind: resolvedKind,
    publicKey: identity.publicKey,
    displayName: String(displayName || identity.name || identity.displayName || "").trim(),
    homeHost: homeHost ?? identity.homeHost ?? null,
  };
}

function descriptorKey(descriptor) {
  return descriptor?.publicKey ?? "";
}

function validateDescriptor(descriptor) {
  if (!descriptor?.id || !descriptor?.publicKey) return false;
  if (!verifyIdentityKey({ id: descriptor.id, publicKey: descriptor.publicKey })) return false;
  const expectedPrefix = MEMBER_KIND_PREFIX[descriptor.kind] ?? "user";
  return String(descriptor.id).startsWith(`${expectedPrefix}_`);
}

function normalizeSettings(input = {}) {
  const out = {
    speakingMode: "brief",
    leader: null,
    invitePolicy: "members",
    mode: "bus",
    paused: false,
    topic: "",
    admins: [],
  };
  for (const key of Object.keys(input)) {
    if (input[key] !== undefined) out[key] = input[key];
  }
  if (!["open", "members", "owner"].includes(out.invitePolicy)) out.invitePolicy = "members";
  if (!Array.isArray(out.admins)) out.admins = [];
  return out;
}

export function createRoomGenesis(
  creator,
  {
    name = "",
    kind = "group",
    tenantId = null,
    members = [],
    settings = {},
    ts = Date.now(),
    homeHost = null,
    displayName = "",
  } = {},
) {
  const creatorMember = memberDescriptor(creator, {
    kind: creator?.kind === "agent" ? "agent" : "human",
    displayName,
    homeHost,
  });
  const initial = [creatorMember];
  for (const item of members) {
    const descriptor = item?.publicKey
      ? validateDescriptor(item)
        ? {
            id: item.id,
            kind: item.kind ?? "human",
            publicKey: item.publicKey,
            displayName: String(item.displayName ?? item.name ?? ""),
            homeHost: item.homeHost ?? null,
          }
        : (() => {
            throw new Error("invalid room member descriptor");
          })()
      : memberDescriptor(item, { homeHost: item?.homeHost ?? null });
    if (!initial.some((member) => member.id === descriptor.id)) initial.push(descriptor);
  }
  const mergedSettings = normalizeSettings({ ...settings, ownerId: creatorMember.id });
  return sealEvent(
    creator,
    {
      type: "room.genesis",
      lamport: 1,
      parents: [],
      data: {
        name: String(name ?? "").trim() || "room",
        kind: kind === "dm" ? "dm" : "group",
        tenantId: tenantId ?? null,
        ownerId: creatorMember.id,
        members: initial,
        settings: mergedSettings,
      },
    },
    { ts },
  );
}

export function createRoomEvent(identity, state, type, data = {}, { ts = Date.now(), parents } = {}) {
  if (!state?.roomId) throw new Error("room state required");
  return sealEvent(
    identity,
    {
      roomId: state.roomId,
      type,
      lamport: Number(state.lamport ?? 0) + 1,
      parents: parents ?? state.heads ?? [],
      data,
    },
    { ts },
  );
}

export function createRoomInviteEvent(actor, state, memberInput, { ts } = {}) {
  if (!state?.members?.[actor.id] || state.members[actor.id].status !== "active") {
    throw new Error("active member required");
  }
  const member = memberInput?.publicKey
    ? {
        id: memberInput.id,
        kind: memberInput.kind ?? "human",
        publicKey: memberInput.publicKey,
        displayName: String(memberInput.displayName ?? memberInput.name ?? ""),
        homeHost: memberInput.homeHost ?? null,
      }
    : memberDescriptor(memberInput, { homeHost: memberInput?.homeHost ?? null });
  if (!validateDescriptor(member)) throw new Error("invalid invite member");
  return createRoomEvent(actor, state, "room.member.invite", { member }, { ts });
}

export function createRoomJoinEvent(identity, state, { ts, member = null } = {}) {
  const existing = state?.members?.[identity.id];
  if (!existing && !member) throw new Error("room invite required");
  if (existing && existing.status === "invited" && existing.publicKey !== identity.publicKey) {
    throw new Error("invite key mismatch");
  }
  return sealEvent(
    identity,
    {
      roomId: state.roomId,
      type: "room.member.join",
      lamport: Number(state.lamport ?? 0) + 1,
      parents: state.heads ?? [],
      data: {
        member: member
          ? memberDescriptor(identity, {
              kind: member.kind,
              displayName: member.displayName,
              homeHost: member.homeHost,
            })
          : null,
      },
    },
    { ts },
  );
}

export function createRoomLeaveEvent(identity, state, { ts } = {}) {
  return createRoomEvent(identity, state, "room.member.leave", { memberId: identity.id }, { ts });
}

export function createRoomRemoveEvent(actor, state, memberId, { ts } = {}) {
  return createRoomEvent(actor, state, "room.member.remove", { memberId: String(memberId) }, { ts });
}

export function createRoomOwnerTransferEvent(actor, state, newOwnerId, { ts } = {}) {
  return createRoomEvent(actor, state, "room.owner.transfer", { newOwnerId: String(newOwnerId) }, { ts });
}

export function createRoomSettingsEvent(actor, state, patch, { ts } = {}) {
  return createRoomEvent(
    actor,
    state,
    "room.settings.update",
    { patch: patch && typeof patch === "object" ? patch : {} },
    { ts },
  );
}

export function createRoomMessageEvent(identity, state, data = {}, { ts, parents } = {}) {
  const payload = {
    text: String(data.text ?? "").slice(0, 20000),
    ...(data.mentions?.length ? { mentions: data.mentions.map(String) } : {}),
    ...(data.replyTo ? { replyTo: String(data.replyTo) } : {}),
    ...(data.threadId ? { threadId: String(data.threadId) } : {}),
    ...(data.taskId ? { taskId: String(data.taskId) } : {}),
    ...(data.artifacts?.length ? { artifacts: data.artifacts } : {}),
    ...(data.kind ? { kind: String(data.kind) } : {}),
  };
  return createRoomEvent(identity, state, "room.message.send", payload, { ts, parents });
}

export function createRoomMessageEditEvent(identity, state, messageId, text, { ts } = {}) {
  return createRoomEvent(
    identity,
    state,
    "room.message.edit",
    { messageId: String(messageId), text: String(text ?? "") },
    { ts },
  );
}

export function createRoomMessageRedactEvent(identity, state, messageId, { reason = "", ts } = {}) {
  return createRoomEvent(
    identity,
    state,
    "room.message.redact",
    { messageId: String(messageId), reason: String(reason ?? "") },
    { ts },
  );
}

export function createRoomReactionEvent(identity, state, messageId, key = "👍", { ts } = {}) {
  return createRoomEvent(
    identity,
    state,
    "room.reaction",
    { messageId: String(messageId), key: String(key) },
    { ts },
  );
}

export function createRoomReceiptEvent(identity, state, { kind = "read", upToEventId, ts } = {}) {
  return createRoomEvent(identity, state, "room.receipt", { kind, upToEventId: upToEventId ?? null }, { ts });
}

export function createRoomDissolveEvent(actor, state, { reason = "", ts } = {}) {
  return createRoomEvent(actor, state, "room.dissolve", { reason: String(reason ?? "") }, { ts });
}

function sortTopologically(events) {
  const byId = new Map();
  for (const event of events) if (event?.id) byId.set(event.id, event);
  const marks = new Map();
  const ordered = [];
  function visit(event) {
    const mark = marks.get(event.id);
    if (mark === 2) return true;
    if (mark === 1) return false;
    marks.set(event.id, 1);
    for (const parent of event.parents ?? []) {
      const parentEvent = byId.get(parent);
      if (!parentEvent) return false;
      if (!visit(parentEvent)) return false;
    }
    marks.set(event.id, 2);
    ordered.push(event);
    return true;
  }
  const sorted = [...byId.values()].sort(compareEvents);
  const pending = [];
  for (const event of sorted) {
    if (marks.get(event.id) === 2) continue;
    const before = ordered.length;
    if (!visit(event)) {
      for (let i = before; i < ordered.length; i += 1) marks.set(ordered[i].id, 0);
      ordered.length = before;
      pending.push(event.id);
    }
  }
  let progressed = true;
  while (progressed && pending.length) {
    progressed = false;
    for (let i = 0; i < pending.length;) {
      const event = byId.get(pending[i]);
      const before = ordered.length;
      if (visit(event)) {
        pending.splice(i, 1);
        progressed = true;
      } else {
        for (let j = before; j < ordered.length; j += 1) marks.set(ordered[j].id, 0);
        ordered.length = before;
        i += 1;
      }
    }
  }
  return { ordered, pending };
}

function headsOf(events) {
  const referenced = new Set();
  for (const event of events) for (const parent of event.parents ?? []) referenced.add(parent);
  return events.filter((event) => !referenced.has(event.id)).map((event) => event.id);
}

function isRoomAdmin(state, memberId) {
  return state.ownerId === memberId || (state.settings.admins ?? []).includes(memberId);
}

function applyEvent(state, event) {
  if (state.dissolved) throw new Error("room is dissolved");
  if (event.type === "room.genesis") throw new Error("duplicate room genesis");
  if (event.roomId !== state.roomId) throw new Error("event belongs to another room");

  if (event.type === "room.member.join") {
    const existing = state.members[event.actor];
    const incoming = event.data?.member ?? null;
    const incomingValid = Boolean(incoming && validateDescriptor(incoming));
    if (incoming && (!incomingValid || incoming.id !== event.actor)) {
      throw new Error("join member descriptor must match actor");
    }
    if (existing && existing.status === "active") {
      // Idempotent re-join event for an active member; must still be signed by
      // the active member's own key.
      if (!verifyEvent(event, existing.publicKey)) throw new Error("invalid join signature");
      return;
    }
    if (existing) {
      if (existing.status !== "invited") throw new Error("member is not invited");
      if (!verifyEvent(event, existing.publicKey)) throw new Error("invalid join signature");
      // Invited joins cannot replace the invited public key/descriptor.
      state.members[event.actor] = {
        ...existing,
        id: event.actor,
        status: "active",
        joinedAt: event.ts ?? 0,
      };
      return;
    }
    if (state.settings.invitePolicy !== "open") throw new Error("room is not open to join");
    const descriptor = incomingValid ? incoming : null;
    if (!descriptor || descriptor.id !== event.actor) throw new Error("room invite required");
    if (!verifyEvent(event, descriptor.publicKey)) throw new Error("invalid join signature");
    state.members[event.actor] = {
      ...descriptor,
      id: event.actor,
      status: "active",
      joinedAt: event.ts ?? 0,
    };
    return;
  }

  const member = state.members[event.actor];
  if (!member || member.status !== "active") throw new Error("actor is not an active member");
  if (!verifyEvent(event, member.publicKey)) throw new Error("invalid event signature");
  const admin = isRoomAdmin(state, event.actor);

  switch (event.type) {
    case "room.member.invite": {
      if (!admin && state.settings.invitePolicy === "owner") throw new Error("only owner/admin can invite");
      if (!admin && state.settings.invitePolicy !== "members") throw new Error("invites are disabled");
      const target = event.data?.member;
      if (!validateDescriptor(target)) throw new Error("invalid invite member");
      const existing = state.members[target.id];
      if (existing?.status === "active") throw new Error("member already active");
      if (existing?.status === "removed") throw new Error("removed member cannot be re-invited");
      state.members[target.id] = {
        id: target.id,
        kind: target.kind,
        publicKey: target.publicKey,
        displayName: target.displayName ?? "",
        homeHost: target.homeHost ?? null,
        status: "invited",
        invitedAt: event.ts ?? 0,
        invitedBy: event.actor,
        inviteEventId: event.id,
      };
      state.invites[event.id] = { id: event.id, inviteeId: target.id, inviter: event.actor, used: false };
      break;
    }
    case "room.member.leave": {
      if (String(event.data?.memberId ?? event.actor) !== event.actor)
        throw new Error("can only leave as yourself");
      if (state.ownerId === event.actor) throw new Error("transfer ownership before leaving");
      member.status = "left";
      member.leftAt = event.ts ?? 0;
      break;
    }
    case "room.member.remove": {
      if (!admin) throw new Error("only owner/admin can remove members");
      const targetId = String(event.data?.memberId ?? "");
      if (targetId === state.ownerId) throw new Error("owner cannot be removed");
      const target = state.members[targetId];
      if (!target || target.status !== "active") throw new Error("member not active");
      target.status = "removed";
      target.removedAt = event.ts ?? 0;
      state.settings.admins = (state.settings.admins ?? []).filter((id) => id !== targetId);
      break;
    }
    case "room.owner.transfer": {
      if (state.ownerId !== event.actor) throw new Error("only owner can transfer ownership");
      const nextId = String(event.data?.newOwnerId ?? "");
      const target = state.members[nextId];
      if (!target || target.status !== "active") throw new Error("new owner must be an active member");
      state.ownerId = nextId;
      state.settings.ownerId = nextId;
      break;
    }
    case "room.settings.update": {
      if (!admin) throw new Error("only owner/admin can update settings");
      const patch = event.data?.patch ?? {};
      const allowed = [
        "name",
        "speakingMode",
        "leader",
        "invitePolicy",
        "mode",
        "paused",
        "topic",
        "admins",
        "visibility",
        "dailyBudgetUsd",
      ];
      for (const key of allowed) {
        if (patch[key] === undefined) continue;
        if (key === "admins") {
          const next = Array.isArray(patch.admins) ? [...new Set(patch.admins.map(String))] : [];
          for (const id of next) {
            if (state.members[id]?.status !== "active") throw new Error(`admin must be active member: ${id}`);
          }
          state.settings.admins = next;
        } else if (key === "invitePolicy") {
          if (!["open", "members", "owner"].includes(patch.invitePolicy)) {
            throw new Error("invalid invitePolicy");
          }
          state.settings.invitePolicy = patch.invitePolicy;
        } else {
          state.settings[key] = patch[key];
        }
      }
      state.settingsVersion = { lamport: event.lamport ?? 0, eventId: event.id };
      break;
    }
    case "room.message.send": {
      const text = String(event.data?.text ?? "");
      if (!text && !event.data?.artifacts?.length) throw new Error("empty message");
      state.messages.push({
        id: event.id,
        sender: event.actor,
        senderKind: member.kind,
        text,
        mentions: Array.isArray(event.data?.mentions) ? event.data.mentions : [],
        replyTo: event.data?.replyTo ?? null,
        threadId: event.data?.threadId ?? null,
        taskId: event.data?.taskId ?? null,
        artifacts: Array.isArray(event.data?.artifacts) ? event.data.artifacts : [],
        kind: event.data?.kind ?? "message",
        ts: event.ts ?? 0,
        lamport: event.lamport ?? 0,
        edited: false,
        redacted: false,
        reactions: {},
      });
      state.messageIds[event.id] = state.messages.length - 1;
      break;
    }
    case "room.message.edit": {
      const index = state.messageIds[String(event.data?.messageId ?? "")];
      if (index === undefined) throw new Error("message not found");
      const message = state.messages[index];
      if (message.sender !== event.actor) throw new Error("only the author can edit");
      if (message.redacted) throw new Error("message is redacted");
      message.text = String(event.data?.text ?? "").slice(0, 20000);
      message.edited = true;
      message.editedAt = event.ts ?? 0;
      break;
    }
    case "room.message.redact": {
      const index = state.messageIds[String(event.data?.messageId ?? "")];
      if (index === undefined) throw new Error("message not found");
      const message = state.messages[index];
      if (message.sender !== event.actor && !admin) throw new Error("not allowed to redact");
      message.redacted = true;
      message.text = "";
      message.redactedAt = event.ts ?? 0;
      message.redactedBy = event.actor;
      break;
    }
    case "room.reaction": {
      const index = state.messageIds[String(event.data?.messageId ?? "")];
      if (index === undefined) throw new Error("message not found");
      const key = String(event.data?.key ?? "👍").slice(0, 32);
      const message = state.messages[index];
      if (key) message.reactions[event.actor] = key;
      else delete message.reactions[event.actor];
      break;
    }
    case "room.receipt": {
      const kind = ["delivered", "read", "processed"].includes(event.data?.kind) ? event.data.kind : "read";
      const userId = String(event.data?.userId ?? event.actor);
      if (userId !== event.actor) throw new Error("receipts are per member");
      if (!state.receipts[userId]) state.receipts[userId] = {};
      state.receipts[userId][kind] = {
        upToEventId: event.data?.upToEventId ?? null,
        ts: event.ts ?? 0,
        eventId: event.id,
      };
      break;
    }
    case "room.dissolve": {
      if (state.ownerId !== event.actor) throw new Error("only owner can dissolve a room");
      state.dissolved = true;
      state.dissolvedAt = event.ts ?? 0;
      state.dissolvedBy = event.actor;
      state.dissolveReason = String(event.data?.reason ?? "");
      break;
    }
    default:
      throw new Error(`unsupported room event: ${event.type}`);
  }
}

/**
 * Reduce a set of signed room events. The genesis event defines roomId; events
 * referencing missing parents stay in `pending`; rejected events do not change
 * the projection.
 */
export function reduceRoom(events = []) {
  const list = Array.isArray(events) ? events.filter(Boolean) : [];
  const genesis = list.find((event) => event.type === "room.genesis");
  if (!genesis) throw new Error("room genesis event required");
  const data = genesis.data ?? {};
  const creator = data.members?.find((member) => member.id === data.ownerId);
  if (!creator || !validateDescriptor(creator)) throw new Error("room genesis owner missing");
  if (!verifyEvent(genesis, creator.publicKey)) throw new Error("invalid room genesis signature");
  const roomId = genesis.id;
  const members = {};
  for (const member of data.members ?? []) {
    if (!validateDescriptor(member)) throw new Error("invalid room member in genesis");
    members[member.id] = {
      id: member.id,
      kind: member.kind,
      publicKey: member.publicKey,
      displayName: String(member.displayName ?? ""),
      homeHost: member.homeHost ?? null,
      status: "active",
      joinedAt: genesis.ts ?? 0,
    };
  }
  if (!members[data.ownerId]) throw new Error("owner missing from room genesis");
  const state = {
    roomId,
    name: String(data.name ?? "room"),
    kind: data.kind === "dm" ? "dm" : "group",
    tenantId: data.tenantId ?? null,
    ownerId: data.ownerId,
    settings: normalizeSettings({ ...(data.settings ?? {}), ownerId: data.ownerId }),
    members,
    invites: {},
    messages: [],
    messageIds: {},
    receipts: {},
    dissolved: false,
    dissolvedAt: null,
    dissolvedBy: null,
    dissolveReason: "",
    lamport: Number(genesis.lamport ?? 1),
    events: [genesis],
    heads: [genesis.id],
    pending: [],
    rejected: [],
  };
  const all = list.filter((event) => event.id === genesis.id || event.roomId === roomId);
  const { ordered, pending } = sortTopologically(all);
  for (const event of ordered) {
    if (event.id === genesis.id) continue;
    try {
      applyEvent(state, event);
      state.events.push(event);
      state.lamport = Math.max(state.lamport, Number(event.lamport ?? 0));
      state.heads = headsOf(state.events);
    } catch (err) {
      state.rejected.push({ id: event.id, error: String(err?.message ?? err) });
    }
  }
  state.pending = pending.filter((id) => id !== genesis.id);
  state.heads = headsOf(state.events);
  state.messages.sort(compareEvents);
  // Rebuild messageIds after final deterministic ordering.
  state.messageIds = {};
  state.messages.forEach((message, index) => {
    state.messageIds[message.id] = index;
  });
  return state;
}

/** Compact public projection for UI / sync summaries. */
export function publicRoomState(state) {
  if (!state?.roomId) return null;
  return {
    roomId: state.roomId,
    name: state.name,
    kind: state.kind,
    tenantId: state.tenantId,
    ownerId: state.ownerId,
    settings: { ...state.settings, admins: [...(state.settings.admins ?? [])] },
    dissolved: state.dissolved,
    dissolvedAt: state.dissolvedAt,
    dissolvedBy: state.dissolvedBy,
    members: Object.values(state.members)
      .filter((member) => ["active", "invited"].includes(member.status))
      .map((member) => ({
        id: member.id,
        kind: member.kind,
        displayName: member.displayName,
        homeHost: member.homeHost,
        status: member.status,
        publicKey: member.publicKey,
      })),
    messages: state.messages.map((message) => ({
      ...message,
      reactions: { ...message.reactions },
    })),
    receipts: JSON.parse(JSON.stringify(state.receipts)),
    eventCount: state.events.length,
    pendingCount: state.pending.length,
    rejectedCount: state.rejected.length,
  };
}

export { memberDescriptor, validateDescriptor };
