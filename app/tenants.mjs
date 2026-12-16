// Tenant registry.
//
// A tenant is a hard isolation boundary: a company, or the default public
// tenant used by the open-registration deployment. v0 runs one tenant per
// deployment (the tenant of store.human); the registry exists so admin APIs
// are tenant-scoped now and a future multi-tenant deployment has one source
// of truth for kind / registration policy.

import { registrationConfig } from "./registration.mjs";

const KINDS = new Set(["public", "company"]);
const POLICIES = new Set(["open", "invite", "closed"]);
const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function normalizeTenant(input = {}) {
  const id = String(input.id ?? "")
    .trim()
    .toLowerCase();
  if (!ID_PATTERN.test(id)) throw new Error(`invalid tenant id: ${input.id ?? ""}`);
  const kind = KINDS.has(input.kind) ? input.kind : "public";
  const fallbackPolicy = kind === "company" ? "invite" : "open";
  const policy = POLICIES.has(input.registrationPolicy) ? input.registrationPolicy : fallbackPolicy;
  if (kind === "company" && policy === "open") {
    throw new Error(`company tenant ${id} cannot use open registration`);
  }
  return {
    id,
    name: String(input.name ?? "").trim() || id,
    kind,
    registrationPolicy: policy,
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
}

// Ensure the deployment tenant exists and is valid. Env overrides let the
// operator flip an instance between the public and company shapes without
// editing state.json by hand.
export function ensureTenants(tenants, { defaultId = "default", env = process.env } = {}) {
  const id = String(defaultId || "default")
    .trim()
    .toLowerCase();
  const list = (Array.isArray(tenants) ? tenants : []).map((tenant) => normalizeTenant(tenant));
  const envMode = env.AGENT_IM_REGISTRATION ? registrationConfig(env).mode : null;
  const current = list.find((tenant) => tenant.id === id);
  if (!current) {
    const kind = tenantKindFromEnv(env, "public");
    list.push(
      normalizeTenant({
        id,
        name: env.AGENT_IM_TENANT_NAME || id,
        kind,
        registrationPolicy: envMode ?? (kind === "company" ? "invite" : "open"),
      }),
    );
    return list;
  }
  Object.assign(
    current,
    normalizeTenant({
      ...current,
      kind: tenantKindFromEnv(env, current.kind),
      registrationPolicy: envMode ?? current.registrationPolicy,
      name: env.AGENT_IM_TENANT_NAME || current.name,
    }),
  );
  return list;
}

function tenantKindFromEnv(env, fallback) {
  const raw = String(env.AGENT_IM_TENANT_KIND ?? "")
    .trim()
    .toLowerCase();
  return KINDS.has(raw) ? raw : fallback;
}
