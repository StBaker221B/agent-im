// Control-plane side of peer-hosted agent execution.
//
// A paired node can execute an agent's runtime on its own machine. This
// runtime posts the turn to POST /api/peer/turn on the peer and streams the
// NDJSON events back to the local gateway. Identity/rooms/tasks remain on the
// control plane; cwd is always resolved by the executing node.

export class PeerRuntime {
  constructor({
    agentId,
    localNodeId,
    peer,
    agentConfig,
    toolGate = null,
    timeoutMs = 300_000,
    log = () => {},
    fetchImpl = fetch,
  } = {}) {
    if (!agentId) throw new Error("PeerRuntime requires agentId");
    if (!localNodeId) throw new Error("PeerRuntime requires localNodeId");
    if (!peer?.nodeId || !peer?.endpoint || !peer?.outboundToken) {
      throw new Error("PeerRuntime requires a paired peer with endpoint and token");
    }
    this.agentId = agentId;
    this.localNodeId = localNodeId;
    this.peer = peer;
    this.agentConfig = agentConfig ?? {};
    this.toolGate = toolGate;
    this.timeoutMs = timeoutMs;
    this.log = log;
    this.fetch = fetchImpl;
  }

  capabilities() {
    return {
      streaming: true,
      interrupt: false,
      resume: false,
      approval: Boolean(this.agentConfig.toolGate && this.toolGate?.url && this.toolGate?.token),
      tools: false,
      multi_session: true,
    };
  }

  async ensureSession(ctx) {
    return {
      key: `peer:${this.peer.nodeId}:${this.agentId}:${ctx.roomId}/${ctx.threadId}`,
      agentId: this.agentId,
      nodeId: this.peer.nodeId,
    };
  }

  async *send(session, envelope, execution = null) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(this.timeoutMs) || 300000));
    const turnId = `peer-${this.agentId}-${envelope?.message?.id ?? Date.now()}`;
    const taskId = execution?.taskId ?? envelope?.message?.taskId ?? envelope?.taskId ?? null;
    try {
      const res = await this.fetch(`${this.peer.endpoint}/api/peer/turn`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-AgentIM-Node": this.localNodeId,
          Authorization: `Bearer ${this.peer.outboundToken}`,
        },
        body: JSON.stringify({
          turnId,
          agentId: this.agentId,
          sessionKey: session?.key ?? null,
          taskId,
          agentConfig: { ...this.agentConfig, cwd: null },
          toolGate: this.agentConfig.toolGate ? this.toolGate : null,
          envelope,
        }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        const text = await res.text().catch(() => "");
        throw new Error(`peer turn failed: ${res.status} ${text.slice(0, 200)}`.trim());
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const parseLine = (line) => {
        const text = line.trim();
        if (!text) return null;
        const event = JSON.parse(text);
        if (event?.type === "error") throw new Error(event.error ?? "peer turn failed");
        return event;
      };
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index;
        while ((index = buffer.indexOf("\n")) >= 0) {
          const event = parseLine(buffer.slice(0, index));
          buffer = buffer.slice(index + 1);
          if (event) yield event;
        }
      }
      const tail = parseLine(buffer);
      if (tail) yield tail;
    } finally {
      clearTimeout(timer);
    }
  }

  async resetSessions() {
    // Native sessions live on the peer node.
    return false;
  }

  async health() {
    return [{ key: `peer:${this.peer.nodeId}`, alive: true }];
  }

  async close() {}
}
