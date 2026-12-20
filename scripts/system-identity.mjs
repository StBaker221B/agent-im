// Provision and recover the Agent IM system control identity.
// Credentials are written only to FileSecretStore (system.accessToken /
// system.password / system.pending) and are never printed or logged.

import "../engine/src/config.mjs";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createMatrixAdmin } from "../app/matrix-admin.mjs";
import { FileSecretStore } from "../app/secrets.mjs";
import { Store, dataDir as defaultDataDir } from "../app/store.mjs";
import {
  defaultSystemDisplayName,
  normalizePendingRotation,
  resolveSystemLocalpart,
  rotationRecoveryPlan,
  validateSystemIdentityConfig,
  validateSystemLocalpart,
} from "../app/system-identity.mjs";

const PENDING_REF = "system.pending";

function randomPassword() {
  return randomBytes(24).toString("base64url");
}

function argValue(argv, name, fallback = "") {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 && argv[index + 1] !== undefined ? argv[index + 1] : fallback;
}

function hasFlag(argv, name) {
  return argv.includes(`--${name}`);
}

function appendAudit(audit, entry) {
  if (typeof audit === "function") return audit(entry);
  if (audit && typeof audit.write === "function") return audit.write(entry);
  return null;
}

function writeAudit(dataDir, entry) {
  try {
    writeFileSync(
      join(dataDir, "audit.jsonl"),
      `${JSON.stringify({ ts: new Date().toISOString(), tenantId: "default", ...entry })}\n`,
      { flag: "a" },
    );
  } catch {
    // audit must not mask the primary command result
  }
}

function ensureSystemIdentity(store) {
  const state = store.state ?? store;
  if (!state.systemIdentity?.id) {
    throw Object.assign(new Error("system identity is not initialized; run init first"), {
      code: "system_identity_not_configured",
    });
  }
  const validated = validateSystemIdentityConfig({
    id: state.systemIdentity.id,
    localpart: state.systemIdentity.localpart,
  });
  return { state, system: state.systemIdentity, validated };
}

function setSecretRefs(secretStore, system) {
  if (!secretStore) throw new Error("secret store is required for system identity credentials");
  system.secrets = system.secrets ?? {};
  secretStore.set("system.accessToken", system.accessToken);
  system.secrets.accessToken = "system.accessToken";
  if (system.password) {
    secretStore.set("system.password", system.password);
    system.secrets.password = "system.password";
  }
}

function commitRotation(store, secretStore, system, pending) {
  const next = normalizePendingRotation(pending);
  system.accessToken = next.accessToken;
  if (next.mode !== "rotate_token") system.password = next.password;
  setSecretRefs(secretStore, system);
  secretStore.delete(PENDING_REF);
  system.updatedAt = new Date().toISOString();
  store.save();
  return next;
}

async function logoutAndVerify(admin, token, expectedSystemId) {
  if (!token) return false;
  await admin.logout(token);
  const who = await admin.whoami(token);
  if (who?.user_id === expectedSystemId) {
    throw new Error("old token is still accepted after logout");
  }
  return true;
}

async function cleanupDevices(admin, token, keepDeviceId) {
  const devices = (await admin.devices(token)) ?? [];
  let revoked = 0;
  for (const device of devices) {
    const deviceId = typeof device === "string" ? device : device?.device_id;
    if (!deviceId || deviceId === keepDeviceId) continue;
    await admin.deleteDevice(token, deviceId);
    revoked += 1;
  }
  return revoked;
}

async function stagePending(secretStore, pending) {
  secretStore.set(PENDING_REF, JSON.stringify(pending));
}

async function runInit({ store, secretStore, admin, args, env, log, audit }) {
  const state = store.state ?? store;
  const existing = state.systemIdentity;
  const serverName = state.serverName ?? "";
  const nodeName = env.AGENT_IM_NODE_NAME || serverName || "node";
  const requestedLocalpart = hasFlag(args, "localpart") ? argValue(args, "localpart") : "";
  const localpart = validateSystemLocalpart(
    requestedLocalpart ||
      resolveSystemLocalpart({
        nodeName,
        sharedHomeserver: /^(1|true|yes)$/i.test(String(env.AGENT_IM_SYSTEM_SHARED_HOMESERVER ?? "")),
        env,
      }),
  );
  if (existing?.id) {
    const current = validateSystemIdentityConfig({ id: existing.id, localpart: existing.localpart });
    if (current.localpart !== localpart) {
      throw new Error(
        `system identity already exists as ${existing.id}; refusing to replace with localpart ${localpart}`,
      );
    }
    const password = secretStore?.get("system.password") || existing.password;
    if (!password) throw new Error("existing system identity has no saved password; use reset");
    const session = await admin.login({ username: localpart, password });
    if (!session?.access_token || session.user_id !== existing.id) {
      throw new Error(`login failed for existing system identity ${existing.id}; refusing to take it over`);
    }
    existing.accessToken = session.access_token;
    existing.password = password;
    setSecretRefs(secretStore, existing);
    existing.updatedAt = new Date().toISOString();
    store.save();
    appendAudit(audit, { kind: "control_identity_provisioned", systemId: existing.id, reused: true });
    log(`system identity: ${existing.id} (${existing.displayName || localpart})`);
    return { systemId: existing.id, displayName: existing.displayName, reused: true };
  }
  if (!serverName) throw new Error("state.serverName is required to provision system identity");
  const displayName =
    argValue(args, "display-name", "") ||
    existing?.displayName ||
    defaultSystemDisplayName({
      hostName: /^(1|true|yes)$/i.test(String(env.AGENT_IM_SYSTEM_SHARED_HOMESERVER ?? "")) ? nodeName : "",
      env,
    });
  const password = randomPassword();
  const registered = await admin.register({ username: localpart, password });
  if (!registered?.user_id || !registered?.access_token) {
    throw new Error(`cannot register ${localpart} (account may already exist); refusing to take it over`);
  }
  const expectedId = `@${localpart}:${serverName}`;
  if (registered.user_id !== expectedId) {
    throw new Error(
      `registered system id ${registered.user_id} does not match expected ${expectedId} (check serverName/localpart)`,
    );
  }
  await admin.setDisplayName(registered.access_token, registered.user_id, displayName);
  state.systemIdentity = {
    version: 1,
    id: registered.user_id,
    localpart,
    displayName,
    enabled: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    accessToken: registered.access_token,
    password,
  };
  setSecretRefs(secretStore, state.systemIdentity);
  store.save();
  appendAudit(audit, { kind: "control_identity_provisioned", systemId: registered.user_id, displayName });
  log(`system identity: ${registered.user_id} (${displayName})`);
  return { systemId: registered.user_id, displayName };
}

async function runRotate({ store, secretStore, admin, args, log, audit }) {
  const { system, validated } = ensureSystemIdentity(store);
  const oldPassword = secretStore?.get("system.password") || system.password;
  const oldToken = secretStore?.get("system.accessToken") || system.accessToken;
  if (!oldPassword) throw new Error("saved system password is required for rotate; use reset if lost");
  const session = await admin.login({ username: validated.localpart, password: oldPassword });
  if (!session?.access_token || !session.user_id) {
    appendAudit(audit, { kind: "control_identity_rotate_failed", systemId: system.id, stage: "login" });
    throw new Error("system login failed; aborting rotate without changing credentials");
  }
  let who;
  try {
    who = await admin.whoami(session.access_token);
  } catch (err) {
    appendAudit(audit, {
      kind: "control_identity_rotate_failed",
      systemId: system.id,
      stage: "whoami",
      error: String(err.message).slice(0, 200),
    });
    throw err;
  }
  if (who?.user_id !== system.id) {
    appendAudit(audit, { kind: "control_identity_rotate_failed", systemId: system.id, stage: "whoami" });
    throw new Error("new token identity does not match system identity; aborting rotate");
  }
  const rotatePassword = hasFlag(args, "password");
  const newPassword = rotatePassword ? randomPassword() : null;
  const pending = {
    mode: rotatePassword ? "rotate_password" : "rotate_token",
    accessToken: session.access_token,
    ...(newPassword ? { password: newPassword } : {}),
    deviceId: session.device_id || "agent-im-system",
    stagedAt: new Date().toISOString(),
  };
  await stagePending(secretStore, pending);
  appendAudit(audit, { kind: "control_identity_rotate_staged", systemId: system.id, mode: pending.mode });
  try {
    if (oldToken && oldToken !== pending.accessToken) {
      await logoutAndVerify(admin, oldToken, system.id);
    }
    let revokedDevices = 0;
    try {
      revokedDevices = await cleanupDevices(admin, pending.accessToken, pending.deviceId);
    } catch (err) {
      appendAudit(audit, {
        kind: "control_identity_rotate_partial",
        systemId: system.id,
        stage: "delete_devices",
        error: String(err.message).slice(0, 200),
      });
      throw err;
    }
    if (rotatePassword) {
      await admin.changePassword(pending.accessToken, {
        username: validated.localpart,
        oldPassword,
        newPassword,
      });
    }
    commitRotation(store, secretStore, system, pending);
    appendAudit(audit, {
      kind: "control_identity_rotated",
      systemId: system.id,
      revokedDevices,
      passwordRotated: rotatePassword,
    });
    log(`system identity rotated: ${system.id} (revoked devices: ${revokedDevices}); restart required`);
    return { systemId: system.id, revokedDevices, passwordRotated: rotatePassword };
  } catch (err) {
    appendAudit(audit, {
      kind: "control_identity_rotate_failed",
      systemId: system.id,
      stage: "apply",
      error: String(err.message).slice(0, 200),
    });
    throw err;
  }
}

async function runRecover({ store, secretStore, admin, log, audit }) {
  const { system, validated } = ensureSystemIdentity(store);
  const raw = secretStore?.get(PENDING_REF);
  if (!raw) {
    log("system identity recover: no pending rotation");
    return { recovered: false };
  }
  const pending = normalizePendingRotation(raw);
  const plan = rotationRecoveryPlan(pending, { hasOldToken: true });
  const whoNew = await admin.whoami(pending.accessToken);
  if (whoNew?.user_id !== system.id) {
    const oldToken = secretStore?.get("system.accessToken") || system.accessToken;
    const oldWho = oldToken ? await admin.whoami(oldToken) : null;
    if (oldWho?.user_id === system.id) {
      secretStore.delete(PENDING_REF);
      log("system identity recover: pending token invalid, old token still valid; discarded pending");
      return { recovered: false, discarded: true };
    }
    throw new Error("both pending and old system tokens are invalid; run reset");
  }
  const oldToken = secretStore?.get("system.accessToken") || system.accessToken;
  if (oldToken && oldToken !== pending.accessToken) {
    const oldWho = await admin.whoami(oldToken);
    if (oldWho?.user_id === system.id) {
      await logoutAndVerify(admin, oldToken, system.id);
    }
  }
  if (!plan.skipPassword) {
    const tryLogin = async (password) => {
      if (!password) return null;
      const session = await admin.login({ username: validated.localpart, password });
      return session?.access_token && session.user_id === system.id ? session : null;
    };
    if (pending.mode === "rotate_password") {
      const newLogin = await tryLogin(pending.password);
      if (!newLogin) {
        const oldPassword = secretStore?.get("system.password") || system.password;
        const oldLogin = await tryLogin(oldPassword);
        if (!oldLogin) throw new Error("cannot determine current system password; run reset");
        await admin.changePassword(pending.accessToken, {
          username: validated.localpart,
          oldPassword,
          newPassword: pending.password,
        });
      }
    } else if (pending.mode === "reset") {
      const login = await tryLogin(pending.password);
      if (!login) {
        throw new Error("reset password change is incomplete; rerun reset (pending token remains valid)");
      }
    }
  }
  const revokedDevices = await cleanupDevices(admin, pending.accessToken, pending.deviceId);
  commitRotation(store, secretStore, system, pending);
  const newWho = await admin.whoami(pending.accessToken);
  if (newWho?.user_id !== system.id) throw new Error("recovered token validation failed");
  appendAudit(audit, {
    kind: "control_identity_rotate_recovered",
    systemId: system.id,
    mode: pending.mode,
    revokedDevices,
  });
  log(`system identity recovered: ${system.id} (mode ${pending.mode}, revoked devices: ${revokedDevices})`);
  return { recovered: true, systemId: system.id, mode: pending.mode, revokedDevices };
}

async function runReset({ store, secretStore, admin, args, env, stdin, log, audit }) {
  const { system, validated } = ensureSystemIdentity(store);
  if (!hasFlag(args, "password-stdin")) {
    throw new Error(
      "reset requires --password-stdin (temporary password from stdin or AGENT_IM_SYSTEM_RESET_PASSWORD)",
    );
  }
  const temporaryPassword = String(
    env.AGENT_IM_SYSTEM_RESET_PASSWORD ?? (typeof stdin === "string" ? stdin.trim() : ""),
  );
  if (!temporaryPassword) throw new Error("temporary reset password is required via stdin or env");
  const session = await admin.login({ username: validated.localpart, password: temporaryPassword });
  if (!session?.access_token || !session.user_id) {
    throw new Error("temporary reset password login failed");
  }
  const who = await admin.whoami(session.access_token);
  if (who?.user_id !== system.id)
    throw new Error("temporary reset token identity does not match system identity");
  const newPassword = randomPassword();
  const pending = {
    mode: "reset",
    accessToken: session.access_token,
    password: newPassword,
    deviceId: session.device_id || "agent-im-system",
    stagedAt: new Date().toISOString(),
  };
  await stagePending(secretStore, pending);
  appendAudit(audit, { kind: "control_identity_rotate_staged", systemId: system.id, mode: "reset" });
  const oldToken = secretStore?.get("system.accessToken") || system.accessToken;
  if (oldToken && oldToken !== pending.accessToken) {
    const oldWho = await admin.whoami(oldToken);
    if (oldWho?.user_id === system.id) await logoutAndVerify(admin, oldToken, system.id);
  }
  const revokedDevices = await cleanupDevices(admin, pending.accessToken, pending.deviceId);
  await admin.changePassword(pending.accessToken, {
    username: validated.localpart,
    oldPassword: temporaryPassword,
    newPassword,
  });
  commitRotation(store, secretStore, system, pending);
  appendAudit(audit, { kind: "control_identity_reset", systemId: system.id, revokedDevices });
  log(`system identity reset: ${system.id} (revoked devices: ${revokedDevices}); restart required`);
  return { systemId: system.id, revokedDevices };
}

async function runJoinLeave({ store, secretStore, admin, args, join, log, audit }) {
  const { system } = ensureSystemIdentity(store);
  const roomId = argValue(args, "room");
  if (!roomId) throw new Error("--room <roomId> is required");
  const token = secretStore?.get("system.accessToken") || system.accessToken;
  if (!token) throw new Error("system accessToken is missing");
  if (!join) {
    await admin.leave(token, roomId);
    log(`system identity left ${roomId}`);
    return { roomId, left: true };
  }
  let members = [];
  try {
    members = await admin.members(token, roomId);
  } catch {
    // not joined as the system identity yet
  }
  if (members.includes(system.id)) {
    log(`system identity already in ${roomId}`);
    return { roomId, joined: true, alreadyMember: true };
  }
  const candidates = [];
  for (const user of [store.human, ...(store.state?.agents ?? [])]) {
    if (!user?.accessToken) continue;
    try {
      const roomMembers = await admin.members(user.accessToken, roomId);
      if (roomMembers.includes(user.id)) candidates.push(user);
    } catch {
      // not joined with this token
    }
  }
  for (const user of candidates) {
    try {
      await admin.invite(user.accessToken, roomId, system.id);
      await admin.join(token, roomId);
      appendAudit(audit, {
        kind: "control_identity_joined",
        roomId,
        systemId: system.id,
        inviterId: user.id,
      });
      log(`system identity joined ${roomId}`);
      return { roomId, joined: true };
    } catch {
      // try next inviter
    }
  }
  appendAudit(audit, { kind: "control_identity_join_failed", roomId, systemId: system.id });
  throw new Error(`cannot add system identity to ${roomId}: no inviter available`);
}

export async function runSystemIdentityCommand({
  argv = [],
  env = process.env,
  dataDir = env.AGENT_IM_DATA_DIR || defaultDataDir,
  admin = null,
  secretStore = null,
  store = null,
  audit = null,
  log = console.log,
  stdin = "",
} = {}) {
  const args = Array.isArray(argv) ? argv : [];
  const command = args[0] ?? "";
  const secrets = secretStore ?? new FileSecretStore({ path: join(dataDir, "secrets.json") });
  const stateStore = store ?? new Store({ dataDir, secretStore: secrets });
  const matrixAdmin =
    admin ??
    createMatrixAdmin({
      homeserver: stateStore.homeserver ?? stateStore.state?.homeserver,
      registrationToken: env.AGENT_IM_REGISTRATION_TOKEN || stateStore.registrationToken || "",
    });
  const auditFn = audit ?? ((entry) => writeAudit(dataDir, entry));
  const context = {
    store: stateStore,
    secretStore: secrets,
    admin: matrixAdmin,
    args,
    env,
    stdin,
    log,
    audit: auditFn,
  };
  switch (command) {
    case "init":
      return runInit(context);
    case "rotate":
      return runRotate(context);
    case "recover":
      return runRecover(context);
    case "reset":
      return runReset(context);
    case "enable":
    case "disable": {
      const { system } = ensureSystemIdentity(stateStore);
      system.enabled = command === "enable";
      system.updatedAt = new Date().toISOString();
      stateStore.save();
      appendAudit(auditFn, {
        kind: command === "enable" ? "control_identity_enabled" : "control_identity_disabled",
        systemId: system.id,
      });
      log(`system identity ${command === "enable" ? "enabled" : "disabled"}; restart required`);
      return { systemId: system.id, enabled: system.enabled };
    }
    case "join":
      return runJoinLeave({ ...context, join: true });
    case "leave":
      return runJoinLeave({ ...context, join: false });
    default:
      throw new Error(
        "usage: system-identity.mjs <init|rotate|recover|reset|enable|disable|join|leave> [options]",
      );
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const command = process.argv.slice(2);
  const stdin = command.includes("--password-stdin")
    ? await new Promise((resolve, reject) => {
        let data = "";
        process.stdin.setEncoding("utf8");
        process.stdin.on("data", (chunk) => {
          data += chunk;
        });
        process.stdin.on("end", () => resolve(data));
        process.stdin.on("error", reject);
      })
    : "";
  try {
    await runSystemIdentityCommand({ argv: command, stdin });
  } catch (err) {
    console.error(`system-identity: ${err.message}`);
    process.exit(1);
  }
}
