#!/usr/bin/env node
// One-time migration for legacy agent configs after context-governance defaults
// changed (2026-12-19): enable autoHandoff, derive contextWindow from model,
// set autoHandoffPercent to the new default 0.75, and optionally resume agents
// paused only for the maintenance stop.
//
// Usage:
//   node scripts/migrate-agent-config.mjs --state <state.json> [--apply]
//     [--include-general] [--resume-paused]
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";
import { contextWindowForModel } from "../app/context-guard.mjs";
import { defaultModelForRuntime } from "../app/model-pricing.mjs";

export const DEFAULT_GENERAL_TEST_AGENTS = new Set([
  "claude-general",
  "codex-general",
  "hermes-general",
  "dsh-general",
]);

export function migrateAgentConfig(state, { includeGeneral = false, resumePaused = false } = {}) {
  const changes = [];
  const agents = Array.isArray(state?.agents) ? state.agents : [];
  for (const agent of agents) {
    if (!agent || agent.status === "deleted") continue;
    if (resumePaused && agent.status === "paused") {
      agent.status = "active";
      changes.push({ id: agent.id, name: agent.name, field: "status", from: "paused", to: "active" });
    }
    if (agent.runtime === "script") continue;
    if (!includeGeneral && DEFAULT_GENERAL_TEST_AGENTS.has(agent.name)) continue;
    const model = agent.model || defaultModelForRuntime(agent.runtime);
    const derivedWindow = contextWindowForModel(model);
    if (!(Number(agent.contextWindow) > 0)) {
      const from = agent.contextWindow;
      agent.contextWindow = derivedWindow;
      changes.push({ id: agent.id, name: agent.name, field: "contextWindow", from, to: derivedWindow });
    }
    if (agent.autoHandoff === false || agent.autoHandoff === undefined) {
      const from = agent.autoHandoff;
      agent.autoHandoff = true;
      changes.push({ id: agent.id, name: agent.name, field: "autoHandoff", from, to: true });
    }
    const oldPercent = Number(agent.autoHandoffPercent);
    if (!Number.isFinite(oldPercent) || Math.abs(oldPercent - 0.9) < 1e-9) {
      agent.autoHandoffPercent = 0.75;
      changes.push({
        id: agent.id,
        name: agent.name,
        field: "autoHandoffPercent",
        from: agent.autoHandoffPercent === 0.75 ? 0.9 : oldPercent,
        to: 0.75,
      });
    }
  }
  return { state, changes };
}

function parseArgs(argv) {
  const args = { apply: false, includeGeneral: false, resumePaused: false, state: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--apply") args.apply = true;
    else if (arg === "--include-general") args.includeGeneral = true;
    else if (arg === "--resume-paused") args.resumePaused = true;
    else if (arg === "--state") args.state = argv[++i] ?? null;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.state) {
    console.error(
      "usage: node scripts/migrate-agent-config.mjs --state <state.json> [--apply] [--include-general] [--resume-paused]",
    );
    process.exit(2);
  }
  if (!existsSync(args.state)) {
    console.error(`state file not found: ${args.state}`);
    process.exit(1);
  }
  const state = JSON.parse(readFileSync(args.state, "utf8"));
  const beforeAgent = state.agents?.find((agent) => agent.name === "claude-general");
  const { changes } = migrateAgentConfig(state, {
    includeGeneral: args.includeGeneral,
    resumePaused: args.resumePaused,
  });
  const summary = changes.reduce((acc, item) => {
    const key = `${item.name}:${item.field}:${String(item.from)}->${String(item.to)}`;
    acc[key] = (acc[key] ?? 0) + 1;
    return acc;
  }, {});
  console.log(
    JSON.stringify({ apply: args.apply, state: args.state, changes: changes.length, summary }, null, 2),
  );
  if (!args.apply) return;
  const backup = `${args.state}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  copyFileSync(args.state, backup);
  // Sanity check: exclude-general must leave the four general test agents alone.
  if (!args.includeGeneral && beforeAgent) {
    const after = state.agents?.find((agent) => agent.name === "claude-general");
    if (JSON.stringify(beforeAgent) !== JSON.stringify(after)) {
      throw new Error("general test agent changed unexpectedly");
    }
  }
  writeFileAtomic(args.state, JSON.stringify(state, null, 2) + "\n");
  console.log(`backup: ${backup}`);
  console.log(`updated: ${args.state}`);
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, "/")}`) main();
