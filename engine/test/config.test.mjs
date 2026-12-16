import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyConfigToEnv, readConfig } from "../src/config.mjs";

test("config file values map to env vars with env precedence and relative paths", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "agent-im.config.json");
  writeFileSync(
    file,
    JSON.stringify({
      server: { port: 9001, dataDir: "./data", allowedOrigins: ["https://a.example", "https://b.example"] },
      matrix: { homeserver: "http://matrix.example:8008" },
      runtimes: { codex: "/opt/codex", hermes: { command: "/opt/hermes", home: "./hermes-home" } },
      paths: { agentHomes: "./agent-homes" },
    }),
  );
  const env = { AGENT_IM_CONFIG: file, PORT: "9999" };
  applyConfigToEnv(env, dir);
  assert.equal(env.PORT, "9999");
  assert.equal(env.AGENT_IM_DATA_DIR, join(dir, "data"));
  assert.equal(env.HERMES_HOME, join(dir, "hermes-home"));
  assert.equal(env.AGENT_IM_AGENTS_DIR, join(dir, "agent-homes"));
  assert.equal(env.AGENT_IM_HOMESERVER, "http://matrix.example:8008");
  assert.equal(env.AGENT_IM_CODEX_BIN, "/opt/codex");
  assert.equal(env.AGENT_IM_HERMES_BIN, "/opt/hermes");
  assert.equal(env.AGENT_IM_ALLOWED_ORIGINS, "https://a.example,https://b.example");
  assert.equal(readConfig(env, dir).path, file);
});

test("readConfig returns empty data when no config file is present", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-config-empty-"));
  try {
    const result = readConfig({}, dir);
    assert.equal(result.path, null);
    assert.deepEqual(result.data, {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
