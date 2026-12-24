import test from "node:test";
import assert from "node:assert/strict";
import { mergeRolePreview } from "../../web/src/lib/role-template-preview.mjs";

test("role template preview merges primary and extra templates live", () => {
  const templates = [
    {
      id: "coder",
      name: "工程师",
      mission: "写代码",
      responsibilities: ["实现"],
      boundaries: ["不改权限"],
      knowledgePacks: ["code"],
      tools: { allow: ["Edit", "Bash"] },
    },
    {
      id: "reviewer",
      name: "评审者",
      mission: "把关质量",
      responsibilities: ["审查", "实现"],
      boundaries: ["不直接改代码"],
      knowledgePacks: ["review"],
      tools: { allow: ["Read"] },
    },
  ];
  const preview = mergeRolePreview(templates, ["coder", "reviewer"]);
  assert.equal(preview.displayName, "工程师 + 评审者");
  assert.deepEqual(preview.names, ["工程师", "评审者"]);
  assert.deepEqual(preview.responsibilities, ["实现", "审查"]);
  assert.deepEqual(preview.boundaries, ["不改权限", "不直接改代码"]);
  assert.deepEqual(preview.knowledgePacks, ["code", "review"]);
  assert.deepEqual(preview.tools, ["Edit", "Bash"]);
  // order follows selection order (promote extra to primary)
  assert.equal(mergeRolePreview(templates, ["reviewer", "coder"]).displayName, "评审者 + 工程师");
});
