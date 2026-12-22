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

test("all templates load core packs; only relevant roles load ui implementation", () => {
  for (const templateId of ["generic", "coder", "verifier", "reviewer"]) {
    const prompt = composeSystemPrompt({
      templateId,
      systemPrompt: "base",
      agentHome: null,
      runtime: "claude",
      toolsMode: "off",
      approvedTools: [],
    });
    assert.match(prompt, /核心协作规范/);
    assert.match(prompt, /核心隐私与安全规范/);
    assert.match(prompt, /核心质量与检视规范/);
    if (templateId === "coder") assert.match(prompt, /界面实现与视觉规范/);
    else assert.doesNotMatch(prompt, /界面实现与视觉规范/);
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

test("workspace/worktree rule is injected for every role", () => {
  for (const templateId of [
    "generic",
    "coder",
    "verifier",
    "reviewer",
    "architect",
    "product-manager",
    "doc-keeper",
  ]) {
    const prompt = composeSystemPrompt({
      templateId,
      systemPrompt: "base",
      agentHome: null,
      runtime: "claude",
      toolsMode: "off",
      approvedTools: [],
    });
    assert.match(prompt, /工作区与 worktree（所有角色）/);
    assert.match(prompt, /及时清理自己的 worktree/);
    assert.match(prompt, /独立.*git worktree 与任务分支/);
    if (templateId !== "generic") assert.match(prompt, /工作区规范：.*独立 git worktree/);
  }
});
