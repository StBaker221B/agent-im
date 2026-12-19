import test from "node:test";
import assert from "node:assert/strict";
import { scanFileName, scanText } from "../../scripts/check-public-redaction.mjs";

test("redaction scanner flags personal home paths and credentials", () => {
  const home = ["C:", "Users", "alice", "notes.txt"].join("\\");
  const findings = scanText(`path=${home}`);
  assert.ok(findings.some((f) => f.rule === "windows-user-home"));
  const token = ["ghp_", "a".repeat(24)].join("");
  assert.ok(scanText(`token=${token}`).some((f) => f.rule === "github-token"));
  const key = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
  assert.ok(scanText(key).some((f) => f.rule === "private-key"));
});

test("redaction scanner allows placeholders/examples and test fixtures", () => {
  assert.deepEqual(scanText("path=<P4_ROOT>/data host=example.agentim.lan"), []);
  assert.deepEqual(scanText("node-a.agentim.lan"), []);
  const host = ["internal-", "box", ".agentim.lan"].join("");
  assert.ok(scanText(`host=${host}`).some((f) => f.rule === "internal-agentim-host"));
  assert.deepEqual(scanText(`host=${host} public-redaction-allow`), []);
  assert.deepEqual(scanText(["C:", "Users", "alice"].join("\\"), { file: "app/test/x.test.mjs" }), []);
  assert.ok(scanFileName("app/data/secrets.json").some((f) => f.rule === "sensitive-file"));
});
