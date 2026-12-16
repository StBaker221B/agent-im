import { test } from "node:test";
import assert from "node:assert/strict";

import { main, parseArgs, SCENARIO_STEPS } from "../../scripts/browser-multi-human.mjs";

function captureOutput() {
  const lines = [];
  return {
    lines,
    log: (line) => lines.push(String(line)),
    error: (line) => lines.push(String(line)),
  };
}

test("scenario declares the required browser multi-human phases", () => {
  const ids = SCENARIO_STEPS.map((step) => step.id);
  for (const id of [
    "browser-a-invite",
    "browser-b-login",
    "independent-read",
    "browser-b-loses-room",
    "cleanup",
  ]) {
    assert.ok(ids.includes(id), `missing scenario phase: ${id}`);
  }
  assert.equal(new Set(ids).size, ids.length, "scenario phase ids must be unique");
});

test("--dry-run prints the two-human scenario without secrets or a browser", async () => {
  const output = captureOutput();
  const code = await main(["--dry-run", "--base-url", "http://127.0.0.1:8790"], {
    env: {
      AGENT_IM_ADMIN_PASSWORD: "dry-run-secret",
      AGENT_IM_BROWSER_PATH: "Z:\\missing\\browser.exe",
    },
    log: output.log,
    error: output.error,
  });

  const text = output.lines.join("\n");
  assert.equal(code, 0);
  assert.match(text, /browser A \(admin\)/);
  assert.match(text, /browser B login/);
  assert.match(text, /A marks read; B's unread stays/);
  assert.match(text, /B loses the room and API access/);
  assert.match(text, /DRY RUN: 9 browser multi-human steps validated; no browser launched/);
  assert.ok(!text.includes("dry-run-secret"));
  assert.ok(!text.includes("Z:\\missing"));
});

test("parseArgs applies env defaults and rejects invalid values", () => {
  const parsed = parseArgs([], {
    AGENT_IM_BASE_URL: "http://127.0.0.1:9000/",
    AGENT_IM_BROWSER_PATH: "C:\\Edge\\msedge.exe",
  });
  assert.equal(parsed.baseUrl, "http://127.0.0.1:9000");
  assert.equal(parsed.browserPath, "C:\\Edge\\msedge.exe");
  assert.equal(parsed.timeoutMs, 15000);
  assert.equal(parsed.dryRun, false);
  assert.equal(parsed.help, false);

  assert.throws(() => parseArgs(["--nope"], {}), /unknown option/);
  assert.throws(() => parseArgs(["spec.json"], {}), /positional/);
  assert.throws(() => parseArgs(["--base-url", "ftp://example.com"], {}), /http or https/);
  assert.throws(() => parseArgs(["--timeout-ms", "0"], {}), /timeout/);
  assert.throws(() => parseArgs(["--timeout-ms", "abc"], {}), /timeout/);
  assert.throws(() => parseArgs(["--browser-path", " "], {}), /non-empty/);
  assert.throws(() => parseArgs(["--dry-run=1"], {}), /does not take a value/);
});

test("--dry-run rejects bad options before touching the app", async () => {
  const unknown = captureOutput();
  const unknownCode = await main(["--nope"], {
    env: {},
    log: unknown.log,
    error: unknown.error,
  });
  assert.equal(unknownCode, 1);
  assert.match(unknown.lines.join("\n"), /FAIL unknown option/);
  assert.ok(!unknown.lines.join("\n").includes("DRY RUN"));

  const badUrl = captureOutput();
  const badUrlCode = await main(["--dry-run", "--base-url", "ftp://example.com"], {
    env: {},
    log: badUrl.log,
    error: badUrl.error,
  });
  assert.equal(badUrlCode, 1);
  assert.match(badUrl.lines.join("\n"), /http or https/);
});

test("--help prints usage without a browser", async () => {
  const output = captureOutput();
  const code = await main(["--help"], { env: {}, log: output.log, error: output.error });
  assert.equal(code, 0);
  assert.match(output.lines.join("\n"), /Usage: node scripts\/browser-multi-human\.mjs/);
  assert.match(output.lines.join("\n"), /--dry-run/);
});
