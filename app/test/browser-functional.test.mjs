import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, validateSteps } from "../../scripts/browser-functional.mjs";

function writeSpec(t, spec) {
  const dir = mkdtempSync(join(tmpdir(), "agentim-browser-functional-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "spec.json");
  writeFileSync(file, typeof spec === "string" ? spec : JSON.stringify(spec));
  return file;
}

function captureOutput() {
  const lines = [];
  return {
    lines,
    log: (line) => lines.push(String(line)),
    error: (line) => lines.push(String(line)),
  };
}

test("validateSteps normalizes types, defaults, and explicit fields", () => {
  const steps = validateSteps([
    { type: " LOGIN " },
    { type: "open-room", room: " general " },
    { type: "room-settings" },
    { type: "search", query: " smoke " },
    { type: "logout", name: "sign out" },
  ]);

  assert.deepEqual(
    steps.map((step) => step.type),
    ["login", "open-room", "room-settings", "search", "logout"],
  );
  assert.equal(steps[0].name, "login");
  assert.equal(steps[1].name, "open room");
  assert.equal(steps[1].room, "general");
  assert.equal(steps[2].name, "room settings modal");
  assert.equal(steps[3].name, "search");
  assert.equal(steps[3].query, "smoke");
  assert.equal(steps[4].name, "sign out");
});

test("validateSteps rejects malformed steps and unsafe sequences", () => {
  assert.throws(() => validateSteps(null), /array/);
  assert.throws(() => validateSteps([]), /at least one/);
  assert.throws(() => validateSteps([null]), /must be an object/);
  assert.throws(() => validateSteps([{ type: "login" }, "open"]), /must be an object/);
  assert.throws(() => validateSteps([{ name: "login" }]), /type/);
  assert.throws(() => validateSteps([{ type: "nope" }]), /type/);
  assert.throws(() => validateSteps([{ type: "login", name: " " }]), /name/);
  assert.throws(() => validateSteps([{ type: "login" }, { type: "search" }]), /query/);
  assert.throws(() => validateSteps([{ type: "login" }, { type: "search", query: "a\nb" }]), /line breaks/);
  assert.throws(() => validateSteps([{ type: "login", query: "x" }]), /only allowed/);
  assert.throws(
    () => validateSteps([{ type: "login" }, { type: "search", query: "x", room: "r" }]),
    /room is only allowed/,
  );
  assert.throws(
    () => validateSteps([{ type: "login" }, { type: "open-room", room: " " }]),
    /room must be a non-empty string/,
  );

  assert.throws(() => validateSteps([{ type: "open-room" }]), /steps\[0\]\.type must be "login"/);
  assert.throws(
    () => validateSteps([{ type: "login" }, { type: "login" }]),
    /only allowed as the first step/,
  );
  assert.throws(
    () => validateSteps([{ type: "login" }, { type: "logout" }, { type: "open-room" }]),
    /"logout" must be the last step/,
  );
  assert.throws(
    () => validateSteps([{ type: "login" }, { type: "logout" }, { type: "logout" }]),
    /at most once/,
  );
  assert.throws(
    () => validateSteps([{ type: "login" }, { type: "room-settings" }]),
    /directly follow an open-room/,
  );
  assert.throws(
    () =>
      validateSteps([
        { type: "login" },
        { type: "open-room" },
        { type: "search", query: "x" },
        { type: "room-settings" },
      ]),
    /directly follow an open-room/,
  );
});

test("the committed example spec validates as the read-only journey", async () => {
  const spec = JSON.parse(
    await readFile(new URL("../../scripts/browser-functional.example.json", import.meta.url), "utf8"),
  );
  const steps = validateSteps(spec);
  assert.deepEqual(
    steps.map((step) => step.type),
    [
      "login",
      "open-room",
      "room-settings",
      "search",
      "appearance",
      "sidebar",
      "inbox",
      "workbench",
      "settings",
      "mobile",
      "a11y",
      "states",
      "hardening",
      "graph",
      "message-menu",
      "right-panel",
      "contacts",
      "drafts",
      "logout",
    ],
  );
});

test("optional multiupload step validates without changing the committed read-only example", () => {
  const steps = validateSteps([
    { type: "login" },
    { type: "open-room" },
    { type: "multiupload" },
    { type: "logout" },
  ]);
  assert.deepEqual(
    steps.map((step) => step.type),
    ["login", "open-room", "multiupload", "logout"],
  );
  assert.equal(steps[2].name, "multi-image draft queue, preview & sequential upload");
});

test("optional avatar step validates without making the example destructive", () => {
  const steps = validateSteps([{ type: "login" }, { type: "avatar" }, { type: "logout" }]);
  assert.deepEqual(
    steps.map((step) => step.type),
    ["login", "avatar", "logout"],
  );
  assert.match(steps[1].name, /avatar/);
});

test("optional automation-ui step validates without making the example destructive", () => {
  const steps = validateSteps([{ type: "login" }, { type: "automation-ui" }, { type: "logout" }]);
  assert.deepEqual(
    steps.map((step) => step.type),
    ["login", "automation-ui", "logout"],
  );
  assert.match(steps[1].name, /automation settings CRUD/);
});

test("--dry-run validates without launching a browser and shows effective overrides", async (t) => {
  const specPath = writeSpec(t, [
    { type: "login" },
    { type: "open-room" },
    { type: "search", query: "smoke" },
  ]);
  const output = captureOutput();
  const code = await main(
    [specPath, "--dry-run", "--room", "ops", "--search", "needle", "--timeout-ms", "1234"],
    {
      env: {
        AGENT_IM_ADMIN_PASSWORD: "dry-run-secret",
        AGENT_IM_BROWSER_PATH: "Z:\\missing\\browser.exe",
      },
      log: output.log,
      error: output.error,
    },
  );

  const text = output.lines.join("\n");
  assert.equal(code, 0);
  assert.match(text, /PASS login/);
  assert.match(text, /room="ops"/);
  assert.match(text, /query="needle"/);
  assert.match(text, /DRY RUN: 3 browser steps validated; no browser launched/);
  assert.ok(!text.includes("dry-run-secret"));
  assert.ok(!text.includes("Z:\\missing"));
});

test("--dry-run rejects invalid specs and arguments before touching the app", async (t) => {
  const badSpec = writeSpec(t, [{ type: "login" }, { type: "room-settings" }]);
  const specOutput = captureOutput();
  const specCode = await main([badSpec, "--dry-run"], {
    env: {},
    log: specOutput.log,
    error: specOutput.error,
  });
  assert.equal(specCode, 1);
  assert.match(specOutput.lines.join("\n"), /FAIL spec/);
  assert.ok(!specOutput.lines.join("\n").includes("DRY RUN"));

  const invalidJson = writeSpec(t, "not json");
  const jsonOutput = captureOutput();
  const jsonCode = await main([invalidJson, "--dry-run"], {
    env: {},
    log: jsonOutput.log,
    error: jsonOutput.error,
  });
  assert.equal(jsonCode, 1);
  assert.match(jsonOutput.lines.join("\n"), /invalid JSON/);

  const unknownOutput = captureOutput();
  const unknownCode = await main(["--nope"], {
    env: {},
    log: unknownOutput.log,
    error: unknownOutput.error,
  });
  assert.equal(unknownCode, 1);
  assert.match(unknownOutput.lines.join("\n"), /unknown option/);

  const missingOutput = captureOutput();
  const missingCode = await main([], {
    env: {},
    log: missingOutput.log,
    error: missingOutput.error,
  });
  assert.equal(missingCode, 1);
  assert.match(missingOutput.lines.join("\n"), /spec file path is required/);

  const goodSpec = writeSpec(t, [{ type: "login" }]);
  const urlOutput = captureOutput();
  const urlCode = await main([goodSpec, "--dry-run", "--base-url", "ftp://example.com"], {
    env: {},
    log: urlOutput.log,
    error: urlOutput.error,
  });
  assert.equal(urlCode, 1);
  assert.match(urlOutput.lines.join("\n"), /http or https/);
});

test("--help prints usage without a spec", async () => {
  const output = captureOutput();
  const code = await main(["--help"], { env: {}, log: output.log, error: output.error });
  assert.equal(code, 0);
  assert.match(output.lines.join("\n"), /Usage: node scripts\/browser-functional\.mjs/);
});
