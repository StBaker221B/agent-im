// Controlled S <-> F authority migration state machine (single writer, no dual write).
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";

export const MIGRATION_PHASES = ["prepared", "frozen", "exported", "imported", "verified", "switched"];
export const MIGRATION_TERMINAL = ["switched", "failed", "rolled_back"];
const FILE = "hub-migration.json";
const TRANSITIONS = {
  prepared: ["frozen", "failed", "rolled_back"],
  frozen: ["exported", "failed", "rolled_back"],
  exported: ["imported", "failed", "rolled_back"],
  imported: ["verified", "failed", "rolled_back"],
  verified: ["switched", "failed", "rolled_back"],
  switched: [],
};

export function normalizeMigrationDirection(raw) {
  const value = String(raw ?? "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "");
  if (["F->S", "F→S", "F_TO_S"].includes(value)) return "F->S";
  if (["S->F", "S→F", "S_TO_F"].includes(value)) return "S->F";
  return null;
}

export class HubMigrationCoordinator {
  constructor({ dataDir, now = Date.now, audit = null } = {}) {
    if (!dataDir) throw new Error("HubMigrationCoordinator requires dataDir");
    this.filePath = join(dataDir, FILE);
    this.now = now;
    this.audit = audit;
    this.state = this.#read();
  }

  #read() {
    if (!existsSync(this.filePath)) return { version: 1, current: null, history: [] };
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8"));
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid state");
      return {
        version: 1,
        current: raw.current ?? null,
        history: Array.isArray(raw.history) ? raw.history : [],
      };
    } catch {
      return { version: 1, current: null, history: [] };
    }
  }

  #save() {
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileAtomic(this.filePath, JSON.stringify(this.state, null, 2) + "\n");
  }

  #event(kind, extra = {}) {
    try {
      this.audit?.({ kind, ...extra });
    } catch {
      // audit is best effort
    }
  }

  status() {
    return {
      current: this.state.current ? { ...this.state.current } : null,
      history: [...this.state.history],
    };
  }

  begin({ direction, orgId = null, edgeHostId = null, roomIds = [], note = "" } = {}) {
    const dir = normalizeMigrationDirection(direction);
    if (!dir)
      throw Object.assign(new Error("invalid migration direction"), {
        code: "invalid_migration_direction",
        status: 400,
      });
    if (this.state.current && !MIGRATION_TERMINAL.includes(this.state.current.phase)) {
      throw Object.assign(new Error("a migration is already in progress"), {
        code: "migration_in_progress",
        status: 409,
      });
    }
    const now = this.now();
    const migration = {
      id: `mig_${randomBytes(8).toString("hex")}`,
      direction: dir,
      orgId: orgId ? String(orgId).slice(0, 120) : null,
      edgeHostId: edgeHostId ? String(edgeHostId).slice(0, 120) : null,
      roomIds: Array.isArray(roomIds)
        ? [...new Set(roomIds.map(String).map((id) => id.slice(0, 200)))].slice(0, 200)
        : [],
      phase: "prepared",
      writeFrozen: false,
      note: String(note ?? "").slice(0, 300),
      createdAt: now,
      updatedAt: now,
      history: [{ phase: "prepared", at: now }],
    };
    this.state.current = migration;
    this.#save();
    this.#event("hub_migration_begin", {
      migrationId: migration.id,
      direction: dir,
      phase: "prepared",
      result: "ok",
    });
    return { ...migration };
  }

  advance(id, phase, { note = "" } = {}) {
    const current = this.state.current;
    if (!current || current.id !== id) {
      throw Object.assign(new Error("migration not found"), { code: "migration_not_found", status: 404 });
    }
    const next = String(phase ?? "").trim();
    if (!MIGRATION_PHASES.includes(next) || !TRANSITIONS[current.phase]?.includes(next)) {
      throw Object.assign(new Error(`invalid migration transition: ${current.phase} -> ${next}`), {
        code: "invalid_migration_transition",
        status: 409,
      });
    }
    const now = this.now();
    current.phase = next;
    current.writeFrozen = ["frozen", "exported", "imported", "verified"].includes(next);
    if (next === "switched") current.writeFrozen = false;
    if (note) current.note = String(note).slice(0, 300);
    current.updatedAt = now;
    current.history.push({ phase: next, at: now });
    if (MIGRATION_TERMINAL.includes(next)) {
      this.state.history = [...this.state.history, { ...current }].slice(-50);
    }
    this.#save();
    this.#event("hub_migration_advance", {
      migrationId: id,
      direction: current.direction,
      phase: next,
      result: "ok",
    });
    return { ...current };
  }

  fail(id, { code = "migration_failed", note = "" } = {}) {
    const current = this.state.current;
    if (!current || current.id !== id) {
      throw Object.assign(new Error("migration not found"), { code: "migration_not_found", status: 404 });
    }
    if (MIGRATION_TERMINAL.includes(current.phase)) {
      throw Object.assign(new Error("migration already finished"), {
        code: "migration_finished",
        status: 409,
      });
    }
    const now = this.now();
    current.phase = "failed";
    current.writeFrozen = false;
    current.errorCode = String(code).slice(0, 120);
    if (note) current.note = String(note).slice(0, 300);
    current.updatedAt = now;
    current.history.push({ phase: "failed", at: now, code: current.errorCode });
    this.state.history = [...this.state.history, { ...current }].slice(-50);
    this.#save();
    this.#event("hub_migration_failed", {
      migrationId: id,
      direction: current.direction,
      code: current.errorCode,
      result: "failed",
    });
    return { ...current };
  }

  rollback(id, { note = "" } = {}) {
    const current = this.state.current;
    if (!current || current.id !== id) {
      throw Object.assign(new Error("migration not found"), { code: "migration_not_found", status: 404 });
    }
    if (current.phase === "switched") {
      throw Object.assign(new Error("cannot rollback after switch; start a reverse migration"), {
        code: "migration_switched",
        status: 409,
      });
    }
    if (MIGRATION_TERMINAL.includes(current.phase)) {
      return { ...current };
    }
    const now = this.now();
    current.phase = "rolled_back";
    current.writeFrozen = false;
    if (note) current.note = String(note).slice(0, 300);
    current.updatedAt = now;
    current.history.push({ phase: "rolled_back", at: now });
    this.state.history = [...this.state.history, { ...current }].slice(-50);
    this.#save();
    this.#event("hub_migration_rollback", { migrationId: id, direction: current.direction, result: "ok" });
    return { ...current };
  }
}
