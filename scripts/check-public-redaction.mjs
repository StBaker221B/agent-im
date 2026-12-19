#!/usr/bin/env node
// Public-repo redaction guard: scan added lines (or all tracked files) for
// personal paths, credentials and internal hostnames before they are pushed.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

export const REDACTION_RULES = [
  {
    id: "windows-user-home",
    re: /\b[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'`<>]+/i,
    skipTests: true,
  },
  { id: "private-key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { id: "github-token", re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { id: "openai-key", re: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { id: "aws-access-key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: "slack-token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { id: "bearer-token", re: /\bBearer\s+[A-Za-z0-9._~+/=-]{24,}/ },
  {
    id: "internal-agentim-host",
    re: /(?<![A-Za-z0-9%-])(?!example\b|node(?:-|\b)|host(?:-|\b)|agentim(?:-|\b))[a-z0-9][a-z0-9-]*\.agentim\.lan\b/i,
    skipTests: true,
  },
];

const SENSITIVE_FILE = /(^|\/)(?:\.env(?:\..*)?|secrets(?:\..*)?\.json|id_rsa|id_ed25519|.*\.pem|.*\.key)$/i;
const TEST_FILE = /(^|\/)(?:app|engine)\/test\//;

function masked(match) {
  const text = String(match);
  if (text.length <= 8) return "***";
  return `${text.slice(0, 3)}***${text.slice(-2)}`;
}

export function scanText(text, { file = "" } = {}) {
  const findings = [];
  const lines = String(text ?? "").split(/\r?\n/);
  const isTest = TEST_FILE.test(file);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || /public-redaction-allow/.test(line)) continue;
    for (const rule of REDACTION_RULES) {
      if (rule.skipTests && isTest) continue;
      const match = rule.re.exec(line);
      if (match) {
        findings.push({ file, line: i + 1, rule: rule.id, match: masked(match[0]) });
      }
    }
  }
  return findings;
}

export function scanFileName(file) {
  if (!SENSITIVE_FILE.test(file)) return [];
  return [{ file, line: 0, rule: "sensitive-file", match: file }];
}

function runGit(args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
}

function scanAdded(base) {
  const diff = runGit(["diff", "--unified=0", "--no-color", "--diff-filter=AM", `${base}...HEAD`]);
  const findings = [];
  let file = "";
  let newLine = 0;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("+++ b/")) {
      file = line.slice(6);
      findings.push(...scanFileName(file));
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      newLine = Number(hunk[1]);
      continue;
    }
    if (!file || !line.startsWith("+") || line.startsWith("+++")) continue;
    const content = line.slice(1);
    for (const finding of scanText(content, { file })) findings.push({ ...finding, line: newLine });
    newLine += 1;
  }
  return findings;
}

function scanAll() {
  const files = runGit(["ls-files"]).split(/\r?\n/).filter(Boolean);
  const findings = [];
  for (const file of files) {
    findings.push(...scanFileName(file));
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    findings.push(...scanText(text, { file }));
  }
  return findings;
}

function parseArgs(argv) {
  const args = { base: process.env.REDACTION_BASE || "", all: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--all") args.all = true;
    else if (arg === "--base") args.base = argv[++i] ?? "";
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  let findings;
  if (args.all) {
    findings = scanAll();
  } else {
    let base = String(args.base ?? "").trim();
    if (!base || /^0+$/.test(base)) {
      try {
        runGit(["rev-parse", "--verify", "origin/main"]);
        base = "origin/main";
      } catch {
        base = "HEAD~1";
      }
    }
    findings = scanAdded(base);
  }
  if (!findings.length) {
    console.log("redaction check passed");
    return;
  }
  for (const finding of findings.slice(0, 100)) {
    console.error(
      `${finding.file}${finding.line ? `:${finding.line}` : ""} [${finding.rule}] ${finding.match}`,
    );
  }
  console.error(
    `redaction check failed: ${findings.length} finding(s); use placeholders/remove sensitive data`,
  );
  process.exit(1);
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, "/")}`) main();
