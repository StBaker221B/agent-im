// Host-side experience wiring for R-KNOWLEDGE-01 S2.
// Constructs/owns per-agent ExperienceService instances behind the global
// AGENT_IM_LEARNING kill switch. Disabled mode creates no files (the S1
// service itself is lazy/read-only when disabled) and all triggers are no-ops.

import { join } from "node:path";
import { ExperienceService } from "./agent-experience.mjs";

function normalizeAudit(audit) {
  if (typeof audit === "function") return audit;
  if (audit && typeof audit.write === "function") return (entry) => audit.write(entry);
  return () => {};
}

export function createExperienceRuntime({
  dataDir,
  store,
  audit = null,
  now = () => Date.now(),
  tasks = null,
  agentHomeFor = null,
  enabled = process.env.AGENT_IM_LEARNING === "1",
  issues = null,
  issueStore = null,
  rotation = undefined,
  log = null,
} = {}) {
  const featureOn = Boolean(enabled);
  const auditFn = normalizeAudit(audit);
  const issuesFn =
    typeof issues === "function"
      ? issues
      : issueStore && typeof issueStore.create === "function"
        ? (issue) => {
            const severity = ["low", "medium", "high", "critical"].includes(issue?.severity)
              ? issue.severity
              : "high";
            const code = String(issue?.code ?? "experience_issue").slice(0, 80);
            const agentId = issue?.agentId ?? null;
            issueStore.create({
              source: "experience",
              severity,
              message: String(issue?.message ?? "experience ledger issue").slice(0, 400),
              details: {
                code,
                agentId,
                fingerprint: `${agentId ?? "agent"}:${code}`,
              },
            });
          }
        : null;
  const services = new Map();
  const resolveHome =
    typeof agentHomeFor === "function"
      ? agentHomeFor
      : (agentId) => {
          const agent = store?.agent?.(agentId);
          if (!agent) return null;
          if (agent.agentHome) return agent.agentHome;
          const name =
            agent.name ??
            String(agentId ?? "")
              .replace(/^@/, "")
              .split(":")[0];
          return name ? join(dataDir, "agents", name) : null;
        };
  const roomKinds = () => {
    const out = {};
    for (const room of store?.rooms ?? []) {
      if (room?.id) out[room.id] = room.kind ?? "group";
    }
    return out;
  };
  const taskList = () => {
    if (typeof tasks === "function") return tasks() ?? [];
    return Array.isArray(tasks) ? tasks : [];
  };
  const agents = () => store?.agents ?? [];
  const serviceFor = (agentId) => {
    if (!agentId) return null;
    const existing = services.get(agentId);
    if (existing) return existing;
    const home = resolveHome(agentId);
    if (!home) return null;
    const service = new ExperienceService({
      agentId,
      agentHome: home,
      now,
      audit: auditFn,
      isEnabled: () => featureOn,
      issues: issuesFn,
      agents,
      roomKinds,
      tasks: taskList,
      rotation,
    });
    services.set(agentId, service);
    return service;
  };
  const disabledResult = () => ({ skipped: true, reason: "learning_disabled" });
  if (featureOn) {
    for (const agent of store?.agents ?? []) {
      if (agent && agent.status !== "deleted") serviceFor(agent.id);
    }
  }
  return {
    enabled: featureOn,
    isEnabled: () => featureOn,
    services,
    serviceFor,
    agentHomeFor: resolveHome,
    async observeHandoff(options = {}) {
      if (!featureOn) return disabledResult();
      const agentId = options.agentId ?? store?.agent?.(options.agentId)?.id ?? options.agentId;
      const service = serviceFor(agentId);
      if (!service) return { skipped: true, reason: "agent_not_found" };
      return service.observeHandoff(options);
    },
    async observeTaskOutcome(options = {}) {
      if (!featureOn) return disabledResult();
      const agentId = options.agentId ?? options.task?.owner;
      if (!agentId || !store?.agent?.(agentId)) return { skipped: true, reason: "agent_not_found" };
      const service = serviceFor(agentId);
      if (!service) return { skipped: true, reason: "agent_not_found" };
      return service.observeTaskOutcome({ ...options, agentId });
    },
    async observeVerification(options = {}) {
      if (!featureOn) return disabledResult();
      const agentId = options.agentId ?? options.task?.owner;
      const agent = agentId ? store?.agent?.(agentId) : null;
      if (!agent || agent.status === "deleted") {
        return { skipped: true, reason: "not_agent" };
      }
      const service = serviceFor(agentId);
      if (!service) return { skipped: true, reason: "agent_not_found" };
      return service.observeVerification({ ...options, agentId });
    },
    snapshot(agentId, options = {}) {
      const service = serviceFor(agentId);
      if (!service) return null;
      return service.snapshot(options);
    },
    list(agentId, options = {}) {
      const service = serviceFor(agentId);
      if (!service) return null;
      return service.list(options);
    },
    stats(agentId) {
      const service = serviceFor(agentId);
      if (!service) return null;
      return service.stats();
    },
    close() {
      services.clear();
    },
    log,
  };
}
