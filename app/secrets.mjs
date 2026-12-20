// File-backed secret store for Matrix tokens and passwords.
//
// state.json keeps only references (`secrets: {field: ref}` and
// `registrationTokenRef`); values live in secrets.json. The in-memory state
// keeps plaintext so the rest of the app keeps reading `agent.accessToken`
// and `human.accessToken` unchanged. Opt-in via AGENT_IM_SECRETS=file.

import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";

const SECRET_FIELDS = ["accessToken", "password"];
const REGISTRATION_REF = "matrix.registrationToken";

export class FileSecretStore {
  constructor({ path }) {
    if (!path) throw new Error("FileSecretStore requires path");
    this.path = path;
    this.data = this.#read();
  }

  #read() {
    if (!existsSync(this.path)) return { version: 1, secrets: {} };
    const raw = JSON.parse(readFileSync(this.path, "utf8"));
    if (!raw || typeof raw.secrets !== "object" || Array.isArray(raw.secrets)) {
      throw new Error(`invalid secret store: ${this.path}`);
    }
    return { version: 1, secrets: raw.secrets };
  }

  #save() {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileAtomic(this.path, JSON.stringify(this.data, null, 2) + "\n");
    try {
      chmodSync(this.path, 0o600);
    } catch {
      // Windows may not support POSIX modes; local ACLs still apply.
    }
  }

  get(ref) {
    const value = this.data.secrets[ref];
    return typeof value === "string" ? value : null;
  }

  set(ref, value) {
    if (!ref) throw new Error("secret ref is required");
    if (typeof value !== "string") throw new Error(`secret ${ref} must be a string`);
    if (!value) {
      this.delete(ref);
      return;
    }
    if (this.data.secrets[ref] === value) return;
    this.data.secrets[ref] = value;
    this.#save();
  }

  delete(ref) {
    if (!(ref in this.data.secrets)) return false;
    delete this.data.secrets[ref];
    this.#save();
    return true;
  }

  has(ref) {
    return typeof this.data.secrets[ref] === "string";
  }

  get size() {
    return Object.keys(this.data.secrets).length;
  }
}

function stripContainer(container, base, secretStore) {
  if (!container || typeof container !== "object") return;
  const refs = { ...(container.secrets ?? {}) };
  for (const field of SECRET_FIELDS) {
    const value = container[field];
    if (typeof value === "string" && value) {
      const ref = `${base}.${field}`;
      secretStore.set(ref, value);
      refs[field] = ref;
      delete container[field];
    } else if (typeof value === "string") {
      delete container[field];
    }
  }
  if (Object.keys(refs).length) container.secrets = refs;
  else delete container.secrets;
}

function hydrateContainer(container, secretStore, hydrated, missing) {
  if (!container || typeof container !== "object") return;
  for (const field of SECRET_FIELDS) {
    if (typeof container[field] === "string" && container[field]) continue;
    const ref = container.secrets?.[field];
    if (!ref) continue;
    const value = secretStore.get(ref);
    if (typeof value === "string" && value) {
      container[field] = value;
      hydrated.push(ref);
    } else {
      missing.push(ref);
    }
  }
}

/** Deep copy with secrets moved into secretStore; the input is not mutated. */
export function stripSecrets(state, secretStore) {
  if (!secretStore) throw new Error("stripSecrets requires a secret store");
  const clean = structuredClone(state);
  stripContainer(clean.human, "human", secretStore);
  for (const agent of clean.agents ?? []) {
    stripContainer(agent, `agent.${agent.id ?? agent.name ?? "unknown"}`, secretStore);
  }
  if (clean.systemIdentity && typeof clean.systemIdentity === "object") {
    stripContainer(clean.systemIdentity, "system", secretStore);
  }
  if (typeof clean.registrationToken === "string" && clean.registrationToken) {
    secretStore.set(REGISTRATION_REF, clean.registrationToken);
    clean.registrationTokenRef = REGISTRATION_REF;
    delete clean.registrationToken;
  } else if (typeof clean.registrationToken === "string") {
    delete clean.registrationToken;
  }
  return clean;
}

/** Fill plaintext back into a loaded state. Mutates `state`. */
export function hydrateState(state, secretStore) {
  if (!secretStore) throw new Error("hydrateState requires a secret store");
  const hydrated = [];
  const missing = [];
  hydrateContainer(state.human, secretStore, hydrated, missing);
  for (const agent of state.agents ?? []) {
    hydrateContainer(agent, secretStore, hydrated, missing);
  }
  if (state.systemIdentity && typeof state.systemIdentity === "object") {
    hydrateContainer(state.systemIdentity, secretStore, hydrated, missing);
  }
  if (!state.registrationToken && state.registrationTokenRef) {
    const value = secretStore.get(state.registrationTokenRef);
    if (value) {
      state.registrationToken = value;
      hydrated.push(state.registrationTokenRef);
    } else {
      missing.push(state.registrationTokenRef);
    }
  }
  return { hydrated, missing };
}
