import test from "node:test";
import assert from "node:assert/strict";
import {
  agentTemplateIds,
  mergeRoleTemplates,
  normalizeTemplateIds,
  renderCompositeRoleCard,
  roleKnowledgePacksForAgent,
} from "../composite-roles.mjs";
import { getTemplate, renderRoleCard } from "../role-templates.mjs";

test("normalizeTemplateIds keeps primary first, dedupes and rejects unknown ids", () => {
  assert.deepEqual(normalizeTemplateIds("coder", ["reviewer", "coder", "bogus", "verifier"]), [
    "coder",
    "reviewer",
    "verifier",
  ]);
  assert.deepEqual(normalizeTemplateIds(null, []), ["generic"]);
  assert.deepEqual(agentTemplateIds({ templateId: "generic", templateIds: ["generic", "reviewer"] }), [
    "generic",
    "reviewer",
  ]);
});

test("mergeRoleTemplates merges responsibilities/boundaries/knowledge and keeps primary tool precedence", () => {
  const merged = mergeRoleTemplates({ templateId: "coder", templateIds: ["coder", "reviewer", "verifier"] });
  assert.deepEqual(merged.templateIds, ["coder", "reviewer", "verifier"]);
  assert.equal(merged.composite, true);
  assert.equal(merged.id, "coder");
  assert.deepEqual(merged.tools, getTemplate("coder").tools);
  assert.equal(Boolean(merged.readOnly), Boolean(getTemplate("coder").readOnly));
  assert.ok(merged.responsibilities.includes(getTemplate("coder").responsibilities[0]));
  assert.ok(merged.responsibilities.includes(getTemplate("reviewer").responsibilities[0]));
  assert.ok(merged.boundaries.includes(getTemplate("reviewer").boundaries[0]));
  for (const pack of getTemplate("reviewer").knowledgePacks) assert.ok(merged.knowledgePacks.includes(pack));
  assert.ok(
    roleKnowledgePacksForAgent({ templateId: "coder", templateIds: ["coder", "reviewer"] }).includes(
      "reviewer",
    ),
  );

  const reverse = mergeRoleTemplates({ templateId: "reviewer", templateIds: ["reviewer", "coder"] });
  assert.equal(reverse.id, "reviewer");
  assert.deepEqual(reverse.tools, getTemplate("reviewer").tools);
  assert.equal(Boolean(reverse.readOnly), Boolean(getTemplate("reviewer").readOnly));
});

test("renderCompositeRoleCard matches single role card and adds precedence for composite roles", () => {
  const single = { templateId: "reviewer", templateIds: ["reviewer"] };
  assert.equal(renderCompositeRoleCard(single), renderRoleCard(getTemplate("reviewer")));
  const card = renderCompositeRoleCard({ templateId: "coder", templateIds: ["coder", "reviewer"] });
  assert.match(card, /角色组合：工程师 \+ 评审者/);
  assert.match(card, /主角色：工程师（冲突时主角色优先/);
  assert.match(card, /## 附加角色：评审者/);
});
