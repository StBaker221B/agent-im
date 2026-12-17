// Build a portable decentralized node package (Windows-friendly folder).
//
// The server (scripts/decentralized-node.mjs + all decentralized host modules
// + runtime adapters) is bundled with rolldown into app/decentralized-node.mjs;
// web/dist, role knowledge and the tool-gate hook are copied alongside.
//
//   node scripts/package-decentralized.mjs --out dist/decentralized-node
//   node scripts/package-decentralized.mjs --out dist/decentralized-node --no-node

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const args = process.argv.slice(2);
const value = (name, fallback = null) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};
const out = resolve(root, value("out", `dist/decentralized-node-${new Date().toISOString().slice(0, 10)}`));
if (out === root) {
  console.error("refusing to package into the source root; pass --out dist/decentralized-node-<name>");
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

rmSync(join(out, "app"), { recursive: true, force: true });
rmSync(join(out, "web"), { recursive: true, force: true });
rmSync(join(out, "scripts"), { recursive: true, force: true });
if (!withNode) rmSync(join(out, "runtime"), { recursive: true, force: true });
mkdirSync(join(out, "app"), { recursive: true });
mkdirSync(join(out, "web"), { recursive: true });
mkdirSync(join(out, "scripts"), { recursive: true });
mkdirSync(join(out, "app", "data"), { recursive: true });

const bundle = join(out, "app", "decentralized-node.mjs");
const build = spawnSync(
  `"${rolldown}" "${join(root, "scripts", "decentralized-node.mjs")}" -f esm -p node -o "${bundle}"`,
  { shell: true, stdio: "inherit" },
);
if (build.status !== 0) process.exit(build.status ?? 1);

cpSync(join(root, "app", "role-knowledge"), join(out, "app", "role-knowledge"), { recursive: true });
cpSync(join(root, "web", "dist"), join(out, "web", "dist"), { recursive: true });
cpSync(join(root, "scripts", "claude-tool-gate.mjs"), join(out, "scripts", "claude-tool-gate.mjs"));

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
    'cd /d "%~dp0"',
    'set "AGENT_IM_DATA_DIR=%~dp0app\\data"',
    'set "AGENT_IM_PORT=8790"',
    'set "AGENT_IM_BIND=0.0.0.0"',
    'if not defined AGENT_IM_NODE_NAME set "AGENT_IM_NODE_NAME=%COMPUTERNAME%"',
    'set "AGENT_IM_SYNC_MS=2000"',
    'set "AGENT_IM_DECENTRALIZED_WEB=%~dp0web\\dist"',
    `${nodeCommand} "%~dp0app\\decentralized-node.mjs"`,
    "pause",
    "",
  ].join("\r\n"),
);
writeFileSync(
  join(out, "start-no-browser.cmd"),
  ["@echo off", 'start "" http://127.0.0.1:8790/', 'call "%~dp0start.cmd"', ""].join("\r\n"),
);
writeFileSync(
  join(out, "README.txt"),
  [
    `Agent IM 去中心化节点便携包 ${version}`,
    "",
    "启动：",
    "  1. 双击 start.cmd（或 start-no-browser.cmd 会同时打开浏览器）。",
    "  2. Windows 防火墙弹窗时请勾选“专用网络”并允许访问（TCP 8790，UDP 47890 组播发现）。",
    "  3. 浏览器打开 http://127.0.0.1:8790/ ；同一局域网里的同事访问 http://<本机局域网IP>:8790/ 。",
    "",
    "自组网试用（创建组织）：",
    "  1. 主机的机主打开 设置 → 去中心化组织网络，填写组织名称并点“创建组织”。",
    "  2. 其他同事各自启动本包并打开自己的 http://127.0.0.1:8790/；在 设置 → 去中心化组织网络",
    "     复制自己的 master 公钥 PEM（或点击“复制我的公钥”）。",
    "  3. 主机在“邀请成员”里粘贴对方的 master 公钥、填显示名/一次性配对码，生成邀请；",
    "     把返回的 orgId / inviteId / 配对码 / 主机 endpoint（如 http://192.168.x.x:8790）发给对方。",
    "  4. 对方在“加入组织”填这四项并提交；加入后双方的 host、public agent 目录、房间和任务",
    "     会通过局域网发现 + 自动同步交换。",
    "  5. 在 设置 → 去中心化组织网络 可查看成员、host endpoints、团队并点击“同步全部节点”。",
    "",
    "说明：",
    "  - 数据保存在本包目录的 app\\data（身份密钥、组织账本、房间/任务事件、blob）。备份请整体复制该目录。",
    "  - 不包含 Claude/Codex/Hermes 等 CLI；本机 Agent 需要在系统 PATH 中自行安装对应 CLI。",
    "  - 自动发现只在同一局域网广播域内生效；跨网段需要能路由到对方 host 的 endpoint（入组账本会记录多网卡 endpoint）。",
    "  - 可设置环境变量 AGENT_IM_WORKSPACE_ROOT 指定本机 Agent 工作空间根目录；",
    "    也可设置 AGENT_IM_KEY_PASSPHRASE 加密本机私钥，或 AGENT_IM_TLS_KEY/AGENT_IM_TLS_CERT 启用 HTTPS。",
    "",
    "包含：去中心化 host（bundle）、原版 Web UI（web/dist）、角色知识包、tool-gate 脚本、Node 运行时（如启用 --no-node 则不含）。",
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
  .filter((item) => !item.rel.startsWith("app/data/"))
  .sort((a, b) => a.rel.localeCompare(b.rel))
  .map((item) => {
    const hash = createHash("sha256").update(readFileSync(item.path)).digest("hex");
    return `${hash}  ${item.rel}`;
  });
writeFileSync(join(out, "checksums.sha256"), `${checksumLines.join("\n")}\n`);
console.log(`checksums: ${checksumLines.length} files`);
console.log(`decentralized package: ${out}`);
console.log(`node included: ${withNode}`);
