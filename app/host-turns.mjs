// Outbound runtime-host turn broker (HTTP polling proof of docs/33 Phase B2).
//
// The control plane offers a turn; the host polls for it and posts events back.
// The host never talks to Matrix. In-flight turns are still in-memory: a
// control-plane restart makes those turn handles unknown, matching turn
// receipts. Host approval bindings and the control-event outbox are the
// exception: they are persisted by HostApprovalStore so a decision is never
// silently lost and can be replayed after a host/control-plane restart.

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";

const APPROVAL_ACTIONS = new Set(["allow", "deny", "pause"]);
const APPROVAL_RISKS = new Set(["low", "medium", "high"]);
const APPROVAL_TEXT_LIMIT = 200;
const DEFAULT_RECONNECT_MS = 30_000;
const DEFAULT_EVENT_RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_ACKED_EVENTS = 1_000;
const CONTROL_REPLAY_LIMIT = 100;

// Persistent host approval bindings plus the per-host control-event outbox.
//
// The broker itself stays in-memory, but a human decision must not disappear
// when the broker (or the whole control plane) restarts. Bindings map a
// control-plane approval id to the host turn/approval ids, and events hold
// approval_response payloads with an id + monotonically increasing seq.
//
// Polling contract (GET /api/hosts/:hostId/control-events):
//   - no params: legacy at-most-once delivery. The oldest undelivered event is
//     returned and marked delivered; it stays in the store for replay.
//   - ?ack=<eventId>: acknowledge that event (idempotent) and return the next
//     undelivered event, so a client can ack-and-fetch in one poll.
//   - ?since=<seq>: replay all events for the host with seq > since (up to a
//     cap). This is the reconnect path for clients that persist lastSeq.
// Delivered-but-unacked events are requeued when the host poll gap exceeds
// reconnectAfterMs (or on the first poll after a broker restart), so a
// reconnect cannot lose a decision.
export class HostApprovalStore {
  constructor({
    path = null,
    now = Date.now,
    reconnectAfterMs = DEFAULT_RECONNECT_MS,
    eventRetentionMs = DEFAULT_EVENT_RETENTION_MS,
    maxAckedEvents = MAX_ACKED_EVENTS,
  } = {}) {
    this.path = path;
    this.now = now;
    this.reconnectAfterMs = Math.max(0, Number(reconnectAfterMs) || 0);
    this.eventRetentionMs = Math.max(0, Number(eventRetentionMs) || 0);
    this.maxAckedEvents = Math.max(0, Number(maxAckedEvents) || 0);
    this.data = this.#read();
    this.lastPoll = new Map();
  }

  #read() {
    const empty = { version: 1, lastSeq: 0, bindings: [], events: [] };
    if (!this.path || !existsSync(this.path)) return empty;
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8"));
      if (!raw || !Array.isArray(raw.bindings) || !Array.isArray(raw.events)) return empty;
      return {
        version: 1,
        lastSeq: Number(raw.lastSeq) || 0,
        bindings: raw.bindings,
        events: raw.events,
      };
    } catch {
      // A corrupt file fails closed: no bindings, so delivery returns an
      // explicit unknown_binding result instead of pretending it succeeded.
      return empty;
    }
  }

  #save() {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileAtomic(this.path, JSON.stringify(this.data, null, 2) + "\n");
  }

  #findBinding(hostId, turnId, hostApprovalId) {
    return (
      this.data.bindings.find(
        (binding) =>
          binding.hostId === hostId &&
          binding.turnId === String(turnId ?? "") &&
          binding.hostApprovalId === hostApprovalId,
      ) ?? null
    );
  }

  addBinding({
    approvalId = null,
    hostId,
    turnId,
    hostApprovalId,
    agentId = null,
    roomId = null,
    threadId = "main",
    options = [],
  } = {}) {
    if (!hostId) throw new Error("binding hostId required");
    const turn = String(turnId ?? "");
    const hostApproval = approvalText(hostApprovalId, "approvalId", { required: true });
    const existing = this.#findBinding(hostId, turn, hostApproval);
    if (existing) {
      if (approvalId != null && existing.approvalId != null && existing.approvalId !== approvalId) {
        throw new Error(`host approval binding conflict: ${hostApproval}`);
      }
      // Upgrade a binding backfilled by respondApproval() before the
      // control-plane sink registered the real approval id.
      if (approvalId != null && existing.approvalId == null) {
        existing.approvalId = approvalId;
        this.#save();
      }
      return { binding: existing, duplicate: true };
    }
    if (approvalId != null && this.data.bindings.some((binding) => binding.approvalId === approvalId)) {
      throw new Error(`host approval binding conflict: approval ${approvalId}`);
    }
    const binding = {
      approvalId: approvalId ?? null,
      hostId,
      turnId: turn,
      hostApprovalId: hostApproval,
      agentId,
      roomId,
      threadId,
      options: Array.isArray(options) ? options.map((item) => String(item)) : [],
      createdAt: new Date(this.now()).toISOString(),
      decision: null,
    };
    this.data.bindings.push(binding);
    this.#save();
    return { binding, duplicate: false };
  }

  bindingFor({ hostId, turnId, hostApprovalId } = {}) {
    return this.#findBinding(hostId, String(turnId ?? ""), String(hostApprovalId ?? ""));
  }

  bindingForApproval(approvalId) {
    if (approvalId == null) return null;
    return this.data.bindings.find((binding) => binding.approvalId === approvalId) ?? null;
  }

  bindings({ hostId = null } = {}) {
    return this.data.bindings
      .filter((binding) => !hostId || binding.hostId === hostId)
      .map((binding) => ({ ...binding }));
  }

  // Queue an approval_response exactly once for a (host, turn, hostApprovalId).
  // Identical retries return duplicate: true; a different decision is rejected.
  // The binding is the durable idempotency anchor, so this also works when the
  // live turn record is gone.
  queueResponse({ hostId, turnId, approvalId, action, choice = null, reason = null, stale = false } = {}) {
    const binding = this.#findBinding(hostId, String(turnId ?? ""), String(approvalId ?? ""));
    if (!binding) throw new Error(`unknown host approval binding: ${approvalId}`);
    const decision = { action, choice: choice ?? null, reason: reason ?? null };
    if (binding.decision) {
      const same =
        binding.decision.action === decision.action &&
        binding.decision.choice === decision.choice &&
        binding.decision.reason === decision.reason;
      if (!same) throw new Error(`approval already answered: ${approvalId}`);
      const existing = this.data.events.find((event) => event.eventId === binding.decision.eventId);
      return {
        event: existing ?? this.#eventFromDecision(binding),
        duplicate: true,
      };
    }
    const seq = ++this.data.lastSeq;
    const event = {
      eventId: `ce_${seq}`,
      seq,
      type: "approval_response",
      hostId,
      turnId: binding.turnId,
      approvalId: binding.hostApprovalId,
      action: decision.action,
      choice: decision.choice,
      reason: decision.reason,
      stale: Boolean(stale),
      createdAt: new Date(this.now()).toISOString(),
      deliveredAt: null,
      ackedAt: null,
    };
    binding.decision = {
      action: decision.action,
      choice: decision.choice,
      reason: decision.reason,
      eventId: event.eventId,
      seq,
      stale: Boolean(stale),
      at: event.createdAt,
      ackedAt: null,
    };
    this.data.events.push(event);
    this.#prune();
    this.#save();
    return { event, duplicate: false };
  }

  #eventFromDecision(binding) {
    return {
      eventId: binding.decision.eventId,
      seq: binding.decision.seq,
      type: "approval_response",
      hostId: binding.hostId,
      turnId: binding.turnId,
      approvalId: binding.hostApprovalId,
      action: binding.decision.action,
      choice: binding.decision.choice,
      reason: binding.decision.reason,
      stale: Boolean(binding.decision.stale),
      createdAt: binding.decision.at,
      deliveredAt: null,
      ackedAt: binding.decision.ackedAt ?? null,
    };
  }

  #updatesAck(event) {
    const binding = this.#findBinding(event.hostId, event.turnId, event.approvalId);
    if (binding?.decision?.eventId === event.eventId) {
      binding.decision.ackedAt = event.ackedAt;
      return true;
    }
    return false;
  }

  #ack(hostId, eventId) {
    const event = this.data.events.find((item) => item.hostId === hostId && item.eventId === eventId);
    if (!event) return { acked: false, changed: false };
    if (event.ackedAt) return { acked: true, changed: false };
    event.ackedAt = new Date(this.now()).toISOString();
    this.#updatesAck(event);
    return { acked: true, changed: true };
  }

  #requeueDelivered(hostId) {
    let requeued = 0;
    for (const event of this.data.events) {
      if (event.hostId !== hostId || event.ackedAt || event.deliveredAt == null) continue;
      event.deliveredAt = null;
      requeued += 1;
    }
    return requeued;
  }

  // Ack (optional) + fetch. See the polling contract above.
  poll(hostId, { ack = null, since = null } = {}) {
    const now = this.now();
    let changed = false;
    let acked = null;
    if (ack) {
      const result = this.#ack(hostId, String(ack));
      acked = result.acked;
      changed = result.changed;
    }
    const previous = this.lastPoll.get(hostId);
    let requeued = 0;
    if (previous == null || now - previous > this.reconnectAfterMs) {
      requeued = this.#requeueDelivered(hostId);
      if (requeued) changed = true;
    }
    this.lastPoll.set(hostId, now);

    const hostEvents = this.data.events
      .filter((event) => event.hostId === hostId)
      .sort((a, b) => a.seq - b.seq);

    if (since != null) {
      const replayed = [];
      for (const event of hostEvents) {
        if (event.seq <= since || replayed.length >= CONTROL_REPLAY_LIMIT) continue;
        if (!event.ackedAt && !event.deliveredAt) {
          event.deliveredAt = new Date(now).toISOString();
          changed = true;
        }
        replayed.push({ ...event });
      }
      if (changed) this.#save();
      return {
        event: null,
        events: replayed,
        acked,
        requeued,
        pending: this.pending(hostId),
        latestSeq: hostEvents.at(-1)?.seq ?? 0,
      };
    }

    const event = hostEvents.find((item) => !item.ackedAt && !item.deliveredAt) ?? null;
    if (event) {
      event.deliveredAt = new Date(now).toISOString();
      changed = true;
    }
    if (changed) this.#save();
    return {
      event: event ? { ...event } : null,
      events: null,
      acked,
      requeued,
      pending: this.pending(hostId),
      latestSeq: hostEvents.at(-1)?.seq ?? 0,
    };
  }

  pending(hostId) {
    return this.data.events.filter((event) => event.hostId === hostId && !event.ackedAt).length;
  }

  #prune() {
    const now = this.now();
    this.data.events = this.data.events.filter((event) => {
      if (!event.ackedAt) return true;
      const ackedAt = Date.parse(event.ackedAt);
      return !Number.isFinite(ackedAt) || now - ackedAt < this.eventRetentionMs;
    });
    const acked = this.data.events.filter((event) => event.ackedAt);
    if (acked.length > this.maxAckedEvents) {
      const drop = new Set(acked.slice(0, acked.length - this.maxAckedEvents).map((event) => event.eventId));
      this.data.events = this.data.events.filter((event) => !drop.has(event.eventId));
    }
  }
}

function turnIdFor() {
  return `ht_${randomBytes(8).toString("hex")}`;
}

function approvalText(value, field, { required = false } = {}) {
  const text = value == null ? "" : String(value).trim();
  if (!text) {
    if (required) throw new Error(`${field} required`);
    return null;
  }
  if (text.length > APPROVAL_TEXT_LIMIT) throw new Error(`${field} too long`);
  return text;
}

function approvalOptions(value) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error("approval options must be an array");
  const options = [];
  for (const item of value) {
    const option = approvalText(item, "approval option", { required: true });
    if (!options.includes(option)) options.push(option);
  }
  return options;
}

function approvalRequestFor(event, turnId) {
  if (event.turnId != null && String(event.turnId) !== turnId) {
    throw new Error("approval request turnId mismatch");
  }
  const request = {
    type: "approval_request",
    turnId,
    approvalId: approvalText(event.approvalId, "approvalId", { required: true }),
    tool: approvalText(event.tool, "approval tool", { required: true }),
    input: event.input ?? null,
    risk: approvalText(event.risk, "approval risk") ?? "medium",
    options: approvalOptions(event.options),
  };
  if (!APPROVAL_RISKS.has(request.risk)) throw new Error("approval risk must be low, medium or high");
  // The echo host sets demo:true so a wire-shape sample can never be mistaken
  // for a real model/tool approval.
  if (event.demo === true) request.demo = true;
  return request;
}

function demoApprovalResponseFor(event, turnId, pending) {
  if (event.turnId != null && String(event.turnId) !== turnId) {
    throw new Error("approval response turnId mismatch");
  }
  const action = approvalText(event.action, "approval action", { required: true });
  if (!APPROVAL_ACTIONS.has(action)) throw new Error("approval action must be allow, deny or pause");
  const choice = approvalText(event.choice, "approval choice");
  if (choice && pending.request.options.length && !pending.request.options.includes(choice)) {
    throw new Error(`approval choice is not an option: ${choice}`);
  }
  return {
    type: "approval_response",
    turnId,
    approvalId: pending.request.approvalId,
    action,
    choice,
    reason: approvalText(event.reason, "approval reason"),
    demo: true,
  };
}

export class HostTurnBroker {
  constructor({
    now = Date.now,
    defaultTimeoutMs = null,
    timeoutMs = null,
    onApprovalRequest = null,
    approvalStorePath = null,
    approvalStore = null,
    reconnectAfterMs = DEFAULT_RECONNECT_MS,
  } = {}) {
    this.now = now;
    this.defaultTimeoutMs = Number(timeoutMs ?? defaultTimeoutMs) || 300_000;
    this.jobs = new Map();
    // Optional control-plane bookkeeping hook for newly accepted approval
    // requests. It is called once per approvalId (identical retries do not
    // call it again) and never for demo:true requests.
    this.onApprovalRequest = typeof onApprovalRequest === "function" ? onApprovalRequest : null;
    // Durable host approval bindings + control-event outbox. Passing a path
    // persists approvals across a control-plane restart; an in-memory store is
    // used for tests/embedded use.
    this.approvals =
      approvalStore ?? new HostApprovalStore({ path: approvalStorePath, now, reconnectAfterMs });
  }

  // Control-plane bookkeeping: remember the mapping between a persisted
  // ApprovalStore decision and the host-side turn/approval. Idempotent.
  registerApproval(binding) {
    return this.approvals.addBinding(binding);
  }

  bindingFor(binding) {
    return this.approvals.bindingFor(binding);
  }

  bindingForApproval(approvalId) {
    return this.approvals.bindingForApproval(approvalId);
  }

  hostBindings() {
    return this.approvals.bindings();
  }

  offer({
    hostId,
    agentId,
    roomId = null,
    threadId = "main",
    turnId = null,
    envelope = null,
    agentConfig = null,
    timeoutMs = null,
  } = {}) {
    if (!hostId) throw new Error("hostId required");
    if (!agentId) throw new Error("agentId required");
    const id = String(turnId ?? turnIdFor());
    const existing = this.jobs.get(id);
    if (existing && !existing.closed) return existing.handle;
    if (existing) this.jobs.delete(id);

    const buffer = [];
    const waiters = [];
    const approvals = new Map();
    let closed = false;
    let failure = null;
    let timer = null;
    const timeout = Math.max(10, Number(timeoutMs ?? this.defaultTimeoutMs) || this.defaultTimeoutMs);

    const settle = (error = null) => {
      if (closed) return;
      closed = true;
      // Control-event responses live in the durable outbox and are intentionally
      // not cleared here: a decision for a turn that just closed is still
      // delivered (marked stale) instead of being silently dropped.
      if (error) failure = error;
      if (timer) clearTimeout(timer);
      for (const waiter of waiters.splice(0)) {
        if (error) waiter.reject(error);
        else waiter.resolve({ done: true });
      }
    };

    const fail = (error) => {
      if (closed) return;
      failure = error;
      settle(error);
    };

    const enqueue = (event) => {
      if (closed) return false;
      if (!event || typeof event.type !== "string") return false;
      if (waiters.length) waiters.shift().resolve({ value: event, done: false });
      else buffer.push(event);
      if (event.type === "turn_end" || event.type === "error") settle();
      return true;
    };

    async function* iterate() {
      while (true) {
        if (buffer.length) {
          const event = buffer.shift();
          yield event;
          if (event.type === "turn_end" || event.type === "error") return;
          continue;
        }
        if (failure) throw failure;
        if (closed) return;
        const next = await new Promise((resolve, reject) => {
          waiters.push({ resolve, reject });
        });
        if (next.done) {
          if (failure) throw failure;
          return;
        }
        yield next.value;
        if (next.value.type === "turn_end" || next.value.type === "error") return;
      }
    }

    const job = {
      turnId: id,
      hostId,
      agentId,
      agentConfig,
      roomId,
      threadId,
      envelope,
      status: "queued",
      createdAt: new Date(this.now()).toISOString(),
      offeredAt: null,
      completedAt: null,
      timeoutMs: timeout,
    };
    const record = {
      job,
      closed: false,
      enqueue,
      fail,
      handle: null,
      approvals,
    };
    const handle = {
      turnId: id,
      get job() {
        return job;
      },
      events: iterate(),
      cancel: () => this.cancel(hostId, id),
    };
    record.handle = handle;
    // Mirror the broker close flag for idempotent offer/cancel checks.
    const originalSettle = settle;
    record.settle = originalSettle;
    this.jobs.set(id, record);
    timer = setTimeout(() => fail(new Error(`runtime host turn timeout: ${id}`)), timeout);
    timer.unref?.();
    // Track close for duplicate offers without exposing queue internals.
    Object.defineProperty(record, "closed", {
      get: () => closed,
      configurable: true,
    });
    return handle;
  }

  next(hostId) {
    for (const record of this.jobs.values()) {
      if (record.job.hostId !== hostId || record.closed) continue;
      if (record.job.status !== "queued") continue;
      record.job.status = "offered";
      record.job.offeredAt = new Date(this.now()).toISOString();
      return {
        turnId: record.job.turnId,
        agentId: record.job.agentId,
        agentConfig: record.job.agentConfig,
        roomId: record.job.roomId,
        threadId: record.job.threadId,
        envelope: record.job.envelope,
        timeoutMs: record.job.timeoutMs,
      };
    }
    return null;
  }

  get(turnId) {
    const record = this.jobs.get(String(turnId));
    if (!record) return null;
    return { ...record.job };
  }

  push(hostId, turnId, event) {
    const record = this.jobs.get(String(turnId));
    if (!record || record.closed || record.job.hostId !== hostId) return false;
    if (!event || typeof event.type !== "string") return false;

    if (event.type === "approval_response") {
      // approval_response is control plane -> host. A demo echo host may post a
      // demo:true sample so the wire shape is visible; it is inert and never
      // records a decision. Real responses go through respondApproval().
      if (event.demo !== true) return false;
      const pending = record.approvals.get(String(event.approvalId ?? "").trim());
      if (!pending) return false;
      let demo;
      try {
        demo = demoApprovalResponseFor(event, record.job.turnId, pending);
      } catch {
        return false;
      }
      record.job.status = "running";
      return record.enqueue(demo);
    }

    let outbound = event;
    if (event.type === "approval_request") {
      let request;
      try {
        request = approvalRequestFor(event, record.job.turnId);
      } catch {
        return false;
      }
      const existing = record.approvals.get(request.approvalId);
      if (existing) {
        // Idempotent retries keep the first request; a changed request conflicts.
        return existing.requestJson === JSON.stringify(request);
      }
      record.approvals.set(request.approvalId, {
        request,
        requestJson: JSON.stringify(request),
        response: null,
      });
      if (request.demo !== true && this.onApprovalRequest) {
        try {
          this.onApprovalRequest({
            hostId,
            turnId: record.job.turnId,
            agentId: record.job.agentId,
            roomId: record.job.roomId,
            threadId: record.job.threadId,
            request,
          });
        } catch {
          // Approval bookkeeping is control-plane work. A sink failure must not
          // drop the host event or fail the turn; tools still execute host-side.
        }
      }
      outbound = request;
    }

    if (event.type !== "turn_end" && event.type !== "error") record.job.status = "running";
    const ok = record.enqueue(outbound);
    if (ok && event.type === "turn_end") {
      record.job.status = "completed";
      record.job.completedAt = new Date(this.now()).toISOString();
    } else if (ok && event.type === "error") {
      record.job.status = "failed";
      record.job.completedAt = new Date(this.now()).toISOString();
    }
    return ok;
  }

  // Control-plane decision for a host approval_request. The response is queued
  // in the durable per-host outbox, which the host drains through
  // GET /api/hosts/:hostId/control-events. This is a decision notification, not
  // a hard tool gate: execution stays in the host process.
  //
  // A live broker record is preferred for validation, but it is not required:
  // the persisted binding survives host reconnects and control-plane restarts.
  // If the turn is already closed (or gone), the response is still queued with
  // stale: true so the host can apply or ignore it explicitly; it is never
  // silently dropped. Without a live record AND without a persisted binding
  // this fails closed with "unknown host approval binding".
  respondApproval({ hostId, turnId, approvalId, action, choice = null, reason = "" } = {}) {
    const id = String(turnId ?? "");
    const record = this.jobs.get(id);
    if (record && record.job.hostId !== hostId) {
      throw new Error(`approval response host mismatch: ${id}`);
    }
    const approvalKey = approvalText(approvalId, "approvalId", { required: true });
    const pending = record?.approvals.get(approvalKey) ?? null;
    const binding = this.approvals.bindingFor({ hostId, turnId: id, hostApprovalId: approvalKey });
    if (!pending && !binding) {
      if (record) throw new Error(`unknown approval: ${approvalKey}`);
      throw new Error(`unknown host approval binding: ${approvalKey}${id ? ` turn ${id}` : ""}`);
    }
    if (!APPROVAL_ACTIONS.has(action)) throw new Error("approval action must be allow, deny or pause");
    const options = pending?.request.options ?? binding?.options ?? [];
    const chosen = approvalText(choice, "approval choice");
    if (chosen && options.length && !options.includes(chosen)) {
      throw new Error(`approval choice is not an option: ${chosen}`);
    }
    const reasonText = approvalText(reason, "approval reason");
    if (pending?.response) {
      const same =
        pending.response.action === action &&
        pending.response.choice === chosen &&
        pending.response.reason === reasonText;
      if (!same) throw new Error(`approval already answered: ${approvalKey}`);
    }
    if (!binding) {
      // Live request accepted by the broker but the control-plane sink did not
      // register it (or the server is older). Backfill a durable binding so the
      // decision is still replayable.
      this.approvals.addBinding({
        approvalId: null,
        hostId,
        turnId: id,
        hostApprovalId: approvalKey,
        agentId: record?.job.agentId ?? null,
        roomId: record?.job.roomId ?? null,
        threadId: record?.job.threadId ?? null,
        options: pending?.request.options ?? [],
      });
    }
    const stale = !record || record.closed;
    const queued = this.approvals.queueResponse({
      hostId,
      turnId: id,
      approvalId: approvalKey,
      action,
      choice: chosen,
      reason: reasonText,
      stale,
    });
    const response = {
      type: "approval_response",
      turnId: record?.job.turnId ?? id,
      approvalId: approvalKey,
      action,
      choice: chosen,
      reason: reasonText,
    };
    if (pending && !pending.response && !queued.duplicate) pending.response = response;
    return {
      response,
      duplicate: queued.duplicate,
      queued: true,
      stale,
      eventId: queued.event.eventId,
      seq: queued.event.seq,
    };
  }

  // Ack optional, fetch next. The server route wraps this with HTTP metadata;
  // nextControlEvent keeps the legacy "return the event or null" shape.
  pollControlEvents(hostId, { ack = null, since = null } = {}) {
    return this.approvals.poll(hostId, { ack, since });
  }

  nextControlEvent(hostId, options = {}) {
    const result = this.pollControlEvents(hostId, options);
    return result.events ? (result.events[0] ?? null) : result.event;
  }

  cancel(hostId, turnId) {
    const record = this.jobs.get(String(turnId));
    if (!record || record.closed || record.job.hostId !== hostId) return false;
    record.job.status = "cancelled";
    record.fail(new Error(`runtime host turn cancelled: ${record.job.turnId}`));
    return true;
  }

  cancelHost(hostId) {
    let count = 0;
    for (const record of this.jobs.values()) {
      if (record.closed || record.job.hostId !== hostId) continue;
      record.job.status = "cancelled";
      record.fail(new Error(`runtime host revoked: ${hostId}`));
      count += 1;
    }
    return count;
  }

  pending(hostId = null) {
    return [...this.jobs.values()].filter(
      (record) => !record.closed && (!hostId || record.job.hostId === hostId),
    ).length;
  }

  stats() {
    const out = { queued: 0, offered: 0, running: 0, completed: 0, failed: 0, cancelled: 0 };
    for (const record of this.jobs.values()) {
      if (record.job.status in out) out[record.job.status] += 1;
    }
    return out;
  }
}
