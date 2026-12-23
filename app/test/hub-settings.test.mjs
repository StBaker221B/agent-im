import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  hubSettingsLinkChanged,
  loadHubSettings,
  mergeHubSettings,
  normalizeHubSettings,
  saveHubSettings,
  validateHubConnectInput,
} from "../hub-settings.mjs";

test("hub settings normalize strips secrets and invalid fields", () => {
  const normalized = normalizeHubSettings({
    endpoint: "http://127.0.0.1:8795/",
    hubId: "hub-demo",
    publicKey: "-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----",
    tlsCertFingerprint: "AA:BB:CC:DD",
    certFingerprint: "EE:FF:00:11",
    serverName: "Edge-1.Demo.Test",
    attachMode: "s",
    inviteId: "inv-demo",
    code: "should-never-persist",
    inviteCode: "also-never",
    hubAdminToken: "secret-token",
    unknown: "x",
  });
  assert.equal(normalized.endpoint, "http://127.0.0.1:8795");
  assert.equal(normalized.attachMode, "S");
  assert.equal(normalized.tlsCertFingerprint, "aabbccdd");
  assert.equal(normalized.serverName, "edge-1.demo.test");
  assert.equal(normalized.code, undefined);
  assert.equal(normalized.inviteCode, undefined);
  assert.equal(normalized.hubAdminToken, undefined);
  assert.equal(normalized.unknown, undefined);
  // Invalid endpoints are rejected from persisted settings.
  assert.equal(normalizeHubSettings({ endpoint: "ftp://bad" }).endpoint, undefined);
  assert.equal(normalizeHubSettings({ endpoint: "not a url" }).endpoint, undefined);
});

test("merge/validate/connect settings and no invite code on disk", () => {
  const merged = mergeHubSettings(
    { endpoint: "http://127.0.0.1:8795", attachMode: "F", inviteId: "inv-1" },
    { endpoint: "http://127.0.0.1:8796", attachMode: "S", inviteId: "", code: "invite-code-12345" },
  );
  assert.equal(merged.endpoint, "http://127.0.0.1:8796");
  assert.equal(merged.attachMode, "S");
  assert.equal(merged.inviteId, undefined);
  assert.equal(merged.code, undefined);
  assert.equal(
    hubSettingsLinkChanged({ endpoint: "http://a:1", hubId: "h1" }, { endpoint: "http://a:1", hubId: "h1" }),
    false,
  );
  assert.equal(
    hubSettingsLinkChanged({ endpoint: "http://a:1", hubId: "h1" }, { endpoint: "http://a:2", hubId: "h1" }),
    true,
  );
  assert.equal(
    hubSettingsLinkChanged({ endpoint: "http://a:1", hubId: "h1" }, { endpoint: "http://a:1", hubId: "h2" }),
    true,
  );
  assert.equal(validateHubConnectInput({ endpoint: "http://127.0.0.1:8795", attachMode: "F" }).ok, true);
  assert.equal(validateHubConnectInput({ endpoint: "ftp://x" }).ok, false);
  assert.equal(validateHubConnectInput({ endpoint: "http://x", inviteId: "inv-1", code: "short" }).ok, false);
  const dir = mkdtempSync(join(tmpdir(), "agentim-hub-settings-"));
  try {
    saveHubSettings(dir, { ...merged, code: "invite-code-12345", inviteCode: "secret" });
    const onDisk = JSON.parse(readFileSync(join(dir, "hub-settings.json"), "utf8"));
    assert.equal(onDisk.endpoint, "http://127.0.0.1:8796");
    assert.equal(onDisk.attachMode, "S");
    assert.equal(onDisk.code, undefined);
    assert.equal(onDisk.inviteCode, undefined);
    const loaded = loadHubSettings(dir);
    assert.equal(loaded.endpoint, "http://127.0.0.1:8796");
    writeFileSync(join(dir, "hub-settings.json"), "{broken");
    assert.deepEqual(loadHubSettings(dir), {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
