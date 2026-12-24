#!/usr/bin/env node
// Apply Feishu platform settings to a Hermes Agent .env without printing secrets.
// Usage: node scripts/setup-hermes-feishu.mjs --app-id cli_xxx --app-secret-stdin [--hermes-home C:/Install/hermes] [--domain feishu] [--connection-mode websocket] [--encrypt-key-stdin] [--verification-token-stdin] [--identity bot-only|user-default]
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const k = a.slice(2);
    if (["app-secret-stdin", "encrypt-key-stdin", "verification-token-stdin", "dry-run"].includes(k))
      out[k] = true;
    else {
      out[k] = argv[i + 1];
      i += 1;
    }
  }
  return out;
}
function readStdin() {
  const r = spawnSync(
    process.execPath,
    [
      "-e",
      "let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>process.stdout.write(s.trim()));",
    ],
    { input: "", stdio: ["inherit", "pipe", "inherit"] },
  );
  return String(r.stdout || "").trim();
}
const args = parseArgs(process.argv.slice(2));
const home = String(args["hermes-home"] || process.env.HERMES_HOME || "C:/Install/hermes");
const envPath = join(home, ".env");
let envText = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
const updates = {};
if (args["app-id"]) updates.FEISHU_APP_ID = String(args["app-id"]);
if (args["app-secret-stdin"]) updates.FEISHU_APP_SECRET = readStdin();
else if (args["app-secret"]) updates.FEISHU_APP_SECRET = String(args["app-secret"]);
if (args.domain) updates.FEISHU_DOMAIN = String(args.domain);
if (args["connection-mode"]) updates.FEISHU_CONNECTION_MODE = String(args["connection-mode"]);
if (args["encrypt-key-stdin"]) updates.FEISHU_ENCRYPT_KEY = readStdin();
if (args["verification-token-stdin"]) updates.FEISHU_VERIFICATION_TOKEN = readStdin();
if (args["enable-full-features"]) {
  updates.FEISHU_ALLOW_BOTS = "all";
  updates.FEISHU_REACTIONS = "true";
}
const missing = [];
if (!updates.FEISHU_APP_ID && !/^FEISHU_APP_ID=/m.test(envText)) missing.push("FEISHU_APP_ID");
if (!updates.FEISHU_APP_SECRET && !/^FEISHU_APP_SECRET=/m.test(envText)) missing.push("FEISHU_APP_SECRET");
if (missing.length) {
  process.stderr.write(`missing required Feishu app credentials: ${missing.join(", ")}\n`);
  process.exit(2);
}
for (const [k, v] of Object.entries(updates)) {
  if (v === undefined || v === "") continue;
  const line = `${k}=${String(v).replace(/\r?\n/g, "")}`;
  const re = new RegExp(`^${k}=.*$`, "m");
  envText = re.test(envText) ? envText.replace(re, line) : `${envText.replace(/\s*$/, "")}\n${line}\n`;
}
if (args["dry-run"]) {
  process.stdout.write(JSON.stringify({ ok: true, envPath, keys: Object.keys(updates) }) + "\n");
  process.exit(0);
}
writeFileSync(envPath, envText);
try {
  chmodSync(envPath, 0o600);
} catch {
  /* best effort */
}
let bound = false;
if (args.bind) {
  const identity = String(args.identity || "bot-only");
  const r = spawnSync("lark-cli", ["config", "bind", "--source", "hermes", "--identity", identity], {
    encoding: "utf8",
    timeout: 60000,
  });
  bound = r.status === 0;
  if (!bound)
    process.stderr.write(`lark-cli bind failed: ${String(r.stderr || r.stdout || "").slice(0, 300)}\n`);
}
process.stdout.write(JSON.stringify({ ok: true, envPath, keys: Object.keys(updates), bound }) + "\n");
