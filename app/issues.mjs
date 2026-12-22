// Durable issue queue for user feedback, server errors and log patrol.
// Fingerprints deduplicate repeated errors; details must already be redacted.

import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";

const SEVERITIES = new Set(["low", "medium", "high", "critical"]);
const STATUSES = new Set(["open", "triaged", "fixed", "dismissed"]);

function displayMessage(message) {
  return String(message ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400);
}

function normalizeMessage(message) {
  return String(message ?? "")
    .replace(/0x[0-9a-f]+/gi, "0x…")
    .replace(/[0-9a-f]{8,}/gi, "…")
    .replace(/\d+/g, "N")
    .trim()
    .slice(0, 400);
}

export class IssueStore {
  constructor({ path, now = Date.now }) {
    if (!path) throw new Error("IssueStore requires path");
    this.path = path;
    this.now = now;
    this.data = this.#read();
  }

  #read() {
    if (!existsSync(this.path)) return { version: 1, issues: [] };
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8"));
      if (raw && Array.isArray(raw.issues)) return { version: 1, issues: raw.issues };
    } catch {
      // fail closed with an empty queue; never crash startup
    }
    return { version: 1, issues: [] };
  }

  #save() {
    writeFileAtomic(this.path, JSON.stringify(this.data, null, 2) + "\n");
  }

  create({ source = "server", severity = "medium", message, details = {} } = {}) {
    if (!SEVERITIES.has(severity)) throw new Error("bad issue severity");
    const readable = displayMessage(message);
    const clean = normalizeMessage(message);
    if (!readable || !clean) throw new Error("issue message is required");
    const fingerprint = createHash("sha256")
      .update(`${source}\n${clean}\n${String(details.fingerprint ?? "")}`)
      .digest("hex")
      .slice(0, 24);
    const existing = this.data.issues.find(
      (issue) => issue.fingerprint === fingerprint && ["open", "triaged"].includes(issue.status),
    );
    const now = this.now();
    if (existing) {
      existing.count += 1;
      existing.message = readable;
      existing.lastSeen = new Date(now).toISOString();
      existing.details = { ...existing.details, ...details };
      this.#save();
      return { issue: existing, created: false };
    }
    const issue = {
      id: `issue_${randomBytes(8).toString("hex")}`,
      fingerprint,
      source,
      severity,
      message: readable,
      details,
      status: "open",
      count: 1,
      createdAt: new Date(now).toISOString(),
      lastSeen: new Date(now).toISOString(),
      assignee: null,
      note: null,
    };
    this.data.issues.push(issue);
    this.#save();
    return { issue, created: true };
  }

  list({ status = null, severity = null, limit = 100 } = {}) {
    return this.data.issues
      .filter((issue) => !status || issue.status === status)
      .filter((issue) => !severity || issue.severity === severity)
      .sort((a, b) => String(b.lastSeen).localeCompare(String(a.lastSeen)))
      .slice(0, Math.max(1, limit));
  }

  get(id) {
    return this.data.issues.find((issue) => issue.id === id) ?? null;
  }

  update(id, patch = {}) {
    const issue = this.get(id);
    if (!issue) return null;
    if (patch.status !== undefined) {
      if (!STATUSES.has(patch.status)) throw new Error("bad issue status");
      issue.status = patch.status;
      issue.updatedAt = new Date(this.now()).toISOString();
    }
    if (patch.assignee !== undefined) issue.assignee = patch.assignee;
    if (patch.note !== undefined) issue.note = String(patch.note ?? "").slice(0, 2000);
    this.#save();
    return issue;
  }

  counts() {
    const out = { open: 0, triaged: 0, fixed: 0, dismissed: 0 };
    for (const issue of this.data.issues) out[issue.status] = (out[issue.status] ?? 0) + 1;
    return out;
  }
}
