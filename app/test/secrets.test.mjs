import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSecretStore, hydrateState, stripSecrets } from "../secrets.mjs";
import { Store } from "../store.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "agentim-secrets-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sampleState() {
  return {
    version: 1,
    homeserver: "http://127.0.0.1:8008",
    serverName: "localhost",
    registrationToken: "reg-token",
    human: {
      id: "@admin:localhost",
      name: "admin",
      displayName: "Admin",
      password: "human-password",
      accessToken: "human-token",
      tenantId: "default",
    },
    agents: [
      {
        id: "@bot:localhost",
        name: "bot",
        password: "bot-password",
        accessToken: "bot-token",
        runtime: "script",
      },
    ],
    rooms: [{ id: "!room:localhost", name: "Room", tenantId: "default" }],
    policy: { agentRooms: "open" },
  };
}

test("FileSecretStore persists get/set/delete", (t) => {
  const path = join(tempDir(t), "secrets.json");
  const store = new FileSecretStore({ path });
  assert.equal(store.size, 0);
  assert.equal(store.get("human.accessToken"), null);
  assert.equal(store.has("human.accessToken"), false);

  store.set("human.accessToken", "token-1");
  store.set("human.password", "password-1");
  assert.equal(store.size, 2);
  assert.equal(store.get("human.accessToken"), "token-1");

  const reloaded = new FileSecretStore({ path });
  assert.equal(reloaded.get("human.accessToken"), "token-1");
  assert.equal(reloaded.get("human.password"), "password-1");

  assert.equal(reloaded.delete("human.accessToken"), true);
  assert.equal(reloaded.delete("human.accessToken"), false);
  assert.equal(new FileSecretStore({ path }).has("human.accessToken"), false);
});

test("FileSecretStore treats an empty value as delete", (t) => {
  const path = join(tempDir(t), "secrets.json");
  const store = new FileSecretStore({ path });
  store.set("a", "value");
  store.set("a", "");
  assert.equal(store.has("a"), false);
});

test("stripSecrets removes plaintext and records refs without mutating input", (t) => {
  const path = join(tempDir(t), "secrets.json");
  const store = new FileSecretStore({ path });
  const input = sampleState();
  const clean = stripSecrets(input, store);

  assert.equal(input.human.accessToken, "human-token");
  assert.equal(input.agents[0].accessToken, "bot-token");

  assert.equal(clean.human.accessToken, undefined);
  assert.deepEqual(clean.human.secrets, {
    accessToken: "human.accessToken",
    password: "human.password",
  });
  assert.equal(clean.agents[0].accessToken, undefined);
  assert.deepEqual(clean.agents[0].secrets, {
    accessToken: "agent.@bot:localhost.accessToken",
    password: "agent.@bot:localhost.password",
  });
  assert.equal(clean.registrationToken, undefined);
  assert.equal(clean.registrationTokenRef, "matrix.registrationToken");

  assert.equal(store.get("human.accessToken"), "human-token");
  assert.equal(store.get("agent.@bot:localhost.accessToken"), "bot-token");
  assert.equal(store.get("matrix.registrationToken"), "reg-token");

  // Non-secret fields survive untouched.
  assert.equal(clean.homeserver, "http://127.0.0.1:8008");
  assert.deepEqual(clean.rooms, input.rooms);
  assert.deepEqual(clean.policy, input.policy);
});

test("stripSecrets is idempotent and keeps refs", (t) => {
  const path = join(tempDir(t), "secrets.json");
  const store = new FileSecretStore({ path });
  const clean = stripSecrets(sampleState(), store);
  const again = stripSecrets(clean, store);
  assert.deepEqual(again.human.secrets, clean.human.secrets);
  assert.equal(again.human.accessToken, undefined);
  assert.equal(store.size, 5);
});

test("hydrateState restores secrets and reports missing refs", (t) => {
  const path = join(tempDir(t), "secrets.json");
  const store = new FileSecretStore({ path });
  const clean = stripSecrets(sampleState(), store);

  const restored = structuredClone(clean);
  const result = hydrateState(restored, store);
  assert.deepEqual(result.missing, []);
  assert.equal(result.hydrated.length, 5);
  assert.equal(restored.human.accessToken, "human-token");
  assert.equal(restored.human.password, "human-password");
  assert.equal(restored.agents[0].accessToken, "bot-token");
  assert.equal(restored.agents[0].password, "bot-password");
  assert.equal(restored.registrationToken, "reg-token");

  store.delete("agent.@bot:localhost.accessToken");
  const broken = structuredClone(clean);
  const missing = hydrateState(broken, store);
  assert.deepEqual(missing.missing, ["agent.@bot:localhost.accessToken"]);
  assert.equal(broken.agents[0].accessToken, undefined);
});

test("plaintext already in memory wins over the stored ref", (t) => {
  const path = join(tempDir(t), "secrets.json");
  const store = new FileSecretStore({ path });
  const clean = stripSecrets(sampleState(), store);
  clean.human.accessToken = "rotated-token";
  const result = hydrateState(clean, store);
  assert.equal(result.hydrated.length, 4);
  assert.equal(clean.human.accessToken, "rotated-token");
});

function writeState(dir) {
  writeFileSync(join(dir, "state.json"), JSON.stringify(sampleState(), null, 2));
}

test("Store migrates plaintext secrets and hydrates them on the next start", (t) => {
  const dir = tempDir(t);
  writeState(dir);
  const secretPath = join(dir, "secrets.json");
  const store = new Store({ dataDir: dir, secretStore: new FileSecretStore({ path: secretPath }) });

  assert.equal(store.human.accessToken, "human-token");
  assert.equal(store.agent("@bot:localhost").accessToken, "bot-token");

  const persisted = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
  assert.equal(persisted.human.accessToken, undefined);
  assert.deepEqual(persisted.human.secrets, {
    accessToken: "human.accessToken",
    password: "human.password",
  });
  assert.equal(persisted.agents[0].accessToken, undefined);
  assert.equal(persisted.registrationToken, undefined);
  assert.equal(persisted.registrationTokenRef, "matrix.registrationToken");

  const secrets = JSON.parse(readFileSync(secretPath, "utf8")).secrets;
  assert.equal(secrets["human.accessToken"], "human-token");
  assert.equal(secrets["agent.@bot:localhost.accessToken"], "bot-token");
  assert.equal(secrets["matrix.registrationToken"], "reg-token");

  const backups = readdirSync(dir).filter((name) => name.startsWith("state.pre-secrets-"));
  assert.equal(backups.length, 1);
  const backup = JSON.parse(readFileSync(join(dir, backups[0]), "utf8"));
  assert.equal(backup.human.accessToken, "human-token");

  const reopened = new Store({
    dataDir: dir,
    secretStore: new FileSecretStore({ path: secretPath }),
  });
  assert.equal(reopened.human.password, "human-password");
  assert.equal(reopened.agents[0].password, "bot-password");
  assert.equal(reopened.registrationToken, "reg-token");
});

test("Store save writes rotated tokens to the secret store", (t) => {
  const dir = tempDir(t);
  writeState(dir);
  const secretPath = join(dir, "secrets.json");
  const store = new Store({ dataDir: dir, secretStore: new FileSecretStore({ path: secretPath }) });
  store.human.accessToken = "rotated-token";
  store.save();

  const secrets = JSON.parse(readFileSync(secretPath, "utf8")).secrets;
  assert.equal(secrets["human.accessToken"], "rotated-token");
  const persisted = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
  assert.equal(persisted.human.accessToken, undefined);
});

test("Store refuses to start when a referenced secret is missing", (t) => {
  const dir = tempDir(t);
  writeState(dir);
  const secretPath = join(dir, "secrets.json");
  new Store({ dataDir: dir, secretStore: new FileSecretStore({ path: secretPath }) });

  const secrets = JSON.parse(readFileSync(secretPath, "utf8"));
  delete secrets.secrets["human.accessToken"];
  writeFileSync(secretPath, JSON.stringify(secrets, null, 2));

  assert.throws(
    () => new Store({ dataDir: dir, secretStore: new FileSecretStore({ path: secretPath }) }),
    /missing human\.accessToken/,
  );
});

test("Store without a secret store keeps the existing plaintext format", (t) => {
  const dir = tempDir(t);
  writeState(dir);
  const store = new Store({ dataDir: dir });

  assert.equal(store.human.accessToken, "human-token");
  const persisted = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
  assert.equal(persisted.human.accessToken, "human-token");
  assert.equal(persisted.human.secrets, undefined);
  assert.equal(existsSync(join(dir, "secrets.json")), false);
});
