#!/usr/bin/env node
// Install/refresh role skills and onboarding manifests for existing agents.
// Usage: node scripts/sync-agent-onboarding.mjs --state <state.json> [--apply] [--agent <name>]
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";
import { ensureAgentOnboarding } from "../app/agent-onboarding.mjs";

export function syncAgentsOnboarding(state, { stateDir = null, agentName = null } = {}) {
  const agents = Array.isArray(state?.agents) ? state.agents : [];
  const changes = [];
  for (const agent of agents) {
    if (!agent || agent.status === "deleted") continue;
    if (agentName && agent.name !== agentName && agent.id !== agentName) continue;
    const home = agent.agentHome ?? (stateDir ? join(stateDir, "agents", agent.name) : null);
    if (!home) continue;
    const before = JSON.stringify(agent.onboarding ?? null);
    const onboarding = ensureAgentOnboarding(agent, { home, reason: "sync" });
    agent.onboarding = onboarding;
    if (JSON.stringify(onboarding) !== before) {
      changes.push({
        id: agent.id,
        name: agent.name,
        templateId: onboarding.templateId,
        templateVersion: onboarding.templateVersion,
        status: onboarding.status,
        missingSkills: onboarding.missingSkills ?? [],
      });
    }
  }
  return { state, changes };
}

function parseArgs(argv) {
  const args = { apply: false, state: null, agent: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--apply") args.apply = true;
    else if (arg === "--state") args.state = argv[++i] ?? null;
    else if (arg === "--agent") args.agent = argv[++i] ?? null;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.state) {
    console.error(
      "usage: node scripts/sync-agent-onboarding.mjs --state <state.json> [--apply] [--agent <name>]",
    );
    process.exit(2);
  }
  if (!existsSync(args.state)) {
    console.error(`state file not found: ${args.state}`);
    process.exit(1);
  }
  const state = JSON.parse(readFileSync(args.state, "utf8"));
  const { changes } = syncAgentsOnboarding(state, {
    stateDir: dirname(args.state),
    agentName: args.agent,
  });
  console.log(
    JSON.stringify(
      { apply: args.apply, state: args.state, changes: changes.length, summary: changes },
      null,
      2,
    ),
  );
  if (!args.apply) return;
  const backup = `${args.state}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  copyFileSync(args.state, backup);
  writeFileAtomic(args.state, JSON.stringify(state, null, 2) + "\n");
  console.log(`backup: ${backup}`);
  console.log(`updated: ${args.state}; restart or rebuild agent runtimes to inject onboarding/files`);
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, "/")}`) main();
