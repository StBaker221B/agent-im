// Control-plane side of the runtime-host turn protocol. The remote host owns
// the native process/session; this adapter only offers envelopes and forwards
// events to Gateway so Matrix sends/audit remain in the control plane.

export class RemoteHostRuntime {
  constructor({
    agentId,
    hostId,
    broker,
    hostStore = null,
    agentConfig = null,
    timeoutMs = 300_000,
    log = () => {},
  }) {
    if (!agentId || !hostId || !broker) throw new Error("RemoteHostRuntime requires agentId/hostId/broker");
    this.agentId = agentId;
    this.hostId = hostId;
    this.broker = broker;
    this.hostStore = hostStore;
    this.agentConfig = agentConfig;
    this.timeoutMs = timeoutMs;
    this.log = log;
  }

  capabilities() {
    return {
      streaming: true,
      interrupt: false,
      resume: false,
      // The control plane queues approval_response events in a durable outbox
      // (id + seq + ack/replay), but this adapter still does not block tool
      // execution: tools run in the host process and no round-trip gates them.
      // LEG-05 / LEG-09 remain until a host adapter really waits before running
      // a tool and applies the decision.
      approval: false,
      tools: false,
      multi_session: true,
    };
  }

  // Queue an approval_response for the host. The broker owns validation,
  // durable idempotency and ack/replay; the host drains it via
  // GET /api/hosts/:hostId/control-events (legacy poll, ?ack= or ?since=).
  // Execution is still host-side, so this is not a hard blocking gate.
  respondApproval({ turnId, approvalId, action, choice = null, reason = "" } = {}) {
    const result = this.broker.respondApproval({
      hostId: this.hostId,
      turnId,
      approvalId,
      action,
      choice,
      reason,
    });
    this.log(
      `[remote:${this.agentId}] approval_response ${approvalId} action=${action}${result.duplicate ? " duplicate" : ""}`,
    );
    return result;
  }

  async ensureSession(ctx) {
    return {
      key: `remote:${this.agentId}:${ctx.roomId}/${ctx.threadId}`,
      agentId: this.agentId,
      hostId: this.hostId,
    };
  }

  async *send(session, envelope) {
    if (this.hostStore && this.hostStore.get(this.hostId)?.status !== "online") {
      throw new Error(`runtime host offline: ${this.hostId}`);
    }
    const messageId = envelope?.message?.id ?? `${Date.now()}`;
    const turn = this.broker.offer({
      hostId: this.hostId,
      agentId: this.agentId,
      roomId: envelope?.message?.roomId ?? null,
      threadId: envelope?.message?.threadId ?? "main",
      turnId: `remote-${this.agentId}-${messageId}`,
      envelope,
      agentConfig: this.agentConfig,
      timeoutMs: this.timeoutMs,
    });
    this.log(`[remote:${this.agentId}] offered ${turn.turnId} to ${this.hostId}`);
    let ended = false;
    try {
      for await (const event of turn.events) {
        if (event.type === "error") {
          throw new Error(event.error ?? "runtime host turn failed");
        }
        if (event.type === "turn_end") ended = true;
        yield event;
      }
    } finally {
      if (!ended) turn.cancel();
    }
  }

  async resetSessions() {
    // Native sessions live on the host; a control-plane reset cannot reach them.
    return false;
  }

  async health() {
    return [{ key: `remote:${this.hostId}`, alive: true, pending: this.broker.pending(this.hostId) }];
  }

  async close() {}
}
