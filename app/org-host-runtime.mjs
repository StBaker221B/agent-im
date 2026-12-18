// Control-plane side of org-host agent execution over the decentralized
// org-network signed host API. Identity, rooms, tasks and audit remain on the
// creating host; the selected org host executes the runtime and owns the
// workspace/cwd it creates locally.

export class OrgHostRuntime {
  constructor({
    agentId,
    targetHostId,
    getOrgHost = null,
    orgHost = null,
    agentConfig = {},
    timeoutMs = 300_000,
    log = () => {},
  } = {}) {
    if (!agentId) throw new Error("OrgHostRuntime requires agentId");
    if (!targetHostId) throw new Error("OrgHostRuntime requires targetHostId");
    this.agentId = agentId;
    this.targetHostId = targetHostId;
    this.getOrgHost = getOrgHost ?? (() => orgHost);
    this.agentConfig = agentConfig ?? {};
    this.timeoutMs = timeoutMs;
    this.log = log;
  }

  capabilities() {
    return {
      streaming: true,
      interrupt: false,
      resume: false,
      approval: false,
      tools: false,
      multi_session: true,
    };
  }

  async ensureSession(ctx) {
    return {
      key: `org:${this.targetHostId}:${this.agentId}:${ctx.roomId}/${ctx.threadId}`,
      agentId: this.agentId,
      hostId: this.targetHostId,
    };
  }

  async *send(session, envelope, execution = null) {
    const orgHost = this.getOrgHost?.();
    if (!orgHost) throw new Error("org network is not available");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(this.timeoutMs) || 300000));
    const turnId = `org-${this.agentId}-${envelope?.message?.id ?? Date.now()}`;
    const taskId = execution?.taskId ?? envelope?.message?.taskId ?? envelope?.taskId ?? null;
    try {
      const res = await orgHost.signedFetchTo(this.targetHostId, "/api/net/exec/turn", {
        method: "POST",
        body: {
          turnId,
          agentId: this.agentId,
          sessionKey: session?.key ?? null,
          taskId,
          agentConfig: { ...this.agentConfig, cwd: null },
          envelope,
        },
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        const text = await res.text().catch(() => "");
        throw new Error(
          `org host turn failed (${this.targetHostId}): ${res.status} ${text.slice(0, 240)}`.trim(),
        );
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const parseLine = (line) => {
        const text = line.trim();
        if (!text) return null;
        const event = JSON.parse(text);
        if (event?.type === "error") throw new Error(event.error ?? "org host turn failed");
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
    // Native sessions live on the executing org host.
    return false;
  }

  async health() {
    const orgHost = this.getOrgHost?.();
    const target = orgHost?.sharedHost?.(this.targetHostId) ?? null;
    return [{ key: `org:${this.targetHostId}`, alive: Boolean(target), target: target?.name ?? null }];
  }

  async close() {}
}
