import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderLinuxUnits } from "../../scripts/install-linux-service.mjs";
import { createIdentity } from "../../engine/src/decentralized/crypto.mjs";

const here = resolve(fileURLToPath(import.meta.url), "..", "..", "..");
const script = (...parts) => join(here, ...parts);

test("linux systemd unit generator renders federation-aware units", () => {
  const rendered = renderLinuxUnits({
    repoDir: "/srv/agent-im",
    user: "agent",
    allowedOrigins: "http://192.168.1.20:8790",
    nodeEndpoint: "http://192.168.1.20:8790",
  });
  assert.match(rendered.tuwunelUnit, /SSL_CERT_FILE=\/srv\/agent-im\/app\/data\/federation\/ca-bundle\.pem/);
  assert.match(rendered.tuwunelUnit, /-c \/srv\/agent-im\/app\/data\/federation\/tuwunel\.toml/);
  assert.match(rendered.agentImUnit, /User=agent/);
  assert.match(rendered.agentImUnit, /WorkingDirectory=\/srv\/agent-im\/app/);
  assert.match(rendered.agentImUnit, /Environment=AGENT_IM_ORG_NETWORK=1/);
  assert.match(rendered.agentImUnit, /Environment=AGENT_IM_NODE_DISCOVERY=disabled/);
  assert.match(rendered.agentImUnit, /Environment=AGENT_IM_ALLOWED_ORIGINS=http:\/\/192\.168\.1\.20:8790/);
  assert.match(rendered.agentImUnit, /Environment=AGENT_IM_NODE_ENDPOINTS=http:\/\/192\.168\.1\.20:8790/);
  assert.match(
    rendered.agentImUnit,
    /Environment=AGENT_IM_TUWUNEL_RESTART_CMD=sudo -n \/usr\/bin\/systemctl restart tuwunel/,
  );
  assert.match(rendered.agentImUnit, /ExecStart=\/usr\/bin\/node server\.mjs/);
  assert.match(rendered.sudoersLine, /^agent ALL=\(root\) NOPASSWD:/);
});

test("clone-master-identity copies only master.json + org ledger, never host.json", () => {
  const dirA = mkdtempSync(join(tmpdir(), "agentim-clone-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "agentim-clone-b-"));
  try {
    const master = createIdentity("user", { name: "Alice" });
    const host = createIdentity("host", { name: "Host A" });
    mkdirSync(join(dirA, "org-network", "decentralized"), { recursive: true });
    writeFileSync(join(dirA, "org-network", "decentralized", "master.json"), JSON.stringify(master));
    writeFileSync(join(dirA, "org-network", "decentralized", "host.json"), JSON.stringify(host));
    writeFileSync(
      join(dirA, "org-network", "decentralized", "state.json"),
      JSON.stringify({ version: 1, orgs: { org_1: [{ id: "e1" }] }, peers: ["http://x"] }),
    );
    const run = spawnSync(
      process.execPath,
      [script("scripts", "clone-master-identity.mjs"), "--from-data-dir", dirA, "--to-data-dir", dirB],
      { encoding: "utf8" },
    );
    assert.equal(run.status, 0, run.stderr);
    const clonedMaster = JSON.parse(
      readFileSync(join(dirB, "org-network", "decentralized", "master.json"), "utf8"),
    );
    assert.equal(clonedMaster.id, master.id);
    assert.equal(clonedMaster.privateKey, master.privateKey);
    assert.equal(existsSync(join(dirB, "org-network", "decentralized", "host.json")), false);
    const clonedState = JSON.parse(
      readFileSync(join(dirB, "org-network", "decentralized", "state.json"), "utf8"),
    );
    assert.deepEqual(Object.keys(clonedState.orgs), ["org_1"]);
    assert.deepEqual(clonedState.peers, []);
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test("migrate-to-federation archives a legacy localhost data dir and prepares federation assets", () => {
  const root = mkdtempSync(join(tmpdir(), "agentim-migrate-"));
  const dataDir = join(root, "data");
  try {
    mkdirSync(join(dataDir, "agents"), { recursive: true });
    writeFileSync(
      join(dataDir, "state.json"),
      JSON.stringify({
        version: 1,
        homeserver: "http://127.0.0.1:8008",
        serverName: "localhost",
        human: { id: "@admin:localhost", name: "admin", displayName: "Admin" },
        agents: [
          {
            id: "@helper:localhost",
            name: "helper",
            displayName: "Helper",
            runtime: "script",
            visibility: "public",
          },
        ],
        rooms: [],
      }),
    );
    writeFileSync(
      join(dataDir, "auth.json"),
      JSON.stringify({
        users: [
          {
            id: "usr_1",
            username: "admin",
            displayName: "Admin",
            role: "admin",
            tenantId: "default",
            status: "active",
            passwordHash: "scrypt$secret",
            matrixId: "@admin:localhost",
          },
        ],
      }),
    );
    const run = spawnSync(
      process.execPath,
      [
        script("scripts", "migrate-to-federation.mjs"),
        "--data-dir",
        dataDir,
        "--server-name",
        "node-a.agentim.lan",
        "--registration-token",
        "reg-token",
      ],
      { encoding: "utf8", env: { ...process.env } },
    );
    assert.equal(run.status, 0, run.stderr);
    const summary = JSON.parse(run.stdout);
    assert.equal(summary.serverName, "node-a.agentim.lan");
    assert.equal(existsSync(summary.backup), true);
    assert.equal(existsSync(summary.archive), true);
    const archived = JSON.parse(readFileSync(summary.archive, "utf8"));
    assert.equal(archived.exported, undefined);
    assert.equal(archived.users.length, 1);
    assert.equal(archived.users[0].username, "admin");
    assert.equal(archived.users[0].passwordHash, undefined, "password hashes are not exported");
    assert.equal(archived.agents.length, 1);
    assert.equal(archived.agents[0].name, "helper");
    assert.equal(summary.exported.users, 1);
    assert.equal(summary.exported.agents, 1);
    // Fresh data dir with federation assets + Tuwunel config
    assert.equal(existsSync(join(dataDir, "federation", "tuwunel.toml")), true);
    assert.equal(existsSync(join(dataDir, "federation", "ca.crt")), true);
    assert.equal(existsSync(join(dataDir, "federation", "ca-bundle.pem")), true);
    const toml = readFileSync(join(dataDir, "federation", "tuwunel.toml"), "utf8");
    assert.match(toml, /server_name = "node-a\.agentim\.lan"/);
    assert.match(toml, /token = "reg-token"/);
    assert.equal(existsSync(join(dataDir, "state.json")), false, "legacy state is archived, not kept");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
