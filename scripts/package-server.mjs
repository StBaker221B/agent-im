// Build a single-installer node package without app/engine source files.
// The server is bundled+minified with rolldown (dev dependency in web/);
// node identity, pairing, LAN discovery, peer execution and node-managed
// workspaces are part of the same bundle.
//
//   node scripts/package-server.mjs --out dist/server-20261125 --no-node
//   node scripts/package-server.mjs --out dist/server-20261125          # includes node runtime
//
// The package still requires an existing Matrix/Tuwunel and state/data;
// runtime CLIs (Claude/Codex/...) are not bundled.

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const args = process.argv.slice(2);
const value = (name, fallback = null) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};
const out = resolve(root, value("out", `dist/server-${new Date().toISOString().slice(0, 10)}`));
if (out === root) {
  console.error("refusing to package into the source root; pass --out dist/server-<name>");
  process.exit(1);
}
const withNode = !args.includes("--no-node");
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;

const rolldown = join(
  root,
  "web",
  "node_modules",
  ".bin",
  process.platform === "win32" ? "rolldown.cmd" : "rolldown",
);
if (!existsSync(rolldown)) {
  console.error("rolldown not found; run: cd web && npm install");
  process.exit(1);
}
// Rebuild the package-owned directories from scratch so stale bundles,
// hashed web assets, or app/data from a prior run never leak into the package.
rmSync(join(out, "app"), { recursive: true, force: true });
rmSync(join(out, "web"), { recursive: true, force: true });
rmSync(join(out, "scripts"), { recursive: true, force: true });
if (!withNode) rmSync(join(out, "runtime"), { recursive: true, force: true });
mkdirSync(join(out, "app"), { recursive: true });
mkdirSync(join(out, "web"), { recursive: true });
const bundle = join(out, "app", "server.mjs");
const build = spawnSync(`"${rolldown}" "${join(root, "app", "server.mjs")}" -f esm -p node -o "${bundle}"`, {
  shell: true,
  stdio: "inherit",
});
if (build.status !== 0) process.exit(build.status ?? 1);
// Process-mode gateway child is a separate entrypoint; bundle it too so the
// packaged server can still use AGENT_IM_GATEWAY=process when needed. The
// default single-node start uses the in-process gateway (peer execution,
// discovery and peer toolGate require in-process mode).
const gatewayChild = join(out, "app", "gateway-process.mjs");
const buildGateway = spawnSync(
  `"${rolldown}" "${join(root, "app", "gateway-process.mjs")}" -f esm -p node -o "${gatewayChild}"`,
  { shell: true, stdio: "inherit" },
);
if (buildGateway.status !== 0) process.exit(buildGateway.status ?? 1);

cpSync(join(root, "app", "role-knowledge"), join(out, "app", "role-knowledge"), { recursive: true });
cpSync(join(root, "web", "dist"), join(out, "web", "dist"), { recursive: true });
mkdirSync(join(out, "scripts"), { recursive: true });
cpSync(join(root, "scripts", "claude-tool-gate.mjs"), join(out, "scripts", "claude-tool-gate.mjs"));

if (withNode) {
  mkdirSync(join(out, "runtime"), { recursive: true });
  const nodeName = process.platform === "win32" ? "node.exe" : "node";
  cpSync(process.execPath, join(out, "runtime", nodeName));
}
mkdirSync(join(out, "app", "data"), { recursive: true });

const nodeCommand = withNode ? '"%~dp0runtime\node.exe"' : "node";
writeFileSync(
  join(out, "start.cmd"),
  [
    "@echo off",
    "set PORT=8790",
    "set AGENT_IM_AUTH=enabled",
    "set AGENT_IM_GATEWAY=inprocess",
    `cd /d "%~dp0"`,
    `${nodeCommand} "%~dp0app\\server.mjs"`,
    "",
  ].join("\r\n"),
);
writeFileSync(
  join(out, "README.txt"),
  [
    `Agent IM node package ${version}`,
    "",
    "1. Copy your existing app/data (state.json/auth.json/secrets.json/...) to app\\data.",
    "   Migrating existing data is the supported path; this package cannot initialize a",
    "   fresh Matrix setup by itself; run scripts/init-instance.mjs first to create data.",
    "2. Ensure Tuwunel/Matrix is reachable at 127.0.0.1:8008 (state.homeserver controls this).",
    "3. Fresh data only: set AGENT_IM_ADMIN_USER and AGENT_IM_ADMIN_PASSWORD before first start. If auth.json is",
    "   copied, its existing password is used and the env var is ignored.",
    "4. Start with start.cmd (PORT=8790, auth enabled, in-process gateway; required for LAN node/peer features).",
    "   With --no-node builds, keep Node on PATH; with bundled Node, runtime\\node.exe is used.",
    "5. Open http://127.0.0.1:8790; health: /api/health.",
    "6. Integrity: run `node scripts/verify-package.mjs --dir .` from this package",
    "   (or compare checksums.sha256). This detects corruption, not a signed build.",
    "",
    "Included: bundled control plane + node network (identity, LAN discovery, pairing, peer execution), web/dist, role knowledge, tool-gate script, optional gateway child bundle, optional Node runtime.",
    "Not included: app/engine source, Matrix server, Claude/Codex/Hermes/OpenClaw/DSH CLIs, git.",
    "Data/logs/backups stay under app/data (gitignored in source; protect this directory).",
    "",
    "Node network: pair with another node via Settings -> Node Network; set AGENT_IM_HOST=0.0.0.0",
    "and AGENT_IM_ALLOWED_ORIGINS=http://<lan-ip>:8790 for LAN access, AGENT_IM_NODE_ENDPOINT=http://<lan-ip>:8790",
    "for peer callbacks, AGENT_IM_WORKSPACE_ROOT for node-managed workspaces, and allow UDP 47890 for discovery.",
    "",
    "Env: AGENT_IM_AUTH, AGENT_IM_ADMIN_PASSWORD, AGENT_IM_ADMIN_USER, AGENT_IM_SECRETS,",
    "     AGENT_IM_SESSION_TTL_HOURS, AGENT_IM_SECURE_COOKIES, AGENT_IM_BACKUP_KEY,",
    "     AGENT_IM_AUDIT_MAX_BYTES, AGENT_IM_GATEWAY_LEASE_MS, AGENT_IM_REGISTRATION,",
    "     AGENT_IM_REGISTRATION_CODE, AGENT_IM_WRITE_RATE_LIMIT, AGENT_IM_ALLOWED_ORIGINS,",
    "     AGENT_IM_NODE_NAME, AGENT_IM_NODE_ENDPOINT, AGENT_IM_NODE_DISCOVERY, AGENT_IM_WORKSPACE_ROOT.",
  ].join("\r\n"),
);
const manifest = {
  version,
  builtAt: new Date().toISOString(),
  node: process.version,
  bundled: true,
  includesNode: withNode,
  files: readdirSync(out).sort(),
};
writeFileSync(join(out, "package-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

function walk(dir, files = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, files);
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

const checksumLines = walk(out)
  .map((path) => ({ path, rel: relative(out, path).split(sep).join("/") }))
  .filter((item) => !["checksums.sha256", "package-manifest.json"].includes(item.rel))
  .sort((a, b) => a.rel.localeCompare(b.rel))
  .map((item) => {
    const hash = createHash("sha256").update(readFileSync(item.path)).digest("hex");
    return `${hash}  ${item.rel}`;
  });
writeFileSync(join(out, "checksums.sha256"), `${checksumLines.join("\n")}\n`);
console.log(`checksums: ${checksumLines.length} files`);
console.log(`server package: ${out}`);
console.log(`bundle: ${basename(bundle)}; node included: ${withNode}`);
