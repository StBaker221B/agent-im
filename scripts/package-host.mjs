// Build a standalone runtime host package. The bundle includes the runtime
// adapters and host loop, but no control-plane source, state, or Matrix token.
//
//   node scripts/package-host.mjs --out dist/host-20261125 --no-node
//   node scripts/package-host.mjs --out dist/host-20261125

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const args = process.argv.slice(2);
const value = (name, fallback = null) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};
const out = resolve(root, value("out", `dist/host-${new Date().toISOString().slice(0, 10)}`));
if (out === root) {
  console.error("refusing to package into the source root; pass --out dist/host-<name>");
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
mkdirSync(out, { recursive: true });
if (!withNode) rmSync(join(out, "runtime"), { recursive: true, force: true });
const bundle = join(out, "runtime-host.mjs");
const build = spawnSync(
  `"${rolldown}" "${join(root, "scripts", "runtime-host.mjs")}" -f esm -p node -o "${bundle}"`,
  { shell: true, stdio: "inherit" },
);
if (build.status !== 0) process.exit(build.status ?? 1);

if (withNode) {
  mkdirSync(join(out, "runtime"), { recursive: true });
  const nodeName = process.platform === "win32" ? "node.exe" : "node";
  cpSync(process.execPath, join(out, "runtime", nodeName));
}
const nodeCommand = withNode ? '"%~dp0runtime\\node.exe"' : "node";
writeFileSync(
  join(out, "start.cmd"),
  [
    "@echo off",
    'if "%AGENT_IM_HOST_ID%"=="" (echo Set AGENT_IM_HOST_ID and AGENT_IM_HOST_TOKEN & exit /b 1)',
    'if "%AGENT_IM_HOST_TOKEN%"=="" (echo Set AGENT_IM_HOST_ID and AGENT_IM_HOST_TOKEN & exit /b 1)',
    'if "%AGENT_IM_SERVER%"=="" set AGENT_IM_SERVER=http://127.0.0.1:8790',
    'if "%AGENT_IM_HOST_MODE%"=="" set AGENT_IM_HOST_MODE=echo',
    'cd /d "%~dp0"',
    `${nodeCommand} "%~dp0runtime-host.mjs"`,
    "",
  ].join("\r\n"),
);
writeFileSync(
  join(out, "README.txt"),
  [
    `Agent IM runtime host ${version}`,
    "",
    "Required env:",
    "  AGENT_IM_SERVER=http://control-plane:8790",
    "  AGENT_IM_HOST_ID=host_...",
    "  AGENT_IM_HOST_TOKEN=<token shown once at registration>",
    "  AGENT_IM_HOST_MODE=echo|runtime",
    "Optional: AGENT_IM_HOST_DATA, AGENT_IM_HOST_AGENTS, AGENT_IM_HOST_POLL_MS,",
    "          AGENT_IM_HOST_INTERVAL_MS, AGENT_IM_HOST_ECHO=0.",
    "",
    "echo mode proves registration/heartbeat/turn transport without a model.",
    "runtime mode executes the agent config sent by the control plane and needs",
    "the agent workspace to exist at the configured cwd on this machine.",
    "",
    "Included: minified host bundle, optional Node runtime.",
    "Not included: control-plane source/state/Matrix token, model CLIs, Matrix server.",
    "toolGate agents cannot be assigned to a remote host yet.",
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
console.log(`host package: ${out}`);
console.log(`bundle: ${basename(bundle)}; node included: ${withNode}`);
