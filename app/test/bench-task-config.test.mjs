import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTaskConfig, promptForTask } from "../../bench/task-config.mjs";

test("benchmark task config validates test file and builds an arm prompt", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-bench-config-"));
  try {
    mkdirSync(join(dir, "test"));
    writeFileSync(join(dir, "test", "x.test.mjs"), "// test");
    writeFileSync(
      join(dir, "task.json"),
      JSON.stringify({
        testFile: "test/x.test.mjs",
        goal: "修复 bug",
        constraints: "只改 src/x.mjs",
        armHints: { pair: "评审者独立复验" },
      }),
    );
    const config = loadTaskConfig(dir);
    const prompt = promptForTask(config, "/workspace", "pair");
    assert.match(prompt, /修复 bug/);
    assert.match(prompt, /只改 src\/x\.mjs/);
    assert.match(prompt, /评审者独立复验/);
    assert.match(prompt, /人类不会中途介入/);
    assert.throws(() => loadTaskConfig(join(dir, "missing")), /task.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
