// First-run web setup: create the host master account and a fresh data dir
// from the browser (without scripts/init-instance.mjs). Mirrors the same
// on-disk layout: state.json (with secret references), secrets.json, auth.json
// and empty stores/directories.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createMatrixAdmin } from "./matrix-admin.mjs";
import { AuthStore } from "./auth.mjs";
import { FileSecretStore } from "./secrets.mjs";
import { Store } from "./store.mjs";
import { TaskStore } from "./tasks.mjs";
import { GoalStore } from "./goals.mjs";
import { AutomationStore } from "./automations.mjs";
import { AutomationRunStore } from "./automation-runner.mjs";
import { TurnStore } from "./turns.mjs";
import { ApprovalStore } from "./approvals.mjs";
import { HostStore } from "./hosts.mjs";
import { IssueStore } from "./issues.mjs";
import { ArtifactStore } from "./artifacts.mjs";
import { MediaIndex } from "./media-index.mjs";

export const SETUP_USERNAME_RE = /^[a-z0-9][a-z0-9._=-]{1,63}$/;

export function validateSetupInput({ username, displayName, password } = {}) {
  const cleanUsername = String(username ?? "")
    .trim()
    .toLowerCase();
  if (!SETUP_USERNAME_RE.test(cleanUsername)) {
    throw Object.assign(
      new Error("username must be 2-64 chars: lowercase letters, digits, . _ = - (starting alphanumeric)"),
      { status: 400, code: "invalid_username" },
    );
  }
  const cleanDisplayName = String(displayName ?? "").trim() || cleanUsername;
  if (cleanDisplayName.length > 64) {
    throw Object.assign(new Error("display name must be at most 64 characters"), {
      status: 400,
      code: "invalid_display_name",
    });
  }
  const cleanPassword = String(password ?? "");
  if (cleanPassword.length < 8) {
    throw Object.assign(new Error("password must be at least 8 characters"), {
      status: 400,
      code: "invalid_password",
    });
  }
  return { username: cleanUsername, displayName: cleanDisplayName, password: cleanPassword };
}

async function fetchHomeserverServerName(homeserver, timeoutMs = 5000) {
  const errors = [];
  for (const path of ["/_matrix/key/v2/server", "/_synapse/admin/v1/server_version"]) {
    try {
      const res = await fetch(`${homeserver}${path}`, {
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
  throw Object.assign(new Error(`cannot verify homeserver server_name (${errors.join("; ")})`), {
    status: 502,
    code: "homeserver_unavailable",
  });
}

export async function initializeInstance({
  out,
  homeserver,
  serverName,
  username,
  displayName,
  password,
  registrationToken = "",
} = {}) {
  const input = validateSetupInput({ username, displayName, password });
  if (!out) throw new Error("initializeInstance requires out");
  if (existsSync(join(out, "state.json"))) {
    throw Object.assign(new Error("instance is already initialized"), {
      status: 409,
      code: "setup_already_completed",
    });
  }
  const existingAuth = new AuthStore({ dataDir: out });
  if (existingAuth.userCount > 0) {
    throw Object.assign(new Error("instance is already initialized"), {
      status: 409,
      code: "setup_already_completed",
    });
  }
  const actualServerName = await fetchHomeserverServerName(homeserver);
  if (actualServerName !== serverName) {
    throw Object.assign(
      new Error(`homeserver server_name "${actualServerName}" does not match expected "${serverName}"`),
      { status: 502, code: "server_name_mismatch" },
    );
  }
  const admin = createMatrixAdmin({ homeserver, registrationToken });
  let identity;
  try {
    identity = await admin.registerOrLogin({ username: input.username, password: input.password });
  } catch (err) {
    throw Object.assign(new Error(`Matrix registration failed: ${err.message}`), {
      status: 502,
      code: "matrix_register_failed",
    });
  }
  await admin.setDisplayName(identity.accessToken, identity.userId, input.displayName).catch(() => {});
  if (identity.userId.split(":")[1] !== serverName) {
    throw Object.assign(
      new Error(`homeserver user id ${identity.userId} does not match server name ${serverName}`),
      { status: 502, code: "server_name_mismatch" },
    );
  }

  mkdirSync(out, { recursive: true });
  const secretStore = new FileSecretStore({ path: join(out, "secrets.json") });
  secretStore.set("human.accessToken", identity.accessToken);
  secretStore.set("human.password", input.password);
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
      name: input.username,
      displayName: input.displayName,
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
    username: input.username,
    password: input.password,
    displayName: input.displayName,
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
  if (validated.agents.length || validated.rooms.length) {
    throw new Error("fresh instance is not empty");
  }
  const authCheck = new AuthStore({ dataDir: out });
  if (authCheck.listUsers().length !== 1) throw new Error("fresh auth must contain exactly one user");
  return {
    id: identity.userId,
    username: input.username,
    displayName: input.displayName,
  };
}
