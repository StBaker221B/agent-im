// Persisted edge-side Matrix hub settings (non-secret fields only).
//
// Invite codes are intentionally never written to disk: the UI submits a code
// for a single connect/attach attempt and it stays in process memory.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeCertFingerprint } from "./hub-role.mjs";

export const HUB_SETTINGS_FILE = "hub-settings.json";

const ALLOWED_KEYS = [
  "orgId",
  "endpoint",
  "hubId",
  "publicKey",
  "tlsCertFingerprint",
  "certFingerprint",
  "serverName",
  "attachMode",
  "inviteId",
  "anchorMode",
];

function cleanString(value, max = 4096) {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  if (text.length > max) return text.slice(0, max);
  return text;
}

export function normalizeHubSettings(raw = {}) {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const key of ALLOWED_KEYS) {
    if (input[key] === undefined) continue;
    if (key === "publicKey") {
      const text = cleanString(input[key]);
      if (text) out.publicKey = text;
      continue;
    }
    if (key === "tlsCertFingerprint" || key === "certFingerprint") {
      const normalized = normalizeCertFingerprint(cleanString(input[key]) ?? "");
      if (normalized) out[key] = normalized;
      continue;
    }
    if (key === "attachMode") {
      const mode = String(input[key] ?? "")
        .trim()
        .toUpperCase();
      if (mode === "S" || mode === "F") out.attachMode = mode;
      continue;
    }
    if (key === "anchorMode") {
      const mode = String(input[key] ?? "")
        .trim()
        .toLowerCase();
      if (["checkpoint", "mesh", "both", "none"].includes(mode)) out.anchorMode = mode;
      continue;
    }
    if (key === "endpoint") {
      const text = cleanString(input[key], 500);
      if (!text) continue;
      try {
        const url = new URL(text);
        if (!["http:", "https:"].includes(url.protocol)) continue;
        out.endpoint = text.replace(/\/+$/, "");
      } catch {
        // Ignore malformed endpoints; validation happens on connect.
      }
      continue;
    }
    if (key === "hubId") {
      const text = cleanString(input[key], 128);
      if (text && /^[A-Za-z0-9._:-]{1,128}$/.test(text)) out.hubId = text;
      continue;
    }
    if (key === "orgId") {
      const text = cleanString(input[key], 200);
      if (text) out.orgId = text;
      continue;
    }
    if (key === "serverName") {
      const text = cleanString(input[key], 253).toLowerCase();
      if (text && /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(text)) out.serverName = text;
      continue;
    }
    if (key === "inviteId") {
      const text = cleanString(input[key], 128);
      if (text && /^[A-Za-z0-9._:-]{1,128}$/.test(text)) out.inviteId = text;
      continue;
    }
  }
  return out;
}

export function mergeHubSettings(current = {}, patch = {}) {
  const base = normalizeHubSettings(current);
  const next = { ...base };
  if (patch && typeof patch === "object" && !Array.isArray(patch)) {
    for (const key of ALLOWED_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
      if (patch[key] === null || patch[key] === "") {
        delete next[key];
        continue;
      }
      const normalized = normalizeHubSettings({ [key]: patch[key] });
      if (normalized[key] !== undefined) next[key] = normalized[key];
      else if (patch[key] !== undefined && String(patch[key]).trim() !== "") {
        // Keep explicit invalid values out of persisted settings.
      }
    }
  }
  return next;
}

export function validateHubConnectInput(raw = {}) {
  const errors = [];
  const endpoint = String(raw.endpoint ?? "").trim();
  if (!endpoint) errors.push("endpoint is required");
  else {
    try {
      const url = new URL(endpoint);
      if (!["http:", "https:"].includes(url.protocol)) errors.push("endpoint must be http(s)");
    } catch {
      errors.push("endpoint is invalid");
    }
  }
  if (raw.publicKey !== undefined && raw.publicKey !== null && String(raw.publicKey).trim()) {
    const key = String(raw.publicKey).trim();
    if (!key.includes("BEGIN PUBLIC KEY") || key.length > 4096) {
      errors.push("publicKey must be a PEM public key");
    }
  }
  const attachMode = String(raw.attachMode ?? "F")
    .trim()
    .toUpperCase();
  if (!["S", "F"].includes(attachMode)) errors.push("attachMode must be S or F");
  const inviteId = raw.inviteId === undefined || raw.inviteId === null ? "" : String(raw.inviteId).trim();
  if (inviteId && !/^[A-Za-z0-9._:-]{1,128}$/.test(inviteId)) errors.push("inviteId is invalid");
  const code = raw.code === undefined || raw.code === null ? "" : String(raw.code).trim();
  if (code && !/^[A-Za-z0-9._~-]{8,256}$/.test(code)) errors.push("invite code is invalid");
  return {
    ok: errors.length === 0,
    errors,
    endpoint: endpoint.replace(/\/+$/, ""),
    attachMode,
    inviteId,
    code,
  };
}

export function settingsPath(dataDir) {
  return join(String(dataDir), HUB_SETTINGS_FILE);
}

export function loadHubSettings(dataDir) {
  const path = settingsPath(dataDir);
  if (!existsSync(path)) return {};
  try {
    return normalizeHubSettings(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return {};
  }
}

export function saveHubSettings(dataDir, settings) {
  const normalized = normalizeHubSettings(settings);
  mkdirSync(String(dataDir), { recursive: true });
  const path = settingsPath(dataDir);
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify({ version: 1, ...normalized }, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(tmp, path);
  try {
    chmodSync(path, 0o600);
  } catch {
    // Windows best effort
  }
  return normalized;
}

export function hubSettingsLinkChanged(previous = {}, next = {}) {
  const prev = normalizeHubSettings(previous);
  const after = normalizeHubSettings(next);
  const prevEndpoint = String(prev.endpoint ?? "").replace(/\/+$/, "");
  const nextEndpoint = String(after.endpoint ?? "").replace(/\/+$/, "");
  if (prevEndpoint !== nextEndpoint) return true;
  if ((prev.hubId ?? "") !== (after.hubId ?? "")) return true;
  return false;
}
