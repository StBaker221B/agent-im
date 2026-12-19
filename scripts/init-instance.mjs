// Create a fresh instance data directory against an existing Matrix server.
// This is the missing first-run step for a clean deployment: register/login the
// human admin, store its Matrix token, and create empty state/auth/stores
// without importing any pilot agents, rooms, users or tasks.
//
//   node scripts/init-instance.mjs --homeserver http://127.0.0.1:8008 \
//     --server-name localhost --username <admin-user> --password '<password>' \
//     --registration-token '<matrix token>' --out dist/fresh-data

import "../engine/src/config.mjs";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createMatrixAdmin } from "../app/matrix-admin.mjs";
import { AuthStore } from "../app/auth.mjs";
import { FileSecretStore } from "../app/secrets.mjs";
import { Store } from "../app/store.mjs";
import { TaskStore } from "../app/tasks.mjs";
import { GoalStore } from "../app/goals.mjs";
import { AutomationStore } from "../app/automations.mjs";
import { AutomationRunStore } from "../app/automation-runner.mjs";
import { TurnStore } from "../app/turns.mjs";
import { ApprovalStore } from "../app/approvals.mjs";
import { HostStore } from "../app/hosts.mjs";
import { IssueStore } from "../app/issues.mjs";
import { ArtifactStore } from "../app/artifacts.mjs";
import { MediaIndex } from "../app/media-index.mjs";

const args = process.argv.slice(2);
const value = (name, fallback = "") => {
  const index = args.indexOf(`--${name}`);
  return index >= 0
    ? args[index + 1]
    : (process.env[`AGENT_IM_${name.toUpperCase().replaceAll("-", "_")}`] ?? fallback);
};
const homeserver = String(value("homeserver", "http://127.0.0.1:8008")).replace(/\/+$/, "");
const serverName = String(value("server-name", "localhost"));
const username = String(value("username", "")).trim().toLowerCase();
const password = String(value("password", ""));
const displayName = String(value("display-name", username));
const registrationToken = String(value("registration-token", ""));
const out = resolve(value("out", "dist/fresh-data"));

async function fetchHomeserverServerName(hs, timeoutMs = 5000) {
  const errors = [];
  for (const path of ["/_matrix/key/v2/server", "/_synapse/admin/v1/server_version"]) {
    try {
      const res = await fetch(`${hs}${path}`, {
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        errors.push(`${path}: HTTP ${res.status}`);
        continue;
      }
      const data = await res.json();
      const found = String(data?.server_name ?? "").trim();
      if (found) return found;
      errors.push(`${path}: response has no server_name`);
    } catch (err) {
      errors.push(`${path}: ${err.message}`);
    }
  }
  throw new Error(
    `cannot verify homeserver server_name before registration (${errors.join("; ")}). ` +
      `Query it with: curl -s ${hs}/_matrix/key/v2/server (or /_synapse/admin/v1/server_version)`,
  );
}

if (!password) throw new Error("--password (or AGENT_IM_PASSWORD) is required");
if (!username) throw new Error("--username (or AGENT_IM_USERNAME) is required");
if (existsSync(out) && !args.includes("--force")) {
  throw new Error(`output exists: ${out}; use --force to replace`);
}

// Fail before touching registration: never register a user against the wrong
// homeserver just because --server-name was left at the localhost default.
const actualServerName = await fetchHomeserverServerName(homeserver);
if (actualServerName !== serverName) {
  throw new Error(
    `homeserver server_name "${actualServerName}" does not match --server-name "${serverName}"; ` +
      `refusing before registering any user. Query it with: curl -s ${homeserver}/_matrix/key/v2/server; ` +
      `for an authorized shared production Tuwunel pass --server-name ${actualServerName}.`,
  );
}

const admin = createMatrixAdmin({ homeserver, registrationToken });
const identity = await admin.registerOrLogin({ username, password });
await admin.setDisplayName(identity.accessToken, identity.userId, displayName);
if (identity.userId.split(":")[1] !== serverName) {
  throw new Error(`homeserver user id ${identity.userId} does not match server name ${serverName}`);
}

mkdirSync(out, { recursive: true });
const secretStore = new FileSecretStore({ path: join(out, "secrets.json") });
secretStore.set("human.accessToken", identity.accessToken);
secretStore.set("human.password", password);
if (registrationToken) secretStore.set("matrix.registrationToken", registrationToken);

const policy = {
  agentRooms: "open",
  agentContact: "open",
  approval: {
    mode: "high_risk",
    requesterFallback: "leader",
    highRiskApprover: "human",
    offline: "wait",
    timeoutMs: 600000,
    timeoutAction: "pause",
    alwaysAllowScope: "room",
    alwaysAllowTtlMs: 604800000,
  },
  operator: {
    roomId: null,
    webhookUrl: null,
    webhookType: "generic",
    email: null,
    weeklyDigest: "mon 09:00",
  },
};
const state = {
  version: 1,
  createdAt: new Date().toISOString(),
  homeserver,
  serverName,
  human: {
    id: identity.userId,
    name: username,
    displayName,
    tenantId: "default",
    secrets: { accessToken: "human.accessToken", password: "human.password" },
  },
  agents: [],
  rooms: [],
  policy,
  registrationTokenRef: registrationToken ? "matrix.registrationToken" : null,
  workspaces: [],
  teams: [],
};
writeFileSync(join(out, "state.json"), JSON.stringify(state, null, 2) + "\n");

const auth = new AuthStore({ dataDir: out });
auth.ensureAdmin({
  id: identity.userId,
  username,
  password,
  displayName,
  tenantId: "default",
});

new TaskStore(join(out, "tasks.json"));
new GoalStore(join(out, "goals.json"));
new AutomationStore(join(out, "automations.json"));
new AutomationRunStore(join(out, "automation-runs.json"));
new TurnStore(join(out, "turns.json"));
new ApprovalStore({ path: join(out, "approvals.json") });
new HostStore({ path: join(out, "hosts.json") });
new IssueStore({ path: join(out, "issues.json") });
new ArtifactStore({ path: join(out, "artifacts.json") });
new MediaIndex({ path: join(out, "media-index.json") });
writeFileSync(
  join(out, "gateway-state.json"),
  JSON.stringify({ since: {}, lastTs: 0, processed: [] }, null, 2) + "\n",
);
for (const dir of ["agents", "teams", "media", "backups"]) mkdirSync(join(out, dir), { recursive: true });

const validated = new Store({ dataDir: out, secretStore });
if (validated.agents.length || validated.rooms.length) throw new Error("fresh instance is not empty");
const authCheck = new AuthStore({ dataDir: out });
if (authCheck.listUsers().length !== 1) throw new Error("fresh auth must contain exactly one admin");
console.log(`fresh instance: ${out}`);
console.log(`human=${identity.userId} admin=${username} agents=0 rooms=0 users=1`);
console.log("No pilot agents/rooms/users/tasks were copied.");
