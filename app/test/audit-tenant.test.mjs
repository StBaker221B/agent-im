import { test } from "node:test";
import assert from "node:assert/strict";
import { auditEntryTenant, auditTenantMismatch, filterAuditTextByTenant } from "../audit-tenant.mjs";

test("auditEntryTenant only trusts the persisted tenantId", () => {
  assert.equal(auditEntryTenant({ tenantId: "acme", roomId: "!x:hs" }), "acme");
  // Legacy and malformed entries default to the local tenant.
  assert.equal(auditEntryTenant({ roomId: "!x:hs" }), "default");
  assert.equal(auditEntryTenant(null), "default");
});

test("filterAuditTextByTenant keeps only matching tenant lines and drops junk", () => {
  const text = [
    JSON.stringify({ kind: "a", tenantId: "acme", text: "acme secret" }),
    JSON.stringify({ kind: "b", tenantId: "other", text: "other secret" }),
    JSON.stringify({ kind: "legacy", text: "legacy row" }),
    "not json",
    "",
  ].join("\n");
  const filtered = filterAuditTextByTenant(text, "acme");
  assert.equal(filtered.includes("acme secret"), true);
  assert.equal(filtered.includes("other secret"), false);
  assert.equal(filtered.includes("legacy row"), false);
  assert.equal(filtered.endsWith("\n"), true);

  const legacy = filterAuditTextByTenant(text, "default");
  assert.equal(legacy.includes("legacy row"), true);
  assert.equal(legacy.includes("acme secret"), false);
  assert.equal(filterAuditTextByTenant("", "acme"), "");
  assert.equal(filterAuditTextByTenant(text, null), legacy);
});

test("auditTenantMismatch checks the tenant of scoped resources", () => {
  const tenantId = "acme";
  assert.equal(auditTenantMismatch({ tenantId }), false);
  assert.equal(auditTenantMismatch({ tenantId, room: { tenantId: "acme" } }), false);
  assert.equal(auditTenantMismatch({ tenantId, room: { tenantId: "other" } }), true);
  assert.equal(auditTenantMismatch({ tenantId, room: { tenantId: undefined } }), true);
  assert.equal(auditTenantMismatch({ tenantId, agent: { tenantId: "other" } }), true);
  assert.equal(auditTenantMismatch({ tenantId, agent: { tenantId: "acme" } }), false);
  assert.equal(auditTenantMismatch({ tenantId, taskTenant: "other" }), true);
  assert.equal(auditTenantMismatch({ tenantId, taskTenant: "acme" }), false);
  assert.equal(auditTenantMismatch({ tenantId, turnTenant: "other" }), true);
  assert.equal(auditTenantMismatch({ tenantId, turnTenant: null }), false);
  // Auth off/local: no tenant filtering.
  assert.equal(auditTenantMismatch({ tenantId: null, room: { tenantId: "other" } }), false);
});
