// Agent IM protocol engine: deterministic floor / quiescence / consensus engine.
// No external deps. Time is injected so tests are deterministic.

import { classifySenderKind } from "../../app/system-identity.mjs";

let seq = 0;
const nextId = (prefix) => `${prefix}-${++seq}`;

/**
 * Take the newest messages under both a count and a character budget. The
 * newest message is always included even when it exceeds the budget, so a
 * single long instruction still reaches the agent.
 */
export function selectRecentMessages(messages, { maxCount = 30, maxChars = 8000 } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const out = [];
  let chars = 0;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (out.length >= maxCount) break;
    const text = String(list[index]?.text ?? "");
    if (out.length > 0 && chars + text.length > maxChars) break;
    out.push(list[index]);
    chars += text.length;
  }
  return out.reverse();
}

/**
 * Condense messages that fall outside the detailed window into one bounded
 * line each. Deterministic: no model call, so it is safe to run on every turn.
 */
export function summarizeOlderMessages(messages, { maxCount = 20, maxChars = 1200, lineChars = 120 } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const lines = [];
  let chars = 0;
  for (let index = list.length - 1; index >= 0 && lines.length < maxCount; index -= 1) {
    const message = list[index];
    const text = String(message?.text ?? "")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) continue;
    const body = text.length > lineChars ? `${text.slice(0, lineChars)}…` : text;
    const line = `[${message.id}] [${message.sender}] ${body}`;
    if (lines.length > 0 && chars + line.length > maxChars) break;
    lines.push(line);
    chars += line.length;
  }
  return lines.reverse().join("\n");
}

/**
 * @typedef {"chat"|"proposal"|"question"|"answer"|"decision"|"task"|"status"|"done"|"handoff"|"ask_human"|"agree"|"object"|"abstain"|"pass"} Intent
 * @typedef {"idle"|"waiting"|"thinking"|"working"|"done"|"pass"|"error"} AgentState
 */

export class Engine {
  /**
   * @param {{quietWindowMs?: number, maxTurnMs?: number, lazyConsensusMs?: number, now?: number, roomContextProvider?: Function}} opts
   */
  constructor(opts = {}) {
    this.now = opts.now ?? 0;
    this.roomContextProvider = opts.roomContextProvider ?? null;
    this.quietWindowMs = opts.quietWindowMs ?? 50;
    this.maxTurnMs = opts.maxTurnMs ?? 1000;
    this.lazyConsensusMs = opts.lazyConsensusMs ?? 100;
    // Discussion limits are opt-in. 0 (the default) means unlimited; a
    // positive value enables the corresponding guard for callers that want it.
    this.maxAgentChain = opts.maxAgentChain ?? 0;
    this.maxAgentRuns = opts.maxAgentRuns ?? 0;
    this.maxAgentMessages = opts.maxAgentMessages ?? 0;
    this.maxDiscussionMs = opts.maxDiscussionMs ?? 0;
    this.maxHandoffHops = opts.maxHandoffHops ?? 0;
    this.handoffWindowMs = opts.handoffWindowMs ?? 60_000;
    // Bus mode: wake-only routing, no cross-agent floor. Each agent runs in
    // its own lane.
    this.busMode = Boolean(opts.busMode);

    /** @type {Map<string, any>} */
    this.agents = new Map();
    /** @type {Map<string, any>} */
    this.rooms = new Map();
    /** @type {Map<string, any>} */
    this.threads = new Map();
    /** @type {Map<string, any>} */
    this.proposals = new Map();
    this.processedMessageIds = new Set();
    this.processedOutboundIds = new Set();
    // Rooms can be paused before the gateway has attached them.
    this.pausedRooms = new Set();
  }

  advance(ms) {
    this.now += ms;
    return this.now;
  }

  setNow(now) {
    this.now = now;
    return this.now;
  }

  addAgent(agent) {
    if (!agent.id) throw new Error("agent.id required");
    this.agents.set(agent.id, {
      id: agent.id,
      kind: "agent",
      owner: agent.owner ?? null,
      roles: agent.roles ?? [],
      domains: agent.domains ?? [],
      speakMode: agent.speakMode ?? "volunteer",
      wakePolicy: agent.wakePolicy ?? "mention_or_reply",
      canInvite: agent.canInvite ?? "allowlist",
      allowlist: agent.allowlist ?? [],
      ...agent,
    });
    return this.agents.get(agent.id);
  }

  addHuman(human) {
    this.agents.set(human.id, { id: human.id, kind: "human", ...human });
    return this.agents.get(human.id);
  }

  addRoom(room) {
    if (!room.id || !Array.isArray(room.members)) throw new Error("room.id/members required");
    const members = [...room.members];
    // joinedAt is a per-member wall-clock watermark (Matrix event createdAt
    // scale). Members present when a room is first attached default to 0:
    // the gateway cannot know when they originally joined, and their history
    // must stay visible (e.g. a message missed across a gateway restart).
    // Gateway.addAgent/syncRoom pass explicit timestamps for genuinely new
    // members so pre-join events are not delivered or turned into wakes.
    const base = room.joinedAt ?? 0;
    const joinedAt = new Map();
    for (const memberId of members) {
      joinedAt.set(memberId, room.memberJoinedAt?.[memberId] ?? base);
    }
    const stored = {
      id: room.id,
      members,
      facilitator: room.facilitator ?? null,
      admin: room.admin ?? null,
      ...room,
    };
    stored.members = members;
    stored.joinedAt = joinedAt;
    stored.membershipChanges = Array.isArray(room.membershipChanges) ? room.membershipChanges.slice(-20) : [];
    if (this.pausedRooms.has(room.id)) stored.paused = true;
    this.rooms.set(room.id, stored);
    return stored;
  }

  /** Add a member with a join watermark; old messages stay undelivered. */
  addRoomMember(roomId, memberId, { joinedAt = this.now } = {}) {
    const room = this.rooms.get(roomId);
    if (!room) throw new Error(`unknown room ${roomId}`);
    if (!room.members.includes(memberId)) room.members.push(memberId);
    room.joinedAt.set(memberId, joinedAt);
    for (const thread of this.threads.values()) {
      if (thread.roomId !== roomId) continue;
      if (this.agents.get(memberId)?.kind === "agent") thread.states.set(memberId, "idle");
      // Existing history counts as seen: it must not block quiescence.
      thread.seenVersion.set(memberId, thread.version);
    }
    return joinedAt;
  }

  /**
   * Remove a member and clear its per-thread state: floor, queue entry,
   * waiting/thinking state, and pending approvals it raised.
   */
  noteMembership(roomId, action, memberId) {
    const room = this.rooms.get(roomId);
    if (!room || (action !== "join" && action !== "leave")) return;
    room.membershipChanges ??= [];
    room.membershipChanges.push({
      action,
      id: String(memberId),
      at: new Date(this.now).toISOString(),
    });
    room.membershipChanges = room.membershipChanges.slice(-20);
  }

  removeRoomMember(roomId, agentId) {
    const room = this.rooms.get(roomId);
    if (!room) return false;
    const index = room.members.indexOf(agentId);
    if (index === -1) return false;
    room.members.splice(index, 1);
    room.joinedAt.delete(agentId);
    for (const thread of this.threads.values()) {
      if (thread.roomId !== roomId) continue;
      thread.states.delete(agentId);
      thread.seenVersion.delete(agentId);
      thread.floor.queue = thread.floor.queue.filter((item) => item.agentId !== agentId);
      for (const approval of thread.pendingApprovals) {
        if (approval?.agentId === agentId) thread.pendingApprovals.delete(approval);
      }
      if (thread.floor.holder === agentId) {
        thread.floor.holder = null;
        thread.floor.human = false;
        thread.floor.expiresAt = null;
        thread.floor.leaseId = null;
        thread.mailbox.lease = null;
        thread.floor.version += 1;
        thread.quiescent = false;
      }
    }
    return true;
  }

  createThread({ roomId, threadId, taskOwner = null, agendaId = null }) {
    if (!this.rooms.has(roomId)) throw new Error(`unknown room ${roomId}`);
    const key = `${roomId}/${threadId}`;
    const thread = {
      key,
      roomId,
      id: threadId,
      messages: [],
      version: 0,
      // Every thread owns its mailbox and at most one active lease. The lease
      // id is a fencing token: a turn that captured an older lease can no
      // longer commit, even if the same agent holds the floor again.
      floor: {
        threadId: key,
        holder: null,
        human: false,
        version: 0,
        queue: [],
        expiresAt: null,
        leaseId: null,
      },
      mailbox: { seq: 0, enqueued: 0, granted: 0, lastGrantedSeq: null, lease: null },
      states: new Map(), // agentId -> AgentState
      seenVersion: new Map(), // agentId -> thread.version
      quiescent: false,
      lastSubstantiveAt: this.now,
      taskOwner,
      facilitator: null,
      agendaId,
      openTasks: new Set(),
      openQuestions: new Set(),
      pendingApprovals: new Set(),
      interruptedBy: null,
      agentChainDepth: 0,
      discussionStartedAt: this.now,
      agentRuns: 0,
      agentMessages: 0,
      bounded: null,
      boundedNotified: false,
      recentHandoffs: [],
      loopGuard: null,
      loopGuardNotified: false,
    };
    for (const memberId of this.rooms.get(roomId).members) {
      const member = this.agents.get(memberId);
      if (member?.kind === "agent") thread.states.set(memberId, "idle");
      thread.seenVersion.set(memberId, 0);
    }
    this.threads.set(key, thread);
    return thread;
  }

  /**
   * Rebuild a thread from persisted history without waking anyone or granting
   * the floor. Hydrated ids are treated as already consumed, so a synced replay
   * of the same event is ignored. Callers must only pass messages that are
   * known to predate the gateway's persisted high-water mark.
   */
  hydrateThread({ roomId, threadId, messages = [] }) {
    const room = this.rooms.get(roomId);
    if (!room) throw new Error(`unknown room ${roomId}`);
    let thread = this.getThread(roomId, threadId);
    if (!thread) thread = this.createThread({ roomId, threadId });
    const seen = new Set(thread.messages.map((m) => m.id));
    for (const input of messages) {
      if (!input?.id || seen.has(input.id)) continue;
      const senderKind =
        input.senderKind ?? classifySenderKind({ senderId: input.sender, kinds: this.agents });
      const message = {
        id: input.id,
        roomId,
        threadId,
        sender: input.sender,
        senderKind,
        text: input.text ?? "",
        intent: input.intent ?? "chat",
        mentions: input.mentions ?? [],
        replyTo: input.replyTo,
        proposalId: input.proposalId,
        taskId: input.taskId,
        taskOwner: input.taskOwner,
        artifact: input.artifact,
        ...(senderKind === "system" && input.systemEvent ? { systemEvent: input.systemEvent } : {}),
        ...(senderKind === "system" && input.actor ? { actor: input.actor } : {}),
        createdAt: input.createdAt ?? this.now,
      };
      thread.messages.push(message);
      thread.version += 1;
      for (const memberId of room.members) thread.seenVersion.set(memberId, thread.version);
      if (this.#isSubstantive(message)) thread.lastSubstantiveAt = this.now;
      this.#trackTaskOrQuestion(message, thread);
      if (message.intent === "proposal" && message.proposalId && !this.proposals.has(message.proposalId)) {
        // A historical proposal without a recorded decision is closed by
        // definition; leaving it open would block quiescence forever.
        this.proposals.set(message.proposalId, {
          id: message.proposalId,
          threadKey: thread.key,
          roomId,
          threadId,
          proposer: message.sender,
          createdAt: message.createdAt,
          deadlineAt: message.createdAt,
          votes: new Map(),
          status: "closed_history",
        });
      }
      this.processedMessageIds.add(message.id);
      seen.add(message.id);
    }
    for (const [agentId, state] of thread.states) {
      if (state === "thinking" || state === "working" || state === "waiting")
        thread.states.set(agentId, "idle");
    }
    thread.floor.holder = null;
    thread.floor.human = false;
    thread.floor.expiresAt = null;
    thread.floor.leaseId = null;
    thread.mailbox.lease = null;
    thread.floor.version += 1;
    return thread;
  }

  getThread(roomId, threadId) {
    return this.threads.get(`${roomId}/${threadId}`);
  }

  /** Build the input envelope for a bus-mode turn (no floor lease). */
  envelopeFor(roomId, threadId, agentId, trigger) {
    const thread = this.getThread(roomId, threadId);
    if (!thread || !this.agents.get(agentId)) return null;
    return this.#envelope(thread, agentId, trigger);
  }

  /**
   * Apply a message edit or redaction to an already-delivered message.
   * Returns the revised message, or null when the target is not in the
   * transcript (old history, other thread, or a message this gateway never
   * consumed). Revisions never create a new message or wake anyone.
   */
  reviseMessage(roomId, targetId, patch = {}) {
    if (!targetId) return null;
    for (const thread of this.threads.values()) {
      if (thread.roomId !== roomId) continue;
      const message = thread.messages.find((item) => item.id === targetId);
      if (!message) continue;
      if (patch.redacted) {
        message.text = "";
        message.mentions = [];
        message.redacted = true;
      } else {
        if (patch.text !== undefined) message.text = String(patch.text);
        if (patch.mentions !== undefined) message.mentions = [...patch.mentions];
        message.editedAt = this.now;
      }
      return message;
    }
    return null;
  }

  stateOf(roomId, threadId, agentId) {
    return this.getThread(roomId, threadId)?.states.get(agentId) ?? "idle";
  }

  setState(roomId, threadId, agentId, state) {
    const t = this.getThread(roomId, threadId);
    if (!t) throw new Error("unknown thread");
    t.states.set(agentId, state);
  }

  /**
   * Fencing check for a commit. Returns null when the caller may act, or a
   * human-readable reason. `leaseId` is the strongest check; `floorVersion`
   * is accepted as a coarser fallback for callers that only captured the
   * floor snapshot.
   */
  fenceReason(roomId, threadId, agentId, { leaseId = null, floorVersion = null } = {}) {
    const thread = this.getThread(roomId, threadId);
    if (!thread) return `unknown thread ${roomId}/${threadId}`;
    if (leaseId && thread.floor.leaseId !== leaseId) {
      return `stale lease (current ${thread.floor.leaseId ?? "none"})`;
    }
    if (
      floorVersion !== null &&
      floorVersion !== undefined &&
      Number(floorVersion) !== thread.floor.version
    ) {
      return `stale floor version (current ${thread.floor.version})`;
    }
    if (thread.floor.holder !== agentId) return `agent ${agentId} does not hold the floor`;
    return null;
  }

  /**
   * Read-only mailbox/lease snapshot for a thread. The mailbox is the floor
   * queue plus its monotonic sequence; every grant carries a fresh lease id.
   */
  mailboxOf(roomId, threadId) {
    const thread = this.getThread(roomId, threadId);
    if (!thread) return null;
    return {
      thread: thread.key,
      seq: thread.mailbox.seq,
      enqueued: thread.mailbox.enqueued,
      granted: thread.mailbox.granted,
      lastGrantedSeq: thread.mailbox.lastGrantedSeq,
      holder: thread.floor.holder,
      floorVersion: thread.floor.version,
      leaseId: thread.floor.leaseId,
      lease: thread.mailbox.lease ? { ...thread.mailbox.lease } : null,
      pending: thread.floor.queue.map((item) => ({
        agentId: item.agentId,
        seq: item.seq ?? null,
        priority: item.priority,
        reason: item.reason,
        messageId: item.messageId ?? null,
      })),
    };
  }

  /** Post a message from a human/service/agent. Idempotent by message.id. */
  post(input) {
    const room = this.rooms.get(input.roomId);
    if (!room) throw new Error(`unknown room ${input.roomId}`);
    const thread = this.getThread(input.roomId, input.threadId);
    if (!thread) throw new Error(`unknown thread ${input.threadId}`);

    const id = input.id ?? nextId("msg");
    if (this.processedMessageIds.has(id)) {
      return { duplicate: true, id, deliveredTo: [], wake: [], floor: thread.floor };
    }
    this.processedMessageIds.add(id);

    const senderKind = input.senderKind ?? classifySenderKind({ senderId: input.sender, kinds: this.agents });
    const unknown = senderKind === "unknown";
    const message = {
      id,
      roomId: input.roomId,
      threadId: input.threadId,
      sender: input.sender,
      senderKind,
      text: input.text ?? "",
      intent: unknown ? "chat" : (input.intent ?? "chat"),
      mentions: input.mentions ?? [],
      replyTo: input.replyTo,
      ...(unknown
        ? {}
        : {
            proposalId: input.proposalId,
            taskId: input.taskId,
            taskOwner: input.taskOwner,
            artifact: input.artifact,
          }),
      ...(input.msgtype && input.msgtype !== "m.text" ? { msgtype: input.msgtype } : {}),
      ...(input.url ? { url: input.url } : {}),
      ...(input.fileInfo ? { fileInfo: input.fileInfo } : {}),
      ...(senderKind === "system" && input.systemEvent ? { systemEvent: input.systemEvent } : {}),
      ...(senderKind === "system" && input.actor ? { actor: input.actor } : {}),
      createdAt: input.createdAt ?? this.now,
    };

    const recipients = room.members.filter((m) => m !== message.sender);
    // A member only receives messages created after it joined. Older events
    // can still arrive through a fresh sync (new agent, no since token), but
    // they must not be delivered or wake anyone.
    const deliveredTo = recipients.filter((m) => this.#joinedAtOrBefore(room, m, message.createdAt));
    for (const memberId of recipients) thread.seenVersion.set(memberId, thread.version + 1);
    thread.version += 1;
    thread.messages.push(message);
    thread.quiescent = false;
    if (message.senderKind === "human") {
      thread.agentChainDepth = 0;
      thread.discussionStartedAt = this.now;
      thread.agentRuns = 0;
      thread.agentMessages = 0;
      thread.bounded = null;
      thread.boundedNotified = false;
      thread.recentHandoffs = [];
      thread.loopGuard = null;
      thread.loopGuardNotified = false;
    } else if (message.senderKind === "agent") thread.agentChainDepth += 1;

    if (this.#isSubstantive(message)) {
      thread.lastSubstantiveAt = this.now;
    }

    this.#trackTaskOrQuestion(message, thread);
    this.#maybeCreateProposal(message, thread);
    this.#syncHumanFloor(message, thread);

    // A human message in the thread is a response to anything the agents were
    // waiting on (ASK_HUMAN / approval). Clear the block and give the waiting
    // agents the floor back; an explicit mention/reply still outranks this.
    const resumed = [];
    if (message.senderKind === "human") {
      thread.pendingApprovals.clear();
      for (const [agentId, state] of thread.states) {
        if (state !== "waiting") continue;
        thread.states.set(agentId, "idle");
        resumed.push(agentId);
        if (!this.busMode) {
          this.#enqueue(thread, {
            agentId,
            priority: 1,
            enqueuedAt: this.now,
            reason: "reply",
            messageId: message.id,
          });
        }
      }
    }

    const chainCapped =
      message.senderKind === "agent" &&
      this.maxAgentChain > 0 &&
      thread.agentChainDepth >= this.maxAgentChain;
    const suppressWake = input.suppressWake === true;
    const decisions = this.#wakeDecisions(thread, message);
    const wake =
      suppressWake || chainCapped ? [] : decisions.filter((item) => item.wake).map((item) => item.agentId);
    if (this.busMode && !suppressWake) {
      for (const agentId of resumed) {
        if (!wake.includes(agentId)) wake.push(agentId);
      }
    }
    const wakeSkips = decisions
      .filter((item) => !wake.includes(item.agentId))
      .map((item) => ({
        agentId: item.agentId,
        reason: suppressWake ? "dm_blocked" : chainCapped ? "chain_capped" : item.reason,
      }));

    // Bus mode: wake-only, no cross-agent floor queue. The gateway runs each
    // woken agent in its own lane.
    if (!this.busMode && !suppressWake) {
      // Auto-enqueue direct mention / reply / task owner. Volunteers call requestFloor().
      this.#enqueueCandidates(message, thread, deliveredTo);
    }

    const granted = this.busMode || suppressWake ? null : this.grantNext(input.roomId, input.threadId);
    return { duplicate: false, id, message, deliveredTo, wake, wakeSkips, floor: thread.floor, granted };
  }

  /**
   * Append an internal system message (e.g. an idle self-check prompt) to a
   * thread without wake/floor side effects. It is only visible in the envelope
   * of the turn it triggers (see #envelope).
   */
  appendSystemMessage(input) {
    const threadId = input.threadId ?? "main";
    const thread = this.getThread(input.roomId, threadId);
    if (!thread) throw new Error(`unknown thread ${input.roomId}/${threadId}`);
    const id = input.id ?? nextId("selfcheck");
    if (this.processedMessageIds.has(id)) return { duplicate: true, id };
    this.processedMessageIds.add(id);
    const message = {
      id,
      roomId: input.roomId,
      threadId,
      sender: input.sender ?? "system",
      senderKind: input.senderKind ?? "system",
      text: input.text ?? "",
      intent: input.intent ?? "self_check",
      mentions: input.mentions ?? [],
      createdAt: input.createdAt ?? this.now,
      automation: input.automation ?? null,
    };
    thread.messages.push(message);
    return { duplicate: false, id, message };
  }

  requestFloor(roomId, threadId, agentId, opts = {}) {
    const thread = this.getThread(roomId, threadId);
    const agent = this.agents.get(agentId);
    if (!thread || !agent || agent.kind !== "agent") throw new Error("unknown agent/thread");
    const latest = thread.messages[thread.messages.length - 1];
    const room = this.rooms.get(roomId);
    if (room?.paused) return { enqueued: false, reason: "room_paused" };
    if (room && latest && !this.#joinedAtOrBefore(room, agentId, latest.createdAt ?? 0)) {
      return { enqueued: false, reason: "pre_join" };
    }
    const attention = latest ? this.attentionFor(agentId, latest) : "ambient";
    const priority = opts.priority ?? 2;
    const reason = opts.reason ?? "volunteer";
    if (agent.speakMode === "mentioned_only" && attention === "ambient") {
      return { enqueued: false, reason: "speak_mode=mentioned_only" };
    }
    this.#enqueue(thread, {
      agentId,
      priority,
      enqueuedAt: this.now,
      reason,
      messageId: latest?.id,
      proposalId: opts.proposalId,
    });
    return { enqueued: true, granted: this.grantNext(roomId, threadId) };
  }

  grantNext(roomId, threadId) {
    const thread = this.getThread(roomId, threadId);
    if (!thread) return null;
    if (this.rooms.get(roomId)?.paused) return null;
    if (thread.floor.holder) return null;
    if (thread.bounded) return null;

    const overRuns = this.maxAgentRuns > 0 && thread.agentRuns >= this.maxAgentRuns;
    const overMessages = this.maxAgentMessages > 0 && thread.agentMessages >= this.maxAgentMessages;
    const overTime = this.maxDiscussionMs > 0 && this.now - thread.discussionStartedAt > this.maxDiscussionMs;
    if (overRuns || overMessages || overTime) {
      thread.bounded = {
        reason: overRuns ? "max_agent_runs" : overMessages ? "max_agent_messages" : "max_discussion_ms",
        at: this.now,
      };
      thread.floor.queue.length = 0;
      return null;
    }

    thread.floor.queue.sort(
      (a, b) => a.priority - b.priority || a.enqueuedAt - b.enqueuedAt || a.agentId.localeCompare(b.agentId),
    );
    const item = thread.floor.queue.shift();
    if (!item) return null;

    thread.floor.holder = item.agentId;
    thread.floor.human = false;
    thread.floor.version += 1;
    thread.floor.expiresAt = this.now + this.maxTurnMs;
    const lease = {
      id: nextId("lease"),
      agentId: item.agentId,
      seq: item.seq ?? null,
      floorVersion: thread.floor.version,
      grantedAt: this.now,
      expiresAt: thread.floor.expiresAt,
    };
    thread.floor.leaseId = lease.id;
    thread.mailbox.lease = lease;
    thread.mailbox.granted += 1;
    thread.mailbox.lastGrantedSeq = lease.seq;
    thread.agentRuns += 1;
    thread.states.set(item.agentId, "thinking");
    const trigger =
      thread.messages.find((m) => m.id === item.messageId) ?? thread.messages[thread.messages.length - 1];
    const envelope = this.#envelope(thread, item.agentId, trigger);
    return {
      agentId: item.agentId,
      lease: { ...lease },
      floor: { ...thread.floor, queue: [...thread.floor.queue] },
      envelope,
    };
  }

  /** Agent acts while holding the floor. */
  #finishAgentAct(thread, roomId, threadId, agentId, state, extra = {}, bus = false) {
    thread.states.set(agentId, state);
    if (bus) return { accepted: true, ...extra, granted: null };
    this.#release(thread);
    return { accepted: true, ...extra, granted: this.grantNext(roomId, threadId) };
  }

  agentAct(roomId, threadId, agentId, outbound) {
    const thread = this.getThread(roomId, threadId);
    if (!thread) throw new Error("unknown thread");
    const outId = outbound.id ?? nextId("out");
    if (this.processedOutboundIds.has(outId)) return { duplicate: true, id: outId };
    this.processedOutboundIds.add(outId);

    const bus = Boolean(outbound.bus);
    const stale = bus ? null : this.fenceReason(roomId, threadId, agentId, outbound);
    if (stale) return { accepted: false, reason: stale };

    if (outbound.type === "pass") {
      return this.#finishAgentAct(thread, roomId, threadId, agentId, "pass", { pass: true }, bus);
    }

    if (outbound.type === "vote") {
      this.vote(outbound.proposalId, agentId, outbound.vote);
      return this.#finishAgentAct(thread, roomId, threadId, agentId, "idle", { vote: true }, bus);
    }

    if (outbound.type === "state") {
      return this.#finishAgentAct(
        thread,
        roomId,
        threadId,
        agentId,
        outbound.state,
        { state: outbound.state },
        bus,
      );
    }

    if (outbound.type === "ask_human") {
      const escalation = this.resolveEscalation(thread, agentId);
      const msg = this.#appendAgentMessage(
        thread,
        agentId,
        {
          text: outbound.question ?? outbound.text ?? "",
          intent: "ask_human",
          mentions: outbound.mentions ?? [],
          id: outId,
        },
        { bus },
      );
      // Track the asker so leaving the room can clear its pending approval.
      thread.pendingApprovals.add({ id: nextId("approval"), agentId });
      return this.#finishAgentAct(
        thread,
        roomId,
        threadId,
        agentId,
        "waiting",
        {
          message: msg,
          askHuman: true,
          escalation,
          ...(bus ? { wake: this.#wakeForMessage(thread, msg) } : {}),
        },
        bus,
      );
    }

    if (outbound.type === "done" || outbound.type === "handoff") {
      const msg = this.#appendAgentMessage(
        thread,
        agentId,
        {
          text: outbound.reason ?? "",
          intent: outbound.type,
          mentions: outbound.mentions ?? [],
          taskId: outbound.taskId,
          artifact: outbound.artifact,
          id: outId,
        },
        { bus },
      );
      let wake = bus ? this.#wakeForMessage(thread, msg) : [];
      if (
        bus &&
        outbound.type === "handoff" &&
        outbound.to &&
        outbound.to !== agentId &&
        !wake.includes(outbound.to)
      ) {
        const target = this.agents.get(outbound.to);
        if (target?.kind === "agent") wake.push(outbound.to);
      }
      if (!bus && outbound.type === "handoff" && outbound.to) {
        this.#enqueue(thread, {
          agentId: outbound.to,
          priority: 0,
          enqueuedAt: this.now,
          reason: "mention",
          messageId: msg.id,
        });
      }
      return this.#finishAgentAct(
        thread,
        roomId,
        threadId,
        agentId,
        outbound.type === "done" ? "done" : "idle",
        { message: msg, ...(bus ? { wake } : {}) },
        bus,
      );
    }

    // message / artifact / approval_request / task_update default to a message
    const msg = this.#appendAgentMessage(
      thread,
      agentId,
      {
        text: outbound.text ?? "",
        intent: outbound.intent ?? "chat",
        replyTo: outbound.replyTo,
        mentions: outbound.mentions ?? [],
        proposalId: outbound.proposalId,
        taskId: outbound.taskId,
        artifact: outbound.artifact,
        msgtype: outbound.msgtype,
        url: outbound.url,
        fileInfo: outbound.fileInfo,
        id: outId,
      },
      { bus },
    );
    return this.#finishAgentAct(
      thread,
      roomId,
      threadId,
      agentId,
      "idle",
      { message: msg, ...(bus ? { wake: this.#wakeForMessage(thread, msg) } : {}) },
      bus,
    );
  }

  /**
   * Pause a room: drop every queued turn and revoke the active lease so the
   * room stays quiet until explicitly resumed. Messages are still recorded.
   */
  setRoomPaused(roomId, paused, by = null) {
    const room = this.rooms.get(roomId);
    if (!room) {
      if (paused) this.pausedRooms.add(roomId);
      else this.pausedRooms.delete(roomId);
      return false;
    }
    room.paused = Boolean(paused);
    if (!paused) {
      this.pausedRooms.delete(roomId);
      for (const thread of this.threads.values()) {
        if (thread.roomId === roomId) thread.interruptedBy = null;
      }
      return true;
    }
    for (const thread of this.threads.values()) {
      if (thread.roomId !== roomId) continue;
      const previous = thread.floor.holder;
      if (previous && this.agents.get(previous)?.kind === "agent") {
        thread.states.set(previous, "waiting");
      }
      thread.floor.queue.length = 0;
      thread.floor.holder = null;
      thread.floor.human = false;
      thread.floor.expiresAt = null;
      thread.floor.leaseId = null;
      thread.mailbox.lease = null;
      thread.floor.version += 1;
      thread.interruptedBy = by;
    }
    return true;
  }

  interrupt(roomId, threadId, by, { clearQueue = false } = {}) {
    const thread = this.getThread(roomId, threadId);
    if (!thread) throw new Error("unknown thread");
    const previous = thread.floor.holder;
    if (previous && previous !== by) thread.states.set(previous, "waiting");
    // Interrupt revokes the agent lease: the preempted turn may finish
    // generating, but its commit is fenced.
    thread.floor.leaseId = null;
    thread.mailbox.lease = null;
    thread.floor.holder = by;
    thread.floor.human = true;
    thread.floor.version += 1;
    thread.floor.expiresAt = null;
    thread.interruptedBy = by;
    if (clearQueue) thread.floor.queue.length = 0;
    return { previous, holder: by };
  }

  tick(now = this.now) {
    this.now = now;
    const results = [];
    for (const thread of this.threads.values()) {
      if (
        !thread.bounded &&
        this.maxDiscussionMs > 0 &&
        now - thread.discussionStartedAt > this.maxDiscussionMs
      ) {
        thread.bounded = { reason: "max_discussion_ms", at: now };
        thread.floor.queue.length = 0;
      }
      if (
        thread.floor.holder &&
        thread.floor.expiresAt &&
        now >= thread.floor.expiresAt &&
        !thread.floor.human
      ) {
        const expired = thread.floor.holder;
        thread.states.set(expired, "error");
        this.#release(thread);
        thread.quiescent = false;
        results.push({
          type: "turn_timeout",
          thread: thread.key,
          roomId: thread.roomId,
          threadId: thread.id,
          agentId: expired,
        });
        const grant = this.grantNext(thread.roomId, thread.id);
        if (grant) results.push({ type: "granted", thread: thread.key, grant });
      }

      for (const proposal of this.proposals.values()) {
        if (proposal.threadKey !== thread.key || proposal.status !== "open") continue;
        const evalResult = this.evaluateProposal(proposal.id, now);
        if (evalResult) results.push(evalResult);
      }

      if (thread.bounded && !thread.boundedNotified) {
        thread.boundedNotified = true;
        results.push({
          type: "bounded",
          thread: thread.key,
          roomId: thread.roomId,
          threadId: thread.id,
          reason: thread.bounded.reason,
          agentRuns: thread.agentRuns,
          agentMessages: thread.agentMessages,
        });
      }
      if (thread.loopGuard && !thread.loopGuardNotified) {
        thread.loopGuardNotified = true;
        results.push({
          type: "loop_guard",
          thread: thread.key,
          roomId: thread.roomId,
          threadId: thread.id,
          from: thread.loopGuard.from,
          to: thread.loopGuard.to,
        });
      }

      if (!thread.quiescent && this.#isQuiescent(thread, now)) {
        thread.quiescent = true;
        for (const [agentId, state] of thread.states) {
          if (state !== "error") thread.states.set(agentId, "idle");
        }
        results.push({ type: "quiescent", thread: thread.key });
      }
    }
    return results;
  }

  /** Mark a turn failed, release the floor, and let the queue continue. */
  failTurn(roomId, threadId, agentId, reason = "turn failed", { bus = false } = {}) {
    const thread = this.getThread(roomId, threadId);
    if (!thread) throw new Error(`unknown thread ${threadId}`);
    thread.states.set(agentId, "error");
    thread.quiescent = false;
    if (bus) {
      return { type: "turn_failed", thread: thread.key, agentId, reason, granted: null };
    }
    if (thread.floor.holder === agentId) this.#release(thread);
    return {
      type: "turn_failed",
      thread: thread.key,
      agentId,
      reason,
      granted: this.grantNext(roomId, threadId),
    };
  }

  attentionFor(agentId, message) {
    if (message.mentions?.includes(agentId)) return "direct_mention";
    if (message.senderKind === "unknown") return "ambient";
    if (message.intent === "task" && message.taskOwner === agentId) return "task_owner";
    if (message.replyTo) {
      const replied = this.#findMessage(message.roomId, message.threadId, message.replyTo);
      if (replied?.sender === agentId) return "reply";
      if (
        replied?.senderKind === "system" &&
        replied?.actor?.kind === "agent" &&
        replied.actor.id === agentId
      ) {
        return "reply";
      }
    }
    if (message.mentions?.length) return "room_mention";
    return "ambient";
  }

  #wakeForMessage(thread, message) {
    return this.#wakeDecisions(thread, message)
      .filter((decision) => decision.wake)
      .map((decision) => decision.agentId);
  }

  #wakeDecisions(thread, message) {
    const room = this.rooms.get(thread.roomId);
    if (!room) return [];
    if (thread.bounded) {
      return room.members
        .filter((memberId) => this.agents.get(memberId)?.kind === "agent" && memberId !== message.sender)
        .map((agentId) => ({ agentId, wake: false, reason: "thread_bounded" }));
    }
    const decisions = [];
    for (const memberId of room.members) {
      if (memberId === message.sender) continue;
      const agent = this.agents.get(memberId);
      if (agent?.kind !== "agent") continue;
      if (!this.#joinedAtOrBefore(room, memberId, message.createdAt ?? 0)) {
        decisions.push({ agentId: memberId, wake: false, reason: "not_joined" });
        continue;
      }
      const reason = this.#wakeReason(agent, message);
      decisions.push({ agentId: memberId, wake: reason === null, reason });
    }
    return decisions;
  }

  #wakeReason(agent, message) {
    if (this.rooms.get(message.roomId)?.paused) return "room_paused";
    if (agent.id === message.sender) return "sender";
    const attention = this.attentionFor(agent.id, message);
    if (message.senderKind === "unknown") {
      return attention === "direct_mention" ? null : "policy:unknown_sender";
    }
    switch (agent.wakePolicy) {
      case "all":
        return null;
      // Product default: every human message is evaluated by every agent; an
      // agent's own messages only wake others when explicitly addressed. This
      // keeps "agents decide whether to reply" without agent-to-agent chatter.
      case "human_all":
        return message.senderKind === "human" ||
          attention === "direct_mention" ||
          attention === "reply" ||
          attention === "task_owner"
          ? null
          : "policy:human_all";
      // Pointed address: @, task assignment, or a human replying to this
      // agent. Agent-to-agent replies only wake when they carry an explicit
      // @; a bare reply is an acknowledgement.
      case "mention_only":
        return attention === "direct_mention" ||
          attention === "task_owner" ||
          (attention === "reply" && message.senderKind === "human")
          ? null
          : "policy:mention_only";
      case "mention_or_reply":
        return attention === "direct_mention" || attention === "reply" || attention === "task_owner"
          ? null
          : "policy:mention_or_reply";
      case "ambient":
        return attention === "direct_mention" || attention === "reply" || attention === "task_owner"
          ? null
          : "policy:ambient";
      case "routed": {
        if (attention === "direct_mention" || attention === "reply" || attention === "task_owner")
          return null;
        if (message.senderKind !== "human") return "policy:routed";
        // If the human addressed someone explicitly, do not add a routed fallback.
        if (message.mentions?.length) return "policy:routed";
        const room = this.rooms.get(message.roomId);
        const routed = (room?.members ?? [])
          .filter((id) => this.agents.get(id)?.wakePolicy === "routed")
          .sort();
        return routed[0] === agent.id ? null : "policy:routed";
      }
      case "digest":
        return "policy:digest";
      default:
        return "policy:unknown";
    }
  }

  #isSubstantive(message) {
    if (message.intent === "pass") return false;
    const text = (message.text ?? "").trim().toLowerCase();
    if (!text && !["proposal", "decision", "task", "done", "object", "agree"].includes(message.intent))
      return false;
    if (["ok", "okay", "thanks", "thank you", "收到", "好的", "谢谢"].includes(text)) return false;
    return true;
  }

  #trackTaskOrQuestion(message, thread) {
    if (message.intent === "task" && message.taskId) thread.openTasks.add(message.taskId);
    if (message.intent === "done" && message.taskId) thread.openTasks.delete(message.taskId);
    if (message.intent === "question") thread.openQuestions.add(message.id);
    if (message.intent === "answer" && message.replyTo) thread.openQuestions.delete(message.replyTo);
    if (message.intent === "decision" && message.proposalId) {
      const p = this.proposals.get(message.proposalId);
      if (p) p.status = "accepted";
    }
  }

  #maybeCreateProposal(message, thread) {
    if (message.intent !== "proposal" || !message.proposalId) return;
    if (this.proposals.has(message.proposalId)) return;
    this.proposals.set(message.proposalId, {
      id: message.proposalId,
      threadKey: thread.key,
      roomId: thread.roomId,
      threadId: thread.id,
      proposer: message.sender,
      createdAt: this.now,
      deadlineAt: this.now + this.lazyConsensusMs,
      votes: new Map(),
      status: "open",
    });
  }

  #syncHumanFloor(message, thread) {
    if (thread.floor.human && thread.floor.holder === message.sender) {
      thread.floor.holder = null;
      thread.floor.human = false;
      thread.floor.expiresAt = null;
      thread.floor.leaseId = null;
      thread.mailbox.lease = null;
      thread.floor.version += 1;
      thread.interruptedBy = null;
    }
  }

  #enqueueCandidates(message, thread, deliveredTo) {
    // A human message starts a fresh chain. Agent messages may wake others by
    // mention, but only until the chain cap is reached.
    if (this.rooms.get(message.roomId)?.paused) return;
    if (thread.bounded) return;
    if (
      message.senderKind === "agent" &&
      this.maxAgentChain > 0 &&
      thread.agentChainDepth >= this.maxAgentChain
    )
      return;
    for (const memberId of deliveredTo) {
      const agent = this.agents.get(memberId);
      if (agent?.kind !== "agent") continue;
      const attention = this.attentionFor(memberId, message);
      if (attention === "reply" && message.senderKind === "agent" && agent.wakePolicy === "mention_only") {
        continue;
      }
      if (attention === "direct_mention" || attention === "reply" || attention === "task_owner") {
        if (message.senderKind === "agent" && this.#isHandoffLoop(thread, message.sender, memberId)) {
          thread.loopGuard = { from: message.sender, to: memberId, at: this.now };
          continue;
        }
        this.#enqueue(thread, {
          agentId: memberId,
          priority: attention === "task_owner" ? 1 : 0,
          enqueuedAt: this.now,
          reason: attention === "task_owner" ? "task_owner" : attention === "reply" ? "reply" : "mention",
          messageId: message.id,
        });
      }
    }
  }

  #isHandoffLoop(thread, from, to) {
    if (this.maxHandoffHops <= 0) return false;
    const windowStart = this.now - this.handoffWindowMs;
    thread.recentHandoffs = thread.recentHandoffs.filter((item) => item.at >= windowStart);
    const key = `${from}->${to}`;
    const count = thread.recentHandoffs.filter((item) => item.key === key).length;
    if (count >= this.maxHandoffHops) return true;
    thread.recentHandoffs.push({ key, at: this.now });
    return false;
  }

  #enqueue(thread, item) {
    const existing = thread.floor.queue.find((q) => q.agentId === item.agentId);
    if (existing) {
      if (item.priority < existing.priority) {
        existing.priority = item.priority;
        existing.reason = item.reason;
        existing.messageId = item.messageId;
      }
      return existing;
    }
    // The mailbox sequence is per-thread and monotonic. It lets a later
    // scheduler lane prove which queued item a lease was granted from.
    const entry = { ...item, seq: ++thread.mailbox.seq };
    thread.mailbox.enqueued += 1;
    thread.floor.queue.push(entry);
    return entry;
  }

  #release(thread) {
    thread.floor.holder = null;
    thread.floor.human = false;
    thread.floor.expiresAt = null;
    thread.floor.leaseId = null;
    thread.mailbox.lease = null;
    thread.floor.version += 1;
  }

  #appendAgentMessage(thread, agentId, payload, { bus = false } = {}) {
    const message = {
      id: payload.id ?? nextId("msg"),
      roomId: thread.roomId,
      threadId: thread.id,
      sender: agentId,
      senderKind: "agent",
      text: payload.text ?? "",
      intent: payload.intent ?? "chat",
      mentions: payload.mentions ?? [],
      replyTo: payload.replyTo,
      proposalId: payload.proposalId,
      taskId: payload.taskId,
      artifact: payload.artifact,
      ...(payload.msgtype && payload.msgtype !== "m.text" ? { msgtype: payload.msgtype } : {}),
      ...(payload.url ? { url: payload.url } : {}),
      ...(payload.fileInfo ? { fileInfo: payload.fileInfo } : {}),
      createdAt: this.now,
    };
    thread.version += 1;
    thread.messages.push(message);
    thread.quiescent = false;
    thread.agentChainDepth += 1;
    thread.agentMessages += 1;
    if (!thread.bounded && this.maxAgentMessages > 0 && thread.agentMessages >= this.maxAgentMessages) {
      thread.bounded = { reason: "max_agent_messages", at: this.now };
      thread.floor.queue.length = 0;
    }
    for (const memberId of this.rooms.get(thread.roomId).members) {
      thread.seenVersion.set(memberId, thread.version);
    }
    if (this.#isSubstantive(message)) thread.lastSubstantiveAt = this.now;
    this.#trackTaskOrQuestion(message, thread);
    this.#maybeCreateProposal(message, thread);
    if (!bus) {
      const deliveredTo = this.rooms.get(thread.roomId).members.filter((m) => m !== agentId);
      this.#enqueueCandidates(message, thread, deliveredTo);
    }
    return message;
  }

  #findMessage(roomId, threadId, id) {
    return this.getThread(roomId, threadId)?.messages.find((m) => m.id === id);
  }

  #joinedAtOrBefore(room, memberId, createdAt) {
    return (room.joinedAt?.get(memberId) ?? 0) <= createdAt;
  }

  #envelope(thread, agentId, trigger) {
    const agent = this.agents.get(agentId);
    const room = this.rooms.get(thread.roomId);
    const joinedAt = room?.joinedAt?.get(agentId) ?? 0;
    // Do not backfill room history from before this agent joined. Internal
    // self-check prompts are only visible to their target during that turn.
    const visible = thread.messages.filter(
      (m) =>
        (m.createdAt ?? 0) >= joinedAt &&
        (!["self_check", "automation"].includes(m.intent) || m.id === trigger?.id),
    );
    const recent = selectRecentMessages(visible, { maxCount: 30, maxChars: 8000 });
    const olderSummary = summarizeOlderMessages(
      visible.slice(0, Math.max(0, visible.length - recent.length)),
    );
    const threadRoot =
      thread.id !== "main"
        ? (this.getThread(thread.roomId, "main")?.messages.find((m) => m.id === thread.id) ?? null)
        : null;
    return {
      agentId,
      message: trigger,
      attention: trigger ? this.attentionFor(agentId, trigger) : "ambient",
      directMention: Boolean(trigger?.mentions?.includes(agentId)),
      roomContext:
        this.roomContextProvider?.({
          roomId: thread.roomId,
          threadId: thread.threadId ?? "main",
          agentId,
          // Current engine membership, not a control-plane store snapshot:
          // syncRoom/removeRoomMember already applied the latest changes.
          memberIds: room ? [...room.members] : [],
          membershipChanges: room?.membershipChanges ?? [],
          messages: visible,
        }) ?? null,
      recentMessages: recent,
      olderSummary,
      threadRoot,
      floor: {
        holder: thread.floor.holder,
        version: thread.floor.version,
        leaseId: thread.floor.leaseId,
      },
      policy: {
        speakMode: agent.speakMode,
        wakePolicy: agent.wakePolicy,
        canInvite: agent.canInvite,
        roles: agent.roles,
        domains: agent.domains,
      },
      budget: { tokensRemaining: Infinity, turnsRemaining: Infinity },
    };
  }

  #isQuiescent(thread, now) {
    if (thread.floor.holder) return false;
    if (thread.floor.queue.length > 0) return false;
    for (const state of thread.states.values()) {
      if (state === "thinking" || state === "working" || state === "waiting" || state === "error")
        return false;
    }
    if (thread.openTasks.size > 0 || thread.openQuestions.size > 0 || thread.pendingApprovals.size > 0)
      return false;
    for (const proposal of this.proposals.values()) {
      if (proposal.threadKey === thread.key && proposal.status === "open") return false;
    }
    if (now - thread.lastSubstantiveAt < this.quietWindowMs) return false;
    for (const memberId of this.rooms.get(thread.roomId).members) {
      const agent = this.agents.get(memberId);
      if (agent?.kind !== "agent") continue;
      if ((thread.seenVersion.get(memberId) ?? 0) < thread.version) return false;
    }
    return true;
  }

  vote(proposalId, agentId, vote) {
    const proposal = this.proposals.get(proposalId);
    if (!proposal) return { accepted: false, reason: "unknown proposal" };
    if (!["agree", "object", "abstain"].includes(vote)) return { accepted: false, reason: "bad vote" };
    proposal.votes.set(agentId, vote);
    if (vote === "object") proposal.status = "escalated";
    return { accepted: true };
  }

  evaluateProposal(proposalId, now = this.now) {
    const proposal = this.proposals.get(proposalId);
    if (!proposal || proposal.status !== "open") return null;
    if (now < proposal.deadlineAt) return null;
    const room = this.rooms.get(proposal.roomId);
    const active = room.members.filter((m) => this.agents.get(m)?.kind === "agent");
    const quorum = Math.max(1, Math.ceil(active.length / 2));
    const objects = [...proposal.votes.values()].filter((v) => v === "object").length;
    const agrees = [...proposal.votes.values()].filter((v) => v === "agree").length;
    if (objects > 0) {
      proposal.status = "escalated";
      return {
        type: "proposal_escalated",
        proposalId,
        escalation: this.resolveEscalation(this.threads.get(proposal.threadKey), proposal.proposer),
      };
    }
    const seenEnough = active.length >= quorum;
    if (seenEnough && agrees >= 0) {
      proposal.status = "accepted";
      return { type: "proposal_accepted", proposalId, rule: "lazy", agrees, quorum };
    }
    proposal.status = "escalated";
    return { type: "proposal_escalated", proposalId };
  }

  resolveEscalation(thread, proposerId) {
    if (!thread) return [];
    if (thread.taskOwner) return [thread.taskOwner];
    const room = this.rooms.get(thread.roomId);
    if (room?.facilitator) return [room.facilitator];
    const agent = this.agents.get(proposerId);
    if (agent?.owner) return [agent.owner];
    if (room?.admin) return [room.admin];
    return [];
  }

  whoCanHelp(topic) {
    return [...this.agents.values()]
      .filter((a) => a.kind === "agent" && (a.roles.includes(topic) || a.domains.includes(topic)))
      .map((a) => a.id);
  }

  canInvite(agentId, targetId, roomId) {
    const agent = this.agents.get(agentId);
    if (!agent || agent.kind !== "agent") return false;
    switch (agent.canInvite) {
      case "none":
        return false;
      case "allowlist":
        return agent.allowlist.includes(targetId);
      case "room":
        return Boolean(this.rooms.get(roomId)?.members.includes(targetId));
      case "approval":
        return "approval";
      default:
        return false;
    }
  }
}
