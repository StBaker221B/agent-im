// Product HTTP API for the decentralized host. These routes back the
// decentralized web UI and the versioned app integration. They are local-host
// endpoints (the launcher binds them on the host itself); peer-to-peer sync
// stays under /api/net/* and uses signed host requests.

import { createIdentity, idForKey, publicIdentity } from "../../engine/src/decentralized/crypto.mjs";
import { publicOrgState } from "../../engine/src/decentralized/org-ledger.mjs";
import { publicRoomState } from "../../engine/src/decentralized/room-log.mjs";
import { publicTaskState } from "../../engine/src/decentralized/task-ledger.mjs";

const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8" };

function send(res, status, data) {
  res.writeHead(status, JSON_HEADERS);
  res.end(JSON.stringify(data));
}

async function readJson(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 8 * 1024 * 1024) throw Object.assign(new Error("request body too large"), { status: 413 });
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error("invalid JSON body"), { status: 400 });
  }
}

function decode(part) {
  return decodeURIComponent(part ?? "");
}

function resolveMember(host, orgId, memberId) {
  const state = orgId ? host.orgState(orgId) : null;
  if (orgId && state?.members?.[memberId]?.status === "active") {
    const member = state.members[memberId];
    return {
      id: member.id,
      kind: "human",
      publicKey: member.publicKey,
      displayName: member.displayName,
      homeHost: null,
    };
  }
  const localAgent = host.agents?.get?.(memberId);
  if (localAgent) {
    return {
      id: localAgent.identity.id,
      kind: "agent",
      publicKey: localAgent.identity.publicKey,
      displayName: localAgent.config.displayName,
      homeHost: host.hostId,
    };
  }
  const agentCard = orgId ? host.directoryAgents(orgId).find((card) => card.agentId === memberId) : null;
  if (agentCard?.publicKey) {
    return {
      id: agentCard.agentId,
      kind: "agent",
      publicKey: agentCard.publicKey,
      displayName: agentCard.displayName,
      homeHost: agentCard.homeHost,
    };
  }
  throw Object.assign(new Error(`member not found in org/directory: ${memberId}`), { status: 404 });
}

function resolveMembers(host, orgId, body = {}) {
  const out = [];
  for (const item of body.members ?? []) out.push(item);
  for (const id of body.memberIds ?? []) {
    if (id === host.masterId) continue;
    out.push(resolveMember(host, orgId || body.tenantId, id));
  }
  return out;
}

function bootstrap(host) {
  const orgs = host.listOrgs().map((org) => {
    const state = host.orgState(org.orgId);
    return { ...org, public: publicOrgState(state) };
  });
  const rooms = host
    .listRooms()
    .map((room) => {
      const state = host.roomState(room.roomId);
      return state ? publicRoomState(state) : null;
    })
    .filter(Boolean);
  const tasks = {};
  for (const room of rooms) tasks[room.roomId] = publicTaskState(host.taskState(room.roomId));
  const directory = {};
  for (const org of orgs) directory[org.orgId] = host.visibleAgents(org.orgId, { teams: [] });
  return {
    host: { ...host.publicInfo(), masterId: host.masterId },
    master: publicIdentity(host.master),
    orgs,
    agents: host.listAgents(),
    rooms,
    tasks,
    directory,
    approvals: host.listApprovals(),
    guests: host.listGuests(),
    auditSummary: host.auditSummary(),
    settings: host.publicSettings(),
    discovered: host.discoveredHosts(),
    incomingInvitations: host.listInvitations(),
    pendingAdminChanges: host.listPendingAdminChanges(),
    syncTargets: host.syncTargets(),
  };
}

export async function handleProductApi(host, req, res, url) {
  const parts = url.pathname.split("/").filter(Boolean); // ["api","dec",...]
  const method = req.method ?? "GET";
  const rest = parts.slice(2);
  const query = url.searchParams;

  if (method === "GET" && rest[0] === "bootstrap") {
    send(res, 200, bootstrap(host));
    return;
  }
  if (method === "PATCH" && rest[0] === "settings" && rest.length === 1) {
    const body = await readJson(req);
    if (body.workspaceRoot !== undefined) {
      const settings = host.updateWorkspaceRoot(body.workspaceRoot);
      send(res, 200, { ok: true, settings });
      return;
    }
    send(res, 200, { ok: true, settings: host.publicSettings() });
    return;
  }
  if (method === "POST" && rest[0] === "sync") {
    const results = await host.syncNow();
    let processed = [];
    if (results.some((item) => item.ok)) processed = await host.processAgents();
    send(res, 200, { results, processed, bootstrap: bootstrap(host) });
    return;
  }

  if (method === "GET" && rest[0] === "invitations" && rest.length === 1) {
    send(res, 200, { invitations: host.listInvitations() });
    return;
  }
  if (method === "POST" && rest[0] === "invitations" && rest[2] === "accept" && rest[1]) {
    const result = await host.acceptInvitation(decode(rest[1]));
    send(res, 200, {
      ok: true,
      orgId: result.orgId,
      state: publicOrgState(result.state ?? host.orgState(result.orgId)),
      bootstrap: bootstrap(host),
    });
    return;
  }
  if (method === "POST" && rest[0] === "invitations" && rest[2] === "decline" && rest[1]) {
    host.declineInvitation(decode(rest[1]));
    send(res, 200, { ok: true, bootstrap: bootstrap(host) });
    return;
  }

  // --- organizations ---------------------------------------------------------
  if (method === "POST" && rest[0] === "orgs" && rest.length === 1) {
    const body = await readJson(req);
    const name = String(body.name ?? "").trim();
    if (!name) throw Object.assign(new Error("org name required"), { status: 400 });
    const orgId = host.createOrganization(name, { policy: body.policy ?? {} });
    send(res, 200, { orgId, state: publicOrgState(host.orgState(orgId)) });
    return;
  }
  if (method === "POST" && rest[0] === "orgs" && rest[1] === "join") {
    const body = await readJson(req);
    const result = await host.joinOrganization({
      orgId: body.orgId,
      inviteId: body.inviteId,
      code: body.code ?? null,
      endpoint: body.endpoint,
    });
    send(res, 200, { orgId: result.orgId, state: result.publicState });
    return;
  }
  if (rest[0] === "orgs" && rest[1]) {
    const orgId = decode(rest[1]);
    if (method === "GET" && rest.length === 2) {
      const state = host.orgState(orgId);
      if (!state) throw Object.assign(new Error("org not found"), { status: 404 });
      send(res, 200, {
        orgId,
        state: publicOrgState(state),
        events: host.orgEventsFor(orgId),
        agents: host.directoryAgents(orgId),
      });
      return;
    }
    if (method === "POST" && rest[2] === "dissolve" && rest.length === 3) {
      const body = await readJson(req).catch(() => ({}));
      const state = host.dissolveOrganization(orgId, { reason: body.reason ?? "" });
      send(res, 200, { ok: true, state, bootstrap: bootstrap(host) });
      return;
    }
    if (method === "POST" && rest[2] === "leave" && rest.length === 3) {
      const state = host.leaveOrganization(orgId);
      send(res, 200, { ok: true, state, bootstrap: bootstrap(host) });
      return;
    }
    if (method === "POST" && rest[2] === "remove-local" && rest.length === 3) {
      host.removeLocalOrg(orgId);
      send(res, 200, { ok: true, bootstrap: bootstrap(host) });
      return;
    }
    if (method === "POST" && rest[2] === "invite-host" && rest.length === 3) {
      const body = await readJson(req);
      const result = await host.inviteDiscoveredHost(orgId, String(body.hostId ?? ""));
      send(res, 200, { ...result, bootstrap: bootstrap(host) });
      return;
    }
    if (method === "POST" && rest[2] === "invite" && rest.length === 3) {
      const body = await readJson(req);
      let invitee = body.invitee;
      if (!invitee && body.inviteePublicKey) {
        const publicKey = String(body.inviteePublicKey);
        invitee = {
          id: body.inviteeId || idForKey(publicKey, "user"),
          kind: "user",
          publicKey,
          displayName: String(body.name ?? ""),
        };
      }
      const invite = host.createInvite(orgId, invitee, {
        code: body.code ?? null,
        expiresAt: body.expiresAt ?? host.now() + 24 * 60 * 60 * 1000,
        name: body.name,
      });
      send(res, 200, { invite });
      return;
    }
    if (method === "POST" && rest[2] === "sync") {
      send(res, 200, { results: await host.syncNow() });
      return;
    }
    if (method === "POST" && rest[2] === "teams" && rest.length === 3) {
      const body = await readJson(req);
      const event = host.createTeam(orgId, String(body.teamId ?? body.id ?? ""), body.name);
      send(res, 200, { event, state: publicOrgState(host.orgState(orgId)) });
      return;
    }
    if (method === "POST" && rest[2] === "teams" && rest[4] === "members") {
      const body = await readJson(req);
      const event = host.addTeamMember(orgId, decode(rest[3]), String(body.memberId ?? ""));
      send(res, 200, { event, state: publicOrgState(host.orgState(orgId)) });
      return;
    }
    if (method === "DELETE" && rest[2] === "teams" && rest[3] && rest[4] === "members" && rest[5]) {
      const event = host.orgAction(orgId, "org.team.member.remove", {
        teamId: decode(rest[3]),
        memberId: decode(rest[5]),
      });
      send(res, 200, { event, state: publicOrgState(host.orgState(orgId)) });
      return;
    }
    if (method === "DELETE" && rest[2] === "teams" && rest[3] && rest.length === 4) {
      const event = host.orgAction(orgId, "org.team.delete", { teamId: decode(rest[3]) });
      send(res, 200, { event, state: publicOrgState(host.orgState(orgId)) });
      return;
    }
    if (method === "PATCH" && rest[2] === "teams" && rest[3] && rest.length === 4) {
      const body = await readJson(req);
      const event = host.orgAction(orgId, "org.team.rename", {
        teamId: decode(rest[3]),
        name: String(body.name ?? ""),
      });
      send(res, 200, { event, state: publicOrgState(host.orgState(orgId)) });
      return;
    }
    if (method === "POST" && rest[2] === "admins" && rest.length === 3) {
      const body = await readJson(req);
      const admins = (body.admins ?? []).map((item) => {
        if (item?.publicKey) {
          return {
            id: item.id || idForKey(String(item.publicKey), "user"),
            kind: "user",
            publicKey: String(item.publicKey),
            name: String(item.name ?? item.displayName ?? ""),
          };
        }
        return item;
      });
      const result = await host.initiateAdminChange(orgId, admins, body.reason ?? "");
      send(res, 200, result);
      return;
    }
    if (
      method === "POST" &&
      rest[2] === "admin-change" &&
      rest[3] &&
      rest[4] === "approve" &&
      rest.length === 5
    ) {
      const result = await host.approveAdminChange(orgId, decode(rest[3]));
      send(res, 200, result);
      return;
    }
    if (
      method === "POST" &&
      rest[2] === "admin-change" &&
      rest[3] &&
      rest[4] === "reject" &&
      rest.length === 5
    ) {
      const result = await host.rejectAdminChange(orgId, decode(rest[3]));
      send(res, 200, result);
      return;
    }
    if (method === "PATCH" && rest[2] === "policy") {
      const body = await readJson(req);
      const event = host.updatePolicy(orgId, body.policy ?? body);
      send(res, 200, { event, state: publicOrgState(host.orgState(orgId)) });
      return;
    }
    if (method === "DELETE" && rest[2] === "members" && rest[3]) {
      const event = host.removeMember(orgId, decode(rest[3]));
      send(res, 200, { event, state: publicOrgState(host.orgState(orgId)) });
      return;
    }
    if (method === "DELETE" && rest[2] === "hosts" && rest[3]) {
      const event = host.removeHost(orgId, decode(rest[3]));
      send(res, 200, { event, state: publicOrgState(host.orgState(orgId)) });
      return;
    }
    if (method === "POST" && rest[2] === "hosts" && rest[3] === "bind") {
      const body = await readJson(req).catch(() => ({}));
      const endpoint = String(body.endpoint ?? host.endpoint ?? "").trim() || host.endpoint;
      const event = host.addHostToOrg(orgId, endpoint);
      send(res, 200, { event, state: publicOrgState(host.orgState(orgId)), bootstrap: bootstrap(host) });
      return;
    }
  }

  // --- directory / agents ----------------------------------------------------
  if (method === "GET" && rest[0] === "directory") {
    const orgId = query.get("orgId");
    const teams = (query.get("teams") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    send(res, 200, { agents: orgId ? host.visibleAgents(orgId, { teams }) : [] });
    return;
  }
  if (method === "GET" && rest[0] === "agents" && rest.length === 1) {
    send(res, 200, { agents: host.listAgents() });
    return;
  }
  if (method === "POST" && rest[0] === "agents" && rest.length === 1) {
    const body = await readJson(req);
    const name = String(body.name ?? "").trim();
    if (!name) throw Object.assign(new Error("agent name required"), { status: 400 });
    const identity = body.identity ?? createIdentity("agent", { name });
    const record = host.registerAgent({ ...body, orgId: body.orgId || null, identity, name });
    send(res, 200, { agent: record.config, agentId: identity.id });
    return;
  }
  if (rest[0] === "agents" && rest[1]) {
    const agentId = decode(rest[1]);
    if (method === "PATCH" && rest.length === 2) {
      const body = await readJson(req);
      send(res, 200, { agent: host.updateAgentConfig(agentId, body) });
      return;
    }
    if (method === "DELETE" && rest.length === 2) {
      send(res, 200, { ok: host.removeAgent(agentId) });
      return;
    }
  }
  if (method === "GET" && rest[0] === "tasks") {
    const roomId = query.get("roomId");
    const ids = roomId ? [roomId] : [...host.roomEvents.keys()];
    const tasks = {};
    for (const id of ids) tasks[id] = publicTaskState(host.taskState(id));
    send(res, 200, { tasks });
    return;
  }

  // --- rooms -----------------------------------------------------------------
  if (method === "GET" && rest[0] === "rooms" && rest.length === 1) {
    const rooms = host
      .listRooms()
      .map((item) => publicRoomState(host.roomState(item.roomId)))
      .filter(Boolean);
    send(res, 200, { rooms });
    return;
  }
  if (method === "POST" && rest[0] === "rooms" && rest.length === 1) {
    const body = await readJson(req);
    const members = resolveMembers(host, body.tenantId, body);
    const result = host.createRoom({
      name: body.name,
      kind: body.kind ?? "group",
      tenantId: body.tenantId ?? null,
      members,
      settings: body.settings ?? {},
    });
    send(res, 200, { room: publicRoomState(host.roomState(result.roomId)), roomId: result.roomId });
    return;
  }
  if (rest[0] === "rooms" && rest[1]) {
    const roomId = decode(rest[1]);
    if (method === "GET" && rest.length === 2) {
      const state = host.roomState(roomId);
      if (!state) throw Object.assign(new Error("room not found"), { status: 404 });
      send(res, 200, {
        room: publicRoomState(state),
        tasks: publicTaskState(host.taskState(roomId)),
        events: host.roomEventsFor(roomId),
      });
      return;
    }
    if (method === "POST" && rest[2] === "messages" && rest.length === 3) {
      const body = await readJson(req);
      const event = host.sendRoomMessage(roomId, String(body.text ?? ""), {
        ...(body.mentions ? { mentions: body.mentions } : {}),
        ...(body.replyTo ? { replyTo: body.replyTo } : {}),
        ...(body.threadId ? { threadId: body.threadId } : {}),
        ...(body.taskId ? { taskId: body.taskId } : {}),
        ...(body.artifacts ? { artifacts: body.artifacts } : {}),
        ...(body.kind ? { kind: body.kind } : {}),
      });
      host.processAgents().catch(() => {});
      send(res, 200, { event, room: publicRoomState(host.roomState(roomId)) });
      return;
    }
    if (rest[2] === "messages" && rest[3]) {
      const messageId = decode(rest[3]);
      if (method === "PATCH") {
        const body = await readJson(req);
        const event = host.editRoomMessage(roomId, messageId, String(body.text ?? ""));
        send(res, 200, { event, room: publicRoomState(host.roomState(roomId)) });
        return;
      }
      if (method === "DELETE") {
        const body = await readJson(req).catch(() => ({}));
        const event = host.redactRoomMessage(roomId, messageId, { reason: body.reason ?? "" });
        send(res, 200, { event, room: publicRoomState(host.roomState(roomId)) });
        return;
      }
    }
    if (method === "POST" && rest[2] === "reactions" && rest.length === 3) {
      const body = await readJson(req);
      const event = host.reactToRoomMessage(roomId, String(body.messageId ?? ""), body.key ?? "👍");
      send(res, 200, { event, room: publicRoomState(host.roomState(roomId)) });
      return;
    }
    if (method === "POST" && rest[2] === "receipts" && rest.length === 3) {
      const body = await readJson(req);
      const event = host.markRoomReceipt(roomId, {
        kind: body.kind ?? "read",
        upToEventId: body.upToEventId ?? null,
      });
      send(res, 200, { event });
      return;
    }
    if (method === "POST" && rest[2] === "invite" && rest.length === 3) {
      const body = await readJson(req);
      const orgId = host.roomState(roomId)?.tenantId ?? null;
      let member = body.member;
      if (!member && body.memberId) member = resolveMember(host, orgId, String(body.memberId));
      const event = host.inviteToRoom(roomId, member);
      send(res, 200, { event, room: publicRoomState(host.roomState(roomId)) });
      return;
    }
    if (method === "POST" && rest[2] === "join" && rest.length === 3) {
      const event = host.joinRoom(roomId);
      send(res, 200, { event, room: publicRoomState(host.roomState(roomId)) });
      return;
    }
    if (method === "POST" && rest[2] === "leave" && rest.length === 3) {
      const event = host.leaveRoom(roomId);
      send(res, 200, { event, room: publicRoomState(host.roomState(roomId)) });
      return;
    }
    if (method === "DELETE" && rest[2] === "members" && rest[3]) {
      const event = host.removeFromRoom(roomId, decode(rest[3]));
      send(res, 200, { event, room: publicRoomState(host.roomState(roomId)) });
      return;
    }
    if (method === "PATCH" && rest[2] === "settings" && rest.length === 3) {
      const body = await readJson(req);
      const event = host.updateRoomSettings(roomId, body);
      send(res, 200, { event, room: publicRoomState(host.roomState(roomId)) });
      return;
    }
    if (method === "POST" && rest[2] === "owner" && rest.length === 3) {
      const body = await readJson(req);
      const event = host.transferRoomOwner(roomId, String(body.ownerId ?? ""));
      send(res, 200, { event, room: publicRoomState(host.roomState(roomId)) });
      return;
    }
    if (method === "POST" && rest[2] === "dissolve" && rest.length === 3) {
      const body = await readJson(req).catch(() => ({}));
      const event = host.dissolveRoom(roomId, { reason: body.reason ?? "" });
      send(res, 200, { event, room: publicRoomState(host.roomState(roomId)) });
      return;
    }

    // --- tasks under a room --------------------------------------------------
    if (method === "POST" && rest[2] === "tasks" && rest.length === 3) {
      const body = await readJson(req);
      const event = host.createTask(roomId, body);
      send(res, 200, { event, taskId: event.id, tasks: publicTaskState(host.taskState(roomId)) });
      return;
    }
    if (rest[2] === "tasks" && rest[3]) {
      const taskId = decode(rest[3]);
      const returnStates = () => ({
        tasks: publicTaskState(host.taskState(roomId)),
        task: publicTaskState(host.taskState(roomId)).tasks.find((item) => item.id === taskId) ?? null,
      });
      if (method === "POST" && rest[4] === "decompose") {
        const body = await readJson(req);
        const event = host.decomposeTask(roomId, taskId, body.children ?? []);
        send(res, 200, { event, ...returnStates() });
        return;
      }
      if (method === "PATCH" && rest.length === 4) {
        const body = await readJson(req);
        const event = host.updateTask(roomId, taskId, body);
        send(res, 200, { event, ...returnStates() });
        return;
      }
      if (method === "POST" && rest[4]) {
        const action = rest[4];
        const body = await readJson(req).catch(() => ({}));
        let event;
        if (action === "assign") {
          let homeHost = body.homeHost;
          if (!homeHost) {
            const card = host
              .directoryAgents(host.roomState(roomId)?.tenantId ?? "")
              .find((c) => c.agentId === body.agentId);
            homeHost = card?.homeHost ?? host.hostId;
          }
          event = host.assignTask(roomId, taskId, { agentId: body.agentId, homeHost });
        } else if (action === "transfer-authority") {
          event = host.transferTaskAuthority(roomId, taskId, body.homeHost ?? body.newAuthorityHost);
        } else if (action === "claim") {
          event = host.claimTask(roomId, taskId, {
            agentId: body.agentId,
            leaseUntil: body.leaseUntil ?? host.now() + 600000,
          });
        } else if (action === "renew") {
          event = host.renewTask(roomId, taskId, {
            agentId: body.agentId,
            leaseUntil: body.leaseUntil ?? host.now() + 600000,
          });
        } else if (action === "release") {
          event = host.releaseTask(roomId, taskId, { agentId: body.agentId, reason: body.reason ?? "" });
        } else if (action === "status") {
          event = host.setTaskStatus(roomId, taskId, body.status, body.summary ?? "");
        } else if (action === "complete") {
          event = host.completeTask(roomId, taskId, {
            summary: body.summary ?? "",
            artifacts: body.artifacts ?? [],
          });
        } else if (action === "cancel") {
          event = host.cancelTask(roomId, taskId, body.reason ?? "");
        } else if (action === "verify") {
          event = host.verifyTask(roomId, taskId, {
            passed: Boolean(body.passed),
            evidence: body.evidence ?? [],
            verifier: body.verifier ?? host.masterId,
          });
        } else {
          throw Object.assign(new Error(`unknown task action: ${action}`), { status: 404 });
        }
        send(res, 200, { event, ...returnStates() });
        return;
      }
    }
  }

  // --- approvals -------------------------------------------------------------
  if (method === "GET" && rest[0] === "approvals" && rest.length === 1) {
    send(res, 200, { approvals: host.listApprovals({ status: query.get("status") ?? "" }) });
    return;
  }
  if (method === "POST" && rest[0] === "approvals" && rest[1] && rest[2] === "decide") {
    const body = await readJson(req);
    const approval = host.decideApproval(decode(rest[1]), {
      approve: Boolean(body.approve),
      reason: body.reason ?? "",
    });
    const processed = body.approve ? await host.processAgents() : [];
    send(res, 200, { approval, processed, approvals: host.listApprovals() });
    return;
  }

  // --- blobs -----------------------------------------------------------------
  if (method === "POST" && rest[0] === "blobs" && rest.length === 1) {
    const body = await readJson(req);
    const blob = host.putBlob(body.data);
    send(res, 200, blob);
    return;
  }
  if (method === "GET" && rest[0] === "blobs" && rest[1]) {
    const hash = decode(rest[1]);
    const data = host.getBlob(hash);
    if (!data) throw Object.assign(new Error("blob not found"), { status: 404 });
    send(res, 200, { hash, size: data.length, data: data.toString("base64") });
    return;
  }

  // --- guests ----------------------------------------------------------------
  if (method === "GET" && rest[0] === "guests" && rest.length === 1) {
    send(res, 200, { guests: host.listGuests() });
    return;
  }
  if (method === "POST" && rest[0] === "guests" && rest.length === 1) {
    const body = await readJson(req);
    const grant = host.grantGuest({
      userId: body.userId,
      publicKey: body.publicKey,
      displayName: body.displayName ?? "",
      // Legacy clients may still send `scope`; a non-empty value is rejected by
      // grantGuest because guest scope is not enforced anywhere.
      scope: body.scope,
      expiresAt: body.expiresAt ?? null,
    });
    send(res, 200, { guest: grant });
    return;
  }
  if (method === "DELETE" && rest[0] === "guests" && rest[1]) {
    send(res, 200, { ok: host.revokeGuest(decode(rest[1])) });
    return;
  }
  if (method === "POST" && rest[0] === "guest" && rest[1] === "challenge") {
    send(res, 200, host.createGuestChallenge());
    return;
  }
  if (method === "POST" && rest[0] === "guest" && rest[1] === "login") {
    const body = await readJson(req);
    const session = host.guestLogin({
      userId: body.userId,
      nonce: body.nonce,
      signature: body.signature,
    });
    send(res, 200, { session });
    return;
  }
  if (method === "GET" && rest[0] === "guest" && rest[1] === "me") {
    const header = String(req.headers.authorization ?? "");
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    const session = host.guestSession(token);
    if (!session) throw Object.assign(new Error("invalid guest session"), { status: 401 });
    send(res, 200, { session });
    return;
  }

  // --- audit / backup --------------------------------------------------------
  if (method === "GET" && rest[0] === "audit" && rest[1] === "summary") {
    send(res, 200, host.signedAuditSummary(query.get("orgId") ?? null));
    return;
  }
  if (method === "GET" && rest[0] === "audit" && rest.length === 1) {
    send(res, 200, {
      events: host.auditEvents({
        limit: Number(query.get("limit") ?? 200),
        kind: query.get("kind") ?? "",
        agentId: query.get("agentId") ?? "",
        roomId: query.get("roomId") ?? "",
      }),
    });
    return;
  }
  if (method === "GET" && rest[0] === "export") {
    send(res, 200, host.exportBackup({ includeIdentities: false }));
    return;
  }
  if (method === "POST" && rest[0] === "import") {
    const body = await readJson(req);
    send(res, 200, { result: host.importBackup(body) });
    return;
  }

  throw Object.assign(new Error("not found"), { status: 404 });
}
