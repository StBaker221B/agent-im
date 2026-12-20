// Control-message sending pipeline (S2). Kept side-effect free at module load
// and injectable so the send/join/rejoin/fallback behavior can be unit-tested
// without booting the full control plane.

import { normalizeActor, normalizeSystemEvent } from "./system-identity.mjs";

export function createControlPipeline({
  store,
  admin,
  auth,
  human,
  clientForUser,
  legacyClientForRoom = null,
  matrixTokenFor,
  getSystemIdentity,
  getSystemClient,
  getMode,
  writeAudit = () => {},
}) {
  const systemJoinedRooms = new Set();
  const systemJoinInflight = new Map();

  async function ensureSystemInRoom(roomId, { force = false, inviterPreference = [] } = {}) {
    const systemIdentity = getSystemIdentity();
    const systemClient = getSystemClient();
    if (!systemClient || !systemIdentity?.id) {
      throw Object.assign(new Error("system identity is not active"), {
        code: "control_sender_unavailable",
      });
    }
    if (!force && systemJoinedRooms.has(roomId)) return systemClient;
    if (systemJoinInflight.has(roomId)) return systemJoinInflight.get(roomId);
    const room = store.room(roomId);
    if (!room) throw Object.assign(new Error("room not found"), { status: 404 });
    const promise = (async () => {
      let attempts = 0;
      let lastError = null;
      const probeJoined = async () => {
        try {
          const members = await admin.members(systemIdentity.accessToken, roomId);
          return members.includes(systemIdentity.id);
        } catch {
          return false;
        }
      };
      try {
        if (force) systemJoinedRooms.delete(roomId);
        if (await probeJoined()) {
          systemJoinedRooms.add(roomId);
          return systemClient;
        }
        const members = new Set(room.memberIds ?? []);
        const candidates = [];
        const addCandidate = (id, token) => {
          if (!id || !token || !members.has(id)) return;
          if (candidates.some((item) => item.id === id)) return;
          candidates.push({ id, token });
        };
        for (const preferred of Array.isArray(inviterPreference) ? inviterPreference : []) {
          if (!preferred || typeof preferred !== "object" || !preferred.id || !preferred.token) continue;
          if (!members.has(preferred.id)) members.add(preferred.id);
          addCandidate(preferred.id, preferred.token);
        }
        const users = auth?.listUsers?.() ?? [];
        const ownerUser =
          users.find((user) => user.id === room.ownerId || user.matrixId === room.ownerId) ??
          (room.ownerId === human.id ? human : null);
        if (ownerUser) {
          try {
            const client = await clientForUser(ownerUser);
            addCandidate(ownerUser.matrixId ?? human.id, client.accessToken);
          } catch {
            // try next inviter
          }
        }
        const ownerAgent = room.ownerId ? store.agent(room.ownerId) : null;
        if (ownerAgent?.accessToken) addCandidate(ownerAgent.id, ownerAgent.accessToken);
        if (members.has(human.id) && human.accessToken) addCandidate(human.id, human.accessToken);
        for (const user of users) {
          if (user.status !== "active" || !user.matrixId || !members.has(user.matrixId)) continue;
          try {
            const token = await matrixTokenFor(user);
            if (token) addCandidate(user.matrixId, token);
          } catch {
            // try next inviter
          }
        }
        for (const id of [room.leaderId, ...store.agents.map((agent) => agent.id)]) {
          if (!id || !members.has(id)) continue;
          const agent = store.agent(id);
          if (agent?.accessToken) addCandidate(id, agent.accessToken);
        }
        for (const candidate of candidates) {
          attempts++;
          try {
            await admin.invite(candidate.token, roomId, systemIdentity.id);
            await admin.join(systemIdentity.accessToken, roomId);
            if (!(await probeJoined())) {
              throw new Error("join succeeded but membership probe does not include system identity");
            }
            systemJoinedRooms.add(roomId);
            writeAudit({
              kind: "control_identity_joined",
              roomId,
              systemId: systemIdentity.id,
              inviterId: candidate.id,
            });
            return systemClient;
          } catch (err) {
            lastError = err;
          }
        }
        throw Object.assign(
          new Error(
            `cannot add system identity to room ${roomId}${lastError ? `: ${lastError.message}` : "; no inviter candidate"}`,
          ),
          { code: "control_identity_join_failed" },
        );
      } catch (err) {
        writeAudit({
          kind: "control_identity_join_failed",
          roomId,
          systemId: systemIdentity.id,
          attempts,
          error: String(err.message).slice(0, 500),
        });
        throw err;
      } finally {
        systemJoinInflight.delete(roomId);
      }
    })();
    systemJoinInflight.set(roomId, promise);
    return promise;
  }

  async function sendControlMessage(roomId, payload = {}, meta = {}) {
    const systemIdentity = getSystemIdentity();
    const systemClient = getSystemClient();
    const event = normalizeSystemEvent(meta.event ?? payload.event ?? payload.systemEvent);
    const actor = normalizeActor(meta.actor ?? payload.actor);
    const rest = { ...payload };
    delete rest.event;
    delete rest.systemEvent;
    delete rest.actor;
    const taskId = rest.taskId ?? null;
    if (getMode() === "system" && systemClient) {
      const content = {
        ...rest,
        ...(event ? { systemEvent: event } : {}),
        ...(actor ? { actor } : {}),
      };
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          await ensureSystemInRoom(roomId);
          const sent = await systemClient.send(roomId, content);
          writeAudit({
            kind: "control_message_sent",
            roomId,
            event,
            actorId: actor?.id ?? null,
            actorKind: actor?.kind ?? null,
            senderId: systemIdentity.id,
            senderKind: "system",
            fallback: false,
            eventId: sent?.eventId ?? null,
            ...(taskId ? { taskId } : {}),
          });
          return {
            ...sent,
            senderId: systemIdentity.id,
            senderKind: "system",
            fallback: false,
            event,
          };
        } catch (err) {
          const retryable =
            attempt === 1 &&
            err?.code !== "control_identity_join_failed" &&
            err?.code !== "control_sender_unavailable" &&
            (err?.status === 403 ||
              /forbidden|not in room|not joined|M_FORBIDDEN|M_NOT_FOUND/i.test(String(err?.message ?? "")));
          if (retryable) {
            systemJoinedRooms.delete(roomId);
            try {
              await ensureSystemInRoom(roomId, { force: true });
              writeAudit({
                kind: "control_identity_rejoined",
                roomId,
                systemId: systemIdentity.id,
              });
            } catch {
              // the final failure below records the authoritative error
            }
            continue;
          }
          writeAudit({
            kind: "control_message_failed",
            roomId,
            event,
            actorId: actor?.id ?? null,
            senderId: systemIdentity?.id ?? null,
            error: String(err?.message ?? err).slice(0, 500),
            attempt,
          });
          throw Object.assign(new Error(`control message failed: ${err.message}`), {
            code: "control_message_failed",
            cause: err,
          });
        }
      }
    }
    const client = legacyClientForRoom ? await legacyClientForRoom(roomId) : human;
    const sent = await client.send(roomId, rest);
    writeAudit({
      kind: "control_message_sent",
      roomId,
      event,
      actorId: actor?.id ?? null,
      actorKind: actor?.kind ?? null,
      senderId: client.userId ?? human.id,
      senderKind: "legacy",
      fallback: true,
      eventId: sent?.eventId ?? null,
      ...(taskId ? { taskId } : {}),
    });
    return {
      ...sent,
      senderId: client.userId ?? human.id,
      senderKind: "legacy",
      fallback: true,
      event,
    };
  }

  return {
    ensureSystemInRoom,
    sendControlMessage,
    systemJoinedRooms,
    systemJoinInflight,
  };
}
