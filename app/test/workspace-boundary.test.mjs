import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { isInsideWorkspace, readToolPath, toolFilePath } from "../workspace-boundary.mjs";

test("workspace boundary accepts the root and children and rejects escapes", () => {
  const root = join(process.cwd(), "agent-workspace");
  assert.equal(isInsideWorkspace(root, root), true);
  assert.equal(isInsideWorkspace(root, join(root, "src", "a.js")), true);
  assert.equal(isInsideWorkspace(root, join(root, "..", "outside.txt")), false);
  assert.equal(isInsideWorkspace("", join(root, "a.js")), null);
});

test("only write-capable tools expose a checked file path", () => {
  assert.equal(toolFilePath("Write", { file_path: "a.js" }), "a.js");
  assert.equal(toolFilePath("Edit", { file_path: "a.js" }), "a.js");
  assert.equal(toolFilePath("NotebookEdit", { path: "a.ipynb" }), "a.ipynb");
  assert.equal(toolFilePath("Read", { file_path: "a.js" }), null);
  assert.equal(toolFilePath("Write", {}), null);
  assert.equal(readToolPath("Read", { file_path: "a.js" }), "a.js");
  assert.equal(readToolPath("Grep", { path: "src" }), "src");
  assert.equal(readToolPath("Write", { file_path: "a.js" }), null);
});
