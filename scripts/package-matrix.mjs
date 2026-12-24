// Build a self-contained Matrix/Tuwunel package for Windows.
//
// Includes:
//   - bundled Node runtime, bundled Agent IM Matrix server (rolldown) + web UI
//   - bundled minimal WSL2 rootfs containing Tuwunel
//   - launcher that imports/uses a private WSL distro (AgentIM-Tuwunel)
//
//   node scripts/package-matrix.mjs --out dist/matrix-node \
//     --rootfs dist/matrix-build/tuwunel-rootfs.tar.gz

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
const out = resolve(root, value("out", "dist/matrix-node"));
const rootfs = resolve(root, value("rootfs", "dist/matrix-build/tuwunel-rootfs.tar.gz"));
if (out === root) {
  console.error("refusing to package into the source root; pass --out dist/matrix-node");
  process.exit(1);
}
if (!existsSync(rootfs)) {
  console.error(`Tuwunel rootfs not found: ${rootfs}`);
  console.error("Build it first (see README / docs/matrix-federation-research.md).");
  process.exit(1);
}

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
if (!existsSync(join(root, "web", "dist", "index.html"))) {
  console.error("web/dist missing; build the web UI first");
  process.exit(1);
}

const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
rmSync(join(out, "app"), { recursive: true, force: true });
rmSync(join(out, "web"), { recursive: true, force: true });
rmSync(join(out, "scripts"), { recursive: true, force: true });
rmSync(join(out, "runtime"), { recursive: true, force: true });
rmSync(join(out, "wsl"), { recursive: true, force: true });
for (const dir of ["app", "web", "scripts", "runtime"]) mkdirSync(join(out, dir), { recursive: true });

function bundle(entry, target) {
  const result = spawnSync(`"${rolldown}" "${join(root, entry)}" -f esm -p node -o "${target}"`, {
    shell: true,
    stdio: "inherit",
  });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

bundle("app/server.mjs", join(out, "app", "server.mjs"));
bundle("app/gateway-process.mjs", join(out, "app", "gateway-process.mjs"));
bundle("scripts/init-instance.mjs", join(out, "app", "init-instance.mjs"));

cpSync(join(root, "app", "role-knowledge"), join(out, "app", "role-knowledge"), { recursive: true });
cpSync(join(root, "web", "dist"), join(out, "web", "dist"), { recursive: true });
cpSync(join(root, "scripts", "claude-tool-gate.mjs"), join(out, "scripts", "claude-tool-gate.mjs"));
cpSync(join(root, "scripts", "matrix-launcher.mjs"), join(out, "app", "matrix-launcher.mjs"));
cpSync(join(root, "scripts", "federation-wsl.mjs"), join(out, "scripts", "federation-wsl.mjs"));
cpSync(join(root, "scripts", "agent-im-client.mjs"), join(out, "scripts", "agent-im-client.mjs"));
cpSync(join(root, "scripts", "agent-im-mcp.mjs"), join(out, "scripts", "agent-im-mcp.mjs"));
cpSync(join(root, "scripts", "agent-im-bridge.mjs"), join(out, "scripts", "agent-im-bridge.mjs"));
cpSync(join(root, "scripts", "feishu-bridge.mjs"), join(out, "scripts", "feishu-bridge.mjs"));
cpSync(join(root, "scripts", "setup-hermes-feishu.mjs"), join(out, "scripts", "setup-hermes-feishu.mjs"));
cpSync(join(root, "scripts", "feishu-hermes-scopes.json"), join(out, "scripts", "feishu-hermes-scopes.json"));
// Bundle Windows OpenSSL for automatic LAN federation CA/cert generation.
const whereOpenSsl = spawnSync("where", ["openssl.exe"], { encoding: "utf8", windowsHide: true });
const whereDirs = String(whereOpenSsl.stdout ?? "")
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter(Boolean)
  .map((line) => dirname(line));
const opensslDirs = [
  process.env.AGENT_IM_PACKAGE_OPENSSL_DIR,
  process.env.AGENT_IM_OPENSSL_BIN ? dirname(process.env.AGENT_IM_OPENSSL_BIN) : null,
  ...whereDirs,
  "C:/Program Files/Git/mingw64/bin",
  "C:/Program Files/Git/usr/bin",
  "C:/Install/Git/mingw64/bin",
].filter(Boolean);
const opensslDir = opensslDirs.find(
  (dir) =>
    existsSync(join(dir, "openssl.exe")) &&
    existsSync(join(dir, "libssl-3-x64.dll")) &&
    existsSync(join(dir, "libcrypto-3-x64.dll")),
);
if (!opensslDir) {
  console.error(
    "Windows OpenSSL binary not found (need openssl.exe + libssl-3-x64.dll + libcrypto-3-x64.dll); set AGENT_IM_PACKAGE_OPENSSL_DIR",
  );
  process.exit(1);
}
mkdirSync(join(out, "runtime", "openssl"), { recursive: true });
for (const file of ["openssl.exe", "libssl-3-x64.dll", "libcrypto-3-x64.dll"]) {
  cpSync(join(opensslDir, file), join(out, "runtime", "openssl", file));
}
const opensslConf = [
  join(opensslDir, "..", "etc", "ssl", "openssl.cnf"),
  join(opensslDir, "..", "ssl", "openssl.cnf"),
  join(opensslDir, "openssl.cnf"),
].find((file) => existsSync(file));
if (!opensslConf) {
  console.error("Windows OpenSSL config openssl.cnf not found beside OpenSSL");
  process.exit(1);
}
cpSync(opensslConf, join(out, "runtime", "openssl", "openssl.cnf"));
cpSync(rootfs, join(out, "runtime", "tuwunel-rootfs.tar.gz"));
const nodeName = process.platform === "win32" ? "node.exe" : "node";
cpSync(process.execPath, join(out, "runtime", nodeName));
mkdirSync(join(out, "app", "data"), { recursive: true });

writeFileSync(
  join(out, "start-hidden.vbs"),
  [
    'Set shell = CreateObject("WScript.Shell")',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    "root = fso.GetParentFolderName(WScript.ScriptFullName)",
    "shell.CurrentDirectory = root",
    'shell.Run """" & root & "\\runtime\\node.exe"" """ & root & "\\app\\matrix-launcher.mjs""", 0, False',
    "",
  ].join("\r\n"),
);
writeFileSync(
  join(out, "start.cmd"),
  [
    "@echo off",
    "setlocal",
    'cd /d "%~dp0"',
    'if /i "%~1"=="--console" goto console',
    'start "" /b wscript.exe //nologo "%~dp0start-hidden.vbs"',
    "exit /b 0",
    ":console",
    '"%~dp0runtime\\node.exe" "%~dp0app\\matrix-launcher.mjs"',
    "echo.",
    "echo Agent IM Matrix stopped.",
    "pause",
    "",
  ].join("\r\n"),
);
writeFileSync(
  join(out, "start-console.cmd"),
  [
    "@echo off",
    "setlocal",
    "chcp 65001 >nul",
    'cd /d "%~dp0"',
    '"%~dp0runtime\\node.exe" "%~dp0app\\matrix-launcher.mjs"',
    "echo.",
    "echo Agent IM Matrix stopped.",
    "pause",
    "",
  ].join("\r\n"),
);
writeFileSync(
  join(out, "start-no-browser.cmd"),
  [
    "@echo off",
    "setlocal",
    "chcp 65001 >nul",
    'cd /d "%~dp0"',
    'set "AGENT_IM_OPEN_BROWSER=0"',
    '"%~dp0runtime\\node.exe" "%~dp0app\\matrix-launcher.mjs"',
    "pause",
    "",
  ].join("\r\n"),
);
writeFileSync(
  join(out, "stop.cmd"),
  [
    "@echo off",
    "setlocal",
    "chcp 65001 >nul",
    'cd /d "%~dp0"',
    '"%~dp0runtime\\node.exe" "%~dp0app\\matrix-launcher.mjs" stop',
    "echo.",
    "echo Agent IM Matrix has been stopped.",
    "pause",
    "",
  ].join("\r\n"),
);
writeFileSync(
  join(out, "enable-wsl.ps1"),
  [
    "$ErrorActionPreference = 'Continue'",
    "$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
    "if (-not $isAdmin) { Write-Host 'Please run enable-wsl.cmd as Administrator.'; Read-Host 'Press Enter to close'; exit 1 }",
    "Write-Host 'Enabling WSL2 features (Windows Subsystem for Linux + Virtual Machine Platform)...'",
    "dism.exe /online /enable-feature /featurename:Microsoft-Windows-Subsystem-Linux /all /norestart | Out-Host",
    "dism.exe /online /enable-feature /featurename:VirtualMachinePlatform /all /norestart | Out-Host",
    "bcdedit.exe /set hypervisorlaunchtype auto | Out-Host",
    "Write-Host 'Installing WSL2 runtime (no Linux distro)...'",
    "wsl --install --no-distribution --web-download",
    "if ($LASTEXITCODE -ne 0) { wsl --install --no-distribution }",
    "wsl --update 2>$null",
    "Write-Host ''",
    "Write-Host 'Done. Please reboot Windows now, then run start.cmd again.'",
    "Write-Host 'If start.cmd still reports HCS_E_SERVICE_NOT_AVAILABLE: enable Intel VT-x/AMD-V in BIOS/UEFI, or enable nested virtualization if this Windows is a VM, then run wsl --status.'",
    "Read-Host 'Press Enter to close'",
    "",
  ].join("\r\n"),
);
writeFileSync(
  join(out, "enable-wsl.cmd"),
  [
    "@echo off",
    "setlocal",
    "echo Requesting administrator permission to install WSL2 runtime...",
    "powershell -NoProfile -ExecutionPolicy Bypass -Command \"Start-Process powershell -Verb RunAs -Wait -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','%~dp0enable-wsl.ps1'\"",
    "echo.",
    "echo If the window closed, check whether Windows asked for a reboot, then run start.cmd.",
    "pause",
    "",
  ].join("\r\n"),
);
writeFileSync(
  join(out, "enable-lan-firewall.ps1"),
  [
    "$ErrorActionPreference = 'Continue'",
    "$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
    "if (-not $isAdmin) { Start-Process powershell -Verb RunAs -Wait -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',\"$PSCommandPath\"; exit }",
    "$exe = Join-Path $PSScriptRoot 'runtime\\node.exe'",
    "$name = 'Agent IM Matrix'",
    "Remove-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue | Out-Null",
    "New-NetFirewallRule -DisplayName $name -Direction Inbound -Program $exe -Action Allow -Profile Private,Domain -Protocol Any -ErrorAction SilentlyContinue | Out-Null",
    'netsh advfirewall firewall add rule name="Agent IM Matrix UDP 47890" dir=in action=allow protocol=UDP localport=47890 profile=private,domain | Out-Null',
    "Write-Host 'Windows Firewall rules added for Agent IM Matrix (node.exe TCP 8790/8448, UDP 47890).'",
    "Read-Host 'Press Enter to close'",
    "",
  ].join("\r\n"),
);
writeFileSync(
  join(out, "enable-lan-firewall.cmd"),
  [
    "@echo off",
    'powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0enable-lan-firewall.ps1"',
    "pause",
    "",
  ].join("\r\n"),
);
writeFileSync(
  join(out, "stop-tuwunel.cmd"),
  [
    "@echo off",
    "wsl.exe --terminate AgentIM-Tuwunel",
    "echo Bundled Tuwunel WSL environment stopped.",
    "pause",
    "",
  ].join("\r\n"),
);
writeFileSync(
  join(out, "README.txt"),
  `\uFEFF${[
    `Agent IM Matrix (Tuwunel) ${version}`,
    "",
    "这是完整 Matrix 模式包：内含 Node、Agent IM Matrix 服务端、Web UI，以及内置 Tuwunel homeserver 的最小 WSL2 镜像。",
    "",
    "首次启动：",
    "  1. 双击桌面/开始菜单快捷方式（或 start.cmd）静默启动并自动打开 http://127.0.0.1:8790；不再保留命令行/WSL 窗口。",
    "  2. 首次会导入私有 WSL2 发行版 AgentIM-Tuwunel（数据在安装目录 wsl\\ext4.vhdx）。",
    "  3. 自动启动内置 Tuwunel 并在浏览器打开首次设置页：填写用户名、显示名和密码，",
    "     创建这台主机的 Master 账号（组织 admin 是另一角色，不在此处创建）。",
    "",
    "基础要求：",
    "  - Windows 10 2004+ / Windows 11 x64；",
    "  - 已安装并启用 WSL2（需 BIOS 虚拟化）；不需要 Docker Desktop，也不需要现有 Linux 发行版；",
    "  - 如 start.cmd 提示 WSL 不可用：运行 enable-wsl.cmd（管理员权限启用 WSL + Virtual Machine Platform 并安装 WSL2 内核），重启后重试；若报 HCS_E_SERVICE_NOT_AVAILABLE，请在 BIOS 开启 VT-x/AMD-V，或为虚拟机宿主开启嵌套虚拟化；",
    "  - 虚拟机内安装 WSL 很慢时：可在宿主机下载官方 wsl.<版本>.x64.msi（github.com/microsoft/WSL/releases）拷进虚拟机安装；",
    "    并确认虚拟机已开启嵌套虚拟化/VT-x、内存≥4GB、磁盘≥15GB；也可以直接使用 lite 便携包（不需要 WSL）。",
    "  - 内置 Tuwunel 运行在 WSL 中；Agent IM 默认监听 0.0.0.0:8790，局域网联邦使用 TCP 8448、自组网发现使用 UDP 47890；请在 Windows 防火墙放行 TCP 8790、TCP 8448、UDP 47890（或允许 node.exe）。",
    "  - 组织网络：在左侧「组织网络」页面创建/加入联邦组织、发现局域网主机并邀请；安装包默认使用本机主机名生成唯一 server_name（<主机名>.agentim.lan）并自动启用局域网 Matrix 联邦、私有 CA、Tuwunel 8448 联邦转发与 WSL 内 dnsmasq 解析，可直接跨主机私聊/群聊/@ 远端 Agent；若其他主机无法访问，双击 enable-lan-firewall.cmd 添加 Windows 防火墙规则。",
    "",
    "常用环境变量：",
    "  PORT=8790                     Web/API 端口",
    "  AGENT_IM_HOST=127.0.0.1       监听地址（局域网访问可设 0.0.0.0 并自行配置安全策略）",
    "  AGENT_IM_MATRIX_PORT=18008    内置 Tuwunel 端口（仅 WSL 内部/本机转发）",
    "  AGENT_IM_DATA_DIR=...         数据目录（默认 app\\data）",
    "  （首次初始化通过 Web 设置页完成，无需预置管理员密码）",
    "  AGENT_IM_OPEN_BROWSER=0       不自动打开浏览器",
    "  AGENT_IM_TUWUNEL_DISTRO=...   自定义 WSL 发行版名（默认 AgentIM-Tuwunel）",
    "  AGENT_IM_SERVER_NAME=...      首次初始化前可指定唯一联邦 server_name（默认 <主机名>.agentim.lan）",
    "  AGENT_IM_ORG_NETWORK=1        启用内嵌去中心化组织账本/自组网（包内启动器默认开启）",
    "",
    "说明：",
    "  - 首次启动自动生成唯一 server_name（默认 <主机名>.agentim.lan）并启用私网 Matrix 联邦；需要放行 TCP 8790、TCP 8448、UDP 47890。",
    "  - 旧版 server_name=localhost 的已有数据目录不能原地改 server_name；如需跨主机联邦，请备份后清空 app\\data 并在 WSL 中注销 AgentIM-Tuwunel 后重新启动初始化。",
    "  - 数据：app\\data 保存 Agent IM 状态/账号/Agent；WSL 发行版内部 /var/lib/tuwunel 保存 Matrix 数据库。",
    "  - 备份请打包整个安装目录（包括 app\\data 和 wsl）。",
    "  - 卸载脚本会注销 AgentIM-Tuwunel 并删除 wsl 目录，保留 app\\data；如需彻底清理请手动删除安装目录。",
    "  - 若之前运行过又把安装目录移动/替换导致 wsl\\ext4.vhdx 丢失，start.cmd 会自动注销失效的 WSL 注册并重新导入。",
    "  - 停止/退出：双击 stop.cmd，或在 Web 设置页点击「退出 Agent IM」；会停止 server 与私有 WSL 内的 Tuwunel/dnsmasq。需要查看日志时使用 start-console.cmd。",
    "  - 内置 Tuwunel 为 Linux x86_64 二进制（v2.0.0），需通过 WSL2 运行；不能直接在原生 Windows 运行。",
    "",
    "外部 Agent（Codex 桌面/CLI、Hermes、DSH）：",
    "  - 新建/编辑 Agent 时驱动方式选 external，保存后在 Agent 设置里点「签发外部 Agent token」（只显示一次）。",
    "  - 交互式 MCP：配置本地 stdio MCP 命令 runtime\\node.exe scripts\\agent-im-mcp.mjs，环境变量 AGENT_IM_URL=http://127.0.0.1:8790、AGENT_IM_AGENT_TOKEN=<token>。",
    "  - 常驻桥接（人类消息/任务/自动化事件自动唤醒 CLI）：runtime\\node.exe scripts\\agent-im-bridge.mjs --runtime codex|hermes|dsh。",
    "  - 不包含：Claude/Codex/Hermes/OpenClaw/DSH CLI、旧 Matrix 数据（迁移需单独导出）。",
  ].join("\r\n")}`,
);
const manifest = {
  version,
  mode: "matrix",
  builtAt: new Date().toISOString(),
  node: process.version,
  includesTuwunelRootfs: true,
  tuwunel: "2.0.0 (bundled WSL2 rootfs)",
  includesOpenSsl: true,
  federation: "auto-lan-federated",
  defaultServerName: "<hostname>.agentim.lan",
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
console.log(`matrix package: ${out}`);
