import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const serverScript = resolve(here, "..", "server.mjs");

function auditEvents(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function makeDataDir(systemIdentity, secrets = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-control-startup-"));
  writeFileSync(
    join(dataDir, "state.json"),
    JSON.stringify({
      version: 1,
      homeserver: "http://127.0.0.1:1",
      serverName: "localhost",
      human: {
        id: "@admin:localhost",
        name: "admin",
        displayName: "Admin",
        tenantId: "default",
        accessToken: "human-token",
      },
      agents: [],
      rooms: [],
      ...(systemIdentity ? { systemIdentity } : {}),
    }),
  );
  writeFileSync(
    join(dataDir, "secrets.json"),
    JSON.stringify({
      version: 1,
      secrets: {
        "human.accessToken": "human-token",
        "system.accessToken": "SYSTEM-SECRET-TOKEN",
        "system.password": "SYSTEM-SECRET-PASSWORD",
        ...secrets,
      },
    }),
  );
  return dataDir;
}

async function runServerUntilExit(dataDir, env = {}) {
  const child = spawn(process.execPath, [serverScript, "--port", "0"], {
    env: {
      ...process.env,
      AGENT_IM_DATA_DIR: dataDir,
      AGENT_IM_ROLE: "mesh",
      AGENT_IM_SECRETS: "file",
      AGENT_IM_AUTH: "disabled",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const code = await new Promise((resolveExit) => {
    child.once("exit", (exitCode) => resolveExit(exitCode));
    setTimeout(() => {
      if (child.exitCode === null) child.kill();
    }, 8000);
  });
  return { code, stdout, stderr };
}

test("startup refuses invalid state systemIdentity localpart and audits it", async (t) => {
  const dataDir = makeDataDir({
    version: 1,
    id: "@notifications:localhost",
    localpart: "notifications",
    displayName: "Bad",
    enabled: true,
    secrets: { accessToken: "system.accessToken", password: "system.password" },
  });
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const result = await runServerUntilExit(dataDir);
  assert.notEqual(result.code, 0);
  const events = auditEvents(join(dataDir, "audit.jsonl"));
  assert.equal(
    events.some((event) => event.kind === "control_identity_invalid_localpart"),
    true,
  );
  assert.equal(`${result.stdout}${result.stderr}`.includes("SYSTEM-SECRET-TOKEN"), false);
});

test("startup refuses invalid env AGENT_IM_SYSTEM_LOCALPART before legacy fallback", async (t) => {
  const dataDir = makeDataDir(null);
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const result = await runServerUntilExit(dataDir, {
    AGENT_IM_SYSTEM_LOCALPART: "notifications",
  });
  assert.notEqual(result.code, 0);
  const events = auditEvents(join(dataDir, "audit.jsonl"));
  assert.equal(
    events.some((event) => event.kind === "control_identity_invalid_localpart"),
    true,
  );
  assert.equal(
    events.some((event) => event.kind === "control_sender_fallback"),
    false,
  );
});

test("startup refuses a staged system.pending rotation and never prints credentials", async (t) => {
  const dataDir = makeDataDir(
    {
      version: 1,
      id: "@agentim-system:localhost",
      localpart: "agentim-system",
      displayName: "系统通知",
      enabled: true,
      secrets: { accessToken: "system.accessToken", password: "system.password" },
    },
    {
      "system.pending": JSON.stringify({
        mode: "rotate_token",
        accessToken: "PENDING-SECRET-TOKEN",
        deviceId: "D1",
        stagedAt: "2026-12-20T00:00:00.000Z",
      }),
    },
  );
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const result = await runServerUntilExit(dataDir);
  assert.notEqual(result.code, 0);
  const events = auditEvents(join(dataDir, "audit.jsonl"));
  const pendingEvent = events.find((event) => event.kind === "control_identity_pending_rotation");
  assert.equal(pendingEvent?.mode, "rotate_token");
  assert.equal(pendingEvent?.stagedAt, "2026-12-20T00:00:00.000Z");
  const output = `${result.stdout}${result.stderr}`;
  assert.equal(output.includes("PENDING-SECRET-TOKEN"), false);
  assert.equal(output.includes("SYSTEM-SECRET-PASSWORD"), false);
});

test("startup reports fallback audit for unconfigured legacy mode", async (t) => {
  const dataDir = makeDataDir(null);
  // The unreachable homeserver stops startup after the audit boundary; this
  // test only asserts the early fallback audit for an unconfigured instance.
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const result = await runServerUntilExit(dataDir);
  assert.notEqual(result.code, 0);
  const events = auditEvents(join(dataDir, "audit.jsonl"));
  const fallback = events.find((event) => event.kind === "control_sender_fallback");
  assert.equal(fallback?.reason, "system_identity_not_configured");
});
