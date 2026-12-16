import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../store.mjs";
import { ensureTenants, normalizeTenant } from "../tenants.mjs";

test("normalizeTenant keeps public open and defaults company to invite", () => {
  assert.deepEqual(pick(normalizeTenant({ id: "acme", name: "Acme", kind: "company" })), {
    id: "acme",
    name: "Acme",
    kind: "company",
    registrationPolicy: "invite",
  });
  assert.deepEqual(pick(normalizeTenant({ id: "public", kind: "public" })), {
    id: "public",
    name: "public",
    kind: "public",
    registrationPolicy: "open",
  });
});

test("normalizeTenant rejects a company tenant with open registration", () => {
  assert.throws(
    () => normalizeTenant({ id: "acme", kind: "company", registrationPolicy: "open" }),
    /cannot use open registration/,
  );
});

test("normalizeTenant rejects bad ids and unknown kinds fall back to public", () => {
  assert.throws(() => normalizeTenant({ id: "" }), /invalid tenant id/);
  assert.throws(() => normalizeTenant({ id: "../etc" }), /invalid tenant id/);
  assert.equal(normalizeTenant({ id: "x", kind: "weird" }).kind, "public");
});

test("ensureTenants creates the deployment tenant from env", () => {
  const tenants = ensureTenants([], {
    defaultId: "default",
    env: { AGENT_IM_REGISTRATION: "invite" },
  });
  assert.equal(tenants.length, 1);
  assert.deepEqual(pick(tenants[0]), {
    id: "default",
    name: "default",
    kind: "public",
    registrationPolicy: "invite",
  });
});

test("ensureTenants rejects a company instance left on open registration", () => {
  assert.throws(
    () =>
      ensureTenants([], {
        defaultId: "acme",
        env: { AGENT_IM_TENANT_KIND: "company", AGENT_IM_REGISTRATION: "open" },
      }),
    /cannot use open registration/,
  );
  const tenants = ensureTenants([], {
    defaultId: "acme",
    env: { AGENT_IM_TENANT_KIND: "company", AGENT_IM_REGISTRATION: "invite" },
  });
  assert.deepEqual(pick(tenants[0]), {
    id: "acme",
    name: "acme",
    kind: "company",
    registrationPolicy: "invite",
  });
});

test("ensureTenants preserves stored policy when env is silent and syncs when set", () => {
  const stored = [{ id: "default", kind: "public", registrationPolicy: "invite" }];
  assert.equal(ensureTenants(stored, { defaultId: "default", env: {} })[0].registrationPolicy, "invite");
  assert.equal(
    ensureTenants(stored, { defaultId: "default", env: { AGENT_IM_REGISTRATION: "off" } })[0]
      .registrationPolicy,
    "closed",
  );
});

test("Store registers the deployment tenant", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-tenants-"));
  try {
    writeFileSync(
      join(dir, "state.json"),
      JSON.stringify({
        version: 1,
        homeserver: "http://127.0.0.1:8008",
        serverName: "localhost",
        human: {
          id: "@admin:localhost",
          name: "admin",
          displayName: "Admin",
          accessToken: "test-access-token",
        },
        agents: [],
        rooms: [],
      }),
    );
    const store = new Store({ dataDir: dir });
    assert.equal(store.tenants.length, 1);
    assert.equal(store.tenants[0].id, "default");
    assert.equal(store.tenant("default").id, "default");
    assert.equal(store.tenant("missing"), null);
    assert.ok(["open", "invite", "closed"].includes(store.tenant("default").registrationPolicy));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function pick(tenant) {
  return {
    id: tenant.id,
    name: tenant.name,
    kind: tenant.kind,
    registrationPolicy: tenant.registrationPolicy,
  };
}
