// Real multi-human E2E against a running Agent IM control plane.
//
// It creates one temporary human through the public registration API and one
// temporary group room with an existing script-runtime agent, then exercises:
// invite -> both humans see the room -> messages from both sides -> independent
// unread/read state -> remove the second human -> access lost -> cleanup.
//
// Safety:
//   - Only the temporary user/room/messages are written; pilot rooms/agents are
//     snapshotted before the run and checked again afterwards.
//   - The agent must use the deterministic "script" runtime, so no model or
//     provider is invoked. Scripted replies are allowed; read-state checks wait
//     for the room to settle before asserting.
//   - On failure the finally block still removes the temporary user and room.
//
//   node scripts/multi-human-e2e.mjs
//   AGENT_IM_BASE_URL=http://127.0.0.1:8790 node scripts/multi-human-e2e.mjs
//
// Env:
//   AGENT_IM_ADMIN_USER / AGENT_IM_ADMIN_PASSWORD  admin credentials
//   AGENT_IM_E2E_AGENT                             existing script-runtime agent name (required)
//
// Tokens and passwords are never printed.

import "../engine/src/config.mjs";
import { randomBytes } from "node:crypto";

const base = (process.env.AGENT_IM_BASE_URL ?? "http://127.0.0.1:8790").replace(/\/+$/, "");
const adminUsername = String(process.env.AGENT_IM_ADMIN_USER ?? "").trim();
const adminPassword = String(process.env.AGENT_IM_ADMIN_PASSWORD ?? "");
const agentName = String(process.env.AGENT_IM_E2E_AGENT ?? "").trim();
if (!adminUsername || !adminPassword || !agentName) {
  console.error("AGENT_IM_ADMIN_USER, AGENT_IM_ADMIN_PASSWORD and AGENT_IM_E2E_AGENT are required");
  process.exit(2);
}
const suffix = `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
const humanUsername = `e2e-${suffix}`;
const humanPassword = randomBytes(18).toString("base64url");
const humanDisplayName = `E2E Human ${suffix}`;
const roomName = `E2E multi-human ${suffix}`;
const memberText = `e2e member message ${suffix}`;
const adminText = `e2e admin message ${suffix}`;

let total = 0;
let failed = 0;
let adminToken = null;
let adminMatrixId = null;
let humanToken = null;
let humanId = null;
let humanMatrixId = null;
let agentId = null;
let roomId = null;
let userDeleted = false;
let roomDeleted = false;
let adminLoggedOut = false;
const baselineRoomIds = new Set();
const baselineAgentRoomIds = new Set();

function check(name, ok, detail = "") {
  total += 1;
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readJson(res) {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return text;
  }
}

async function request(path, { method = "GET", body, token } = {}) {
  const headers = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  return { status: res.status, data: await readJson(res) };
}

const get = (path, token) => request(path, { token });
const post = (path, body, token) => request(path, { method: "POST", body: body ?? {}, token });
const patch = (path, body, token) => request(path, { method: "PATCH", body, token });
const del = (path, token) => request(path, { method: "DELETE", token });

function roomOf(bootstrap, id) {
  return bootstrap?.rooms?.find((room) => room.id === id) ?? null;
}

function idsOf(bootstrap) {
  return new Set((bootstrap?.rooms ?? []).map((room) => room.id));
}

function hasMember(room, matrixId) {
  return Array.isArray(room?.memberIds) && room.memberIds.includes(matrixId);
}

async function bootstrap(token) {
  const result = await get("/api/bootstrap", token);
  return { result, data: result.data };
}

// Wait until the room has no active/queued turn and the message count is
// stable across two polls. Scripted agents may reply deterministically; the
// unread assertions must see the settled state, not a moving target.
async function waitForQuiet(token, roomId, roomPath, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let lastCount = -1;
  let stable = 0;
  while (Date.now() < deadline) {
    const boot = await bootstrap(token);
    const room = roomOf(boot.data, roomId);
    const history = await get(`${roomPath}/messages?limit=50`, token);
    const count = history.data?.messages?.length ?? 0;
    const busy = Boolean(room?.activity?.floor) || (room?.activity?.queued?.length ?? 0) > 0;
    if (!busy && count === lastCount) stable += 1;
    else stable = 0;
    lastCount = count;
    if (stable >= 2) return count;
    await delay(250);
  }
  return lastCount;
}

try {
  const health = await get("/api/health");
  check(
    "app health",
    health.status === 200 && health.data?.ok === true && health.data?.running === true,
    `status=${health.status}`,
  );

  const config = await get("/api/auth/config");
  check(
    "auth enabled + registration open",
    config.status === 200 && config.data?.enabled === true && config.data?.registration?.mode === "open",
    `mode=${config.data?.registration?.mode ?? "?"}`,
  );
  if (config.data?.registration?.mode !== "open") {
    throw new Error("registration is not open; this E2E registers a temporary second human");
  }

  const adminLogin = await post("/api/auth/login", {
    username: adminUsername,
    password: adminPassword,
  });
  adminToken = adminLogin.data?.token ?? null;
  adminMatrixId = adminLogin.data?.user?.matrixId ?? adminLogin.data?.user?.id ?? null;
  check(
    "admin login",
    adminLogin.status === 200 && Boolean(adminToken) && Boolean(adminMatrixId),
    `status=${adminLogin.status}`,
  );
  if (!adminToken) throw new Error("admin login failed; set AGENT_IM_ADMIN_USER/AGENT_IM_ADMIN_PASSWORD");

  const adminBoot = await bootstrap(adminToken);
  check("admin bootstrap", adminBoot.result.status === 200 && Array.isArray(adminBoot.data?.rooms));
  const agent = adminBoot.data?.agents?.find((item) => item.name === agentName) ?? null;
  agentId = agent?.id ?? null;
  check(
    `test agent "${agentName}" is a script runtime`,
    Boolean(agent) && agent.runtime === "script",
    agent ? `runtime=${agent.runtime}` : "not found",
  );
  if (!agentId || agent.runtime !== "script") {
    throw new Error(
      `agent "${agentName}" must exist with runtime=script; refusing to trigger a real runtime`,
    );
  }
  for (const id of idsOf(adminBoot.data)) baselineRoomIds.add(id);
  for (const room of adminBoot.data?.rooms ?? []) {
    if (hasMember(room, agentId)) baselineAgentRoomIds.add(room.id);
  }
  console.log(
    `[baseline] rooms=${baselineRoomIds.size} agent-rooms=${baselineAgentRoomIds.size} agent=${agentName}`,
  );

  const registration = await post("/api/auth/register", {
    username: humanUsername,
    password: humanPassword,
    displayName: humanDisplayName,
  });
  humanToken = registration.data?.token ?? null;
  humanId = registration.data?.user?.id ?? null;
  humanMatrixId = registration.data?.user?.matrixId ?? null;
  check(
    "register temporary second human",
    registration.status === 200 &&
      Boolean(humanToken) &&
      Boolean(humanId) &&
      String(humanMatrixId ?? "").startsWith("@") &&
      humanMatrixId !== adminMatrixId,
    `status=${registration.status} role=${registration.data?.user?.role ?? "?"}`,
  );
  if (!humanToken || !humanId)
    throw new Error(`registration failed: ${registration.data?.error ?? "no session"}`);
  if (!humanMatrixId) {
    const me = await get("/api/auth/me", humanToken);
    humanMatrixId = me.data?.user?.matrixId ?? null;
  }
  if (!humanMatrixId) throw new Error("registered user has no Matrix identity");

  const memberIdentity = await bootstrap(humanToken);
  check(
    "second human bootstrap identity",
    memberIdentity.data?.human?.id === humanMatrixId &&
      memberIdentity.data?.human?.displayName === humanDisplayName,
    `human=${memberIdentity.data?.human?.id ?? "?"}`,
  );
  check(
    "second human sees the tenant human directory",
    (memberIdentity.data?.humans ?? []).some((human) => human.id === adminMatrixId),
    `humans=${(memberIdentity.data?.humans ?? []).length}`,
  );
  const adminIdentity = await bootstrap(adminToken);
  check(
    "admin sees the second human in the directory",
    (adminIdentity.data?.humans ?? []).some((human) => human.id === humanMatrixId),
    `humans=${(adminIdentity.data?.humans ?? []).length}`,
  );
  check(
    "admin bootstrap identity",
    adminIdentity.data?.human?.id === adminMatrixId,
    `human=${adminIdentity.data?.human?.id ?? "?"}`,
  );
  const agentGrants = await get(`/api/agents/${encodeURIComponent(agentId)}/grants`, adminToken);
  const baseGrants = agentGrants.data?.grants ?? [];
  const grantInvite = await patch(
    `/api/agents/${encodeURIComponent(agentId)}`,
    { grants: [...baseGrants, { subjectId: humanId, capability: "invite" }] },
    adminToken,
  );
  check("admin grants invite to the temporary human", grantInvite.status === 200);

  const soloGroup = await post(
    "/api/rooms",
    { kind: "group", name: `E2E human group ${suffix}`, agentIds: [agentId] },
    humanToken,
  );
  const soloRoom = soloGroup.data?.room ?? null;
  check(
    "human-created group does not auto-add the service admin",
    soloGroup.status === 200 &&
      soloRoom?.kind === "group" &&
      hasMember(soloRoom, humanMatrixId) &&
      !hasMember(soloRoom, adminMatrixId),
    `members=${soloRoom?.memberIds?.length ?? "?"}`,
  );
  if (soloRoom?.id) {
    const soloLeave = await post(`/api/rooms/${encodeURIComponent(soloRoom.id)}/leave`, {}, humanToken);
    check(
      "owner can leave without deleting the room",
      soloLeave.status === 200,
      `status=${soloLeave.status}`,
    );
    const afterLeave = await bootstrap(humanToken);
    check("owner no longer sees the left room", !roomOf(afterLeave.data, soloRoom.id));
    const adminDeletesOrphan = await del(`/api/rooms/${encodeURIComponent(soloRoom.id)}`, adminToken);
    check(
      "admin can delete an ownerless room without being a member",
      adminDeletesOrphan.status === 200,
      `status=${adminDeletesOrphan.status}`,
    );
  }

  const humanDm = await post("/api/rooms", { kind: "dm", humanId: adminMatrixId }, humanToken);
  const humanDmRoom = humanDm.data?.room ?? null;
  check(
    "second human can create a human-human DM",
    humanDm.status === 200 &&
      humanDmRoom?.kind === "dm" &&
      hasMember(humanDmRoom, humanMatrixId) &&
      hasMember(humanDmRoom, adminMatrixId),
    `status=${humanDm.status}`,
  );
  if (humanDmRoom?.id) {
    const adminDmView = roomOf((await bootstrap(adminToken)).data, humanDmRoom.id);
    const memberDmView = roomOf((await bootstrap(humanToken)).data, humanDmRoom.id);
    check(
      "human DM shows the peer name to each side",
      adminDmView?.name === humanDisplayName &&
        memberDmView?.name === (adminIdentity.data?.human?.displayName ?? "Admin"),
      `admin=${adminDmView?.name ?? "?"} member=${memberDmView?.name ?? "?"}`,
    );
    await del(`/api/rooms/${encodeURIComponent(humanDmRoom.id)}`, adminToken);
  }
  const mixedGroup = await post(
    "/api/rooms",
    {
      kind: "group",
      name: `E2E mixed ${suffix}`,
      agentIds: [agentId],
      userIds: [adminMatrixId],
    },
    humanToken,
  );
  const mixedRoom = mixedGroup.data?.room ?? null;
  check(
    "second human can create a mixed human+agent group",
    mixedGroup.status === 200 &&
      mixedRoom?.kind === "group" &&
      hasMember(mixedRoom, humanMatrixId) &&
      hasMember(mixedRoom, adminMatrixId) &&
      hasMember(mixedRoom, agentId),
    `status=${mixedGroup.status}`,
  );
  if (mixedRoom?.id) {
    await del(`/api/rooms/${encodeURIComponent(mixedRoom.id)}`, adminToken);
  }

  await patch(`/api/agents/${encodeURIComponent(agentId)}`, { grants: baseGrants }, adminToken).catch(
    () => null,
  );

  const memberAlerts = await get("/api/alerts", humanToken);
  check(
    "member does not receive global system issues",
    memberAlerts.status === 200 && memberAlerts.data?.issues?.length === 0,
    `issues=${memberAlerts.data?.issues?.length ?? "?"}`,
  );
  check(
    "member does not receive global system status",
    memberAlerts.status === 200 && memberAlerts.data?.system === null,
    `system=${memberAlerts.data?.system === null ? "null" : "present"}`,
  );

  const createRoom = await post(
    "/api/rooms",
    {
      kind: "group",
      name: roomName,
      agentIds: [agentId],
    },
    adminToken,
  );
  roomId = createRoom.data?.room?.id ?? null;
  check(
    "admin creates temporary group room",
    createRoom.status === 200 &&
      Boolean(roomId) &&
      createRoom.data?.existing === false &&
      hasMember(createRoom.data.room, adminMatrixId) &&
      hasMember(createRoom.data.room, agentId),
    `status=${createRoom.status}`,
  );
  if (!roomId) throw new Error(`room creation failed: ${createRoom.data?.error ?? "no room id"}`);
  const roomPath = `/api/rooms/${encodeURIComponent(roomId)}`;

  const adminRoom = roomOf((await bootstrap(adminToken)).data, roomId);
  check("admin sees temporary room", Boolean(adminRoom));
  check("second human is not in the room before invite", !hasMember(adminRoom, humanMatrixId));

  const preBoot = await bootstrap(humanToken);
  check("second human does not see uninvited room", !roomOf(preBoot.data, roomId));
  const preRead = await get(`${roomPath}/messages`, humanToken);
  check("second human cannot read uninvited room", preRead.status === 404, `status=${preRead.status}`);
  const preWrite = await post(`${roomPath}/messages`, { text: "should not be delivered" }, humanToken);
  check("second human cannot write uninvited room", preWrite.status === 404, `status=${preWrite.status}`);

  const invite = await post(`${roomPath}/members`, { userIds: [humanId] }, adminToken);
  check(
    "admin invites second human",
    invite.status === 200 &&
      invite.data?.addedHumans?.includes(humanMatrixId) &&
      hasMember(invite.data?.room, humanMatrixId),
    `status=${invite.status}`,
  );

  const memberBoot = await bootstrap(humanToken);
  const memberRoom = roomOf(memberBoot.data, roomId);
  check(
    "second human sees invited room",
    Boolean(memberRoom) &&
      hasMember(memberRoom, humanMatrixId) &&
      hasMember(memberRoom, adminMatrixId) &&
      hasMember(memberRoom, agentId),
  );
  check(
    "second human sees admin in the member list",
    Boolean(memberRoom?.members?.some((member) => member.id === adminMatrixId)),
  );
  check(
    "second human sees the room's private agent",
    Boolean(memberBoot.data?.agents?.some((agent) => agent.id === agentId)),
    `agents=${memberBoot.data?.agents?.length ?? "?"}`,
  );
  const memberAgentCard = await get(`/api/agents/${encodeURIComponent(agentId)}/card`, humanToken);
  check(
    "second human can open the room agent card",
    memberAgentCard.status === 200 && memberAgentCard.data?.card?.id === agentId,
    `status=${memberAgentCard.status}`,
  );
  const memberUsage = await get("/api/usage", humanToken);
  check(
    "second human usage excludes agents they do not own",
    memberUsage.status === 200 && !(memberUsage.data?.agents ?? []).some((agent) => agent.id === agentId),
    `agents=${memberUsage.data?.agents?.length ?? "?"}`,
  );
  const memberAgentWrite = await request(`/api/agents/${encodeURIComponent(agentId)}`, {
    method: "PATCH",
    body: { displayName: "should-not-apply" },
    token: humanToken,
  });
  check(
    "second human cannot modify the room agent",
    memberAgentWrite.status === 403 || memberAgentWrite.status === 404,
    `status=${memberAgentWrite.status}`,
  );
  const memberRoomWrite = await request(roomPath, {
    method: "PATCH",
    body: { speakingMode: "all" },
    token: humanToken,
  });
  check(
    "second human cannot change room settings",
    memberRoomWrite.status === 403,
    `status=${memberRoomWrite.status}`,
  );
  const memberPause = await post(`${roomPath}/pause`, { paused: true }, humanToken);
  check("second human cannot pause the room", memberPause.status === 403, `status=${memberPause.status}`);
  const memberInterrupt = await post(`${roomPath}/interrupt`, { threadId: "main" }, humanToken);
  check(
    "second human cannot interrupt the room",
    memberInterrupt.status === 403,
    `status=${memberInterrupt.status}`,
  );
  const memberRemoveAgent = await del(`${roomPath}/members/${encodeURIComponent(agentId)}`, humanToken);
  check(
    "second human cannot remove the room agent",
    memberRemoveAgent.status === 403,
    `status=${memberRemoveAgent.status}`,
  );
  check(
    "admin sees self marked in the member list",
    Boolean(
      (await bootstrap(adminToken)).data?.rooms
        ?.find((room) => room.id === roomId)
        ?.members?.some((member) => member.id === adminMatrixId && member.isSelf),
    ),
  );
  const memberHistory = await get(`${roomPath}/messages`, humanToken);
  check("second human can read room history", memberHistory.status === 200, `status=${memberHistory.status}`);

  // Ensure the message timestamp is strictly after the room's creation read mark.
  await delay(150);
  const memberSend = await post(`${roomPath}/messages`, { text: memberText }, humanToken);
  check(
    "second human sends a message",
    memberSend.status === 200 &&
      memberSend.data?.message?.sender === humanMatrixId &&
      memberSend.data?.message?.text === memberText,
    `status=${memberSend.status}`,
  );
  const settledAfterMember = await waitForQuiet(adminToken, roomId, roomPath);
  console.log(`[settle] messages after member send=${settledAfterMember}`);

  const adminHistory = await get(`${roomPath}/messages`, adminToken);
  const seenByAdmin = adminHistory.data?.messages?.find((message) => message.text === memberText) ?? null;
  check(
    "admin sees the second human's message",
    adminHistory.status === 200 && seenByAdmin?.sender === humanMatrixId,
    `status=${adminHistory.status}`,
  );
  const adminAfterMemberBoot = await bootstrap(adminToken);
  const adminUnread = roomOf(adminAfterMemberBoot.data, roomId)?.unread ?? 0;
  check("admin unread reflects second human's message", adminUnread >= 1, `unread=${adminUnread}`);

  const adminRead = await post(`${roomPath}/read`, { ts: Date.now() }, adminToken);
  check("admin marks room read", adminRead.status === 200, `status=${adminRead.status}`);
  const adminReadBoot = await bootstrap(adminToken);
  check(
    "admin read state is cleared",
    (roomOf(adminReadBoot.data, roomId)?.unread ?? -1) === 0,
    `unread=${roomOf(adminReadBoot.data, roomId)?.unread}`,
  );

  const adminSend = await post(`${roomPath}/messages`, { text: adminText }, adminToken);
  check(
    "admin sends a message",
    adminSend.status === 200 &&
      adminSend.data?.message?.sender === adminMatrixId &&
      adminSend.data?.message?.text === adminText,
    `status=${adminSend.status}`,
  );
  const settledAfterAdmin = await waitForQuiet(adminToken, roomId, roomPath);
  console.log(`[settle] messages after admin send=${settledAfterAdmin}`);
  const memberAfterAdmin = await bootstrap(humanToken);
  const memberUnreadBefore = roomOf(memberAfterAdmin.data, roomId)?.unread ?? 0;
  check(
    "second human unread reflects admin's message",
    memberUnreadBefore >= 1,
    `unread=${memberUnreadBefore}`,
  );
  const memberSeesAdminHistory = await get(`${roomPath}/messages`, humanToken);
  check(
    "second human sees admin's message",
    memberSeesAdminHistory.data?.messages?.some(
      (message) => message.text === adminText && message.sender === adminMatrixId,
    ) === true,
  );

  const adminReadAgain = await post(`${roomPath}/read`, { ts: Date.now() }, adminToken);
  const memberAfterAdminRead = await bootstrap(humanToken);
  const memberUnreadAfterAdminRead = roomOf(memberAfterAdminRead.data, roomId)?.unread ?? 0;
  check(
    "admin read does not clear second human's unread",
    adminReadAgain.status === 200 && memberUnreadAfterAdminRead === memberUnreadBefore,
    `before=${memberUnreadBefore} after=${memberUnreadAfterAdminRead}`,
  );

  const memberRead = await post(`${roomPath}/read`, { ts: Date.now() }, humanToken);
  const memberAfterRead = await bootstrap(humanToken);
  const adminAfterMemberRead = await bootstrap(adminToken);
  check(
    "second human read state is independent",
    memberRead.status === 200 &&
      (roomOf(memberAfterRead.data, roomId)?.unread ?? -1) === 0 &&
      (roomOf(adminAfterMemberRead.data, roomId)?.unread ?? -1) === 0,
    `member=${roomOf(memberAfterRead.data, roomId)?.unread} admin=${
      roomOf(adminAfterMemberRead.data, roomId)?.unread
    }`,
  );

  const displayMention = await post(
    `${roomPath}/messages`,
    { text: `@${agent.displayName} display-name mention check` },
    humanToken,
  );
  check(
    "API resolves a display name containing a space",
    displayMention.status === 200 &&
      Array.isArray(displayMention.data?.mentions) &&
      displayMention.data.mentions.includes(agentId),
    `mentions=${JSON.stringify(displayMention.data?.mentions ?? [])}`,
  );

  const remove = await del(`${roomPath}/members/${encodeURIComponent(humanMatrixId)}`, adminToken);
  check(
    "admin removes second human",
    remove.status === 200 &&
      remove.data?.removed === humanMatrixId &&
      !hasMember(remove.data?.room, humanMatrixId),
    `status=${remove.status}`,
  );

  const lostBoot = await bootstrap(humanToken);
  check("removed human no longer sees the room", !roomOf(lostBoot.data, roomId));
  const lostRead = await get(`${roomPath}/messages`, humanToken);
  check("removed human cannot read the room", lostRead.status === 404, `status=${lostRead.status}`);
  const lostWrite = await post(`${roomPath}/messages`, { text: "should not be delivered" }, humanToken);
  check("removed human cannot write the room", lostWrite.status === 404, `status=${lostWrite.status}`);
  const lostReadMark = await post(`${roomPath}/read`, { ts: Date.now() }, humanToken);
  check("removed human cannot mark read", lostReadMark.status === 404, `status=${lostReadMark.status}`);

  const reinvite = await post(`${roomPath}/members`, { userIds: [humanId] }, adminToken);
  check(
    "removed human can be re-invited",
    reinvite.status === 200 && reinvite.data?.addedHumans?.includes(humanMatrixId),
    `status=${reinvite.status}`,
  );
  const rejoined = await bootstrap(humanToken);
  check("re-invited human sees the room again", Boolean(roomOf(rejoined.data, roomId)));

  const adminStillThere = await bootstrap(adminToken);
  check("admin still sees room after removal", Boolean(roomOf(adminStillThere.data, roomId)));
  const adminFinalHistory = await get(`${roomPath}/messages`, adminToken);
  check(
    "room history survives removal",
    adminFinalHistory.data?.messages?.some((message) => message.text === memberText) === true &&
      adminFinalHistory.data?.messages?.some((message) => message.text === adminText) === true,
  );

  const deletedUser = await del(`/api/users/${encodeURIComponent(humanId)}`, adminToken);
  userDeleted = deletedUser.status === 200 && deletedUser.data?.ok === true;
  check("delete temporary user", userDeleted, `status=${deletedUser.status}`);
  const users = await get("/api/users", adminToken);
  const tempUser = users.data?.users?.find((user) => user.id === humanId) ?? null;
  check(
    "temporary user is soft-deleted (record retained)",
    tempUser?.status === "deleted",
    `status=${tempUser?.status ?? "missing"}`,
  );
  const revoked = await get("/api/bootstrap", humanToken);
  check("temporary user sessions are revoked", revoked.status === 401, `status=${revoked.status}`);

  const deletedRoom = await del(roomPath, adminToken);
  roomDeleted = deletedRoom.status === 200 && deletedRoom.data?.ok === true;
  check("delete temporary room", roomDeleted, `status=${deletedRoom.status}`);

  const cleanedBoot = await bootstrap(adminToken);
  check("temporary room is gone from bootstrap", !roomOf(cleanedBoot.data, roomId));
  const cleanedHistory = await get(`${roomPath}/messages`, adminToken);
  check("temporary room API returns 404", cleanedHistory.status === 404, `status=${cleanedHistory.status}`);

  const roomIdsAfter = idsOf(cleanedBoot.data);
  const missingBaseline = [...baselineRoomIds].filter((id) => !roomIdsAfter.has(id));
  check(
    "baseline pilot rooms are intact",
    missingBaseline.length === 0,
    `baseline=${baselineRoomIds.size} intact=${baselineRoomIds.size - missingBaseline.length}`,
  );
  const missingAgentRooms = [...baselineAgentRoomIds].filter(
    (id) => !roomOf(cleanedBoot.data, id)?.memberIds?.includes(agentId),
  );
  check(
    `test agent's baseline memberships are restored`,
    missingAgentRooms.length === 0,
    `agent-rooms=${baselineAgentRoomIds.size} intact=${baselineAgentRoomIds.size - missingAgentRooms.length}`,
  );
  const leakedMembership = (cleanedBoot.data?.rooms ?? []).filter((room) => hasMember(room, humanMatrixId));
  check("temporary human is not a member of any room", leakedMembership.length === 0);

  const logout = await post("/api/auth/logout", {}, adminToken);
  adminLoggedOut = logout.status === 200;
  check("admin logout", adminLoggedOut, `status=${logout.status}`);
  if (adminLoggedOut) adminToken = null;
} catch (err) {
  total += 1;
  failed += 1;
  console.error(`ERROR ${err.message}`);
} finally {
  if (adminToken) {
    if (humanId && !userDeleted) {
      const result = await del(`/api/users/${encodeURIComponent(humanId)}`, adminToken).catch(() => null);
      userDeleted = result?.status === 200;
      console.log(
        `[cleanup] delete temporary user: ${userDeleted ? "ok" : `failed (${result?.status ?? "network"})`}`,
      );
      if (!userDeleted) {
        total += 1;
        failed += 1;
      }
    }
    if (roomId && !roomDeleted) {
      const result = await del(`/api/rooms/${encodeURIComponent(roomId)}`, adminToken).catch(() => null);
      roomDeleted = result?.status === 200;
      console.log(
        `[cleanup] delete temporary room: ${roomDeleted ? "ok" : `failed (${result?.status ?? "network"})`}`,
      );
      if (!roomDeleted) {
        total += 1;
        failed += 1;
      }
    }
    if (!adminLoggedOut) {
      await post("/api/auth/logout", {}, adminToken).catch(() => {});
    }
  }
  if (humanToken) {
    await post("/api/auth/logout", {}, humanToken).catch(() => {});
  }
}

console.log(
  `\nE2E ${failed === 0 ? "PASS" : `FAIL (${failed})`} — ${total - failed}/${total} checks passed; cleanup user=${
    userDeleted ? "deleted" : "pending"
  } room=${roomDeleted ? "deleted" : "pending"}`,
);
process.exit(failed === 0 ? 0 : 1);
