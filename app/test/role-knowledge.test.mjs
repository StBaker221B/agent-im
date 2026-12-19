import test from "node:test";
import assert from "node:assert/strict";
import { readRoleKnowledge } from "../role-templates.mjs";
import { composeSystemPrompt } from "../store.mjs";

test("readRoleKnowledge combines multiple packs", () => {
  const text = readRoleKnowledge(["generic", "insight-frameworks"]);
  assert.match(text, /通用助手知识包/);
  assert.match(text, /What would have to be true/);
});

test("readRoleKnowledge ignores missing packs", () => {
  assert.equal(readRoleKnowledge(["does-not-exist"]), "");
});

test("composeSystemPrompt includes shared role routing for every agent", () => {
  const prompt = composeSystemPrompt({
    templateId: "coder",
    systemPrompt: "base",
    agentHome: null,
    runtime: "claude",
    toolsMode: "off",
    approvedTools: [],
  });
  assert.match(prompt, /角色路由/);
  assert.match(prompt, /toolsmith/);
  assert.match(prompt, /project-lead/);
  assert.match(prompt, /committer/);
});

test("generic/coder/verifier templates load the ui-implementation skill", () => {
  for (const templateId of ["generic", "coder", "verifier"]) {
    const prompt = composeSystemPrompt({
      templateId,
      systemPrompt: "base",
      agentHome: null,
      runtime: "claude",
      toolsMode: "off",
      approvedTools: [],
    });
    assert.match(prompt, /界面实现与视觉规范/);
    assert.match(prompt, /界面与功能设计知识包/);
  }
});

test("committer template loads its own knowledge pack", () => {
  const prompt = composeSystemPrompt({
    templateId: "committer",
    systemPrompt: "base",
    agentHome: null,
    runtime: "claude",
    toolsMode: "off",
    approvedTools: [],
  });
  assert.match(prompt, /合入官/);
  assert.match(prompt, /CI 未通过/);
});
