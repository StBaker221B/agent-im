// Deterministic, redacted config manifests for the control plane.
//
// P2-18 primitives only: this module is not wired to the server, API, UI or
// store yet. It builds a desired-state view of the store's agent/room/team/
// workspace records so a future generation swap/rollback can compare, digest
// and audit configuration.
//
// Redaction is by allowlist: only the fields copied below enter the manifest.
// Tokens, passwords, secret refs, prompts, filesystem paths and every other
// record field are dropped, so the manifest and its digest are safe to store
// or share.
//
// Output is deterministic: collections are sorted by id, list fields are
// sorted and de-duplicated with a codepoint comparator, and object key order
// is fixed. The digest is SHA-256 over the JSON encoding without `digest`.

import { createHash } from "node:crypto";

export const CONFIG_MANIFEST_SCHEMA_VERSION = 1;

const COLLECTIONS = [
  ["agents", "agent"],
  ["rooms", "room"],
  ["teams", "team"],
  ["workspaces", "workspace"],
];

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortedStrings(values) {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.map(String))].sort(compareStrings);
}

function recordId(record, kind) {
  if (!record?.id) throw new Error(`config manifest ${kind} record is missing id`);
  return String(record.id);
}

function sortedRecords(records) {
  if (!Array.isArray(records)) return [];
  return [...records].sort((a, b) => compareStrings(String(a?.id ?? ""), String(b?.id ?? "")));
}

function agentEntry(agent) {
  return {
    id: recordId(agent, "agent"),
    name: agent.name ?? null,
    runtime: agent.runtime ?? null,
    template: agent.templateId ?? null,
    visibility: agent.visibility ?? "private",
    owner: agent.ownerId ?? null,
    hostId: agent.hostId ?? "local",
    capabilities: {
      toolsMode: agent.toolsMode ?? null,
      approvedTools: sortedStrings(agent.approvedTools),
      roles: sortedStrings(agent.roles),
      domains: sortedStrings(agent.domains),
    },
  };
}

function roomEntry(room) {
  return {
    id: recordId(room, "room"),
    name: room.name ?? null,
    kind: room.kind ?? null,
    visibility: room.visibility ?? "private",
    owner: room.ownerId ?? null,
    memberIds: sortedStrings(room.memberIds),
  };
}

function teamEntry(team) {
  return {
    id: recordId(team, "team"),
    name: team.name ?? null,
    memberIds: sortedStrings(team.memberIds),
  };
}

function workspaceEntry(workspace) {
  return {
    id: recordId(workspace, "workspace"),
    name: workspace.name ?? null,
    kind: workspace.kind ?? null,
    owner: workspace.ownerId ?? null,
    hostId: workspace.hostId ?? "local",
  };
}

/**
 * Build a redacted, deterministic manifest.
 *
 * `source` may be a Store instance or any object with `agents`, `rooms`,
 * `teams` and `workspaces` arrays. `generation` is the desired generation
 * number; use nextGeneration() when advancing an existing manifest.
 */
export function buildConfigManifest(source = {}, { generation = 1 } = {}) {
  if (!source || typeof source !== "object") {
    throw new Error("config manifest source must be an object");
  }
  if (!Number.isInteger(generation) || generation < 1) {
    throw new Error("config manifest generation must be a positive integer");
  }
  const manifest = {
    schemaVersion: CONFIG_MANIFEST_SCHEMA_VERSION,
    generation,
    agents: sortedRecords(source.agents).map(agentEntry),
    rooms: sortedRecords(source.rooms).map(roomEntry),
    teams: sortedRecords(source.teams).map(teamEntry),
    workspaces: sortedRecords(source.workspaces).map(workspaceEntry),
  };
  manifest.digest = computeConfigManifestDigest(manifest);
  return manifest;
}

/** SHA-256 of the manifest body, excluding the digest field itself. */
export function computeConfigManifestDigest(manifest) {
  if (!manifest || typeof manifest !== "object") throw new Error("manifest is required");
  const body = { ...manifest };
  delete body.digest;
  return createHash("sha256").update(JSON.stringify(body)).digest("hex");
}

function changedFields(before, after) {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys]
    .filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]))
    .sort(compareStrings);
}

/**
 * Compare the entity configuration of two manifests.
 *
 * Returns flat `{added, removed, changed}` lists in collection order; each
 * item carries its singular `kind` and `id`, and `changed` lists top-level
 * field names. Metadata (`schemaVersion`, `generation`, `digest`) is not part
 * of the diff: use the digest for identity and validateGenerationTransition
 * for generation moves.
 */
export function diffConfigManifests(previous, next) {
  if (!previous || typeof previous !== "object" || !next || typeof next !== "object") {
    throw new Error("previous and next manifests are required");
  }
  const added = [];
  const removed = [];
  const changed = [];
  for (const [collection, kind] of COLLECTIONS) {
    const before = new Map(sortedRecords(previous[collection]).map((entry) => [entry.id, entry]));
    const after = new Map(sortedRecords(next[collection]).map((entry) => [entry.id, entry]));
    for (const id of before.keys()) {
      if (!after.has(id)) removed.push({ kind, id });
    }
    for (const [id, entry] of after) {
      if (!before.has(id)) {
        added.push({ kind, id });
        continue;
      }
      const fields = changedFields(before.get(id), entry);
      if (fields.length > 0) changed.push({ kind, id, fields });
    }
  }
  return { added, removed, changed };
}

function readGeneration(value, label) {
  if (value === null || value === undefined) return null;
  const generation = typeof value === "number" ? value : value.generation;
  if (!Number.isInteger(generation) || generation < 1) {
    throw new Error(`${label} generation must be a positive integer`);
  }
  return generation;
}

/** Next generation: absent/null -> 1, otherwise current + 1. */
export function nextGeneration(current = null) {
  return (readGeneration(current, "current") ?? 0) + 1;
}

/**
 * Validate a normal generation advance or an explicit rollback.
 *
 * Default mode requires exactly `previous + 1`, so equal, older (rollback) or
 * skipped generations are rejected. With `allowRollback` the target must be
 * strictly older. Only the numbers are validated; the caller owns generation
 * history and rollback target existence.
 */
export function validateGenerationTransition({ previous = null, next = null, allowRollback = false } = {}) {
  const current = readGeneration(previous, "previous");
  const candidate = readGeneration(next, "next");
  if (candidate === null) throw new Error("next generation is required");
  if (current === null) return { ok: true };
  if (!allowRollback) {
    if (candidate <= current) {
      return {
        ok: false,
        reason: `generation ${candidate} must be newer than ${current}; rollback requires allowRollback`,
      };
    }
    if (candidate !== current + 1) {
      return { ok: false, reason: `generation must increase by exactly 1 (${current} -> ${candidate})` };
    }
    return { ok: true };
  }
  if (candidate >= current) {
    return { ok: false, reason: `rollback target generation ${candidate} must be older than ${current}` };
  }
  return { ok: true };
}
