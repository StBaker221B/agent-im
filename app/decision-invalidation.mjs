// Core logic for explicit decision invalidation (R-DECISION-INVALIDATE-01).
// Pure orchestration over the control-plane Store, ApprovalStore and an
// optional RuntimeSyncQueue; callers inject actors and audit writers so the
// same core is shared by the agent marker, admin HTTP routes and approve-tool.

import { classifyProseDecision, proseDecisionVerdict } from "./decision-rules.mjs";
import { cleanText } from "./agent-awareness.mjs";

export const DECISION_BASES = Object.freeze(["resolved", "premise_invalid", "superseded", "request_gone"]);
export const BASIS_LABELS = Object.freeze({
  resolved: "已解决",
  premise_invalid: "前提不成立",
  superseded: "被取代",
  request_gone: "请求已结束",
});
export const DECISION_MESSAGE_ID_MAX = 200;
export const DECISION_REASON_MAX = 200;

const MARKER_REASON_BY_CODE = {
  invalid_request: "bad_marker",
  message_not_found: "not_found",
  room_not_found: "not_found",
  not_owner: "not_owner",
  not_a_decision_card: "not_decision",
  decision_answered: "answered",
  approval_already_decided: "approval_already_decided",
  not_member: "not_member",
  admin_required: "admin_required",
};

function safeAudit(writeAudit, entry) {
  try {
    writeAudit?.(entry);
  } catch {
    // audit is best-effort; never interrupt the decision flow
  }
}

export function toolFromRequest(text) {
  const match = /申请工具[：:]\s*([^\s（(，,。]+)/.exec(String(text ?? ""));
  return match ? match[1].trim() : null;
}

export function decisionContext(store, room = null) {
  const agentOf = (id) => store?.agent?.(id) ?? null;
  const agentIds = new Set((store?.agents ?? []).map((agent) => agent.id));
  const humanIds = new Set();
  if (store?.human?.id) humanIds.add(store.human.id);
  if (store?.human?.matrixId) humanIds.add(store.human.matrixId);
  for (const id of room?.memberIds ?? []) {
    if (!agentOf(id)) humanIds.add(id);
  }
  return {
    agentOf,
    agentIds,
    humanIds: [...humanIds],
    humanId: humanIds.values().next().value ?? null,
  };
}

/**
 * Resolve the sender of the message an event replies to. Callers with async
 * event lookup (Matrix getEvent) pass the resolved value as `explicit`; the
 * core falls back to the visible `messages` page so prose reply-to-agent
 * filtering matches the UI rule everywhere.
 */
export function resolveReplyParentSender({ event = null, messages = [], explicit = null } = {}) {
  if (typeof explicit === "string" && explicit.trim()) return explicit.trim();
  const replyTo = event?.replyTo ?? null;
  if (!replyTo || !Array.isArray(messages)) return null;
  const parent = messages.find((message) => message?.id === replyTo);
  return parent?.sender ?? null;
}

export function decisionKindOf(event, ctx = {}) {
  if (!event) return null;
  if ((event.threadId ?? "main") !== "main") return null;
  const sender = event.sender;
  let isAgent = true;
  if (typeof ctx.agentOf === "function") {
    isAgent = Boolean(ctx.agentOf(sender));
  } else if (ctx.agentIds instanceof Set) {
    isAgent = ctx.agentIds.has(sender);
  } else if (Array.isArray(ctx.agentIds)) {
    isAgent = ctx.agentIds.includes(sender);
  }
  if (!isAgent) return null;
  const intent = event.intent ?? null;
  if (intent === "ask_human") return "ask_human";
  if (intent === "tool_request") return "tool";
  if (intent && intent !== "chat") return null;
  if (!event.text) return null;
  if (classifyProseDecision(event.text).kind !== "ask") return null;
  const verdict = proseDecisionVerdict(event, {
    humanId: ctx.humanId ?? (Array.isArray(ctx.humanIds) ? ctx.humanIds[0] : null),
    humanIds: ctx.humanIds ?? null,
    agentIds: ctx.agentIds ?? [],
    replyParentSender: ctx.replyParentSender ?? null,
  });
  return verdict.show ? "prose" : null;
}

export function decisionStateOf({ store, roomId, messageId } = {}) {
  if (!store || !roomId || !messageId) return null;
  if (typeof store.decisionStateOf === "function") return store.decisionStateOf(roomId, messageId);
  const state = store.state ?? store;
  const invalid = state.decisionInvalidations?.[roomId]?.[messageId];
  if (invalid) {
    return {
      state: "invalidated",
      basis: invalid.basis,
      reason: invalid.reason,
      by: invalid.by,
      byKind: invalid.byKind,
      at: invalid.at,
    };
  }
  const answer = state.decisionAnswers?.[roomId]?.[messageId];
  if (answer) {
    return {
      state: "answered",
      channel: answer.channel,
      by: answer.by,
      byKind: answer.byKind,
      at: answer.at,
    };
  }
  return null;
}

function invalidationsOf(store, roomId) {
  return store?.decisionInvalidations?.[roomId] ?? store?.state?.decisionInvalidations?.[roomId] ?? {};
}

export function decisionApprovalGuard({ store, approvals: _approvals = null, approval } = {}) {
  if (!approval) return { blocked: false, code: null };
  if (approval.status === "withdrawn") return { blocked: true, code: "approval_withdrawn" };
  const outbox = store?.decisionOutbox ??
    store?.state?.decisionOutbox ?? { approvalWithdraw: [], runtimeSync: [] };
  if ((outbox.approvalWithdraw ?? []).some((entry) => entry?.approvalId === approval.id)) {
    return { blocked: true, code: "approval_withdrawn" };
  }
  if (approval.roomId) {
    const invalidations = invalidationsOf(store, approval.roomId);
    if (approval.decisionMessageId && invalidations?.[approval.decisionMessageId]) {
      return { blocked: true, code: "decision_invalidated" };
    }
    for (const record of Object.values(invalidations ?? {})) {
      if (record?.approvalIds?.includes(approval.id)) {
        return { blocked: true, code: "decision_invalidated" };
      }
    }
  }
  return { blocked: false, code: null };
}

export function decisionBlockedForApproval(args = {}) {
  return decisionApprovalGuard(args).blocked;
}

export function findLinkedApprovals({ approvals, roomId, target, messageId } = {}) {
  const records = approvals?.records?.() ?? approvals?.data?.approvals ?? [];
  const explicit = records.filter(
    (approval) => approval?.decisionMessageId && approval.decisionMessageId === messageId,
  );
  const kind =
    target?.intent === "ask_human" ? "ask_human" : target?.intent === "tool_request" ? "tool" : null;
  const implicit = [];
  const implicitDecided = [];
  if (kind && target?.turnId) {
    const targetTool = kind === "tool" ? (target.tool ?? toolFromRequest(target.text)) : null;
    for (const approval of records) {
      if ((approval.roomId ?? null) !== roomId) continue;
      if (approval.agentId !== target.sender) continue;
      if ((approval.turnId ?? null) !== target.turnId) continue;
      if (kind === "tool" && (approval.tool ?? null) !== targetTool) continue;
      if (approval.status === "pending" || approval.status === "paused") implicit.push(approval);
      else if (approval.status === "approved" || approval.status === "denied") implicitDecided.push(approval);
    }
  }
  const linked = [...explicit];
  for (const approval of implicit) {
    if (!linked.some((item) => item.id === approval.id)) linked.push(approval);
  }
  const alreadyDecided = explicit.filter(
    (approval) => approval.status === "approved" || approval.status === "denied",
  );
  const withdrawable = linked.filter(
    (approval) => approval.status === "pending" || approval.status === "paused",
  );
  return { explicit, implicit, implicitDecided, linked, alreadyDecided, withdrawable };
}

export function findDecisionMessageForApproval({
  store: _store = null,
  approvals: _approvals = null,
  approval,
  roomId,
  messages,
} = {}) {
  if (!approval) return null;
  const resolvedRoomId = roomId ?? approval.roomId ?? null;
  if (approval.decisionMessageId) {
    const found = Array.isArray(messages)
      ? (messages.find((message) => message?.id === approval.decisionMessageId) ?? null)
      : null;
    return { roomId: resolvedRoomId, messageId: approval.decisionMessageId, message: found };
  }
  if (!approval.turnId || !Array.isArray(messages)) return null;
  const candidates = messages.filter((message) => {
    if (!message || message.sender !== approval.agentId || message.turnId !== approval.turnId) {
      return false;
    }
    if ((message.threadId ?? "main") !== "main") return false;
    if (message.intent === "tool_request") {
      return (message.tool ?? toolFromRequest(message.text)) === approval.tool;
    }
    return message.intent === "ask_human";
  });
  if (!candidates.length) return null;
  candidates.sort(
    (a, b) =>
      (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0) ||
      String(b.id ?? "").localeCompare(String(a.id ?? "")),
  );
  const chosen = candidates[0];
  return { roomId: resolvedRoomId, messageId: chosen.id, message: chosen };
}

function humanSenderSet(store, room) {
  const set = new Set();
  if (store?.human?.id) set.add(store.human.id);
  if (store?.human?.matrixId) set.add(store.human.matrixId);
  for (const id of room?.memberIds ?? []) {
    if (!store?.agent?.(id)) set.add(id);
  }
  return set;
}

function findLegacyHumanReply(target, recentMessages, store, room) {
  if (!Array.isArray(recentMessages)) return null;
  const humans = humanSenderSet(store, room);
  return (
    recentMessages.find(
      (message) =>
        message &&
        message.replyTo === target.id &&
        message.sender !== target.sender &&
        humans.has(message.sender),
    ) ?? null
  );
}

function validMessageId(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= DECISION_MESSAGE_ID_MAX &&
    !/\s/.test(value)
  );
}

function normalizeActor(actor = {}, source) {
  const id = actor?.id ?? actor?.by ?? null;
  const byKind = actor?.byKind ?? (source === "agent_marker" ? "agent" : "local");
  return { id, byKind };
}

function markerReason(code) {
  return MARKER_REASON_BY_CODE[code] ?? code;
}

export function hasPendingWithdrawOutbox(store, roomId, messageId) {
  const outbox = store?.decisionOutbox ?? store?.state?.decisionOutbox ?? {};
  return (outbox.approvalWithdraw ?? []).some(
    (entry) => entry?.roomId === roomId && entry?.messageId === messageId,
  );
}

export function invalidateDecision({
  store,
  approvals,
  roomId,
  messageId,
  target = null,
  actor = {},
  basis,
  reason,
  source = "agent_marker",
  recentMessages = [],
  now = Date.now(),
  ctx = null,
  writeAudit = null,
  runtimeSync = null,
  replyParentSender = null,
} = {}) {
  const { id: actorId, byKind } = normalizeActor(actor, source);
  const mid = typeof messageId === "string" ? messageId.trim() : "";
  const rawReason = typeof reason === "string" ? reason.trim() : "";
  const normalizedBasis = typeof basis === "string" ? basis.trim() : "";
  const room = roomId ? store?.room?.(roomId) : null;

  const reject = (code, status) => {
    if (writeAudit && room) {
      if (source === "agent_marker") {
        safeAudit(writeAudit, {
          kind: "decision_invalidate_rejected",
          roomId,
          messageId: mid || null,
          by: actorId,
          byKind: "agent",
          source,
          reason: markerReason(code),
          ...(normalizedBasis ? { basis: normalizedBasis } : {}),
        });
      } else {
        safeAudit(writeAudit, {
          kind: "decision_invalidate_rejected",
          roomId,
          messageId: mid || null,
          by: actorId,
          byKind,
          source,
          code,
          ...(normalizedBasis ? { basis: normalizedBasis } : {}),
        });
      }
    }
    return { ok: false, status, code, messageId: mid || messageId || null };
  };

  if (!validMessageId(mid) || !DECISION_BASES.includes(normalizedBasis)) {
    return reject("invalid_request", 400);
  }
  if (!rawReason || rawReason.length > DECISION_REASON_MAX) {
    return reject("invalid_request", 400);
  }
  if (!room) return reject("room_not_found", 404);
  if (!actorId) return reject("invalid_request", 400);

  if (source === "agent_marker") {
    if (Array.isArray(room.memberIds) && !room.memberIds.includes(actorId)) {
      return reject("not_member", 403);
    }
  } else if (byKind !== "admin" && byKind !== "local") {
    return reject("admin_required", 403);
  }

  const context = ctx ?? decisionContext(store, room);
  if (!target) {
    if (source === "agent_marker") {
      // Ownership cannot be verified for a missing target; marker reason is not_found.
      return reject("message_not_found", 404);
    }
    return reject("message_not_found", 404);
  }
  const targetEvent = target.id ? target : { ...target, id: mid };
  if (source === "agent_marker") {
    if (targetEvent.sender !== actorId) return reject("not_owner", 403);
  }
  const parentSender = resolveReplyParentSender({
    event: targetEvent,
    messages: recentMessages,
    explicit: replyParentSender,
  });
  const kind = decisionKindOf(targetEvent, { ...context, replyParentSender: parentSender });
  if (!kind) return reject("not_a_decision_card", 409);

  const existingInvalidation =
    store.decisionInvalidation?.(roomId, mid) ?? store.state?.decisionInvalidations?.[roomId]?.[mid] ?? null;
  if (existingInvalidation) {
    const sync = applyDecisionEffectsSync({ store, approvals, writeAudit, now });
    const approvalWithdrawPending = hasPendingWithdrawOutbox(store, roomId, mid);
    return {
      ok: true,
      status: 200,
      idempotent: true,
      invalidation: existingInvalidation,
      decision: decisionStateOf({ store, roomId, messageId: mid }),
      withdrawnApprovalIds: existingInvalidation.approvalIds ?? [],
      approvalWithdrawPending,
      applied: sync,
    };
  }

  const existingAnswer =
    store.decisionAnswer?.(roomId, mid) ?? store.state?.decisionAnswers?.[roomId]?.[mid] ?? null;
  if (existingAnswer) return reject("decision_answered", 409);

  const linked = findLinkedApprovals({ approvals, roomId, target: targetEvent, messageId: mid });
  if (linked.alreadyDecided.length) return reject("approval_already_decided", 409);

  if (linked.implicitDecided.length) {
    const decided = linked.implicitDecided[0];
    try {
      store.recordDecisionAnswer(roomId, mid, {
        by: decided.decidedBy ?? "timeout",
        byKind: decided.decidedBy === "timeout" || !decided.decidedBy ? "system" : "admin",
        at: Number(decided.decidedAt ? Date.parse(decided.decidedAt) : now) || now,
        channel: "approval_decide",
        replyMessageId: null,
      });
    } catch {
      // best-effort backfill; the 409 still protects first-wins
    }
    return reject("decision_answered", 409);
  }

  const legacyReply = findLegacyHumanReply(targetEvent, recentMessages, store, room);
  if (legacyReply) {
    try {
      store.recordDecisionAnswer(roomId, mid, {
        by: legacyReply.sender,
        byKind:
          legacyReply.sender === store.human?.id || legacyReply.sender === store.human?.matrixId
            ? "admin"
            : "human",
        at: Number(legacyReply.createdAt) || now,
        channel: "reply",
        replyMessageId: legacyReply.id,
      });
    } catch {
      // best-effort backfill
    }
    return reject("decision_answered", 409);
  }

  if (kind === "tool") {
    const tool = targetEvent.tool ?? toolFromRequest(targetEvent.text);
    const agent = store.agent(targetEvent.sender);
    if (tool && (agent?.approvedTools ?? []).includes(tool)) {
      try {
        store.recordDecisionAnswer(roomId, mid, {
          by: "system",
          byKind: "local",
          at: now,
          channel: "approve_tool",
          replyMessageId: null,
        });
      } catch {
        // best-effort backfill
      }
      return reject("decision_answered", 409);
    }
  }

  const withdrawApprovalIds = linked.withdrawable.map((approval) => approval.id);
  const record = {
    messageId: mid,
    kind,
    basis: normalizedBasis,
    reason: rawReason,
    by: actorId,
    byKind,
    at: now,
    approvalIds: withdrawApprovalIds,
  };
  const committed = store.invalidateDecision(roomId, mid, record, { withdrawApprovalIds });
  if (!committed?.ok) {
    if (committed?.answered) return reject("decision_answered", 409);
    if (committed?.existing) {
      return {
        ok: true,
        status: 200,
        idempotent: true,
        invalidation: committed.existing,
        decision: decisionStateOf({ store, roomId, messageId: mid }),
        withdrawnApprovalIds: committed.existing.approvalIds ?? [],
        approvalWithdrawPending: hasPendingWithdrawOutbox(store, roomId, mid),
      };
    }
    return reject("room_not_found", 404);
  }

  // Solidify implicit links so future guards/mirrors can resolve them explicitly.
  for (const approval of linked.implicit) {
    try {
      approvals?.linkDecisionMessage?.(approval.id, mid);
    } catch {
      // non-fatal: outbox withdraw + invalidation record still guard the approval
    }
  }

  const applied = applyDecisionEffectsSync({ store, approvals, writeAudit, now });
  const approvalWithdrawPending = hasPendingWithdrawOutbox(store, roomId, mid);
  safeAudit(writeAudit, {
    kind: "decision_invalidated",
    roomId,
    messageId: mid,
    decisionKind: kind,
    basis: normalizedBasis,
    by: actorId,
    byKind,
    source,
    withdrawnApprovalIds: withdrawApprovalIds,
    approvalWithdrawPending,
    idempotent: false,
  });
  if (runtimeSync && (store.decisionOutbox?.runtimeSync ?? []).length) {
    runtimeSync.drainPending?.().catch?.(() => {});
  }
  return {
    ok: true,
    status: 200,
    idempotent: false,
    invalidation: committed.invalidation ?? record,
    decision: decisionStateOf({ store, roomId, messageId: mid }),
    withdrawnApprovalIds: withdrawApprovalIds,
    approvalWithdrawPending,
    applied,
  };
}

export function applyDecisionEffectsSync({
  store,
  approvals = null,
  writeAudit = null,
  now = Date.now(),
  messagesByRoom = null,
} = {}) {
  const result = { approvalWithdraw: 0, decisionAnswer: 0, conflicts: 0, runtimeAgents: [] };
  if (!store) return result;
  const outbox = store.decisionOutbox ?? store.state?.decisionOutbox ?? {};
  const audit = (entry) => safeAudit(writeAudit, entry);

  // 1) approvals.outbox -> decisionAnswers mirror
  if (approvals) {
    const entries = [...(approvals.outboxEntries?.() ?? approvals.data?.outbox ?? [])];
    if (entries.length) {
      const applied = [];
      const records = approvals.records?.() ?? approvals.data?.approvals ?? [];
      for (const entry of entries) {
        let keep = false;
        try {
          const approval = records.find((item) => item?.id === entry?.approvalId) ?? null;
          if (!approval) {
            applied.push(entry);
            continue;
          }
          const roomId = approval.roomId ?? null;
          const messages = roomId && messagesByRoom ? (messagesByRoom[roomId] ?? null) : null;
          const resolved = findDecisionMessageForApproval({
            store,
            approvals,
            approval,
            roomId,
            messages: Array.isArray(messages) ? messages : null,
          });
          if (!resolved?.messageId || !resolved.roomId) {
            applied.push(entry);
            continue;
          }
          const state = decisionStateOf({
            store,
            roomId: resolved.roomId,
            messageId: resolved.messageId,
          });
          if (state?.state === "invalidated") {
            audit({
              kind: "decision_invalidation_reconcile_conflict",
              approvalId: approval.id,
              messageId: resolved.messageId,
              status: approval.status,
              source: "approval_decide",
            });
            result.conflicts += 1;
            applied.push(entry);
            continue;
          }
          const existingAnswer = store.decisionAnswer?.(resolved.roomId, resolved.messageId) ?? null;
          if (state?.state === "answered" || existingAnswer) {
            if (existingAnswer?.channel === "approval_decide") {
              applied.push(entry);
            } else {
              audit({
                kind: "decision_answer_exists",
                roomId: resolved.roomId,
                messageId: resolved.messageId,
                approvalId: approval.id,
                by: existingAnswer?.by ?? null,
              });
              applied.push(entry);
            }
            continue;
          }
          const by = approval.decidedBy ?? entry.by ?? "timeout";
          const recorded = store.recordDecisionAnswer(resolved.roomId, resolved.messageId, {
            by,
            byKind: by === "timeout" ? "system" : "admin",
            at: Number(entry.at) || now,
            channel: "approval_decide",
            replyMessageId: null,
          });
          if (recorded?.ok) {
            result.decisionAnswer += 1;
            audit({
              kind: "decision_answer_recorded",
              roomId: resolved.roomId,
              messageId: resolved.messageId,
              by,
              channel: "approval_decide",
              replyMessageId: null,
            });
            applied.push(entry);
          } else if (recorded?.invalidated) {
            audit({
              kind: "decision_invalidation_reconcile_conflict",
              approvalId: approval.id,
              messageId: resolved.messageId,
              status: approval.status,
              source: "approval_decide",
            });
            result.conflicts += 1;
            applied.push(entry);
          } else if (recorded?.existing || recorded?.room_missing) {
            applied.push(entry);
          }
        } catch (err) {
          keep = true;
          audit({
            kind: "decision_outbox_apply_failed",
            op: "decision_answer",
            approvalId: entry?.approvalId ?? null,
            roomId: null,
            messageId: null,
            error: String(err?.message ?? err),
          });
        }
        if (keep) continue;
      }
      if (applied.length) {
        try {
          approvals.clearOutbox?.(applied);
        } catch (err) {
          audit({
            kind: "decision_outbox_apply_failed",
            op: "decision_answer",
            approvalId: applied[0]?.approvalId ?? null,
            roomId: null,
            messageId: null,
            error: String(err?.message ?? err),
          });
        }
      }
    }
  }

  // 2) state.decisionOutbox.approvalWithdraw -> approvals.withdraw
  const withdrawEntries = [...(outbox.approvalWithdraw ?? [])];
  if (withdrawEntries.length && approvals) {
    const byApproval = new Map();
    for (const entry of withdrawEntries) {
      const id = entry?.approvalId;
      if (!id) continue;
      if (!byApproval.has(id)) byApproval.set(id, []);
      byApproval.get(id).push(entry);
    }
    // Group by invalidation actor/reason/time so each approval keeps the
    // metadata of the invalidation that produced its outbox entry.
    const groups = new Map();
    for (const [id, entries] of byApproval) {
      const first = entries[0] ?? {};
      const key = `${first.by ?? ""}\u0000${first.reason ?? ""}\u0000${first.at ?? ""}`;
      if (!groups.has(key)) groups.set(key, { first, ids: [], entriesById: new Map() });
      const group = groups.get(key);
      group.ids.push(id);
      group.entriesById.set(id, entries);
    }
    const records = approvals.records?.() ?? approvals.data?.approvals ?? [];
    for (const group of groups.values()) {
      let withdrawResult = null;
      try {
        withdrawResult = approvals.withdraw({
          ids: group.ids,
          by: group.first.by ?? null,
          reason: group.first.reason ?? "",
          at: group.first.at ?? now,
        });
      } catch (err) {
        audit({
          kind: "decision_outbox_apply_failed",
          op: "approval_withdraw",
          approvalId: group.ids[0] ?? null,
          roomId: group.first.roomId ?? null,
          messageId: group.first.messageId ?? null,
          error: String(err?.message ?? err),
        });
      }
      if (!withdrawResult) continue;
      const appliedIds = [];
      const withdrawnSet = new Set(withdrawResult.withdrawn ?? []);
      const decidedSet = new Set(withdrawResult.alreadyDecided ?? []);
      for (const id of group.ids) {
        const entries = group.entriesById.get(id) ?? [];
        const entry = entries[0] ?? {};
        const approval = records.find((item) => item?.id === id) ?? null;
        if (withdrawnSet.has(id)) {
          result.approvalWithdraw += 1;
          audit({
            kind: "approval_withdrawn",
            approvalId: id,
            messageId: entry.messageId ?? null,
            roomId: entry.roomId ?? null,
            agentId: approval?.agentId ?? null,
            tool: approval?.tool ?? null,
            by: entry.by ?? null,
            reason: entry.reason ?? null,
            source: "outbox",
          });
          appliedIds.push(...entries.map((item) => item.id).filter(Boolean));
        } else if (decidedSet.has(id)) {
          result.conflicts += 1;
          audit({
            kind: "decision_invalidation_reconcile_conflict",
            approvalId: id,
            messageId: entry.messageId ?? null,
            status: approval?.status ?? null,
            source: "approval_withdraw",
          });
          appliedIds.push(...entries.map((item) => item.id).filter(Boolean));
        } else {
          // already withdrawn / stale / missing: terminal or gone, clear outbox
          appliedIds.push(...entries.map((item) => item.id).filter(Boolean));
        }
      }
      if (appliedIds.length) {
        try {
          store.clearDecisionOutbox(appliedIds);
        } catch (err) {
          audit({
            kind: "decision_outbox_apply_failed",
            op: "approval_withdraw",
            approvalId: group.ids[0] ?? null,
            roomId: group.first.roomId ?? null,
            messageId: group.first.messageId ?? null,
            error: String(err?.message ?? err),
          });
        }
      }
    }
  }

  // 3) runtimeSync agent ids (actual sync is async, driven by RuntimeSyncQueue)
  result.runtimeAgents = [
    ...new Set((store.decisionOutbox?.runtimeSync ?? []).map((entry) => entry?.agentId).filter(Boolean)),
  ];
  return result;
}

export async function applyDecisionEffects({
  store,
  approvals = null,
  runtimeSync = null,
  writeAudit = null,
  now = Date.now(),
  messagesFor = null,
} = {}) {
  let messagesByRoom = null;
  if (typeof messagesFor === "function" && approvals) {
    const entries = approvals.outboxEntries?.() ?? approvals.data?.outbox ?? [];
    if (entries.length) {
      messagesByRoom = {};
      const records = approvals.records?.() ?? approvals.data?.approvals ?? [];
      const roomIds = new Set();
      for (const entry of entries) {
        const approval = records.find((item) => item?.id === entry?.approvalId);
        if (approval?.roomId && !approval.decisionMessageId) roomIds.add(approval.roomId);
      }
      for (const roomId of roomIds) {
        try {
          const messages = await messagesFor(roomId);
          messagesByRoom[roomId] = Array.isArray(messages) ? messages : [];
        } catch {
          messagesByRoom[roomId] = [];
        }
      }
    }
  }
  const sync = applyDecisionEffectsSync({ store, approvals, writeAudit, now, messagesByRoom });
  let runtime = null;
  if (runtimeSync && (store.decisionOutbox?.runtimeSync ?? []).length) {
    try {
      runtime = await runtimeSync.drainPending();
    } catch (err) {
      safeAudit(writeAudit, {
        kind: "decision_outbox_apply_failed",
        op: "runtime_sync",
        agentId: null,
        error: String(err?.message ?? err),
      });
    }
  }
  return {
    approvalWithdraw: sync.approvalWithdraw,
    decisionAnswer: sync.decisionAnswer,
    runtimeSync: runtime,
    conflicts: sync.conflicts,
  };
}

function rejectApproveTool(writeAudit, payload, code, status) {
  safeAudit(writeAudit, {
    kind: "decision_answer_rejected",
    source: "approve_tool",
    roomId: payload.roomId ?? null,
    messageId: payload.messageId ?? null,
    agentId: payload.agentId ?? null,
    tool: payload.tool ?? null,
    code,
    by: payload.by ?? null,
  });
  return { ok: false, status, code, messageId: payload.messageId ?? null };
}

export function resolveApproveToolTarget({ room, agentId, tool, messageId, target = null } = {}) {
  const raw = typeof messageId === "string" ? messageId.trim() : "";
  if (!raw) return { ok: false, status: 400, code: "message_id_required" };
  if (raw.length > DECISION_MESSAGE_ID_MAX || /\s/.test(raw)) {
    return { ok: false, status: 400, code: "invalid_request" };
  }
  const requestedTool = String(tool ?? "").trim();
  if (!requestedTool) return { ok: false, status: 400, code: "invalid_request" };
  if (!room) return { ok: false, status: 404, code: "room_not_found" };
  if (!target) return { ok: false, status: 404, code: "message_not_found", messageId: raw };
  if (
    (target.threadId ?? "main") !== "main" ||
    target.intent !== "tool_request" ||
    target.sender !== agentId
  ) {
    return { ok: false, status: 409, code: "not_a_decision_card", messageId: raw };
  }
  const targetTool = target.tool ?? toolFromRequest(target.text);
  if (!targetTool || targetTool !== requestedTool) {
    return { ok: false, status: 409, code: "decision_target_mismatch", messageId: raw };
  }
  return { ok: true, status: 200, messageId: raw, tool: targetTool, target };
}

export function approveToolDecision({
  store,
  approvals,
  room,
  agent,
  tool,
  target,
  by = null,
  byKind = "local",
  now = Date.now(),
  extraArgs,
  outboxId = null,
  writeAudit = null,
} = {}) {
  const effectiveTool = tool ?? target?.tool ?? toolFromRequest(target?.text);
  const payload = {
    roomId: room?.id ?? null,
    messageId: target?.id ?? null,
    agentId: agent?.id ?? null,
    tool: effectiveTool ?? null,
    by,
  };
  if (!room || !agent || !target?.id || !effectiveTool) {
    return rejectApproveTool(writeAudit, payload, "invalid_request", 400);
  }
  const state = decisionStateOf({ store, roomId: room.id, messageId: target.id });
  if (state?.state === "invalidated") {
    return rejectApproveTool(writeAudit, payload, "decision_invalidated", 409);
  }
  if (state?.state === "answered") {
    if (state.channel === "approve_tool") {
      const answer = store.decisionAnswer?.(room.id, target.id) ?? null;
      return {
        ok: true,
        status: 200,
        idempotent: true,
        messageId: target.id,
        decision: state,
        approvedTools: agent.approvedTools ?? [],
        eventId: answer?.replyMessageId ?? null,
      };
    }
    return rejectApproveTool(writeAudit, payload, "decision_answered", 409);
  }
  const linked = findLinkedApprovals({ approvals, roomId: room.id, target, messageId: target.id });
  if (linked.alreadyDecided.length || linked.implicitDecided.length) {
    return rejectApproveTool(writeAudit, payload, "decision_answered", 409);
  }
  if ((agent.approvedTools ?? []).includes(effectiveTool)) {
    return rejectApproveTool(writeAudit, payload, "decision_answered", 409);
  }

  const record = { by, byKind, at: now, channel: "approve_tool", replyMessageId: null };
  const committed = store.recordDecisionAnswerAndApproveTool(room.id, target.id, record, {
    agentId: agent.id,
    tool: effectiveTool,
    extraArgs,
    outboxId,
    now,
  });
  if (!committed?.ok) {
    if (committed?.invalidated) {
      return rejectApproveTool(writeAudit, payload, "decision_invalidated", 409);
    }
    if (committed?.existing) {
      if (committed.existing.channel === "approve_tool") {
        return {
          ok: true,
          status: 200,
          idempotent: true,
          messageId: target.id,
          decision: decisionStateOf({ store, roomId: room.id, messageId: target.id }),
          approvedTools: agent.approvedTools ?? [],
          eventId: committed.existing.replyMessageId ?? null,
        };
      }
      return rejectApproveTool(writeAudit, payload, "decision_answered", 409);
    }
    return rejectApproveTool(writeAudit, payload, "agent_missing", 404);
  }
  const decision = decisionStateOf({ store, roomId: room.id, messageId: target.id });
  safeAudit(writeAudit, {
    kind: "decision_answer_recorded",
    roomId: room.id,
    messageId: target.id,
    by,
    channel: "approve_tool",
    replyMessageId: null,
  });
  return {
    ok: true,
    status: 200,
    idempotent: false,
    messageId: target.id,
    decision,
    approvedTools: store.agent?.(agent.id)?.approvedTools ?? agent.approvedTools ?? [],
    runtimeRevision: committed.runtimeRevision,
    outboxId: committed.outboxId ?? outboxId,
    added: Boolean(committed.added),
  };
}

export function restoreDecisionInvalidation({
  store,
  room,
  messageId,
  actor = {},
  now: _now = Date.now(),
  writeAudit = null,
} = {}) {
  const { id: actorId, byKind } = normalizeActor(actor, "admin_api");
  const mid = typeof messageId === "string" ? messageId.trim() : "";
  if (!validMessageId(mid)) {
    return { ok: false, status: 400, code: "invalid_request" };
  }
  if (!room) return { ok: false, status: 404, code: "room_not_found" };
  if (byKind !== "admin" && byKind !== "local") {
    return { ok: false, status: 403, code: "admin_required" };
  }
  const previous =
    store.decisionInvalidation?.(room.id, mid) ??
    store.state?.decisionInvalidations?.[room.id]?.[mid] ??
    null;
  if (!previous) {
    return {
      ok: true,
      status: 200,
      restored: false,
      decision: decisionStateOf({ store, roomId: room.id, messageId: mid }),
    };
  }
  const restored = store.restoreDecisionInvalidation(room.id, mid);
  safeAudit(writeAudit, {
    kind: "decision_invalidation_restored",
    roomId: room.id,
    messageId: mid,
    by: actorId,
    previousBasis: previous.basis ?? null,
    previousBy: previous.by ?? null,
  });
  return {
    ok: true,
    status: 200,
    restored: Boolean(restored?.removed),
    decision: decisionStateOf({ store, roomId: room.id, messageId: mid }),
  };
}

export function reserveDecisionAnswer({
  store,
  roomId,
  messageId,
  actor = {},
  channel = "reply",
  at = Date.now(),
} = {}) {
  const result = store.recordDecisionAnswer(roomId, messageId, {
    by: actor.id ?? actor.by ?? null,
    byKind: actor.byKind ?? "human",
    at,
    channel,
    replyMessageId: null,
  });
  return {
    ok: Boolean(result?.ok),
    created: Boolean(result?.ok),
    existing: result?.existing ?? null,
    invalidated: result?.invalidated ?? null,
  };
}

export const recordDecisionAnswer = reserveDecisionAnswer;

export function finalizeDecisionAnswer({ store, roomId, messageId, replyMessageId } = {}) {
  return store.finalizeDecisionAnswer(roomId, messageId, replyMessageId);
}

export function rollbackDecisionAnswer({ store, roomId, messageId } = {}) {
  return store.clearDecisionAnswerReservation(roomId, messageId);
}

export function isAnsweredByApproval({ approvals = null, roomId, target = null, messageId = null } = {}) {
  if (!approvals) return false;
  const linked = findLinkedApprovals({ approvals, roomId, target, messageId });
  return linked.alreadyDecided.length > 0 || linked.implicitDecided.length > 0;
}

export function pendingDecisionsForAgent({
  store,
  approvals = null,
  room,
  agent,
  messages = [],
  now: _now = Date.now(),
  limit = 5,
  ctx = null,
  threadId = "main",
} = {}) {
  if (!store || !room || !agent) return { items: [], total: 0, truncated: false };
  const context = ctx ?? decisionContext(store, room);
  const list = Array.isArray(messages) ? messages : [];
  const messageById = new Map(list.filter((m) => m?.id).map((m) => [m.id, m]));
  const humanReplied = new Set(
    list.filter((m) => m?.replyTo && m.sender !== agent.id && !store.agent(m.sender)).map((m) => m.replyTo),
  );
  const approved = new Set(agent.approvedTools ?? []);
  const items = [];
  for (const message of list) {
    if (!message?.id) continue;
    if ((message.threadId ?? "main") !== threadId) continue;
    if (message.sender !== agent.id) continue;
    if (decisionStateOf({ store, roomId: room.id, messageId: message.id })) continue;
    if (
      approvals &&
      isAnsweredByApproval({ approvals, roomId: room.id, target: message, messageId: message.id })
    ) {
      continue;
    }
    if (humanReplied.has(message.id)) continue;
    const kind = decisionKindOf(message, {
      ...context,
      replyParentSender: message.replyTo ? (messageById.get(message.replyTo)?.sender ?? null) : null,
    });
    if (!kind) continue;
    if (kind === "tool") {
      const tool = message.tool ?? toolFromRequest(message.text);
      if (agent.toolsMode === "full") continue;
      if (tool && approved.has(tool)) continue;
    }
    items.push({
      id: message.id,
      kind,
      summary: cleanText(message.question || message.text || "", 120) ?? "",
      createdAt: Number(message.createdAt) || 0,
    });
  }
  items.sort((a, b) => a.createdAt - b.createdAt || String(a.id).localeCompare(String(b.id)));
  const effectiveLimit = Math.max(0, Number(limit) || 0);
  const sliced = effectiveLimit ? items.slice(0, effectiveLimit) : [];
  return { items: sliced, total: items.length, truncated: items.length > sliced.length };
}
