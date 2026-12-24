#!/usr/bin/env node
// Apply Feishu platform settings to a Hermes Agent .env without printing secrets.
// Usage: node setup-hermes-feishu.mjs --app-id cli_xxx --app-secret-file <private-file> [--hermes-home C:/Install/hermes] [--domain feishu] [--connection-mode websocket] [--enable-full-features] [--bind --identity bot-only|user-default]
// Secrets can also be piped with --app-secret-stdin; secrets are never printed.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const k = a.slice(2);
    if (
      [
        "app-secret-stdin",
        "encrypt-key-stdin",
        "verification-token-stdin",
        "dry-run",
        "enable-full-features",
        "bind",
      ].includes(k)
    )
      out[k] = true;
    else {
      out[k] = argv[i + 1];
      i += 1;
    }
  }
  return out;
}
function readStdin() {
  try {
    return readFileSync(0, "utf8").trim();
  } catch {
    return "";
  }
}
function readSecret(args, stdinFlag, fileFlag) {
  if (args[stdinFlag]) return readStdin();
  if (args[fileFlag]) {
    try {
      return readFileSync(String(args[fileFlag]), "utf8").trim();
    } catch (err) {
      process.stderr.write(`cannot read ${fileFlag}: ${err.message}\n`);
      process.exit(2);
    }
  }
  return "";
}
const args = parseArgs(process.argv.slice(2));
const home = String(args["hermes-home"] || process.env.HERMES_HOME || "C:/Install/hermes");
const envPath = join(home, ".env");
let envText = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
const updates = {};
if (args["app-id"]) updates.FEISHU_APP_ID = String(args["app-id"]);
const appSecret = readSecret(args, "app-secret-stdin", "app-secret-file");
if (appSecret) updates.FEISHU_APP_SECRET = appSecret;
if (args.domain) updates.FEISHU_DOMAIN = String(args.domain);
if (args["connection-mode"]) updates.FEISHU_CONNECTION_MODE = String(args["connection-mode"]);
const encryptKey = readSecret(args, "encrypt-key-stdin", "encrypt-key-file");
if (encryptKey) updates.FEISHU_ENCRYPT_KEY = encryptKey;
const verificationToken = readSecret(args, "verification-token-stdin", "verification-token-file");
if (verificationToken) updates.FEISHU_VERIFICATION_TOKEN = verificationToken;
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
mkdirSync(dirname(envPath), { recursive: true });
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
