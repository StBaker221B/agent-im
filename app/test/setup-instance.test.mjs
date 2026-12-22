import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SETUP_USERNAME_RE, validateSetupInput } from "../setup-instance.mjs";
import { resolveSetupTarget } from "../setup-server.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "agentim-setup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("setup: validateSetupInput normalizes username and defaults displayName", () => {
  const input = validateSetupInput({
    username: "  Alice.Master ",
    displayName: "  ",
    password: "password-123",
  });
  assert.deepEqual(input, {
    username: "alice.master",
    displayName: "alice.master",
    password: "password-123",
  });
  assert.equal(SETUP_USERNAME_RE.test("alice.master"), true);
});

test("setup: validateSetupInput rejects bad username, long display name and short password", () => {
  assert.throws(
    () => validateSetupInput({ username: "a", password: "password-123" }),
    (err) => err.status === 400 && err.code === "invalid_username",
  );
  assert.throws(
    () => validateSetupInput({ username: "Bad Name", password: "password-123" }),
    (err) => err.status === 400 && err.code === "invalid_username",
  );
  assert.throws(
    () => validateSetupInput({ username: "alice", displayName: "x".repeat(65), password: "password-123" }),
    (err) => err.status === 400 && err.code === "invalid_display_name",
  );
  assert.throws(
    () => validateSetupInput({ username: "alice", password: "short" }),
    (err) => err.status === 400 && err.code === "invalid_password",
  );
});

test("setup: resolveSetupTarget prefers launcher runtime file, then toml, then env overrides", (t) => {
  const dir = tempDir(t);
  assert.deepEqual(resolveSetupTarget(dir, {}), {
    homeserver: "http://127.0.0.1:8008",
    serverName: "localhost",
    registrationToken: "",
  });
  mkdirSync(join(dir, "federation"), { recursive: true });
  writeFileSync(
    join(dir, "federation", "tuwunel.toml"),
    '[global]\nserver_name = "host.lan"\n\n[global.registration]\nenable = true\ntoken = "from-toml"\n',
  );
  assert.deepEqual(resolveSetupTarget(dir, {}), {
    homeserver: "http://127.0.0.1:8008",
    serverName: "host.lan",
    registrationToken: "from-toml",
  });
  writeFileSync(
    join(dir, "matrix-runtime.json"),
    JSON.stringify({ matrixPort: 18008, serverName: "localhost", registrationToken: "from-runtime" }),
  );
  assert.deepEqual(resolveSetupTarget(dir, {}), {
    homeserver: "http://127.0.0.1:18008",
    serverName: "localhost",
    registrationToken: "from-runtime",
  });
  assert.deepEqual(
    resolveSetupTarget(dir, {
      AGENT_IM_HOMESERVER: "http://127.0.0.1:9999",
      AGENT_IM_SERVER_NAME: "env.lan",
      AGENT_IM_REGISTRATION_TOKEN: "from-env",
    }),
    {
      homeserver: "http://127.0.0.1:9999",
      serverName: "env.lan",
      registrationToken: "from-env",
    },
  );
});
