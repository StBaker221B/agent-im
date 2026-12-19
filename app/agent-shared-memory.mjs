// Per-agent shared memory: append-only log + profile mirror + deterministic
// turn summarizer + single-writer broker. Control-plane module; runtimes never
// write these files directly. See docs/agent-concurrency-design.md §10.1/B2.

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
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";

export const MEMORY_LIMITS = Object.freeze({
  maxEntryChars: 400,
  maxEntriesPerTurn: 20,
  maxTurnBytes: 8192,
  recentLimit: 12,
});

export const MEMORY_KINDS = Object.freeze(["fact", "decision", "summary", "profile"]);
const KIND_SET = new Set(MEMORY_KINDS);
const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{8,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:password|passwd|passphrase|token|api[_-]?key|secret|credential)\s*[:=]\s*[^\s,;]+/gi,
  /\b\d{3}-\d{2}-\d{4}\b/g,
];
const RAW_CONTENT_LINE = /^(?:```|~~~|\s*(?:\/\/|#!|<\?xml|-----BEGIN ))/;

export function sanitizeMemoryText(value, maxChars = MEMORY_LIMITS.maxEntryChars) {
  let text = String(value ?? "")
    .replace(/\r\n?/g, "\n")
    .split("")
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 32 || code === 9 || code === 10 || code === 13;
    })
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  for (const pattern of SECRET_PATTERNS) text = text.replace(pattern, "[redacted]");
  text = text.replace(/\b([A-Za-z0-9+/=]{120,})\b/g, "[redacted]");
  if (text.length > maxChars) text = `${text.slice(0, Math.max(1, maxChars - 1))}…`;
  return text;
}

function stripReplyMarkerLines(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => {
      if (!line) return false;
      if (RAW_CONTENT_LINE.test(line)) return false;
      if (/^MEMORY\s*:/i.test(line)) return false;
      if (
        /^(PASS|ACK|REACT|ASK_HUMAN|REQUEST_TOOL|REQUEST_ROOM|INVITE|ASSIGN|CLAIM|RELEASE|DONE|BLOCK|FAIL|TASK|ARTIFACT|DECISION)\b/i.test(
          line,
        )
      ) {
        return false;
      }
      if (/^```/.test(line)) return false;
      return true;
    });
}

function normalizeRefs(refs) {
  if (!refs || typeof refs !== "object") return {};
  const out = {};
  for (const key of ["eventId", "turnId", "roomId", "threadId", "path"]) {
    const value = refs[key];
    if (typeof value === "string" && value.trim()) out[key] = sanitizeMemoryText(value, 160);
  }
  return out;
}

function normalizeCandidate(item, defaultKind) {
  if (item == null) return null;
  let kind = defaultKind;
  let key = null;
  let summary = "";
  let raw = item;
  if (typeof item === "string") summary = item;
  else if (typeof item === "object") {
    if (item.kind && KIND_SET.has(String(item.kind))) kind = String(item.kind);
    if (item.key != null && String(item.key).trim()) key = String(item.key).trim().slice(0, 120);
    summary = item.summary ?? item.value ?? item.text ?? item.fact ?? item.decision ?? "";
    raw = item;
  }
  if (!KIND_SET.has(kind)) return null;
  if (kind === "profile" && !key) return null;
  const clean = sanitizeMemoryText(summary);
  if (!clean) return null;
  const entry = { kind, key, summary: clean };
  if (raw && typeof raw === "object") {
    const refs = normalizeRefs(raw.refs);
    if (Object.keys(refs).length) entry.refs = refs;
    if (raw.supersedesKey) entry.key = String(raw.supersedesKey).slice(0, 120);
  }
  return entry;
}

/** Parse optional structured lines: MEMORY: <kind> | [key] | <summary>. */
export function parseMemoryLines(replyText) {
  const out = [];
  for (const rawLine of String(replyText ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = /^MEMORY\s*:\s*(.+)$/i.exec(line);
    if (!match) continue;
    const parts = match[1].split("|").map((part) => part.trim());
    const kind = parts[0].toLowerCase();
    if (!KIND_SET.has(kind)) continue;
    let key = null;
    let summaryParts = parts.slice(1);
    if (parts.length >= 3) {
      key = parts[1].replace(/^key\s*=\s*/i, "").trim() || null;
      summaryParts = parts.slice(2);
    } else if (parts.length === 2 && kind === "profile") {
      // MEMORY: profile | key=value is not a valid profile patch; require 3 parts.
      continue;
    } else if (parts.length === 2) {
      key = null;
    }
    const summary = summaryParts.join(" | ").trim();
    if (!summary) continue;
    out.push({ kind, key, summary });
  }
  return out;
}

/**
 * Deterministic turn summary used when the runtime does not emit MEMORY lines.
 * Only the agent's own reply text is summarized (never other rooms' raw
 * transcripts, tool inputs or secrets).
 */
export function summarizeReply({ replyText, turnId }) {
  const lines = stripReplyMarkerLines(replyText);
  if (!lines.length) return null;
  const body = lines.slice(0, 2).join(" ").trim();
  if (!body || /^PASS$/i.test(body)) return null;
  return {
    kind: "summary",
    key: `turn:${turnId}`,
    summary: sanitizeMemoryText(body),
  };
}

export function buildTurnMemoryEntries(payload = {}) {
  const turnId = String(payload.turnId ?? "").trim();
  const baseRefs = normalizeRefs({
    eventId: payload.envelope?.message?.id ?? payload.trigger?.id ?? null,
    turnId,
    roomId: payload.roomId ?? payload.envelope?.message?.roomId ?? null,
    threadId: payload.threadId ?? payload.envelope?.message?.threadId ?? null,
  });
  const candidates = [];
  for (const item of parseMemoryLines(payload.replyText)) {
    candidates.push(normalizeCandidate(item, item.kind));
  }
  // Profile patches are small but affect every future turn; reserve their
  // slots before free-form facts can consume maxEntriesPerTurn.
  const patches = [];
  if (Array.isArray(payload.profilePatches)) patches.push(...payload.profilePatches);
  else if (payload.profilePatches && typeof payload.profilePatches === "object") {
    for (const [key, value] of Object.entries(payload.profilePatches)) {
      patches.push({ kind: "profile", key, summary: value });
    }
  }
  for (const item of patches) candidates.push(normalizeCandidate(item, "profile"));
  for (const item of payload.decisions ?? []) candidates.push(normalizeCandidate(item, "decision"));
  for (const item of payload.facts ?? []) candidates.push(normalizeCandidate(item, "fact"));

  // Deterministic fallback only when no structured memory was produced.
  if (!candidates.some(Boolean)) {
    const fallback = summarizeReply({ replyText: payload.replyText, turnId });
    if (fallback) {
      candidates.push(normalizeCandidate(fallback, "summary"));
    } else if (Array.isArray(payload.toolEvents) && payload.toolEvents.length) {
      // Tool summaries keep names only; never copy raw inputs/outputs/paths.
      const toolNames = [
        ...new Set(payload.toolEvents.map((event) => String(event?.name ?? "").trim()).filter(Boolean)),
      ].slice(0, 10);
      if (toolNames.length) {
        candidates.push(
          normalizeCandidate(
            { kind: "summary", key: `turn:${turnId}:tools`, summary: `tools: ${toolNames.join(", ")}` },
            "summary",
          ),
        );
      }
    }
  }

  const seen = new Set();
  const entries = [];
  let bytes = 0;
  for (const candidate of candidates) {
    if (!candidate) continue;
    const dedupe = `${candidate.kind}\u0000${candidate.key ?? ""}\u0000${candidate.summary}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    const entry = {
      kind: candidate.kind,
      key: candidate.key ?? null,
      summary: sanitizeMemoryText(candidate.summary),
      refs: { ...baseRefs, ...(candidate.refs ?? {}) },
    };
    if (!entry.summary) continue;
    const size = Buffer.byteLength(JSON.stringify(entry), "utf8") + 1;
    if (entries.length >= MEMORY_LIMITS.maxEntriesPerTurn) break;
    if (bytes + size > MEMORY_LIMITS.maxTurnBytes) break;
    bytes += size;
    entries.push(entry);
  }
  return entries;
}

function readJsonFile(path) {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    return raw && typeof raw === "object" ? raw : null;
  } catch {
    return null;
  }
}

function nowIso(now) {
  return new Date(now ? now() : Date.now()).toISOString();
}

function validateEntries(entries) {
  if (!Array.isArray(entries)) return null;
  let prevSeq = 0;
  const out = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") return null;
    if (!Number.isInteger(entry.seq) || entry.seq <= 0) return null;
    if (entry.prevSeq !== prevSeq) return null;
    if (entry.seq !== prevSeq + 1) return null;
    if (!KIND_SET.has(entry.kind)) return null;
    if (typeof entry.summary !== "string" || !entry.summary) return null;
    if (entry.prevSeq >= entry.seq) return null;
    out.push(entry);
    prevSeq = entry.seq;
  }
  return out;
}

function buildProfileFromEntries(entries) {
  const fields = {};
  for (const entry of entries) {
    if (entry.kind === "profile" && entry.key) fields[entry.key] = entry.summary;
  }
  return fields;
}

function appendLineFsync(path, line) {
  const fd = openSync(path, "a");
  try {
    writeSync(fd, line.endsWith("\n") ? line : `${line}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export class SharedMemoryStore {
  constructor(dir, { now = () => Date.now(), audit = null } = {}) {
    this.dir = dir;
    this.now = now;
    this.audit = audit;
    this.logPath = join(dir, "memory.log.jsonl");
    this.commitsPath = join(dir, "memory.commits.json");
    this.snapshotPath = join(dir, "memory.snapshot.json");
    this.profilePath = join(dir, "profile.json");
    this.pendingPath = join(dir, "memory.pending.jsonl");
    this.loaded = false;
    this.mode = "normal";
    this.readOnly = false;
    this.entries = [];
    this.version = 0;
    this.profile = {};
    this.commits = new Map();
    this.recovery = [];
  }

  #emitAudit(entry) {
    try {
      this.audit?.({ ...entry, ts: entry.ts ?? this.now() });
    } catch {
      // audit must never break memory reads/writes
    }
  }

  ensureDir() {
    mkdirSync(this.dir, { recursive: true });
  }

  load() {
    if (this.loaded) return this;
    this.ensureDir();
    const commitsRaw = readJsonFile(this.commitsPath);
    if (commitsRaw?.commits && typeof commitsRaw.commits === "object") {
      for (const [turnId, record] of Object.entries(commitsRaw.commits)) {
        if (record && typeof record === "object") this.commits.set(turnId, record);
      }
    }

    let rawLog = null;
    try {
      rawLog = readFileSync(this.logPath, "utf8");
    } catch (err) {
      if (err.code !== "ENOENT") rawLog = null;
    }

    if (rawLog != null) {
      const lines = rawLog.split(/\r?\n/);
      const hadTrailingNewline = rawLog.length === 0 || rawLog.endsWith("\n");
      if (!hadTrailingNewline && lines.length > 0) {
        // A partial trailing line is the normal artifact of an append crash;
        // drop it and repair the file in place, keeping the valid prefix.
        const partial = lines.pop();
        this.recovery.push({
          kind: "memory_recovered",
          reason: "partial_append_tail",
          droppedTail: 1,
          partialBytes: Buffer.byteLength(partial, "utf8"),
        });
      }
      let prevSeq = 0;
      let corrupt = false;
      const parsed = [];
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        if (!line.trim()) continue;
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          corrupt = true;
          break;
        }
        const valid = validateEntries([...parsed, entry]);
        if (!valid || valid.length !== parsed.length + 1) {
          corrupt = true;
          break;
        }
        parsed.push(entry);
        prevSeq = entry.seq;
      }
      const trailingRecovery = this.recovery.some((r) => r.reason === "partial_append_tail");
      if (corrupt) {
        this.#recoverFromCorruption({ parsed, commits: commitsRaw });
      } else {
        this.entries = parsed;
        this.version = prevSeq;
        this.mode = trailingRecovery ? "recovered" : "normal";
        if (trailingRecovery) {
          writeFileAtomic(this.logPath, parsed.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
        }
      }
    } else {
      // No log: if a stale snapshot exists attempt restore; otherwise fresh.
      const snap = this.#readValidSnapshot();
      if (snap) {
        this.entries = snap.entries;
        this.version = snap.lastSeq;
        this.mode = "recovered";
        this.recovery.push({ kind: "memory_recovered", reason: "snapshot_restore", droppedTail: 0 });
        writeFileAtomic(this.logPath, snap.entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
      } else {
        this.entries = [];
        this.version = 0;
        this.mode = "normal";
      }
    }

    // Ensure commits index covers entries even if memory.commits.json was
    // missing or stale; log is authoritative for idempotency.
    let derivedCommits = false;
    for (const entry of this.entries) {
      if (!entry.turnId) continue;
      const existing = this.commits.get(entry.turnId);
      if (!existing) {
        this.commits.set(entry.turnId, {
          seqs: [entry.seq],
          memoryVersion: entry.seq,
          baseVersion: entry.baseVersion ?? null,
          at: entry.ts ?? null,
        });
        derivedCommits = true;
      } else if (Array.isArray(existing.seqs) && !existing.seqs.includes(entry.seq)) {
        existing.seqs.push(entry.seq);
        existing.seqs.sort((a, b) => a - b);
        existing.memoryVersion = Math.max(Number(existing.memoryVersion) || 0, entry.seq);
        derivedCommits = true;
      }
    }
    if (derivedCommits && !this.readOnly) this.#writeCommits();

    const rebuiltProfile = buildProfileFromEntries(this.entries);
    const profileRaw = readJsonFile(this.profilePath);
    const profileTmp = readdirSync(this.dir).filter((name) => name.startsWith("profile.json.tmp"));
    if (profileTmp.length) {
      for (const name of profileTmp) {
        try {
          rmSync(join(this.dir, name), { force: true });
        } catch {
          // best effort
        }
      }
      this.recovery.push({ kind: "memory_recovered", reason: "stale_profile_temp_removed" });
    }
    const profileFields =
      profileRaw && profileRaw.fields && typeof profileRaw.fields === "object" ? profileRaw.fields : null;
    if (
      this.mode !== "read_only" &&
      (!profileRaw ||
        !profileFields ||
        JSON.stringify(profileFields) !== JSON.stringify(rebuiltProfile) ||
        Number(profileRaw.version) !== this.version)
    ) {
      this.profile = rebuiltProfile;
      if (this.mode !== "read_only") this.#writeProfile();
      if (!profileRaw || !profileFields) {
        this.recovery.push({ kind: "memory_recovered", reason: "profile_rebuilt_from_log" });
      }
    } else {
      this.profile = rebuiltProfile;
    }

    this.loaded = true;
    this.#emitRecoveryAudits();
    return this;
  }

  #emitRecoveryAudits() {
    if (!this.recovery.length) return;
    const events = this.recovery.splice(0);
    for (const event of events) this.#emitAudit(event);
  }

  #recoverFromCorruption({ parsed, commits }) {
    const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, "-");
    let corruptPath = `${this.logPath}.corrupt-${stamp}`;
    let suffix = 1;
    while (existsSync(corruptPath)) {
      corruptPath = `${this.logPath}.corrupt-${stamp}-${suffix}`;
      suffix += 1;
    }
    try {
      renameSync(this.logPath, corruptPath);
    } catch {
      // If rename fails, still fail-closed: never append to the corrupt path.
      corruptPath = null;
    }
    const snap = this.#readValidSnapshot();
    if (snap) {
      this.entries = snap.entries;
      this.version = snap.lastSeq;
      this.mode = "recovered";
      this.profile = buildProfileFromEntries(this.entries);
      // Merge commit metadata for restored entries.
      for (const entry of this.entries) {
        if (!entry.turnId) continue;
        const existing = this.commits.get(entry.turnId);
        if (!existing) {
          this.commits.set(entry.turnId, {
            seqs: [entry.seq],
            memoryVersion: entry.seq,
            baseVersion: entry.baseVersion ?? null,
            at: entry.ts ?? null,
          });
        }
      }
      writeFileAtomic(this.logPath, this.entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
      this.#writeCommits();
      if (this.mode !== "read_only") this.#writeProfile();
      this.recovery.push({
        kind: "memory_corrupt",
        restoredFrom: "memory.snapshot.json",
        droppedTail: Math.max(0, (commits?.lastRawLines ?? parsed.length + 1) - this.entries.length),
        corruptFile: corruptPath,
        recovered: true,
      });
      return;
    }
    this.entries = [];
    this.version = 0;
    this.profile = {};
    this.mode = "read_only";
    this.readOnly = true;
    this.recovery.push({
      kind: "memory_corrupt",
      restoredFrom: null,
      droppedTail: parsed.length + 1,
      corruptFile: corruptPath,
      failClosed: true,
    });
  }

  #readValidSnapshot() {
    const snap = readJsonFile(this.snapshotPath);
    if (!snap || typeof snap !== "object") return null;
    if (!Array.isArray(snap.entries)) return null;
    if (!Number.isInteger(snap.lastSeq) || snap.lastSeq < 0) return null;
    const entries = validateEntries(snap.entries);
    if (!entries || entries.length !== snap.entries.length) return null;
    if (entries.length && entries[entries.length - 1].seq !== snap.lastSeq) return null;
    if (!entries.length && snap.lastSeq !== 0) return null;
    const profile = buildProfileFromEntries(entries);
    if (snap.profileFields && typeof snap.profileFields === "object") {
      // Snapshot profile must be a mirror of its entries.
      if (JSON.stringify(snap.profileFields) !== JSON.stringify(profile)) return null;
    }
    return { entries, lastSeq: snap.lastSeq };
  }

  #writeCommits() {
    const commits = {};
    for (const [turnId, record] of this.commits) commits[turnId] = record;
    writeFileAtomic(this.commitsPath, `${JSON.stringify({ version: 1, commits }, null, 2)}\n`);
  }

  #writeProfile() {
    writeFileAtomic(
      this.profilePath,
      `${JSON.stringify(
        {
          version: this.version,
          updatedAt: nowIso(this.now),
          fields: this.profile,
        },
        null,
        2,
      )}\n`,
    );
  }

  #writeSnapshot() {
    writeFileAtomic(
      this.snapshotPath,
      `${JSON.stringify(
        {
          version: 1,
          lastSeq: this.version,
          entries: this.entries,
          profileFields: this.profile,
          savedAt: nowIso(this.now),
        },
        null,
        2,
      )}\n`,
    );
  }

  hasCommit(turnId) {
    this.load();
    return this.commits.has(String(turnId ?? ""));
  }

  snapshot({ limit = MEMORY_LIMITS.recentLimit } = {}) {
    this.load();
    const max = Math.max(0, Math.min(Number(limit) || MEMORY_LIMITS.recentLimit, 50));
    const recent = this.entries
      .filter((entry) => entry.kind !== "profile")
      .slice(-max)
      .map((entry) => ({
        seq: entry.seq,
        kind: entry.kind,
        key: entry.key ?? null,
        summary: entry.summary,
        turnId: entry.turnId ?? null,
        ts: entry.ts ?? null,
      }));
    const topics = {};
    for (const entry of this.entries) {
      if (!entry.key) continue;
      topics[entry.key] = (topics[entry.key] ?? 0) + 1;
    }
    return {
      memoryVersion: this.version,
      profile: { ...this.profile },
      entries: recent,
      topics,
      readOnly: this.readOnly,
      mode: this.mode,
    };
  }

  /**
   * Append one turn's entries atomically (single writer). Idempotent by
   * turnId. Returns status "committed" | "duplicate" | "read_only_pending".
   */
  commit({
    agentId = null,
    turnId,
    laneKey = null,
    entries = [],
    ts = null,
    now = null,
    baseVersion = null,
  } = {}) {
    this.load();
    const cleanTurn = String(turnId ?? "").trim();
    if (!cleanTurn) throw new Error("turnId is required");
    const at = ts ?? nowIso(now ?? this.now);
    const versionBefore = this.version;
    const cleanBaseVersion = Number.isInteger(baseVersion) && baseVersion >= 0 ? baseVersion : null;
    if (this.commits.has(cleanTurn)) {
      const existing = this.commits.get(cleanTurn);
      return {
        status: "duplicate",
        turnId: cleanTurn,
        seqs: existing.seqs ?? [],
        memoryVersion: this.version,
        baseVersion: existing.baseVersion ?? cleanBaseVersion,
      };
    }
    if (this.readOnly) {
      const record = { turnId: cleanTurn, agentId, laneKey, ts: at, entries, baseVersion: cleanBaseVersion };
      appendLineFsync(this.pendingPath, `${JSON.stringify(record)}\n`);
      this.#emitAudit({
        kind: "memory_read_only_pending",
        agentId,
        turnId: cleanTurn,
        laneKey,
        baseVersion: cleanBaseVersion,
        entries: entries.length,
      });
      return {
        status: "read_only_pending",
        turnId: cleanTurn,
        seqs: [],
        memoryVersion: this.version,
        baseVersion: cleanBaseVersion,
        pendingPath: this.pendingPath,
      };
    }
    const valid = validateEntries(
      entries.map((entry, index) => ({ ...entry, seq: index + 1, prevSeq: index })),
    );
    if (!valid) throw new Error("invalid memory entries");
    let prevSeq = this.version;
    const seqs = [];
    const logLines = [];
    const stored = [];
    for (const entry of valid) {
      const seq = ++prevSeq;
      // append-only conflict rule: same kind+key later entry records supersedes.
      let supersedes = null;
      if (entry.key != null) {
        for (let index = this.entries.length - 1; index >= 0; index -= 1) {
          const prior = this.entries[index];
          if (prior.kind === entry.kind && prior.key === entry.key) {
            supersedes = prior.seq;
            break;
          }
        }
      }
      const event = {
        seq,
        prevSeq: seq - 1,
        ts: at,
        laneKey: laneKey ?? null,
        turnId: cleanTurn,
        baseVersion: cleanBaseVersion,
        kind: entry.kind,
        key: entry.key ?? null,
        summary: entry.summary,
        refs: entry.refs ?? {},
        ...(supersedes ? { supersedes } : {}),
      };
      stored.push(event);
      seqs.push(seq);
      logLines.push(`${JSON.stringify(event)}\n`);
    }
    if (seqs.length) {
      appendLineFsync(this.logPath, logLines.join(""));
      this.entries.push(...stored);
      this.version = prevSeq;
      for (const event of stored) {
        if (event.kind === "profile" && event.key) this.profile[event.key] = event.summary;
      }
    }
    const baseVersionStale = cleanBaseVersion !== null && cleanBaseVersion < versionBefore;
    this.commits.set(cleanTurn, {
      seqs,
      memoryVersion: this.version,
      baseVersion: cleanBaseVersion,
      at,
      ...(agentId ? { agentId } : {}),
    });
    this.#writeCommits();
    this.#writeProfile();
    this.#writeSnapshot();
    this.#emitAudit({
      kind: "memory_committed",
      agentId,
      laneKey,
      turnId: cleanTurn,
      seq: seqs.at(-1) ?? null,
      seqs,
      entries: seqs.length,
      baseVersion: cleanBaseVersion,
      memoryVersionBefore: versionBefore,
      baseVersionStale,
      memoryVersion: this.version,
    });
    return {
      status: "committed",
      turnId: cleanTurn,
      seqs,
      memoryVersion: this.version,
      baseVersion: cleanBaseVersion,
      baseVersionStale,
    };
  }
}

export class MemoryBroker {
  constructor({
    agentHomeFor = null,
    audit = null,
    now = () => Date.now(),
    autoRetry = true,
    retryDelaysMs = [50, 200, 800, 2000, 4000],
    maxAttempts = 5,
    log = null,
  } = {}) {
    this.agentHomeFor = agentHomeFor;
    this.audit = audit;
    this.now = now;
    this.autoRetry = autoRetry;
    this.retryDelaysMs = retryDelaysMs;
    this.maxAttempts = Math.max(1, Number(maxAttempts) || 5);
    this.log = log;
    this.stores = new Map();
    this.queues = new Map();
    this.pending = new Map();
    this.timers = new Set();
    this.closed = false;
  }

  isClosed() {
    return this.closed;
  }

  #audit(entry) {
    try {
      this.audit?.write?.(entry);
    } catch {
      // audit failure must not break commits
    }
  }

  #auditFn() {
    return (entry) => this.#audit(entry);
  }

  memoryDirFor(agentId) {
    if (!this.agentHomeFor) return null;
    const home = this.agentHomeFor(agentId);
    if (!home) return null;
    return join(home, "memory");
  }

  storeFor(agentId) {
    let store = this.stores.get(agentId);
    if (store) return store;
    const dir = this.memoryDirFor(agentId);
    if (!dir) return null;
    store = new SharedMemoryStore(dir, { now: this.now, audit: this.#auditFn() });
    this.stores.set(agentId, store);
    return store;
  }

  #enqueue(agentId, task) {
    const prev = this.queues.get(agentId) ?? Promise.resolve();
    const next = prev.then(task, task);
    this.queues.set(
      agentId,
      next.catch(() => {}),
    );
    return next;
  }

  async snapshot(agentId, { limit = MEMORY_LIMITS.recentLimit } = {}) {
    const store = this.storeFor(agentId);
    if (!store) return null;
    return this.#enqueue(agentId, () => store.snapshot({ limit }));
  }

  pendingFor(agentId) {
    return [...this.pending.values()].filter((item) => item.agentId === agentId);
  }

  pendingCount() {
    return this.pending.size;
  }

  /**
   * Single public write entry for one completed turn (design §11 B2).
   * Builds deterministic candidates from the reply/tool events and delegates
   * to the per-agent single-writer queue.
   */
  async ingestTurn(payload = {}) {
    const agentId = payload.agentId;
    const turnId = String(payload.turnId ?? "").trim();
    if (!agentId || !turnId) return { status: "skipped", reason: "missing_agent_or_turn" };
    if (this.closed) {
      this.#audit({
        kind: "memory_commit_failed",
        agentId,
        turnId,
        laneKey: payload.laneKey ?? null,
        error: "memory_broker_closed",
        closed: true,
      });
      return { status: "skipped", reason: "broker_closed", turnId };
    }
    const store = this.storeFor(agentId);
    if (!store) return { status: "skipped", reason: "no_agent_home" };
    const entries = buildTurnMemoryEntries(payload);
    const baseVersion =
      Number.isInteger(payload.baseVersion) && payload.baseVersion >= 0 ? payload.baseVersion : null;
    return this.#enqueue(agentId, async () => {
      if (this.closed) return { status: "skipped", reason: "broker_closed", turnId };
      try {
        const result = store.commit({
          agentId,
          turnId,
          laneKey: payload.laneKey ?? null,
          entries,
          baseVersion,
          ts: payload.ts ?? null,
          now: this.now,
        });
        if (result.status === "read_only_pending") {
          this.#audit({
            kind: "memory_commit_failed",
            agentId,
            turnId,
            laneKey: payload.laneKey ?? null,
            error: "memory_read_only",
            baseVersion,
          });
        }
        return result;
      } catch (err) {
        const error = String(err?.message ?? err);
        const key = `${agentId}\u0000${turnId}`;
        const existing = this.pending.get(key);
        const record = {
          key,
          agentId,
          turnId,
          laneKey: payload.laneKey ?? null,
          payload: { ...payload, entries, baseVersion },
          attempts: (existing?.attempts ?? 0) + 1,
          lastError: error,
          createdAt: existing?.createdAt ?? this.now(),
        };
        this.pending.set(key, record);
        this.#audit({
          kind: "memory_commit_failed",
          agentId,
          turnId,
          laneKey: payload.laneKey ?? null,
          error,
          attempts: record.attempts,
          pending: true,
          baseVersion,
        });
        if (record.attempts >= this.maxAttempts) {
          this.#audit({
            kind: "memory_commit_exhausted",
            agentId,
            turnId,
            laneKey: payload.laneKey ?? null,
            error,
            attempts: record.attempts,
            baseVersion,
          });
        } else if (this.autoRetry) {
          this.#scheduleRetry(record);
        }
        return {
          status: "pending",
          turnId,
          error,
          attempts: record.attempts,
          baseVersion,
          memoryVersion: store.version,
        };
      }
    });
  }

  /** Backwards-compatible alias; writes must go through ingestTurn. */
  async commitTurn(payload = {}) {
    return this.ingestTurn(payload);
  }

  #scheduleRetry(record) {
    const delay = this.retryDelaysMs[Math.min(record.attempts - 1, this.retryDelaysMs.length - 1)] ?? 1000;
    const timer = setTimeout(
      () => {
        this.timers.delete(timer);
        this.#retryRecord(record.key).catch(() => {});
      },
      Math.max(1, Number(delay) || 1),
    );
    timer.unref?.();
    this.timers.add(timer);
  }

  async #retryRecord(key) {
    const record = this.pending.get(key);
    if (!record) return null;
    if (record.attempts >= this.maxAttempts) return { status: "exhausted", turnId: record.turnId };
    const store = this.storeFor(record.agentId);
    if (!store) return null;
    return this.#enqueue(record.agentId, async () => {
      const current = this.pending.get(key);
      if (!current) return { status: "duplicate", turnId: record.turnId };
      try {
        const result = store.commit({
          agentId: current.agentId,
          turnId: current.turnId,
          laneKey: current.laneKey,
          entries: current.payload.entries ?? buildTurnMemoryEntries(current.payload),
          baseVersion: current.payload.baseVersion ?? null,
          ts: current.payload.ts ?? null,
          now: this.now,
        });
        this.pending.delete(key);
        if (result.status === "committed" || result.status === "duplicate") {
          this.#audit({
            kind: "memory_commit_recovered",
            agentId: current.agentId,
            turnId: current.turnId,
            laneKey: current.laneKey,
            attempts: current.attempts + 1,
            memoryVersion: result.memoryVersion,
          });
        }
        return result;
      } catch (err) {
        const updated = {
          ...current,
          attempts: current.attempts + 1,
          lastError: String(err?.message ?? err),
        };
        this.pending.set(key, updated);
        this.#audit({
          kind: "memory_commit_failed",
          agentId: updated.agentId,
          turnId: updated.turnId,
          laneKey: updated.laneKey,
          error: updated.lastError,
          attempts: updated.attempts,
          pending: true,
        });
        if (updated.attempts >= this.maxAttempts) {
          this.#audit({
            kind: "memory_commit_exhausted",
            agentId: updated.agentId,
            turnId: updated.turnId,
            laneKey: updated.laneKey,
            error: updated.lastError,
            attempts: updated.attempts,
          });
        } else if (this.autoRetry) {
          this.#scheduleRetry(updated);
        }
        return { status: "pending", turnId: updated.turnId, error: updated.lastError };
      }
    });
  }

  async flushPending() {
    const results = [];
    for (const key of [...this.pending.keys()]) {
      results.push(await this.#retryRecord(key));
    }
    return results;
  }

  close() {
    this.closed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  /**
   * Startup recovery: turns that reached `sent` but have no memory commit are
   * re-summarized from the persisted outbound audit entry. Replies are never
   * re-sent. Idempotent through commitKey=turnId.
   */
  async recoverFromAudit({ turns = [], auditPath = null, limit = 200 } = {}) {
    const committed = [];
    if (!auditPath || !existsSync(auditPath)) return { recovered: committed, failed: [] };
    const outboundByTurn = new Map();
    const committedTurns = new Set();
    let raw;
    try {
      raw = readFileSync(auditPath, "utf8");
    } catch {
      return { recovered: committed, failed: [] };
    }
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!entry || !entry.turnId) continue;
      if (entry.kind === "outbound" && typeof entry.text === "string") {
        outboundByTurn.set(entry.turnId, entry);
      }
      if (entry.kind === "memory_committed") committedTurns.add(entry.turnId);
    }
    const recent = turns
      .filter((turn) => turn && turn.status === "sent" && turn.id && !committedTurns.has(turn.id))
      .slice(-Math.max(1, Number(limit) || 200));
    const failed = [];
    for (const turn of recent) {
      if (!turn.agentId) continue;
      const store = this.storeFor(turn.agentId);
      if (store?.load && store.hasCommit(turn.id)) continue;
      const outbound = outboundByTurn.get(turn.id);
      if (!outbound) continue;
      const result = await this.ingestTurn({
        agentId: turn.agentId,
        turnId: turn.id,
        laneKey: turn.laneKey ?? null,
        roomId: turn.roomId ?? null,
        threadId: turn.threadId ?? null,
        baseVersion: Number.isInteger(turn.baseVersion) ? turn.baseVersion : null,
        env: null,
        replyText: outbound.text ?? "",
        envelope: {
          message: { id: turn.triggerEventId ?? null, roomId: turn.roomId, threadId: turn.threadId },
        },
      });
      if (result.status === "committed" || result.status === "duplicate") committed.push(result);
      else failed.push({ turnId: turn.id, status: result.status, error: result.error ?? null });
    }
    const events = [];
    if (committed.length || failed.length) {
      this.#audit({
        kind: "memory_recovery",
        recovered: committed.length,
        failed: failed.length,
        turnIds: committed.map((item) => item.turnId),
      });
    }
    return { recovered: committed, failed, events };
  }
}
