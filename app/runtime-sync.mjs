// Per-agent FIFO runtime configuration sync (R-DECISION-INVALIDATE-01 §5.3.2).
//
// The control plane is the only writer of agent configuration. Every runtime
// update goes through this queue: one host.updateAgent call in flight per
// agent, snapshots read from the latest store state inside the job, and a
// monotonic agent.runtimeRevision checked after each await so a slow older
// snapshot can never win over a newer revoke/grant.

function cloneAgent(agent) {
  if (typeof structuredClone === "function") {
    try {
      return structuredClone(agent);
    } catch {
      // fall through to JSON clone for records with non-cloneable values
    }
  }
  return JSON.parse(JSON.stringify(agent));
}

export function createRuntimeSyncQueue({ store, host, writeAudit = null, maxRounds = 8 } = {}) {
  if (!store) throw new Error("RuntimeSyncQueue requires store");
  if (!host || typeof host.updateAgent !== "function") {
    throw new Error("RuntimeSyncQueue requires host.updateAgent");
  }
  const rounds = Math.max(1, Number(maxRounds) || 8);
  const chains = new Map();
  const inFlight = new Map();

  const audit = (entry) => {
    try {
      writeAudit?.(entry);
    } catch {
      // audit is best-effort here; never mask the sync result
    }
  };

  const auditEntriesFor = (agentId, entries, reason) => {
    const seen = new Set();
    for (const entry of entries) {
      // One skipped audit per entry is fine, but avoid duplicate noise when
      // several entries share the same tool/room/message.
      const key = `${entry.tool ?? ""}|${entry.roomId ?? ""}|${entry.messageId ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      audit({
        kind: "decision_runtime_sync_skipped",
        agentId,
        tool: entry.tool ?? null,
        roomId: entry.roomId ?? null,
        messageId: entry.messageId ?? null,
        reason,
      });
    }
  };

  const handleMissingAgent = (agentId, entries) => {
    if (entries.length) {
      auditEntriesFor(agentId, entries, "agent_missing");
      store.clearDecisionOutbox(entries.map((entry) => entry.id));
    }
    return { state: "agent_missing" };
  };

  const handleConverged = (agentId, agent, revision) => {
    const entries = store.runtimeSyncEntriesFor(agentId);
    const toClear = entries.filter((entry) => (Number(entry.minRevision) || 0) <= revision);
    if (toClear.length) {
      const revoked = toClear.filter(
        (entry) => entry.tool && !(agent.approvedTools ?? []).includes(entry.tool),
      );
      if (revoked.length) auditEntriesFor(agentId, revoked, "tool_revoked");
      store.clearDecisionOutbox(toClear.map((entry) => entry.id));
    }
    return { state: "converged", revision };
  };

  async function drainAgent(agentId) {
    for (let round = 1; round <= rounds; round += 1) {
      const agent = store.agent(agentId);
      if (!agent || agent.status === "deleted") {
        return handleMissingAgent(agentId, store.runtimeSyncEntriesFor(agentId));
      }
      const rev = Number(agent.runtimeRevision) || 0;
      // Deep snapshot so in-place store mutations during the await cannot
      // change what the host receives for this round.
      const snapshot = cloneAgent(agent);
      try {
        await host.updateAgent(snapshot);
      } catch (err) {
        const entries = store.runtimeSyncEntriesFor(agentId);
        const entry = entries.find((item) => (Number(item.minRevision) || 0) <= rev) ?? entries[0] ?? null;
        audit({
          kind: "decision_outbox_apply_failed",
          op: "runtime_sync",
          agentId,
          tool: entry?.tool ?? null,
          roomId: entry?.roomId ?? null,
          messageId: entry?.messageId ?? null,
          error: String(err?.message ?? err),
        });
        return { state: "error" };
      }
      const latest = store.agent(agentId);
      if (!latest || latest.status === "deleted") {
        return handleMissingAgent(agentId, store.runtimeSyncEntriesFor(agentId));
      }
      if ((Number(latest.runtimeRevision) || 0) === rev) {
        return handleConverged(agentId, latest, rev);
      }
      // Store changed while host.updateAgent was in flight (revoke/regrant or
      // another config change): loop and push the newest snapshot.
    }
    const latest = store.agent(agentId);
    audit({
      kind: "decision_runtime_sync_still_dirty",
      agentId,
      revision: Number(latest?.runtimeRevision) || 0,
      rounds,
    });
    return { state: "still_dirty" };
  }

  function schedule(agentId, { source: _source = "schedule" } = {}) {
    if (!agentId) return Promise.resolve({ state: "agent_missing" });
    const previous = chains.get(agentId) ?? Promise.resolve();
    inFlight.set(agentId, (inFlight.get(agentId) ?? 0) + 1);
    const run = previous
      .catch(() => {})
      .then(() => drainAgent(agentId))
      .catch((err) => {
        const entries = store.runtimeSyncEntriesFor(agentId);
        audit({
          kind: "decision_outbox_apply_failed",
          op: "runtime_sync",
          agentId,
          tool: entries[0]?.tool ?? null,
          roomId: entries[0]?.roomId ?? null,
          messageId: entries[0]?.messageId ?? null,
          error: String(err?.message ?? err),
        });
        return { state: "error" };
      });
    const tracked = run.finally(() => {
      const left = (inFlight.get(agentId) ?? 1) - 1;
      if (left <= 0) inFlight.delete(agentId);
      else inFlight.set(agentId, left);
      if (chains.get(agentId) === tracked) chains.delete(agentId);
    });
    chains.set(agentId, tracked);
    return tracked;
  }

  async function drainPending() {
    const agentIds = [
      ...new Set((store.decisionOutbox.runtimeSync ?? []).map((entry) => entry.agentId).filter(Boolean)),
    ];
    const agents = {};
    let pendingWork = false;
    for (const agentId of agentIds) {
      const result = await schedule(agentId, { source: "drain" });
      agents[agentId] = result;
      if (result.state === "error" || result.state === "still_dirty") pendingWork = true;
    }
    return { agents, pending: pendingWork };
  }

  function pending(agentId) {
    return inFlight.get(agentId) ?? 0;
  }

  return { schedule, drainPending, pending };
}
