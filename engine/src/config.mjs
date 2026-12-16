// Central configuration loader.
//
// Precedence: explicit environment variables > config file > code defaults.
// The optional JSON config file is read from:
//   1. AGENT_IM_CONFIG (explicit path; must exist)
//   2. ./agent-im.config.json (current working directory)
//   3. <repo-root>/agent-im.config.json
//
// Config values are mapped onto the AGENT_IM_* environment variables used by
// the rest of the codebase, so every module keeps a single configuration
// source and any value can still be overridden per-process via environment.
// Relative paths in the config file are resolved against the config file's
// directory.

import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const MAPPINGS = [
  ["server.host", "AGENT_IM_HOST"],
  ["server.port", "PORT"],
  ["server.dataDir", "AGENT_IM_DATA_DIR", "path"],
  ["server.webDist", "AGENT_IM_WEB_DIST", "path"],
  ["server.allowedOrigins", "AGENT_IM_ALLOWED_ORIGINS", "list"],
  ["matrix.homeserver", "AGENT_IM_HOMESERVER"],
  ["matrix.serverName", "AGENT_IM_SERVER_NAME"],
  ["auth.adminUser", "AGENT_IM_ADMIN_USER"],
  ["auth.adminPassword", "AGENT_IM_ADMIN_PASSWORD"],
  ["runtimes.claude.command", "AGENT_IM_CLAUDE_BIN"],
  ["runtimes.codex.command", "AGENT_IM_CODEX_BIN"],
  ["runtimes.hermes.command", "AGENT_IM_HERMES_BIN"],
  ["runtimes.hermes.home", "HERMES_HOME", "path"],
  ["runtimes.openclaw.command", "AGENT_IM_OPENCLAW_BIN"],
  ["runtimes.dsh.command", "AGENT_IM_DSH_BIN"],
  ["runtimes.dsh.exe", "AGENT_IM_DSH_EXE"],
  ["runtimes.dsh.cli", "AGENT_IM_DSH_CLI"],
  ["runtimes.dsh.provider", "AGENT_IM_DSH_PROVIDER"],
  ["runtimes.defaultModel", "AGENT_IM_DEFAULT_MODEL"],
  ["runtimes.orca.command", "AGENT_IM_ORCA_CLI"],
  ["paths.agentHomes", "AGENT_IM_AGENTS_DIR", "path"],
  ["paths.workspaceRoot", "AGENT_IM_WORKSPACE_ROOT", "path"],
  ["paths.worktrees", "AGENT_IM_WORKTREES_DIR", "path"],
  ["paths.teamWorkspaces", "AGENT_IM_TEAMS_DIR", "path"],
  ["paths.snapshots", "AGENT_IM_SNAPSHOTS_DIR", "path"],
  ["scripts.baseUrl", "AGENT_IM_BASE_URL"],
  ["scripts.browserPath", "AGENT_IM_BROWSER_PATH"],
];

function getPath(object, dotted) {
  let current = object;
  for (const part of dotted.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = current[part];
  }
  return current;
}

function findConfigPath(env = process.env, cwd = process.cwd()) {
  const explicit = String(env.AGENT_IM_CONFIG ?? "").trim();
  if (explicit) {
    const full = isAbsolute(explicit) ? explicit : resolve(cwd, explicit);
    if (!existsSync(full)) throw new Error(`AGENT_IM_CONFIG file not found: ${full}`);
    return full;
  }
  for (const candidate of [
    resolve(cwd, "agent-im.config.json"),
    resolve(REPO_ROOT, "agent-im.config.json"),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function readConfig(env = process.env, cwd = process.cwd()) {
  const path = findConfigPath(env, cwd);
  if (!path) return { path: null, data: {} };
  let data;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`invalid config file ${path}: ${err.message}`);
  }
  if (!data || typeof data !== "object") throw new Error(`invalid config file ${path}: expected an object`);
  return { path, data };
}

export function applyConfigToEnv(env = process.env, cwd = process.cwd()) {
  const { path, data } = readConfig(env, cwd);
  if (!path) return;
  const baseDir = dirname(path);
  const apply = (key, value) => {
    if (env[key] !== undefined && String(env[key]).trim() !== "") return;
    if (value === undefined || value === null || value === "") return;
    if (Array.isArray(value)) env[key] = value.map(String).join(",");
    else env[key] = String(value);
  };
  for (const [dotted, envKey, kind] of MAPPINGS) {
    let value = getPath(data, dotted);
    // Allow shorthand: "runtimes": { "claude": "/path/to/claude" }
    if (value === undefined && dotted.startsWith("runtimes.") && dotted.endsWith(".command")) {
      const runtimeName = dotted.split(".")[1];
      const shorthand = getPath(data, `runtimes.${runtimeName}`);
      if (typeof shorthand === "string") value = shorthand;
    }
    if (value === undefined) continue;
    if (kind === "path" && typeof value === "string" && !isAbsolute(value)) {
      value = resolve(baseDir, value);
    }
    apply(envKey, value);
  }
}

// Apply once at import time for entry points that import this module first.
applyConfigToEnv();
