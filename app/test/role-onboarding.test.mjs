import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CORE_KNOWLEDGE_PACKS,
  CORE_SKILLS,
  ROLE_TEMPLATE_VERSION,
  TEMPLATE_LIST,
  templateKnowledgePacks,
  templateSkills,
} from "../role-templates.mjs";
import { completeAgentOnboarding, ensureAgentOnboarding, onboardingView } from "../agent-onboarding.mjs";
import { composeSystemPrompt } from "../store.mjs";
import { syncAgentsOnboarding } from "../../scripts/sync-agent-onboarding.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");

test("role templates reference existing core/role knowledge packs and skills; no team-specific P3/P4 details", () => {
  for (const pack of CORE_KNOWLEDGE_PACKS) {
    assert.ok(existsSync(join(repoRoot, "app/role-knowledge", `${pack}.md`)), `missing core pack ${pack}`);
  }
  for (const skill of CORE_SKILLS) {
    assert.ok(existsSync(join(repoRoot, "app/role-skills", `${skill}.md`)), `missing core skill ${skill}`);
  }
  for (const template of TEMPLATE_LIST) {
    for (const pack of templateKnowledgePacks(template)) {
      assert.ok(
        existsSync(join(repoRoot, "app/role-knowledge", `${pack}.md`)),
        `${template.id} missing ${pack}`,
      );
    }
    for (const skill of templateSkills(template)) {
      assert.ok(
        existsSync(join(repoRoot, "app/role-skills", `${skill}.md`)),
        `${template.id} missing skill ${skill}`,
      );
    }
  }
  const banned = /\b(?:P3|P4)\b|18991|8790|8791|wdpc|D:\\leisure/i;
  const files = [
    join(repoRoot, "app/role-templates.mjs"),
    ...CORE_KNOWLEDGE_PACKS.map((id) => join(repoRoot, "app/role-knowledge", `${id}.md`)),
    ...CORE_SKILLS.map((id) => join(repoRoot, "app/role-skills", `${id}.md`)),
  ];
  for (const file of files) {
    assert.equal(banned.test(readFileSync(file, "utf8")), false, `team-specific marker in ${file}`);
  }
  for (const template of TEMPLATE_LIST) {
    for (const pack of templateKnowledgePacks(template)) {
      const file = join(repoRoot, "app/role-knowledge", `${pack}.md`);
      assert.equal(banned.test(readFileSync(file, "utf8")), false, `team-specific marker in ${file}`);
    }
  }
});

test("onboarding installs role skills, injects first-run prompt, completes and idempotently preserves state", () => {
  const home = mkdtempSync(join(tmpdir(), "agentim-onboarding-"));
  try {
    const agent = {
      id: "@coder:localhost",
      name: "coder",
      displayName: "Coder",
      templateId: "coder",
      role: "coder",
      runtime: "claude",
      agentHome: home,
      systemPrompt: "base",
      fullAccess: false,
    };
    const record = ensureAgentOnboarding(agent, { reason: "create" });
    assert.equal(record.status, "pending");
    assert.equal(record.templateVersion, ROLE_TEMPLATE_VERSION);
    assert.ok(record.installedSkills.some((s) => s.id === "privacy-redaction"));
    assert.ok(record.installedSkills.some((s) => s.id === "evidence-handoff"));
    assert.ok(record.installedSkills.some((s) => s.id === "code-review"));
    assert.ok(existsSync(join(home, "skills/evidence-handoff/SKILL.md")));
    assert.ok(existsSync(join(home, "AGENTS.md")));
    assert.ok(existsSync(join(home, "ONBOARDING.md")));
    agent.onboarding = record;
    const prompt = composeSystemPrompt(agent);
    assert.match(prompt, /核心隐私与安全规范|核心质量与检视规范/);
    assert.match(prompt, /初始化 \/ Onboarding（待完成）/);
    assert.match(prompt, /独立.*git worktree 与任务分支/);
    const completed = completeAgentOnboarding(agent);
    assert.equal(completed.status, "completed");
    agent.onboarding = completed;
    assert.doesNotMatch(composeSystemPrompt(agent), /初始化 \/ Onboarding（待完成）/);
    const again = ensureAgentOnboarding(agent, { reason: "sync" });
    assert.equal(again.status, "completed");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("onboardingView exposes the public onboarding fields for agent views", () => {
  assert.equal(onboardingView(null), null);
  const view = onboardingView({
    status: "pending",
    templateId: "coder",
    templateVersion: ROLE_TEMPLATE_VERSION,
    installedSkills: [{ id: "privacy-redaction", path: "skills/privacy-redaction/SKILL.md", sha256: "abc" }],
    missingSkills: [],
    knowledgePacks: ["coder"],
    skills: ["privacy-redaction"],
    reason: "create",
    updatedAt: "2026-12-19T00:00:00.000Z",
  });
  assert.deepEqual(view, {
    status: "pending",
    templateId: "coder",
    templateVersion: ROLE_TEMPLATE_VERSION,
    installedSkills: [{ id: "privacy-redaction", path: "skills/privacy-redaction/SKILL.md", sha256: "abc" }],
    missingSkills: [],
    updatedAt: "2026-12-19T00:00:00.000Z",
  });
  const failed = onboardingView({ status: "pending", error: "boom", updatedAt: "2026-12-19T00:00:00.000Z" });
  assert.deepEqual(failed, {
    status: "pending",
    templateId: null,
    templateVersion: null,
    installedSkills: [],
    missingSkills: [],
    updatedAt: "2026-12-19T00:00:00.000Z",
  });
});

test("role cards expose branch naming convention for code/review/coordination roles", () => {
  const coderPrompt = composeSystemPrompt({
    templateId: "coder",
    systemPrompt: "base",
    agentHome: null,
    runtime: "claude",
    toolsMode: "off",
    approvedTools: [],
  });
  assert.match(coderPrompt, /分支规范：<type>\/<kebab-case-scope>/);
  const genericPrompt = composeSystemPrompt({
    templateId: "generic",
    systemPrompt: "base",
    agentHome: null,
    runtime: "claude",
    toolsMode: "off",
    approvedTools: [],
  });
  assert.doesNotMatch(genericPrompt, /分支规范：<type>/);
});

test("syncAgentsOnboarding updates existing non-deleted agents and skips deleted ones", () => {
  const home = mkdtempSync(join(tmpdir(), "agentim-sync-onboarding-"));
  try {
    const state = {
      agents: [
        {
          id: "@a:localhost",
          name: "a",
          templateId: "reviewer",
          role: "reviewer",
          agentHome: home,
          status: "active",
        },
        {
          id: "@b:localhost",
          name: "b",
          templateId: "coder",
          role: "coder",
          agentHome: home + "-missing",
          status: "deleted",
        },
      ],
    };
    const { changes } = syncAgentsOnboarding(state);
    assert.equal(changes.length, 1);
    assert.equal(state.agents[0].onboarding.templateId, "reviewer");
    assert.ok(state.agents[0].onboarding.skills.includes("code-review"));
    assert.equal(state.agents[1].onboarding, undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
