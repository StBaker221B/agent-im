// Durable artifact references attached to tasks/rooms/agents.
// Store references (paths, branches, PR urls), not file contents.

import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";

export const ARTIFACT_KINDS = ["file", "branch", "pr", "diff", "url", "commit", "other"];
const KIND_SET = new Set(ARTIFACT_KINDS);

export class ArtifactStore {
  constructor({ path, now = Date.now }) {
    if (!path) throw new Error("ArtifactStore requires path");
    this.path = path;
    this.now = now;
    this.data = this.#read();
  }

  #read() {
    let raw;
    try {
      raw = JSON.parse(readFileSync(this.path, "utf8"));
    } catch (error) {
      // First run: no file yet. Any other read/parse failure is fatal so a
      // later write cannot silently overwrite unreadable data.
      if (error.code === "ENOENT") return { version: 1, artifacts: [] };
      throw new Error(`invalid artifact store: ${this.path}`, { cause: error });
    }
    if (!raw || !Array.isArray(raw.artifacts)) {
      throw new Error(`invalid artifact store: ${this.path}`);
    }
    return { version: 1, artifacts: raw.artifacts };
  }

  #save() {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileAtomic(this.path, JSON.stringify(this.data, null, 2) + "\n");
  }

  list({ taskId = null, roomId = null, agentId = null, limit = 200 } = {}) {
    return this.data.artifacts
      .filter((artifact) => !taskId || artifact.taskId === taskId)
      .filter((artifact) => !roomId || artifact.roomId === roomId)
      .filter((artifact) => !agentId || artifact.agentId === agentId)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, Math.max(1, Math.min(1000, Number(limit) || 200)));
  }

  get(id) {
    return this.data.artifacts.find((artifact) => artifact.id === id) ?? null;
  }

  create({
    kind = "other",
    ref,
    title = "",
    taskId = null,
    roomId = null,
    agentId = null,
    createdBy = null,
  } = {}) {
    const cleanKind = String(kind).trim();
    if (!KIND_SET.has(cleanKind)) throw new Error(`bad artifact kind: ${cleanKind}`);
    const cleanRef = String(ref ?? "").trim();
    if (!cleanRef) throw new Error("artifact ref required");
    if (cleanRef.length > 2000) throw new Error("artifact ref too long");
    if (!taskId && !roomId && !agentId) throw new Error("artifact needs taskId, roomId or agentId");
    const artifact = {
      id: `art_${randomBytes(8).toString("hex")}`,
      kind: cleanKind,
      ref: cleanRef,
      title: String(title ?? "")
        .trim()
        .slice(0, 200),
      taskId: taskId || null,
      roomId: roomId || null,
      agentId: agentId || null,
      createdBy,
      createdAt: new Date(this.now()).toISOString(),
    };
    this.data.artifacts.push(artifact);
    this.#save();
    return artifact;
  }

  update(id, patch = {}) {
    const artifact = this.get(id);
    if (!artifact) return null;
    if (patch.taskId !== undefined) artifact.taskId = patch.taskId || null;
    if (patch.roomId !== undefined) artifact.roomId = patch.roomId || null;
    this.#save();
    return artifact;
  }

  remove(id) {
    const before = this.data.artifacts.length;
    this.data.artifacts = this.data.artifacts.filter((artifact) => artifact.id !== id);
    if (this.data.artifacts.length === before) return false;
    this.#save();
    return true;
  }
}
