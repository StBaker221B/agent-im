// Per-agent experience ledger (R-KNOWLEDGE-01 S1).
// Authoritative on-disk state = checkpoint snapshot + current-generation log
// suffix (`seq > snapshot.version`). Old rotated logs are never replayed.

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";
import {
  EXPERIENCE_LIMITS,
  EXPERIENCE_SCHEMA,
  MIRROR_MANAGED_HEADER,
  addTombstone,
  createTombstone,
  decideStatus,
  deriveConfidence,
  evaluateCandidate,
  expiresAtFor,
  expireItems,
  itemScore,
  itemSummaryHash,
  normalizeExperienceKey,
  normalizeExperienceText,
  planCapacity,
  planCommit,
  renderExperienceMirror,
  resolvePrincipal,
  secretScan,
  selectExperienceForPrompt,
  statsForItems,
  tombstoneMatches,
} from "./experience-policy.mjs";
import {
  deriveCatchupTaskEntries,
  deriveTaskOutcomeCandidate,
  deriveTaskVerificationCandidate,
  latestTaskVerification,
} from "./task-wiring.mjs";

const MEMORY_DIR = "memory";
const LOG_NAME = "experience.log.jsonl";
const SNAPSHOT_NAME = "experience.json";
const COMMITS_NAME = "experience.commits.json";
const PENDING_NAME = "experience.pending.jsonl";
const CATCHUP_STATE_NAME = "experience.catchup.json";
const MIRROR_NAME = join("knowledge", "auto-experience.md");
const ARCHIVE_DIR = "experience-archive";
const ROTATED_LOG_PREFIX = "experience.log.";

const EVENT_TYPES = new Set([
  "proposed",
  "activated",
  "updated",
  "superseded",
  "expired",
  "approved",
  "rejected",
  "forgotten",
  "restored",
  "edited",
  "promoted",
  "retired",
  "distilled",
  "recovered",
]);

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

function checksumFor(snapshot) {
  const copy = { ...snapshot };
  delete copy.checksum;
  return createHash("sha256").update(stableStringify(copy)).digest("hex");
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function emptyMeta(now) {
  return {
    lastHandoffAt: new Date(now).toISOString(),
    catchup: null,
    lastReflectAt: new Date(now).toISOString(),
    llm: { day: null, count: 0 },
    tombstones: [],
    triggers: {},
  };
}

function fileTimestamp(now) {
  return new Date(now).toISOString().replace(/[:.]/g, "-");
}

function uniquePath(path) {
  if (!existsSync(path)) return path;
  let counter = 1;
  while (existsSync(`${path}-${counter}`)) counter += 1;
  return `${path}-${counter}`;
}

function normalizeEvent(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (!Number.isInteger(raw.seq) || raw.seq < 1) return null;
  if (!Number.isInteger(raw.prevSeq) || raw.prevSeq < 0) return null;
  if (!Number.isInteger(raw.epoch) || raw.epoch < 1) return null;
  if (!EVENT_TYPES.has(raw.type)) return null;
  if (typeof raw.id !== "string" || !raw.id) return null;
  if (raw.item !== null && (typeof raw.item !== "object" || Array.isArray(raw.item))) return null;
  if (typeof raw.ts !== "string") return null;
  const event = {
    seq: raw.seq,
    prevSeq: raw.prevSeq,
    epoch: raw.epoch,
    ts: raw.ts,
    type: raw.type,
    id: raw.id,
    item: raw.item ?? null,
  };
  if (typeof raw.trigger === "string" && raw.trigger) event.trigger = raw.trigger;
  if (typeof raw.by === "string" && raw.by) event.by = raw.by;
  if (typeof raw.reason === "string" && raw.reason) event.reason = raw.reason;
  return event;
}

function validateSnapshotShape(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "not_object";
  if (raw.schema !== EXPERIENCE_SCHEMA) return "unsupported_schema";
  for (const field of ["version", "baseVersion", "epoch"]) {
    if (!Number.isInteger(raw[field]) || raw[field] < 0) return `bad_${field}`;
  }
  if (raw.epoch < 1) return "bad_epoch";
  if (raw.version < raw.baseVersion) return "bad_base_version";
  if (!Array.isArray(raw.items)) return "bad_items";
  if (!raw.meta || typeof raw.meta !== "object") return "bad_meta";
  if (typeof raw.checksum !== "string" || raw.checksum !== checksumFor(raw)) {
    return "bad_checksum";
  }
  for (const item of raw.items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return "bad_item";
    if (item.schema !== EXPERIENCE_SCHEMA || typeof item.id !== "string") return "bad_item";
    if (!Number.isInteger(item.seq) || item.seq < 1) return "bad_item";
    if (typeof item.kind !== "string" || typeof item.key !== "string") return "bad_item";
    if (typeof item.summary !== "string" || item.status === "forgotten") return "bad_item";
  }
  if (raw.meta.tombstones !== undefined && !Array.isArray(raw.meta.tombstones)) return "bad_meta";
  if (raw.meta.triggers !== undefined && (!raw.meta.triggers || typeof raw.meta.triggers !== "object")) {
    return "bad_meta";
  }
  return null;
}

function pruneTriggers(triggers, limit = EXPERIENCE_LIMITS.triggers) {
  const keys = Object.keys(triggers ?? {});
  if (keys.length <= limit) return triggers ?? {};
  const out = {};
  for (const key of keys.slice(keys.length - limit)) out[key] = triggers[key];
  return out;
}

export class ExperienceStore {
  constructor({
    agentHome,
    agentId,
    now = () => Date.now(),
    audit = () => {},
    rotation,
    readOnly = false,
  } = {}) {
    if (!agentHome) throw new Error("agentHome is required");
    if (!agentId) throw new Error("agentId is required");
    this.agentHome = agentHome;
    this.agentId = agentId;
    this.now = typeof now === "function" ? now : () => Number(now);
    this.audit = typeof audit === "function" ? audit : () => {};
    this.readOnlyMode = Boolean(readOnly);
    this.rotation = {
      maxEvents:
        Number(rotation?.maxEvents) > 0 ? Number(rotation.maxEvents) : EXPERIENCE_LIMITS.rotationEvents,
      maxBytes: Number(rotation?.maxBytes) > 0 ? Number(rotation.maxBytes) : EXPERIENCE_LIMITS.rotationBytes,
    };
    this.memoryDir = join(agentHome, MEMORY_DIR);
    this.logPath = join(this.memoryDir, LOG_NAME);
    this.snapshotPath = join(this.memoryDir, SNAPSHOT_NAME);
    this.commitsPath = join(this.memoryDir, COMMITS_NAME);
    this.pendingPath = join(this.memoryDir, PENDING_NAME);
    this.catchupStatePath = join(this.memoryDir, CATCHUP_STATE_NAME);
    this.mirrorPath = join(agentHome, MIRROR_NAME);
    this.archiveDir = join(agentHome, ARCHIVE_DIR);
    this.state = {
      version: 0,
      baseVersion: 0,
      epoch: 1,
      items: new Map(),
      meta: emptyMeta(this.now()),
      readOnly: false,
      pending: [],
    };
    if (this.readOnlyMode) {
      this.#loadReadOnly();
    } else {
      this.#load();
      // A healthy writable ledger has no read-only catch-up to resume; drop a
      // stale sidecar from an earlier corruption so a later read-only episode
      // cannot inherit its cursor.
      if (!this.state.readOnly) this.clearReadOnlyCatchupState();
    }
  }

  #audit(kind, fields = {}) {
    const { kind: itemKind, ...rest } = fields;
    this.audit({
      kind,
      agentId: this.agentId,
      ...rest,
      ...(itemKind !== undefined ? { itemKind } : {}),
    });
  }

  #renameCorrupt(path, now) {
    const target = uniquePath(`${path}.corrupt-${fileTimestamp(now)}`);
    try {
      renameSync(path, target);
    } catch {
      // best effort
    }
    return target;
  }

  #snapshotObject({
    epoch = this.state.epoch,
    baseVersion = this.state.baseVersion,
    version = this.state.version,
    now = this.now(),
    items = this.state.items,
    meta = this.state.meta,
    cloneItems = true,
  } = {}) {
    const snapshot = {
      schema: EXPERIENCE_SCHEMA,
      version,
      baseVersion,
      epoch,
      generatedAt: new Date(now).toISOString(),
      items: [...items.values()]
        .filter((item) => item && item.status !== "forgotten")
        .sort((a, b) => Number(a.seq) - Number(b.seq) || String(a.id).localeCompare(String(b.id)))
        .map((item) => (cloneItems ? clone(item) : item)),
      meta: {
        ...clone(meta),
        triggers: pruneTriggers(clone(meta?.triggers ?? {})),
      },
    };
    snapshot.checksum = checksumFor(snapshot);
    return snapshot;
  }

  #writeSnapshot(options = {}) {
    mkdirSync(this.memoryDir, { recursive: true });
    const snapshot = this.#snapshotObject({ cloneItems: false, ...options });
    writeFileAtomic(this.snapshotPath, `${JSON.stringify(snapshot)}\n`, "utf8");
    return snapshot;
  }

  #writeCommits() {
    mkdirSync(this.memoryDir, { recursive: true });
    const payload = { triggers: pruneTriggers(clone(this.state.meta.triggers ?? {})) };
    writeFileAtomic(this.commitsPath, `${JSON.stringify(payload)}\n`, "utf8");
  }

  #readLogLines(path = this.logPath) {
    if (!existsSync(path)) return { exists: false, content: "", lines: [], partialTail: false };
    const content = readFileSync(path, "utf8");
    if (!content) return { exists: true, content: "", lines: [], partialTail: false };
    let body = content;
    let partialTail = false;
    if (!body.endsWith("\n")) {
      const lastBreak = body.lastIndexOf("\n");
      const tail = body.slice(lastBreak + 1);
      try {
        JSON.parse(tail);
        body = `${body}\n`;
      } catch {
        partialTail = true;
        body = lastBreak >= 0 ? body.slice(0, lastBreak + 1) : "";
      }
    }
    const rawLines = body.split("\n").filter((line) => line.length > 0);
    return { exists: true, content, body, rawLines, lines: rawLines, partialTail };
  }

  #parseLog(rawLines) {
    const events = [];
    for (const line of rawLines) {
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        return { ok: false, events, invalidIndex: events.length };
      }
      const event = normalizeEvent(parsed);
      if (!event) return { ok: false, events, invalidIndex: events.length };
      events.push(event);
    }
    return { ok: true, events, invalidIndex: -1 };
  }

  #applyEvent(event) {
    if (event.item === null) {
      this.state.items.delete(event.id);
    } else if (event.item.status === "forgotten") {
      this.state.items.delete(event.item.id ?? event.id);
      const ts = Date.parse(event.ts);
      this.state.meta.tombstones = addTombstone(
        this.state.meta.tombstones ?? [],
        event.item,
        Number.isFinite(ts) ? ts : this.now(),
      );
    } else {
      this.state.items.set(event.item.id ?? event.id, clone(event.item));
      if (event.item.origin === "human" && ["activated", "proposed"].includes(event.type)) {
        this.state.meta.tombstones = (this.state.meta.tombstones ?? []).filter(
          (entry) => !tombstoneMatches(entry, event.item),
        );
      }
    }
    if (event.trigger) {
      const previous = this.state.meta.triggers[event.trigger];
      const ids = previous?.result === "committed" ? [...(previous.ids ?? [])] : [];
      if (!ids.includes(event.id)) ids.push(event.id);
      this.state.meta.triggers[event.trigger] = {
        at: event.ts,
        result: "committed",
        ids,
      };
      this.state.meta.triggers = pruneTriggers(this.state.meta.triggers);
    }
    this.state.version = event.seq;
  }

  #replayAllEvents(events) {
    this.state.items = new Map();
    this.state.version = 0;
    this.state.meta.triggers = {};
    this.state.meta.tombstones = [];
    for (const event of events) this.#applyEvent(event);
  }

  #handleLogCorruption({ now, snapshot, reason = "mid_log_corrupt", lost = false, events = [] }) {
    this.#renameCorrupt(this.logPath, now);
    if (lost) {
      // Fail closed: keep the snapshot plus any valid suffix prefix before the
      // corruption; never overwrite the ledger or advance its version on write.
      this.#audit("experience_recovered", { reason, count: 1 });
      this.state.readOnly = true;
      let expectedSeq = snapshot.version + 1;
      let expectedPrev = snapshot.version;
      for (const event of events) {
        if (event.seq <= snapshot.version) continue;
        if (event.seq !== expectedSeq || event.prevSeq !== expectedPrev || event.epoch !== snapshot.epoch) {
          break;
        }
        this.#applyEvent(event);
        expectedSeq += 1;
        expectedPrev += 1;
      }
      return;
    }
    // Lossless: the corruption only affected already-checkpointed/ignored rows.
    this.state.items = new Map((snapshot.items ?? []).map((item) => [item.id, clone(item)]));
    this.state.meta = {
      ...emptyMeta(now),
      ...clone(snapshot.meta ?? {}),
      tombstones: clone(snapshot.meta?.tombstones ?? []),
      triggers: clone(snapshot.meta?.triggers ?? {}),
    };
    this.state.version = snapshot.version;
    this.state.baseVersion = snapshot.version;
    this.state.epoch = snapshot.epoch + 1;
    this.state.readOnly = false;
    this.#writeSnapshot({ now });
    mkdirSync(this.memoryDir, { recursive: true });
    writeFileSync(this.logPath, "", "utf8");
    this.#audit("experience_recovered", { reason, count: 1 });
  }

  #loadReadOnly() {
    // Disabled mode may read an existing ledger, but must never create or
    // modify any file on disk.
    this.state.meta = emptyMeta(this.now());
    this.state.readOnly = true;
    let snapshot = null;
    let snapshotValid = false;
    let snapshotExists = false;
    if (existsSync(this.snapshotPath)) {
      snapshotExists = true;
      try {
        const raw = JSON.parse(readFileSync(this.snapshotPath, "utf8"));
        if (!validateSnapshotShape(raw)) {
          snapshot = raw;
          snapshotValid = true;
        }
      } catch {
        snapshotValid = false;
      }
    }
    if (snapshotValid) {
      this.state.version = snapshot.version;
      this.state.baseVersion = snapshot.baseVersion;
      this.state.epoch = snapshot.epoch;
      this.state.items = new Map((snapshot.items ?? []).map((item) => [item.id, clone(item)]));
      this.state.meta = {
        ...emptyMeta(this.now()),
        ...clone(snapshot.meta ?? {}),
        tombstones: clone(snapshot.meta?.tombstones ?? []),
        triggers: clone(snapshot.meta?.triggers ?? {}),
      };
    } else if (!snapshotExists && !existsSync(this.logPath)) {
      return;
    }
    let rawLines = [];
    if (existsSync(this.logPath)) {
      let body = readFileSync(this.logPath, "utf8");
      if (body && !body.endsWith("\n")) {
        const lastBreak = body.lastIndexOf("\n");
        const tail = body.slice(lastBreak + 1);
        try {
          JSON.parse(tail);
          body = `${body}\n`;
        } catch {
          body = lastBreak >= 0 ? body.slice(0, lastBreak + 1) : "";
        }
      }
      rawLines = body.split("\n").filter(Boolean);
    }
    const parsed = this.#parseLog(rawLines);
    const events = parsed.events;
    if (!snapshotValid) {
      if (!parsed.ok || !events.length) return;
      let prevSeq = 0;
      const epoch = events[0].epoch;
      if (events[0].seq !== 1 || events[0].prevSeq !== 0) return;
      for (const event of events) {
        if (event.seq !== prevSeq + 1 || event.prevSeq !== prevSeq || event.epoch !== epoch) return;
        prevSeq = event.seq;
      }
      this.state.items = new Map();
      this.state.version = 0;
      this.state.meta = { ...emptyMeta(this.now()), tombstones: [], triggers: {} };
      this.#replayAllEvents(events);
      this.state.baseVersion = 0;
      this.state.epoch = epoch;
      this.state.readOnly = true;
      return;
    }
    let expectedSeq = snapshot.version + 1;
    let expectedPrev = snapshot.version;
    for (const event of events) {
      if (event.seq <= snapshot.version) continue;
      if (event.seq !== expectedSeq || event.prevSeq !== expectedPrev || event.epoch !== snapshot.epoch) {
        break;
      }
      this.#applyEvent(event);
      expectedSeq += 1;
      expectedPrev += 1;
    }
  }

  #load() {
    const now = this.now();
    mkdirSync(this.memoryDir, { recursive: true });
    let snapshot = null;
    let snapshotValid = false;
    let snapshotExists = false;
    if (existsSync(this.snapshotPath)) {
      snapshotExists = true;
      try {
        const raw = JSON.parse(readFileSync(this.snapshotPath, "utf8"));
        const invalid = validateSnapshotShape(raw);
        if (!invalid) {
          snapshot = raw;
          snapshotValid = true;
        } else {
          this.#renameCorrupt(this.snapshotPath, now);
          this.#audit("experience_recovered", {
            reason: invalid === "unsupported_schema" ? "unsupported_schema" : "snapshot_corrupt",
            count: 1,
          });
        }
      } catch {
        this.#renameCorrupt(this.snapshotPath, now);
        this.#audit("experience_recovered", { reason: "snapshot_corrupt", count: 1 });
      }
    }

    if (!snapshotExists && !existsSync(this.logPath)) {
      // Fresh enabled ledger: create empty checkpoint/log/commits.
      this.state.meta = emptyMeta(now);
      this.#writeSnapshot({ now });
      writeFileSync(this.logPath, "", "utf8");
      this.#writeCommits();
      return;
    }

    if (!snapshotValid) {
      const logInfo = this.#readLogLines();
      if (logInfo.partialTail) {
        this.#audit("experience_recovered", { reason: "partial_append_tail", count: 1 });
        writeFileSync(this.logPath, logInfo.body ?? "", "utf8");
      }
      // Rebuild only when the current log is a complete chain from seq 1.
      const parsed = this.#parseLog(logInfo.lines ?? []);
      if (parsed.ok && parsed.events.length) {
        let prevSeq = 0;
        const epoch = parsed.events[0].epoch;
        let ok = parsed.events[0].seq === 1 && parsed.events[0].prevSeq === 0;
        for (const event of parsed.events) {
          if (!ok) break;
          if (event.seq !== prevSeq + 1 || event.prevSeq !== prevSeq || event.epoch !== epoch) {
            ok = false;
            break;
          }
          prevSeq = event.seq;
        }
        if (ok) {
          this.state.items = new Map();
          this.state.meta = { ...emptyMeta(now), triggers: {} };
          this.state.version = 0;
          this.#replayAllEvents(parsed.events);
          this.state.baseVersion = 0;
          this.state.epoch = epoch;
          this.state.readOnly = false;
          this.#writeSnapshot({ now });
          this.#writeCommits();
          return;
        }
      }
      this.state.readOnly = true;
      this.state.meta = emptyMeta(now);
      return;
    }

    // Valid snapshot: hydrate state first.
    this.state.version = snapshot.version;
    this.state.baseVersion = snapshot.baseVersion;
    this.state.epoch = snapshot.epoch;
    this.state.items = new Map((snapshot.items ?? []).map((item) => [item.id, clone(item)]));
    this.state.meta = {
      ...emptyMeta(now),
      ...clone(snapshot.meta ?? {}),
      tombstones: clone(snapshot.meta?.tombstones ?? []),
      triggers: clone(snapshot.meta?.triggers ?? {}),
    };

    const logInfo = this.#readLogLines();
    if (logInfo.partialTail) {
      mkdirSync(this.memoryDir, { recursive: true });
      writeFileSync(this.logPath, logInfo.body ?? "", "utf8");
      this.#audit("experience_recovered", { reason: "partial_append_tail", count: 1 });
    }
    const rawLines = logInfo.lines ?? [];
    const parsed = this.#parseLog(rawLines);
    if (!parsed.ok) {
      const later = [];
      for (let index = parsed.invalidIndex + 1; index < rawLines.length; index += 1) {
        try {
          const event = normalizeEvent(JSON.parse(rawLines[index]));
          if (event) later.push(event);
        } catch {
          // additional corrupt lines are ignored for the salvage prefix
        }
      }
      const ordered = [...parsed.events, ...later];
      const hasSuffix = ordered.some((event) => event.seq > snapshot.version);
      this.#handleLogCorruption({
        now,
        snapshot,
        reason: "mid_log_corrupt",
        lost: hasSuffix,
        events: parsed.events,
      });
      if (!this.state.readOnly) this.#writeCommits();
      return;
    }
    const events = parsed.events;
    const maxSeq = events.reduce((max, event) => Math.max(max, event.seq), 0);
    if (snapshot.version > 0 && snapshot.baseVersion < snapshot.version && maxSeq < snapshot.version) {
      this.state.readOnly = true;
      this.#audit("experience_recovered", { reason: "snapshot_ahead", count: 1 });
      return;
    }

    let expectedSeq = snapshot.version + 1;
    let expectedPrev = snapshot.version;
    const validSuffix = [];
    for (const event of events) {
      if (event.seq <= snapshot.version) {
        if (event.epoch === snapshot.epoch && event.seq <= snapshot.baseVersion) {
          this.#handleLogCorruption({
            now,
            snapshot,
            reason: "mid_log_corrupt",
            lost: false,
          });
          this.#writeCommits();
          return;
        }
        continue;
      }
      if (event.seq !== expectedSeq || event.prevSeq !== expectedPrev || event.epoch !== snapshot.epoch) {
        this.#handleLogCorruption({
          now,
          snapshot,
          reason: event.epoch !== snapshot.epoch ? "stale_log_epoch" : "mid_log_corrupt",
          lost: true,
          events: validSuffix,
        });
        return;
      }
      this.#applyEvent(event);
      validSuffix.push(event);
      expectedSeq += 1;
      expectedPrev += 1;
    }
    // Rebuild commits cache from authoritative meta.triggers (plus suffix was
    // merged into meta.triggers during replay). Missing/corrupt cache is fine.
    let cacheValid = false;
    if (existsSync(this.commitsPath)) {
      try {
        const raw = JSON.parse(readFileSync(this.commitsPath, "utf8"));
        cacheValid = Boolean(
          raw && typeof raw === "object" && raw.triggers && typeof raw.triggers === "object",
        );
      } catch {
        cacheValid = false;
      }
    }
    if (!cacheValid || this.state.readOnly) {
      if (!this.state.readOnly) this.#writeCommits();
    } else {
      // Keep the derived cache in sync with authoritative triggers.
      this.#writeCommits();
    }
  }

  get readOnly() {
    return this.state.readOnly;
  }

  get version() {
    return this.state.version;
  }

  get baseVersion() {
    return this.state.baseVersion;
  }

  get epoch() {
    return this.state.epoch;
  }

  nowMs() {
    return this.now();
  }

  items() {
    return [...this.state.items.values()].map((item) => clone(item));
  }

  item(itemId) {
    const item = this.state.items.get(itemId);
    return item ? clone(item) : null;
  }

  meta() {
    return clone(this.state.meta);
  }

  triggerRecord(trigger) {
    if (!trigger) return null;
    const record = this.state.meta.triggers?.[trigger];
    return record ? clone(record) : null;
  }

  updateMeta(patch = {}, { now = this.now() } = {}) {
    if (this.readOnlyMode || this.state.readOnly) {
      throw Object.assign(new Error("experience ledger is read-only"), {
        code: "experience_read_only",
        status: 409,
      });
    }
    const next = { ...this.state.meta };
    for (const key of ["lastHandoffAt", "catchup", "lastReflectAt", "llm"]) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) next[key] = clone(patch[key]);
    }
    this.state.meta = next;
    this.#writeSnapshot({ now });
    return this.meta();
  }

  recordTrigger(trigger, { at = new Date(this.now()).toISOString(), ids = [], result = "committed" } = {}) {
    if (!trigger) return null;
    if (this.readOnlyMode || this.state.readOnly) {
      throw Object.assign(new Error("experience ledger is read-only"), {
        code: "experience_read_only",
        status: 409,
      });
    }
    const existing = this.state.meta.triggers[trigger];
    const nextIds = [...new Set([...(existing?.ids ?? []), ...(ids ?? []).map(String)])];
    delete this.state.meta.triggers[trigger];
    this.state.meta.triggers[trigger] = { at, result, ids: nextIds };
    this.state.meta.triggers = pruneTriggers(this.state.meta.triggers);
    this.#writeSnapshot({ now: this.now() });
    this.#writeCommits();
    return clone(this.state.meta.triggers[trigger]);
  }

  snapshot({ includeTriggers = true } = {}) {
    const object = this.#snapshotObject({ now: this.now() });
    if (!includeTriggers) {
      delete object.meta.triggers;
    }
    return {
      ...object,
      readOnly: this.state.readOnly,
    };
  }

  stats() {
    const stats = statsForItems(this.items(), this.now());
    return {
      ...stats,
      version: this.state.version,
      epoch: this.state.epoch,
      baseVersion: this.state.baseVersion,
      readOnly: this.state.readOnly,
      tombstoneCount: this.state.meta.tombstones?.length ?? 0,
    };
  }

  logInfo() {
    const info = this.#readLogLines();
    const lines = info.lines ?? [];
    return {
      exists: info.exists,
      events: lines.length,
      bytes: info.exists ? statSync(this.logPath).size : 0,
    };
  }

  appendEvents(
    drafts,
    { now = this.now(), tombstones = undefined, trigger = null, metaPatch = null, writeCommits = true } = {},
  ) {
    if (this.readOnlyMode || this.state.readOnly) {
      throw Object.assign(new Error("experience ledger is read-only"), {
        code: "experience_read_only",
        status: 409,
      });
    }
    if (!Array.isArray(drafts) || !drafts.length) {
      throw new Error("appendEvents requires at least one event");
    }
    mkdirSync(this.memoryDir, { recursive: true });
    const baseSeq = this.state.version;
    const epoch = this.state.epoch;
    const events = [];
    let prevSeq = baseSeq;
    let fd = null;
    try {
      fd = openSync(this.logPath, "a");
      for (const draft of drafts) {
        const seq = prevSeq + 1;
        const event = normalizeEvent({
          seq,
          prevSeq,
          epoch,
          ts: draft.ts ?? new Date(now).toISOString(),
          type: draft.type,
          id: draft.id,
          item: draft.item ?? null,
          trigger: draft.trigger ?? trigger ?? undefined,
          by: draft.by,
          reason: draft.reason,
        });
        if (!event) throw new Error("invalid experience event");
        const line = `${JSON.stringify(event)}\n`;
        writeSync(fd, line, null, "utf8");
        events.push(event);
        prevSeq = seq;
      }
      fsyncSync(fd);
    } finally {
      if (fd !== null) closeSync(fd);
    }
    // Update memory after the durable append.
    for (const event of events) {
      if (event.item === null) {
        this.state.items.delete(event.id);
      } else if (event.item.status === "forgotten") {
        this.state.items.delete(event.item.id ?? event.id);
      } else {
        this.state.items.set(event.item.id ?? event.id, clone(event.item));
      }
      if (event.trigger) {
        const existing = this.state.meta.triggers[event.trigger];
        const ids = existing?.result === "committed" ? [...(existing.ids ?? [])] : [];
        if (!ids.includes(event.id)) ids.push(event.id);
        this.state.meta.triggers[event.trigger] = {
          at: event.ts,
          result: "committed",
          ids,
        };
        this.state.meta.triggers = pruneTriggers(this.state.meta.triggers);
      }
      this.state.version = event.seq;
    }
    if (tombstones !== undefined) {
      this.state.meta.tombstones = clone(tombstones);
    }
    if (metaPatch && typeof metaPatch === "object") {
      for (const key of ["lastHandoffAt", "catchup", "lastReflectAt", "llm"]) {
        if (Object.prototype.hasOwnProperty.call(metaPatch, key)) {
          this.state.meta[key] = clone(metaPatch[key]);
        }
      }
    }
    this.#writeSnapshot({ now });
    if (writeCommits !== false) this.#writeCommits();
    return events.map((event) => clone(event));
  }

  flushCommits() {
    if (this.readOnlyMode || this.state.readOnly) return;
    this.#writeCommits();
  }

  pendingRecords() {
    if (!existsSync(this.pendingPath)) return [];
    try {
      return readFileSync(this.pendingPath, "utf8")
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  writePending(record) {
    if (this.readOnlyMode) {
      throw Object.assign(new Error("experience ledger is read-only"), {
        code: "experience_read_only",
        status: 409,
      });
    }
    mkdirSync(this.memoryDir, { recursive: true });
    const existing = [];
    if (existsSync(this.pendingPath)) {
      try {
        for (const line of readFileSync(this.pendingPath, "utf8").split("\n")) {
          if (!line.trim()) continue;
          try {
            existing.push(JSON.parse(line));
          } catch {
            // drop corrupt pending tail
          }
        }
      } catch {
        // ignore unreadable pending file
      }
    }
    const nextRecord = clone(record);
    if (nextRecord.trigger && existing.some((entry) => entry?.trigger === nextRecord.trigger)) {
      this.state.pending = existing;
      return existing.length;
    }
    if (existing.length >= EXPERIENCE_LIMITS.pendingEntries) {
      this.state.pending = existing;
      throw Object.assign(new Error("experience pending buffer is full"), {
        code: "experience_pending_full",
        status: 409,
      });
    }
    existing.push(nextRecord);
    mkdirSync(dirname(this.pendingPath), { recursive: true });
    writeFileAtomic(
      this.pendingPath,
      `${existing.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
      "utf8",
    );
    this.state.pending = existing;
    return existing.length;
  }

  readOnlyCatchupState() {
    if (!existsSync(this.catchupStatePath)) return null;
    try {
      const raw = JSON.parse(readFileSync(this.catchupStatePath, "utf8"));
      if (!raw || typeof raw !== "object") return null;
      const lastHandoffAt =
        typeof raw.lastHandoffAt === "string" && Number.isFinite(Date.parse(raw.lastHandoffAt))
          ? raw.lastHandoffAt
          : null;
      const catchup =
        raw.catchup &&
        typeof raw.catchup === "object" &&
        typeof raw.catchup.beforeAt === "string" &&
        Number.isFinite(Date.parse(raw.catchup.beforeAt))
          ? clone(raw.catchup)
          : null;
      return { lastHandoffAt, catchup };
    } catch {
      return null;
    }
  }

  writeReadOnlyCatchupState({ lastHandoffAt = null, catchup = null } = {}) {
    if (this.readOnlyMode) {
      throw Object.assign(new Error("experience ledger is read-only"), {
        code: "experience_read_only",
        status: 409,
      });
    }
    mkdirSync(this.memoryDir, { recursive: true });
    writeFileAtomic(
      this.catchupStatePath,
      `${JSON.stringify({ version: 1, lastHandoffAt, catchup }, null, 2)}\n`,
      "utf8",
    );
    return { lastHandoffAt, catchup };
  }

  clearReadOnlyCatchupState() {
    try {
      rmSync(this.catchupStatePath, { force: true });
    } catch {
      // ignore
    }
  }

  pendingEntries() {
    if (!existsSync(this.pendingPath)) return [];
    try {
      return readFileSync(this.pendingPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  }

  ensureMirrorMigration({ now = this.now() } = {}) {
    if (this.readOnlyMode || this.state.readOnly) return null;
    if (!existsSync(this.mirrorPath)) return null;
    const existing = readFileSync(this.mirrorPath, "utf8");
    const firstLine = String(existing).split(/\r?\n/, 1)[0] ?? "";
    if (firstLine.includes(MIRROR_MANAGED_HEADER)) return null;
    const dir = dirname(this.mirrorPath);
    let target = join(dir, "auto-experience.user.md");
    if (existsSync(target)) {
      const stem = `auto-experience.user.${fileTimestamp(now)}`;
      target = join(dir, `${stem}.md`);
      let counter = 1;
      while (existsSync(target)) {
        target = join(dir, `${stem}-${counter}.md`);
        counter += 1;
      }
    }
    renameSync(this.mirrorPath, target);
    this.#audit("knowledge_migrated", {
      from: "auto-experience.md",
      to: basename(target),
    });
    return basename(target);
  }

  writeMirror({ now = this.now() } = {}) {
    if (this.readOnlyMode) return { ok: false, reason: "read_only" };
    try {
      const migrated = this.ensureMirrorMigration({ now });
      const markdown = renderExperienceMirror(this.items(), { now });
      mkdirSync(dirname(this.mirrorPath), { recursive: true });
      writeFileAtomic(this.mirrorPath, `${markdown}\n`, "utf8");
      return { ok: true, path: this.mirrorPath, ...(migrated ? { migrated } : {}) };
    } catch (err) {
      this.#audit("experience_mirror_failed", {
        reason: String(err?.code ?? err?.name ?? "mirror_write_failed").slice(0, 80),
      });
      return { ok: false, error: err };
    }
  }

  rotate({ now = this.now(), force = false } = {}) {
    if (this.readOnlyMode) return { rotated: false, reason: "read_only" };
    if (this.state.readOnly) return { rotated: false, reason: "read_only" };
    const info = this.logInfo();
    if (!force && info.events <= this.rotation.maxEvents && info.bytes <= this.rotation.maxBytes) {
      return { rotated: false, ...info };
    }
    const fromEpoch = this.state.epoch;
    const toEpoch = fromEpoch + 1;
    const version = this.state.version;
    const logEvents = info.events;
    // R1: checkpoint with new epoch/baseVersion, atomically written.
    this.#writeSnapshot({ epoch: toEpoch, baseVersion: version, version, now });
    this.state.epoch = toEpoch;
    this.state.baseVersion = version;
    // R2: archive current log, create fresh generation log.
    mkdirSync(this.memoryDir, { recursive: true });
    const rotatedBase = join(this.memoryDir, `${ROTATED_LOG_PREFIX}${fileTimestamp(now)}`);
    let rotatedPath = `${rotatedBase}.jsonl`;
    let counter = 1;
    while (existsSync(rotatedPath)) {
      rotatedPath = `${rotatedBase}-${counter}.jsonl`;
      counter += 1;
    }
    if (existsSync(this.logPath)) renameSync(this.logPath, rotatedPath);
    writeFileSync(this.logPath, "", "utf8");
    // Keep only the newest 2 rotated logs.
    const rotated = readdirSync(this.memoryDir)
      .filter((name) => name !== LOG_NAME && name.startsWith(ROTATED_LOG_PREFIX) && name.endsWith(".jsonl"))
      .sort()
      .reverse();
    for (const name of rotated.slice(EXPERIENCE_LIMITS.oldLogs)) {
      try {
        rmSync(join(this.memoryDir, name), { force: true });
      } catch {
        // best effort
      }
    }
    // R3: audit (no message body).
    this.#audit("experience_compacted", {
      fromEpoch,
      toEpoch,
      baseVersion: version,
      logEvents,
    });
    return { rotated: true, fromEpoch, toEpoch, baseVersion: version, logEvents };
  }

  maybeRotate({ now = this.now() } = {}) {
    const info = this.logInfo();
    if (info.events > this.rotation.maxEvents || info.bytes > this.rotation.maxBytes) {
      return this.rotate({ now, force: true });
    }
    return { rotated: false, ...info };
  }

  pruneHistoryEvents(removeIds, { now = this.now() } = {}) {
    if (!removeIds?.length) return [];
    const events = removeIds.map((id) => ({
      type: "retired",
      id,
      item: null,
      reason: "history_limit",
    }));
    return this.appendEvents(events, { now });
  }

  purge({ now = this.now(), keepTombstones = false } = {}) {
    if (this.readOnlyMode || this.state.readOnly) {
      throw Object.assign(new Error("experience ledger is read-only"), {
        code: "experience_read_only",
        status: 409,
      });
    }
    mkdirSync(this.archiveDir, { recursive: true });
    const stamp = fileTimestamp(now);
    const archivePath = uniquePath(join(this.archiveDir, `${stamp}.jsonl`));
    const lines = [];
    lines.push(JSON.stringify(this.#snapshotObject({ now })));
    if (existsSync(this.logPath)) {
      const raw = readFileSync(this.logPath, "utf8");
      for (const line of raw.split("\n")) {
        if (line.trim()) lines.push(line);
      }
    }
    const archivedItems = this.state.items.size;
    writeFileSync(archivePath, `${lines.join("\n")}\n`, "utf8");
    const previousEpoch = this.state.epoch;
    this.state.items = new Map();
    this.state.version = 0;
    this.state.baseVersion = 0;
    this.state.epoch = previousEpoch + 1;
    this.state.meta = {
      ...emptyMeta(now),
      tombstones: keepTombstones ? clone(this.state.meta.tombstones ?? []) : [],
      triggers: {},
    };
    this.#writeSnapshot({ now });
    writeFileSync(this.logPath, "", "utf8");
    this.#writeCommits();
    try {
      rmSync(this.pendingPath, { force: true });
    } catch {
      // ignore
    }
    this.clearReadOnlyCatchupState();
    this.writeMirror({ now });
    this.#audit("experience_purged", {
      count: archivedItems,
      epoch: this.state.epoch,
    });
    return {
      archivedTo: `${ARCHIVE_DIR}/${archivePath.slice(this.archiveDir.length + 1)}`,
      cleared: archivedItems,
    };
  }
}

function experienceError(message, { status = 400, code = "invalid_request", reason = null } = {}) {
  return Object.assign(new Error(message), { status, code, ...(reason ? { reason } : {}) });
}

export class ExperienceService {
  constructor({
    agentId,
    agentHome,
    now = () => Date.now(),
    audit = () => {},
    isEnabled = () => true,
    issues = null,
    agents = null,
    roomKinds = {},
    tasks = null,
    rotation,
  } = {}) {
    this.agentId = agentId;
    this.now = typeof now === "function" ? now : () => Number(now);
    this.auditSink = typeof audit === "function" ? audit : () => {};
    this.isEnabled = typeof isEnabled === "function" ? isEnabled : () => Boolean(isEnabled);
    this.issues = typeof issues === "function" ? issues : null;
    this.agents = agents;
    this.roomKinds = roomKinds ?? {};
    this.tasksProvider = tasks;
    this.agentHome = agentHome;
    this.rotationOptions = rotation;
    this._store = null;
    this._readStore = null;
    if (this.isEnabled()) this._store = this.#createStore();
    this.queue = Promise.resolve();
  }

  #createStore({ readOnly = false } = {}) {
    const store = new ExperienceStore({
      agentHome: this.agentHome,
      agentId: this.agentId,
      now: this.now,
      audit: (event) => this.auditSink(event),
      rotation: this.rotationOptions,
      readOnly,
    });
    if (!readOnly) {
      try {
        store.ensureMirrorMigration({ now: this.now() });
      } catch (err) {
        this.#audit("experience_mirror_failed", {
          reason: String(err?.code ?? err?.name ?? "mirror_migration_failed").slice(0, 80),
        });
      }
    }
    return store;
  }

  #hasLedgerFiles() {
    if (!this.agentHome) return false;
    const memoryDir = join(this.agentHome, "memory");
    return (
      existsSync(join(memoryDir, "experience.json")) ||
      existsSync(join(memoryDir, "experience.log.jsonl")) ||
      existsSync(join(memoryDir, "experience.commits.json"))
    );
  }

  get store() {
    if (!this.isEnabled()) {
      if (!this._readStore) {
        if (!this.#hasLedgerFiles()) return null;
        this._readStore = this.#createStore({ readOnly: true });
      }
      return this._readStore;
    }
    this._readStore = null;
    if (!this._store) this._store = this.#createStore();
    return this._store;
  }

  #audit(kind, fields = {}) {
    const { kind: itemKind, ...rest } = fields;
    this.auditSink({
      kind,
      agentId: this.agentId,
      ...rest,
      ...(itemKind !== undefined ? { itemKind } : {}),
    });
  }

  #enqueue(task) {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  #assertEnabled() {
    if (!this.isEnabled()) {
      throw experienceError("learning is disabled", {
        status: 409,
        code: "learning_disabled",
      });
    }
  }

  #currentSeq() {
    return this.store.version + 1;
  }

  #agentsNow() {
    return typeof this.agents === "function" ? this.agents() : this.agents;
  }

  #roomKindsNow() {
    return typeof this.roomKinds === "function" ? this.roomKinds() : (this.roomKinds ?? {});
  }

  #taskList() {
    if (typeof this.tasksProvider === "function") return this.tasksProvider() ?? [];
    return Array.isArray(this.tasksProvider) ? this.tasksProvider : [];
  }

  #humanSource(by, seq, now) {
    const principal = resolvePrincipal(by, { agents: this.#agentsNow() });
    const userId = principal.startsWith("user:") ? principal.slice(5) : principal;
    return {
      type: "human",
      id: `human:${userId}:${seq}`,
      principal,
      at: new Date(now).toISOString(),
    };
  }

  #mirrorBestEffort() {
    try {
      this.store.writeMirror({ now: this.now() });
    } catch {
      // mirror failure never affects commit
    }
  }

  #sweepLifecycle(now) {
    const items = this.store.items();
    const expired = expireItems(items, now);
    const afterExpire = items.map((item) => {
      const update = expired.updates.find((entry) => entry.id === item.id);
      return update ?? item;
    });
    const capacity = planCapacity(afterExpire, now);
    const updates = [
      ...expired.updates.map((item) => ({ item, reason: item.retiredReason ?? "ttl" })),
      ...capacity.updates.map((item) => ({ item, reason: "capacity" })),
    ];
    if (updates.length) {
      const events = updates.map(({ item, reason }) => ({
        type: "expired",
        id: item.id,
        item,
        reason,
      }));
      try {
        this.store.appendEvents(events, { now });
        for (const { item, reason } of updates) {
          if (reason === "capacity") {
            this.#audit("experience_capacity_evicted", { itemId: item.id, kind: item.kind, reason });
          } else {
            this.#audit("experience_expired", { itemId: item.id, kind: item.kind, reason });
          }
        }
      } catch (err) {
        this.#audit("experience_commit_failed", {
          reason: "lifecycle_sweep",
          error: String(err?.code ?? err?.name ?? "error").slice(0, 80),
        });
      }
    }
    if (capacity.removeIds.length) {
      try {
        this.store.pruneHistoryEvents(capacity.removeIds, { now });
        this.#audit("experience_pruned", { count: capacity.removeIds.length });
      } catch (err) {
        this.#audit("experience_commit_failed", {
          reason: "history_prune",
          error: String(err?.code ?? err?.name ?? "error").slice(0, 80),
        });
      }
    }
    if (updates.length || capacity.removeIds.length) this.#mirrorBestEffort();
  }

  #commitCandidate(
    raw,
    {
      trigger = null,
      now,
      by = "system",
      manual = false,
      lightweight = false,
      metaPatch = null,
      skipCommits = false,
    } = {},
  ) {
    if (trigger) {
      const record = this.store.triggerRecord(trigger);
      if (record) {
        this.#audit("experience_proposed", {
          trigger,
          sourceCount: Array.isArray(raw?.sources) ? raw.sources.length : 0,
          proposed: 0,
          activated: 0,
          candidates: 0,
          deduped: 1,
          rejected: 0,
          suppressed: 0,
          version: this.store.version,
        });
        return {
          action: "duplicate",
          duplicate: true,
          ids: record.ids ?? [],
          at: record.at ?? null,
          version: this.store.version,
        };
      }
    }
    const evaluated = evaluateCandidate(raw, {
      agentId: this.agentId,
      now,
      agents: this.#agentsNow(),
      roomKinds: this.#roomKindsNow(),
    });
    if (!evaluated.ok) {
      if (manual && evaluated.reason === "secret") {
        throw experienceError("secret detected", {
          status: 400,
          code: "secret_detected",
          reason: "secret",
        });
      }
      this.#audit("experience_rejected", {
        kind: raw?.kind ? String(raw.kind) : null,
        reason: evaluated.reason,
        ...(by ? { by } : {}),
      });
      return {
        action: evaluated.reason === "secret" ? "reject" : "reject",
        reason: evaluated.reason,
        duplicate: false,
        version: this.store.version,
      };
    }
    const candidate = evaluated.candidate;
    if (this.store.readOnly) {
      this.store.writePending({
        at: new Date(now).toISOString(),
        trigger: trigger ?? null,
        by,
        reason: "read_only",
        candidate,
        sources: candidate.sources,
      });
      this.#audit("experience_commit_failed", { reason: "read_only", trigger });
      this.issues?.({
        severity: "high",
        code: "experience_read_only",
        agentId: this.agentId,
        message: "experience ledger is read-only; candidate written to pending",
      });
      return {
        action: "pending",
        reason: "read_only",
        duplicate: false,
        version: this.store.version,
      };
    }
    const plan = planCommit({
      candidate,
      explanation: evaluated.reason,
      items: this.store.items(),
      tombstones: this.store.meta().tombstones ?? [],
      agentId: this.agentId,
      seq: this.store.version + 1,
      now,
    });
    if (plan.action === "reject") {
      this.#audit("experience_rejected", { kind: candidate.kind, reason: plan.reason ?? "invalid" });
      return {
        action: "reject",
        reason: plan.reason ?? "invalid",
        duplicate: false,
        version: this.store.version,
      };
    }
    if (plan.action === "suppress") {
      this.#audit("experience_suppressed", { kind: candidate.kind, reason: "forgotten_tombstone" });
      return { action: "suppress", reason: "tombstone", duplicate: false, version: this.store.version };
    }
    const created = plan.created ?? null;
    const updates = plan.updates ?? [];
    const oldUpdates = created ? updates.filter((item) => item.id !== created.id) : updates;
    const drafts = [];
    if (created) {
      drafts.push({
        type: created.status === "active" ? "activated" : "proposed",
        id: created.id,
        item: created,
        trigger,
        by,
        reason: evaluated.reason ?? plan.action,
      });
    }
    for (const item of oldUpdates) {
      const eventType =
        item.status === "superseded"
          ? "superseded"
          : item.status === "rejected"
            ? "rejected"
            : item.status === "expired"
              ? "expired"
              : "updated";
      drafts.push({
        type: eventType,
        id: item.id,
        item,
        trigger,
        by,
        reason: plan.action === "conflict" ? "conflict" : "state_superseded",
      });
    }
    if (!drafts.length) {
      return { action: plan.action, duplicate: false, version: this.store.version };
    }
    try {
      this.store.appendEvents(drafts, {
        now,
        tombstones: plan.tombstones,
        trigger,
        metaPatch,
        writeCommits: !skipCommits,
      });
    } catch (err) {
      this.#audit("experience_commit_failed", {
        reason: "write_failed",
        error: String(err?.code ?? err?.name ?? "error").slice(0, 80),
      });
      return {
        action: "failed",
        reason: "commit_failed",
        duplicate: false,
        version: this.store.version,
      };
    }

    const newCorroborators =
      plan.action === "merge"
        ? (updates[0]?.corroborators ?? []).filter(
            (principal) => !(plan.oldCorroborators ?? []).includes(principal),
          )
        : [];
    if (plan.action === "merge") {
      this.#audit("experience_merged", {
        itemId: updates[0].id,
        trigger,
        evidenceCount: updates[0].evidenceCount,
      });
      const mergedCorroborators = updates[0]?.corroborators ?? [];
      if (mergedCorroborators.length) {
        for (const principal of mergedCorroborators) {
          if (newCorroborators.includes(principal)) {
            this.#audit("experience_corroborated", {
              itemId: updates[0].id,
              principal,
              corroborators: mergedCorroborators.length,
              confidence: updates[0].confidence,
              activated: updates[0].status === "active",
            });
          }
        }
      }
    }
    if (plan.action === "conflict") {
      this.#audit("experience_conflict", {
        itemId: created?.id ?? null,
        reason: "same_key",
      });
    }
    if (plan.action === "supersede") {
      for (const item of oldUpdates) {
        this.#audit("experience_superseded", {
          itemId: item.id,
          byItemId: created?.id ?? null,
          reason: "state_key",
        });
      }
    }
    const affected = created ?? updates[0] ?? null;
    if (affected) {
      this.#audit(affected.status === "active" ? "experience_activated" : "experience_candidate", {
        itemId: affected.id,
        kind: affected.kind,
        origin: affected.origin,
        confidence: affected.confidence,
        reason: evaluated.reason ?? plan.action,
      });
    }
    this.#audit("experience_proposed", {
      trigger,
      sourceCount: candidate.sources.length,
      proposed: 1,
      activated: updates.some((item) => item.status === "active") ? 1 : 0,
      candidates: created?.status === "candidate" ? 1 : 0,
      deduped: 0,
      rejected: 0,
      suppressed: 0,
      version: this.store.version,
    });
    if (!lightweight) {
      this.#sweepLifecycle(now);
      this.#mirrorBestEffort();
      try {
        this.store.maybeRotate({ now });
      } catch (err) {
        this.#audit("experience_commit_failed", {
          reason: "rotation",
          error: String(err?.code ?? err?.name ?? "error").slice(0, 80),
        });
      }
    }
    return {
      action: plan.action,
      duplicate: false,
      item: clone(affected),
      items: plan.action === "merge" ? undefined : oldUpdates,
      ids: drafts.map((draft) => draft.id),
      reason: evaluated.reason ?? plan.reason ?? null,
      version: this.store.version,
    };
  }

  #experienceCounts(result, totals) {
    if (!result) return;
    if (result.duplicate || result.action === "duplicate") {
      totals.deduped += 1;
      return;
    }
    if (["create", "merge", "supersede", "conflict"].includes(result.action)) {
      totals.proposed += 1;
      if (result.item?.status === "active") totals.activated += 1;
      return;
    }
    if (result.action === "reject") totals.rejected += 1;
    else if (result.action === "suppress") totals.suppressed += 1;
  }

  #selectCatchupTasks(beforeAt, cursor) {
    const beforeMs = Date.parse(beforeAt);
    if (!Number.isFinite(beforeMs)) return [];
    const cursorMs = cursor?.cursorUpdatedAt ? Date.parse(cursor.cursorUpdatedAt) : NaN;
    const cursorId = cursor?.cursorId ?? "\uffff";
    return this.#taskList()
      .filter((task) => {
        if (!task || task.owner !== this.agentId) return false;
        if (!["done", "blocked", "failed"].includes(task.status)) return false;
        if (task.intervalMinutes > 0 || task.cron) return false;
        const updated = Date.parse(task.updatedAt ?? "");
        if (!Number.isFinite(updated) || updated > beforeMs) return false;
        if (cursor?.cursorUpdatedAt && Number.isFinite(cursorMs)) {
          if (updated < cursorMs) return false;
          if (updated === cursorMs && String(task.id) <= String(cursorId)) return false;
        }
        return true;
      })
      .sort(
        (left, right) =>
          Date.parse(left.updatedAt) - Date.parse(right.updatedAt) ||
          String(left.id).localeCompare(String(right.id)),
      );
  }

  #runCatchup({ handoffAt, now, totals }) {
    const store = this.store;
    const startedMs = this.now();
    let processed = 0;
    let skipped = 0;
    let failed = false;
    let round = store.meta().catchup;
    let lastKnown = round
      ? { beforeAt: round.beforeAt, cursorUpdatedAt: round.cursorUpdatedAt, cursorId: round.cursorId }
      : null;
    const budgetLeft = () => processed + skipped < 50 && this.now() - startedMs < 250;
    while (true) {
      if (!round) {
        if (!budgetLeft()) break;
        const meta = store.meta();
        const lastAt = meta.lastHandoffAt;
        if (!handoffAt || (lastAt && Date.parse(handoffAt) <= Date.parse(lastAt))) break;
        round = {
          beforeAt: handoffAt,
          cursorUpdatedAt: lastAt ?? new Date(0).toISOString(),
          cursorId: "\uffff",
          startedAt: new Date(now).toISOString(),
        };
        try {
          store.updateMeta({ catchup: round });
        } catch {
          failed = true;
          break;
        }
        lastKnown = {
          beforeAt: round.beforeAt,
          cursorUpdatedAt: round.cursorUpdatedAt,
          cursorId: round.cursorId,
        };
      }
      let candidates = this.#selectCatchupTasks(round.beforeAt, round);
      while (candidates.length && budgetLeft()) {
        const task = candidates[0];
        const entries = deriveCatchupTaskEntries({
          task,
          agentId: this.agentId,
          agents: this.#agentsNow(),
          now,
          roomId: task.roomId ?? null,
        });
        const record = latestTaskVerification(task);
        const pendingEntries = [];
        if (entries.verification && record) {
          pendingEntries.push({
            raw: entries.verification,
            trigger: `verify:${task.id}:${record.at}`,
          });
        }
        if (entries.outcome) {
          pendingEntries.push({
            raw: entries.outcome,
            trigger: `task:${task.id}:${task.status}:${task.updatedAt}`,
          });
        }
        let taskFailed = false;
        const nextRound = { ...round, cursorUpdatedAt: task.updatedAt, cursorId: task.id };
        let cursorPersisted = false;
        if (!pendingEntries.length) {
          skipped += 1;
          try {
            round = nextRound;
            store.updateMeta({ catchup: round });
          } catch {
            failed = true;
            break;
          }
          lastKnown = {
            beforeAt: round.beforeAt,
            cursorUpdatedAt: round.cursorUpdatedAt,
            cursorId: round.cursorId,
          };
          candidates = this.#selectCatchupTasks(round.beforeAt, round);
          continue;
        }
        for (let index = 0; index < pendingEntries.length; index += 1) {
          const entry = pendingEntries[index];
          const isLast = index === pendingEntries.length - 1;
          const committed = this.#commitCandidate(entry.raw, {
            trigger: entry.trigger,
            now,
            by: "system",
            lightweight: true,
            metaPatch: isLast ? { catchup: nextRound } : null,
            skipCommits: true,
          });
          this.#experienceCounts(committed, totals);
          if (["failed", "pending"].includes(committed.action)) {
            taskFailed = true;
            break;
          }
          if (isLast && ["create", "merge", "supersede", "conflict"].includes(committed.action)) {
            cursorPersisted = true;
          }
        }
        if (taskFailed) {
          failed = true;
          break;
        }
        round = nextRound;
        lastKnown = {
          beforeAt: round.beforeAt,
          cursorUpdatedAt: round.cursorUpdatedAt,
          cursorId: round.cursorId,
        };
        if (!cursorPersisted) {
          try {
            store.updateMeta({ catchup: round });
          } catch {
            failed = true;
            break;
          }
        }
        processed += 1;
        candidates = this.#selectCatchupTasks(round.beforeAt, round);
      }
      if (failed) {
        try {
          store.updateMeta({ catchup: round });
        } catch {
          // keep the last persisted cursor
        }
        break;
      }
      if (!candidates.length) {
        const metaNow = store.meta();
        const nextLast =
          !metaNow.lastHandoffAt || Date.parse(round.beforeAt) > Date.parse(metaNow.lastHandoffAt)
            ? round.beforeAt
            : metaNow.lastHandoffAt;
        try {
          store.updateMeta({ lastHandoffAt: nextLast, catchup: null });
        } catch {
          failed = true;
          break;
        }
        lastKnown = null;
        round = null;
        const moreHandoff = handoffAt && (!nextLast || Date.parse(handoffAt) > Date.parse(nextLast));
        if (!budgetLeft() || !moreHandoff) break;
        continue;
      }
      try {
        store.updateMeta({ catchup: round });
      } catch {
        // cursor is already persisted after the last successful task
      }
      break;
    }
    const metaFinal = store.meta();
    const finalRound = metaFinal.catchup;
    return {
      processed,
      skipped,
      completed: finalRound === null,
      failed,
      beforeAt: finalRound?.beforeAt ?? lastKnown?.beforeAt ?? handoffAt ?? null,
      cursorUpdatedAt: finalRound?.cursorUpdatedAt ?? null,
      cursorId: finalRound?.cursorId ?? null,
      remaining: finalRound ? this.#selectCatchupTasks(finalRound.beforeAt, finalRound).length : 0,
    };
  }

  #runReadOnlyCatchup({ handoffAt, now }) {
    const store = this.store;
    const meta = store.meta();
    const persisted = store.readOnlyCatchupState();
    const lastHandoffAt =
      [persisted?.lastHandoffAt, meta.lastHandoffAt]
        .filter(Boolean)
        .sort((left, right) => Date.parse(right) - Date.parse(left))[0] ?? null;
    let round = persisted?.catchup ?? meta.catchup ?? null;
    if (!round) {
      if (!handoffAt || (lastHandoffAt && Date.parse(handoffAt) <= Date.parse(lastHandoffAt))) {
        return {
          processed: 0,
          skipped: 0,
          pending: 0,
          completed: false,
          failed: false,
          readOnly: true,
          capacityFull: false,
          beforeAt: handoffAt ?? null,
          cursorUpdatedAt: null,
          cursorId: null,
          remaining: 0,
        };
      }
      round = {
        beforeAt: handoffAt,
        cursorUpdatedAt: lastHandoffAt ?? new Date(0).toISOString(),
        cursorId: "\uffff",
        startedAt: new Date(now).toISOString(),
      };
    }
    // A read-only ledger cannot persist meta.catchup, so the scan cursor needs
    // its own durable sidecar. Without it, tasks with no candidate (and
    // candidates beyond the pending buffer) would be rescanned forever.
    store.writeReadOnlyCatchupState({ lastHandoffAt, catchup: round });
    const startedMs = this.now();
    let processed = 0;
    let skipped = 0;
    let pending = 0;
    let capacityFull = false;
    let failed = false;
    const pendingTriggers = new Set(
      store
        .pendingRecords()
        .map((entry) => entry?.trigger)
        .filter(Boolean),
    );
    const alreadyHandled = (trigger) => pendingTriggers.has(trigger) || Boolean(store.triggerRecord(trigger));
    const entriesForTask = (task) => {
      const entries = deriveCatchupTaskEntries({
        task,
        agentId: this.agentId,
        agents: this.#agentsNow(),
        now,
        roomId: task.roomId ?? null,
      });
      const record = latestTaskVerification(task);
      const out = [];
      if (entries.verification && record) {
        out.push({
          raw: entries.verification,
          trigger: `verify:${task.id}:${record.at}`,
        });
      }
      if (entries.outcome) {
        out.push({
          raw: entries.outcome,
          trigger: `task:${task.id}:${task.status}:${task.updatedAt}`,
        });
      }
      return out;
    };
    let candidates = this.#selectCatchupTasks(round.beforeAt, round);
    while (candidates.length && processed + skipped < 50 && this.now() - startedMs < 250) {
      const task = candidates[0];
      const entriesToQueue = entriesForTask(task);
      if (!entriesToQueue.length) {
        skipped += 1;
        round = { ...round, cursorUpdatedAt: task.updatedAt, cursorId: task.id };
        candidates = this.#selectCatchupTasks(round.beforeAt, round);
        continue;
      }
      const freshEntries = entriesToQueue.filter((entry) => !alreadyHandled(entry.trigger));
      if (!freshEntries.length) {
        round = { ...round, cursorUpdatedAt: task.updatedAt, cursorId: task.id };
        candidates = this.#selectCatchupTasks(round.beforeAt, round);
        continue;
      }
      for (const entry of freshEntries) {
        try {
          const result = this.#commitCandidate(entry.raw, {
            trigger: entry.trigger,
            now,
            by: "system",
            lightweight: true,
          });
          if (result.action === "pending") {
            pending += 1;
            pendingTriggers.add(entry.trigger);
          }
        } catch (err) {
          if (err?.code === "experience_pending_full") {
            capacityFull = true;
            break;
          }
          const issue = {
            severity: "high",
            code: "experience_read_only",
            agentId: this.agentId,
            message: "experience ledger is read-only; candidate pending write failed",
          };
          this.issues?.(issue);
          this.#audit("experience_commit_failed", {
            reason: "read_only_pending",
            trigger: entry.trigger,
          });
          // Transient pending write failure: stop before this task so the cursor
          // is neither advanced nor cleared and the task is retried after recovery.
          failed = true;
          break;
        }
      }
      if (capacityFull || failed) break;
      processed += 1;
      round = { ...round, cursorUpdatedAt: task.updatedAt, cursorId: task.id };
      candidates = this.#selectCatchupTasks(round.beforeAt, round);
    }
    const remaining = candidates.length;
    if (!failed && !remaining) {
      const nextLast =
        !lastHandoffAt || Date.parse(round.beforeAt) > Date.parse(lastHandoffAt)
          ? round.beforeAt
          : lastHandoffAt;
      store.writeReadOnlyCatchupState({ lastHandoffAt: nextLast, catchup: null });
      return {
        processed,
        skipped,
        pending,
        completed: false,
        failed: false,
        readOnly: true,
        capacityFull: false,
        beforeAt: round.beforeAt,
        cursorUpdatedAt: null,
        cursorId: null,
        remaining: 0,
      };
    }
    store.writeReadOnlyCatchupState({ lastHandoffAt, catchup: round });
    if (capacityFull) {
      this.issues?.({
        severity: "high",
        code: "experience_pending_full",
        agentId: this.agentId,
        message: `experience pending buffer is full (limit ${EXPERIENCE_LIMITS.pendingEntries}); read-only catch-up stopped with ${remaining} task(s) remaining`,
      });
    }
    return {
      processed,
      skipped,
      pending,
      completed: false,
      failed,
      readOnly: true,
      capacityFull,
      beforeAt: round.beforeAt,
      cursorUpdatedAt: round.cursorUpdatedAt,
      cursorId: round.cursorId,
      remaining,
    };
  }

  observeHandoff({
    agentId = null,
    structuredArchivePath = null,
    structured = null,
    reason = "manual",
    now = this.now(),
  } = {}) {
    return this.#enqueue(() => {
      if (!this.isEnabled()) {
        return { skipped: true, reason: "learning_disabled", version: null };
      }
      if (agentId && agentId !== this.agentId) {
        throw experienceError("agent mismatch", { status: 400, code: "invalid_request" });
      }
      const store = this.store;
      const archiveName = structuredArchivePath
        ? basename(String(structuredArchivePath))
        : `handoff-${new Date(now).toISOString().replace(/[:.]/g, "-")}.json`;
      const handoffKey = `handoff:${archiveName}`;
      const existing = store.triggerRecord(handoffKey);
      const metaBefore = store.meta();
      const readOnlyCatchup = store.readOnly ? store.readOnlyCatchupState() : null;
      if (existing && !metaBefore.catchup && !readOnlyCatchup?.catchup) {
        return {
          duplicate: true,
          trigger: handoffKey,
          version: store.version,
          proposed: 0,
          activated: 0,
          deduped: 0,
        };
      }
      const totals = { proposed: 0, activated: 0, deduped: 0, rejected: 0, suppressed: 0 };
      const handoffAt = existing ? null : (structured?.generatedAt ?? new Date(now).toISOString());
      const catchup = store.readOnly
        ? this.#runReadOnlyCatchup({ handoffAt, now })
        : this.#runCatchup({ handoffAt, now, totals });
      if (!store.readOnly) {
        try {
          store.flushCommits();
        } catch {
          // derived cache; load rebuilds it from snapshot meta.triggers
        }
      }
      if (!store.readOnly && catchup.processed > 0) {
        this.#sweepLifecycle(now);
        this.#mirrorBestEffort();
        try {
          store.maybeRotate({ now });
        } catch (err) {
          this.#audit("experience_commit_failed", {
            reason: "rotation",
            error: String(err?.code ?? err?.name ?? "error").slice(0, 80),
          });
        }
      }
      if (!catchup.failed && !store.readOnly && !existing) {
        try {
          store.recordTrigger(handoffKey, {
            at: new Date(now).toISOString(),
            ids: [],
            result: "committed",
          });
        } catch (err) {
          this.#audit("experience_commit_failed", {
            reason: "handoff_trigger",
            trigger: handoffKey,
            error: String(err?.code ?? err?.name ?? "error").slice(0, 80),
          });
        }
      }
      this.#audit("experience_catchup", {
        trigger: handoffKey,
        beforeAt: catchup.beforeAt ?? null,
        processed: catchup.processed,
        skipped: catchup.skipped,
        remaining: catchup.remaining,
        cursorUpdatedAt: catchup.cursorUpdatedAt ?? null,
        cursorId: catchup.cursorId ?? null,
        completed: Boolean(catchup.completed),
        reason: String(reason ?? "manual"),
        ...(catchup.capacityFull
          ? {
              capacityFull: true,
              stopReason: "pending_capacity_full",
              pendingLimit: EXPERIENCE_LIMITS.pendingEntries,
            }
          : {}),
      });
      return {
        duplicate: Boolean(existing),
        trigger: handoffKey,
        version: store.version,
        proposed: totals.proposed,
        activated: totals.activated,
        deduped: totals.deduped,
        rejected: totals.rejected,
        suppressed: totals.suppressed,
        processed: catchup.processed,
        skipped: catchup.skipped,
        remaining: catchup.remaining,
        catchup: {
          processed: catchup.processed,
          skipped: catchup.skipped,
          remaining: catchup.remaining,
          completed: catchup.completed,
          ...(catchup.capacityFull ? { capacityFull: true, stopReason: "pending_capacity_full" } : {}),
        },
        ...(catchup.pending !== undefined ? { pending: catchup.pending } : {}),
        ...(catchup.capacityFull
          ? {
              capacityFull: true,
              stopReason: "pending_capacity_full",
              pendingLimit: EXPERIENCE_LIMITS.pendingEntries,
            }
          : {}),
        completed: catchup.completed,
        failed: catchup.failed,
        readOnly: Boolean(store.readOnly),
      };
    });
  }

  observeTaskOutcome({
    agentId = null,
    task = null,
    outcome = null,
    summary = "",
    roomId = null,
    triggerKey = null,
    now = this.now(),
  } = {}) {
    return this.#enqueue(() => {
      if (!this.isEnabled()) return { skipped: true, reason: "learning_disabled" };
      if (!task || task.owner !== this.agentId || (agentId && agentId !== this.agentId)) {
        return { skipped: true, reason: "not_owner" };
      }
      const resolvedOutcome = outcome ?? task.status;
      const raw = deriveTaskOutcomeCandidate({
        task,
        agentId: this.agentId,
        summary,
        outcome: resolvedOutcome,
        now,
        roomId,
      });
      if (!raw) return { skipped: true, reason: "no_summary" };
      const trigger = triggerKey ?? `task:${task.id}:${resolvedOutcome}:${task.updatedAt}`;
      const result = this.#commitCandidate(raw, { trigger, now, by: "system" });
      return { ...result, trigger };
    });
  }

  observeVerification({
    agentId = null,
    task = null,
    planned = null,
    verification = null,
    failures = null,
    blocked = null,
    by = null,
    triggerKey = null,
    now = this.now(),
  } = {}) {
    return this.#enqueue(() => {
      if (!this.isEnabled()) return { skipped: true, reason: "learning_disabled" };
      if (!task || task.owner !== this.agentId || (agentId && agentId !== this.agentId)) {
        return { skipped: true, reason: "not_owner" };
      }
      const record = verification ?? planned?.verification ?? latestTaskVerification(task);
      if (!record || !record.at || !["pass", "fail"].includes(record.verdict)) {
        return { skipped: true, reason: "no_verification" };
      }
      const raw = deriveTaskVerificationCandidate({
        task,
        agentId: this.agentId,
        verification: record,
        failures: planned?.failures ?? failures,
        blocked: planned?.blocked ?? blocked ?? task.verificationFailed,
        by,
        agents: this.#agentsNow(),
        now,
        roomId: task.roomId ?? null,
      });
      if (!raw) return { skipped: true, reason: "no_verification" };
      const trigger = triggerKey ?? `verify:${task.id}:${record.at}`;
      const result = this.#commitCandidate(raw, { trigger, now, by: "system" });
      return { ...result, trigger };
    });
  }

  propose(raw, { trigger = null, now = this.now(), by = "system" } = {}) {
    return this.#enqueue(() => {
      this.#assertEnabled();
      return this.#commitCandidate(raw, { trigger, now, by });
    });
  }

  add(
    { kind, key, summary, detail, scope, roomId, sensitivity, expiresAt } = {},
    { trigger = null, now = this.now(), by = "local" } = {},
  ) {
    return this.#enqueue(() => {
      this.#assertEnabled();
      const seq = this.#currentSeq();
      const source = this.#humanSource(by, seq, now);
      const raw = {
        kind,
        key,
        summary,
        detail,
        scope,
        roomId,
        sensitivity,
        origin: "human",
        sources: [source],
      };
      const result = this.#commitCandidate(raw, { trigger, now, by, manual: true });
      if (result.action === "failed" || result.action === "reject") {
        if (result.reason === "secret") {
          throw experienceError("secret detected", {
            status: 400,
            code: "secret_detected",
            reason: "secret",
          });
        }
        throw experienceError(`invalid experience item: ${result.reason ?? "rejected"}`, {
          status: 400,
          code: "invalid_request",
        });
      }
      let finalResult = result;
      if (result.item && expiresAt) {
        // Manual expiry overrides are applied as a follow-up edit event.
        finalResult = this.#editUnlocked(result.item.id, { expiresAt }, { by, now, reason: "manual_expiry" });
      }
      this.#audit("experience_added", {
        itemId: finalResult.item?.id ?? null,
        kind: finalResult.item?.kind ?? kind ?? null,
        by,
        action: "add",
      });
      this.#mirrorBestEffort();
      return finalResult;
    });
  }

  approve(itemId, { by = "local", now = this.now(), trigger = null } = {}) {
    return this.#enqueue(() => {
      this.#assertEnabled();
      const item = this.store.item(itemId);
      if (!item) throw experienceError("experience item not found", { status: 404, code: "not_found" });
      if (item.status !== "candidate") {
        throw experienceError("invalid experience transition", {
          status: 409,
          code: "invalid_experience_transition",
        });
      }
      const seq = this.#currentSeq();
      const principal = resolvePrincipal(by, { agents: this.#agentsNow() });
      const approved = {
        ...item,
        status: "active",
        confidence: deriveConfidence(item.origin, item.corroborators, []),
        flags: (item.flags ?? []).filter((flag) => flag !== "needs_review"),
        conflictWith: [],
        approvedBy: principal,
        approvedAt: new Date(now).toISOString(),
        revision: (item.revision ?? 1) + 1,
        updatedAt: new Date(now).toISOString(),
      };
      const source = this.#humanSource(by, seq, now);
      if (!approved.sources.some((entry) => entry.type === source.type && entry.id === source.id)) {
        approved.sources = [...approved.sources, source].slice(0, EXPERIENCE_LIMITS.sources);
      }
      approved.expiresAt = expiresAtFor(approved.kind, now);
      const events = [
        {
          type: "approved",
          id: approved.id,
          item: approved,
          trigger,
          by,
          reason: "approved",
        },
      ];
      const others = this.store
        .items()
        .filter(
          (entry) => entry.id !== approved.id && entry.kind === approved.kind && entry.key === approved.key,
        );
      for (const other of others) {
        if (other.status === "active") {
          events.push({
            type: "superseded",
            id: other.id,
            item: {
              ...other,
              status: "superseded",
              supersededBy: approved.id,
              conflictWith: [],
              revision: (other.revision ?? 1) + 1,
              updatedAt: new Date(now).toISOString(),
            },
            trigger,
            by,
            reason: "conflict_resolved",
          });
          this.#audit("experience_superseded", {
            itemId: other.id,
            byItemId: approved.id,
            reason: "conflict_resolved",
          });
        } else if (other.status === "candidate") {
          events.push({
            type: "rejected",
            id: other.id,
            item: {
              ...other,
              status: "rejected",
              conflictWith: [],
              revision: (other.revision ?? 1) + 1,
              updatedAt: new Date(now).toISOString(),
            },
            trigger,
            by,
            reason: "conflict_lost",
          });
          this.#audit("experience_rejected", {
            itemId: other.id,
            kind: other.kind,
            reason: "conflict_lost",
            by,
          });
        }
      }
      this.store.appendEvents(events, { now, trigger });
      this.#audit("experience_approved", { itemId: approved.id, by, action: "approve" });
      this.#audit("experience_activated", {
        itemId: approved.id,
        kind: approved.kind,
        origin: approved.origin,
        confidence: approved.confidence,
        reason: "approved",
      });
      this.#mirrorBestEffort();
      return { action: "approve", item: clone(approved), duplicate: false, version: this.store.version };
    });
  }

  reject(itemId, { by = "local", now = this.now(), reason = "rejected", trigger = null } = {}) {
    return this.#enqueue(() => {
      this.#assertEnabled();
      const item = this.store.item(itemId);
      if (!item) throw experienceError("experience item not found", { status: 404, code: "not_found" });
      if (item.status !== "candidate") {
        throw experienceError("invalid experience transition", {
          status: 409,
          code: "invalid_experience_transition",
        });
      }
      const seq = this.#currentSeq();
      const updated = {
        ...item,
        status: "rejected",
        conflictWith: [],
        flags: (item.flags ?? []).filter((flag) => flag !== "needs_review"),
        revision: (item.revision ?? 1) + 1,
        updatedAt: new Date(now).toISOString(),
      };
      updated.sources = [...updated.sources, this.#humanSource(by, seq, now)].slice(
        0,
        EXPERIENCE_LIMITS.sources,
      );
      this.store.appendEvents([{ type: "rejected", id: updated.id, item: updated, trigger, by, reason }], {
        now,
        trigger,
      });
      this.#audit("experience_rejected", { itemId: updated.id, kind: updated.kind, reason, by });
      this.#mirrorBestEffort();
      return { action: "reject", item: clone(updated), duplicate: false, version: this.store.version };
    });
  }

  forget(itemId, { by = "local", now = this.now(), trigger = null } = {}) {
    return this.#enqueue(() => {
      this.#assertEnabled();
      const item = this.store.item(itemId);
      if (!item) throw experienceError("experience item not found", { status: 404, code: "not_found" });
      if (item.status === "forgotten") {
        throw experienceError("invalid experience transition", {
          status: 409,
          code: "invalid_experience_transition",
        });
      }
      const seq = this.#currentSeq();
      const forgotten = {
        ...item,
        status: "forgotten",
        conflictWith: [],
        flags: [],
        revision: (item.revision ?? 1) + 1,
        updatedAt: new Date(now).toISOString(),
      };
      forgotten.sources = [...forgotten.sources, this.#humanSource(by, seq, now)].slice(
        0,
        EXPERIENCE_LIMITS.sources,
      );
      const tombstones = addTombstone(this.store.meta().tombstones ?? [], forgotten, now);
      const events = [
        { type: "forgotten", id: forgotten.id, item: forgotten, trigger, by, reason: "forgotten" },
      ];
      const others = this.store.items().filter((entry) => entry.id !== forgotten.id);
      for (const other of others) {
        if (!(other.conflictWith ?? []).includes(forgotten.id)) continue;
        const conflictWith = other.conflictWith.filter((id) => id !== forgotten.id);
        const updated = {
          ...other,
          conflictWith,
          confidence: deriveConfidence(other.origin, other.corroborators, conflictWith),
          revision: (other.revision ?? 1) + 1,
          updatedAt: new Date(now).toISOString(),
        };
        events.push({
          type: "updated",
          id: updated.id,
          item: updated,
          trigger,
          by,
          reason: "conflict_cleared",
        });
      }
      this.store.appendEvents(events, { now, tombstones, trigger });
      this.#audit("experience_forgotten", { itemId: item.id, by, action: "forget" });
      this.#mirrorBestEffort();
      return { action: "forget", item: clone(forgotten), duplicate: false, version: this.store.version };
    });
  }

  restore(itemId, { by = "local", now = this.now(), trigger = null } = {}) {
    return this.#enqueue(() => {
      this.#assertEnabled();
      const item = this.store.item(itemId);
      if (!item) throw experienceError("experience item not found", { status: 404, code: "not_found" });
      if (!["superseded", "expired"].includes(item.status)) {
        throw experienceError("invalid experience transition", {
          status: 409,
          code: "invalid_experience_transition",
        });
      }
      const conflict = this.store
        .items()
        .find(
          (entry) =>
            entry.id !== item.id &&
            entry.kind === item.kind &&
            entry.key === item.key &&
            entry.status === "active",
        );
      if (conflict) {
        throw experienceError("conflict exists", { status: 409, code: "conflict_exists" });
      }
      const seq = this.#currentSeq();
      const restoredBase = {
        ...item,
        status: "candidate",
        conflictWith: [],
        retiredReason: undefined,
        supersededBy: null,
        revision: (item.revision ?? 1) + 1,
        updatedAt: new Date(now).toISOString(),
        expiresAt: expiresAtFor(item.kind, now),
      };
      delete restoredBase.retiredReason;
      restoredBase.flags = (restoredBase.flags ?? []).filter((flag) => flag !== "needs_review");
      restoredBase.confidence = deriveConfidence(restoredBase.origin, restoredBase.corroborators, []);
      restoredBase.status = decideStatus({
        origin: restoredBase.origin,
        confidence: restoredBase.confidence,
        flags: restoredBase.flags,
        conflictWith: [],
        corroborators: restoredBase.corroborators,
        agentId: this.agentId,
        verifierPrincipal: verifiedPrincipal(restoredBase.sources),
      });
      restoredBase.sources = [...restoredBase.sources, this.#humanSource(by, seq, now)].slice(
        0,
        EXPERIENCE_LIMITS.sources,
      );
      this.store.appendEvents(
        [{ type: "restored", id: restoredBase.id, item: restoredBase, trigger, by, reason: "restored" }],
        { now, trigger },
      );
      this.#audit("experience_restored", { itemId: restoredBase.id, by, action: "restore" });
      this.#mirrorBestEffort();
      return { action: "restore", item: clone(restoredBase), duplicate: false, version: this.store.version };
    });
  }

  #editUnlocked(itemId, patch = {}, { by = "local", now = this.now(), trigger = null } = {}) {
    const item = this.store.item(itemId);
    if (!item) throw experienceError("experience item not found", { status: 404, code: "not_found" });
    if (item.status === "forgotten") {
      throw experienceError("invalid experience transition", {
        status: 409,
        code: "invalid_experience_transition",
      });
    }
    const rawSummary = patch.summary ?? item.summary;
    const rawDetail = patch.detail === undefined ? item.detail : patch.detail;
    if (
      (patch.summary !== undefined && secretScan(rawSummary).hit) ||
      (patch.detail !== undefined && secretScan(rawDetail).hit)
    ) {
      throw experienceError("secret detected", {
        status: 400,
        code: "secret_detected",
        reason: "secret",
      });
    }
    const seq = this.#currentSeq();
    const next = {
      ...item,
      revision: (item.revision ?? 1) + 1,
      updatedAt: new Date(now).toISOString(),
    };
    if (patch.kind !== undefined) {
      if (!["fact", "decision", "preference", "lesson"].includes(patch.kind)) {
        throw experienceError("invalid experience kind", { status: 400, code: "invalid_request" });
      }
      next.kind = patch.kind;
    }
    if (patch.summary !== undefined) {
      next.summary = normalizeExperienceText(rawSummary, {
        maxChars: EXPERIENCE_LIMITS.summaryChars,
      });
      if (!next.summary) {
        throw experienceError("summary is required", { status: 400, code: "invalid_request" });
      }
      next.key =
        patch.key !== undefined
          ? normalizeExperienceKey(patch.key, { kind: next.kind, summary: next.summary })
          : item.key;
    }
    if (patch.key !== undefined && patch.summary === undefined) {
      next.key = normalizeExperienceKey(patch.key, { kind: next.kind, summary: next.summary });
    }
    if (patch.detail !== undefined) {
      next.detail = patch.detail
        ? normalizeExperienceText(rawDetail, { maxChars: EXPERIENCE_LIMITS.detailChars })
        : null;
    }
    if (patch.scope !== undefined) {
      if (!["agent", "room"].includes(patch.scope)) {
        throw experienceError("invalid scope", { status: 400, code: "invalid_request" });
      }
      next.scope = patch.scope;
      next.roomId = next.scope === "room" ? (patch.roomId ?? item.roomId ?? null) : null;
      if (next.scope === "room" && !next.roomId) {
        throw experienceError("roomId is required", { status: 400, code: "invalid_request" });
      }
      next.sensitivity =
        next.scope === "room" ? (patch.sensitivity ?? item.sensitivity ?? "private") : "normal";
    }
    if (patch.expiresAt !== undefined) {
      if (patch.expiresAt === null || patch.expiresAt === "") {
        next.expiresAt = null;
      } else {
        const parsed = Date.parse(patch.expiresAt);
        if (!Number.isFinite(parsed)) {
          throw experienceError("invalid expiresAt", { status: 400, code: "invalid_request" });
        }
        next.expiresAt = new Date(parsed).toISOString();
      }
    }
    if (next.origin !== "human") {
      next.editedFrom = item.origin;
      next.origin = "human";
    }
    next.flags = (next.flags ?? []).filter((flag) => flag !== "needs_review" && flag !== "capacity");
    next.conflictWith = [];
    next.approvedBy = next.approvedBy ?? resolvePrincipal(by, { agents: this.#agentsNow() });
    next.approvedAt = next.approvedAt ?? new Date(now).toISOString();
    next.confidence = deriveConfidence("human", next.corroborators, []);
    const decision = decideStatus({
      origin: "human",
      confidence: next.confidence,
      flags: next.flags,
      conflictWith: [],
      corroborators: next.corroborators,
      agentId: this.agentId,
      approvedBy: next.approvedBy ?? by,
    });
    next.status = decision;
    next.sources = [...(next.sources ?? []), this.#humanSource(by, seq, now)].slice(
      0,
      EXPERIENCE_LIMITS.sources,
    );
    this.store.appendEvents(
      [{ type: "edited", id: next.id, item: next, trigger, by, reason: patch.reason ?? "edited" }],
      { now, trigger },
    );
    this.#audit("experience_edited", {
      itemId: next.id,
      kind: next.kind,
      by,
      action: "edit",
    });
    return { action: "edit", item: clone(next), duplicate: false, version: this.store.version };
  }

  edit(itemId, patch = {}, { by = "local", now = this.now(), trigger = null } = {}) {
    return this.#enqueue(() => {
      this.#assertEnabled();
      const result = this.#editUnlocked(itemId, patch, { by, now, trigger });
      this.#mirrorBestEffort();
      return result;
    });
  }

  expire(itemId, { by = "local", now = this.now(), trigger = null } = {}) {
    return this.#enqueue(() => {
      this.#assertEnabled();
      const item = this.store.item(itemId);
      if (!item) throw experienceError("experience item not found", { status: 404, code: "not_found" });
      if (!["active", "candidate"].includes(item.status)) {
        throw experienceError("invalid experience transition", {
          status: 409,
          code: "invalid_experience_transition",
        });
      }
      const seq = this.#currentSeq();
      const expired = {
        ...item,
        status: "expired",
        revision: (item.revision ?? 1) + 1,
        updatedAt: new Date(now).toISOString(),
      };
      expired.sources = [...expired.sources, this.#humanSource(by, seq, now)].slice(
        0,
        EXPERIENCE_LIMITS.sources,
      );
      this.store.appendEvents(
        [{ type: "expired", id: expired.id, item: expired, trigger, by, reason: "manual" }],
        { now, trigger },
      );
      this.#audit("experience_expired", {
        itemId: expired.id,
        kind: expired.kind,
        reason: "manual",
      });
      this.#mirrorBestEffort();
      return { action: "expire", item: clone(expired), duplicate: false, version: this.store.version };
    });
  }

  purge({ confirm = false, keepTombstones = false, by = "local", trigger = null, now = this.now() } = {}) {
    return this.#enqueue(() => {
      this.#assertEnabled();
      if (confirm !== true) {
        throw experienceError("confirm is required", { status: 400, code: "invalid_request" });
      }
      void by;
      void trigger;
      const result = this.store.purge({ now, keepTombstones });
      return { action: "purge", ...result, version: this.store.version };
    });
  }

  list({ status, kind, scope, limit = 200 } = {}) {
    const statuses = status
      ? new Set(
          String(status)
            .split(",")
            .map((entry) => entry.trim())
            .filter(Boolean),
        )
      : null;
    const max = Math.max(1, Math.min(500, Number(limit) || 200));
    const store = this.store;
    if (!store) {
      return {
        version: 0,
        epoch: 1,
        readOnly: false,
        stats: statsForItems([]),
        items: [],
      };
    }
    const items = store
      .items()
      .filter(
        (item) =>
          (!statuses || statuses.has(item.status)) &&
          (!kind || item.kind === kind) &&
          (!scope || item.scope === scope),
      )
      .sort((a, b) => {
        const at = Date.parse(b.updatedAt ?? 0) || 0;
        const bt = Date.parse(a.updatedAt ?? 0) || 0;
        return bt - at || Number(b.seq) - Number(a.seq);
      })
      .slice(0, max);
    return {
      version: store.version,
      epoch: store.epoch,
      readOnly: store.readOnly,
      stats: store.stats(),
      items,
    };
  }

  snapshot(agentIdOrOptions = {}, maybeOptions = {}) {
    const options = typeof agentIdOrOptions === "string" ? maybeOptions : agentIdOrOptions;
    if (typeof agentIdOrOptions === "string" && agentIdOrOptions !== this.agentId) {
      throw experienceError("agent not found", { status: 404, code: "not_found" });
    }
    const store = this.store;
    if (!store) {
      return {
        entries: [],
        omitted: 0,
        text: "",
        chars: 0,
        budget: EXPERIENCE_LIMITS.promptBudgetChars,
        version: 0,
        epoch: 1,
        readOnly: false,
      };
    }
    const now = options.now ?? this.now();
    const result = selectExperienceForPrompt(store.items(), {
      roomId: options.roomId ?? null,
      now,
      budget: options.budget ?? options.promptBudgetChars ?? EXPERIENCE_LIMITS.promptBudgetChars,
      limit: options.limit ?? EXPERIENCE_LIMITS.promptEntries,
    });
    return {
      ...result,
      version: store.version,
      epoch: store.epoch,
      readOnly: store.readOnly,
    };
  }

  stats() {
    const store = this.store;
    if (!store) {
      return {
        ...statsForItems([]),
        version: 0,
        epoch: 1,
        baseVersion: 0,
        readOnly: false,
        tombstoneCount: 0,
      };
    }
    return store.stats();
  }
}

function verifiedPrincipal(sources = []) {
  const source = (sources ?? []).find((entry) => entry.type === "verify");
  return source?.principal ?? null;
}

// Re-exported policy helpers used by wiring/tests without importing policy twice.
export { MIRROR_MANAGED_HEADER, createTombstone, itemSummaryHash, itemScore, tombstoneMatches };
