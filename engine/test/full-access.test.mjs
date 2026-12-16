import test from "node:test";
import assert from "node:assert/strict";
import { CLI_RUNTIMES } from "../src/cli-runtimes.mjs";

const reviewer = { readOnly: true };

test("codex fullAccess uses danger-full-access and ignores a read-only role", () => {
  const args = CLI_RUNTIMES.codex.buildArgs({
    role: reviewer,
    execution: { readOnly: true },
    fullAccess: true,
  });
  assert.ok(args.includes("sandbox_mode=danger-full-access"));
  assert.equal(args.includes("sandbox_mode=read-only"), false);
  assert.ok(args.includes("approval_policy=never"));
});

test("dsh fullAccess uses the danger-full-access preset", () => {
  const args = CLI_RUNTIMES.dsh.buildArgs({
    role: reviewer,
    execution: { readOnly: true },
    fullAccess: true,
  });
  assert.ok(args.includes("danger-full-access"));
  assert.equal(args.includes("read-only"), false);
  assert.ok(args.includes("never"));
});

test("without fullAccess the codex reviewer stays read-only", () => {
  const args = CLI_RUNTIMES.codex.buildArgs({
    role: reviewer,
    execution: { readOnly: true },
  });
  assert.ok(args.includes("sandbox_mode=read-only"));
});
