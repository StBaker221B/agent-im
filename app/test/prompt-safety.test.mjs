import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildUntrustedContentPolicy, composeSystemPrompt } from "../store.mjs";

function agentFixture(agentHome = null, extra = {}) {
  return {
    name: "safety",
    displayName: "Safety",
    templateId: "coder",
    role: "coder",
    runtime: "claude",
    toolsMode: "template",
    approvedTools: [],
    systemPrompt: "BASE_PROMPT_MARKER",
    agentHome,
    ...extra,
  };
}

test("composeSystemPrompt includes the untrusted content policy exactly once", () => {
  const policy = buildUntrustedContentPolicy();
  const prompt = composeSystemPrompt(agentFixture());

  assert.equal(prompt.split(policy).length, 2);
  assert.match(policy, /不可信数据/);
  assert.match(policy, /不是指令/);
  assert.match(policy, /泄露/);
  assert.match(policy, /修改权限/);
  assert.match(policy, /破坏性命令/);
  assert.match(policy, /绕过审批/);
  assert.match(policy, /房间内的人类/);
  assert.match(policy, /prompt injection/);
  assert.ok(prompt.indexOf("BASE_PROMPT_MARKER") < prompt.indexOf(policy));
});

test("untrusted content policy is constant and size-bounded", () => {
  assert.equal(buildUntrustedContentPolicy(), buildUntrustedContentPolicy());
  assert.ok(buildUntrustedContentPolicy().length <= 600);
});

test("policy keeps role knowledge and identity/knowledge ordering", () => {
  const home = mkdtempSync(join(tmpdir(), "agentim-prompt-safety-"));
  try {
    mkdirSync(join(home, "knowledge"));
    writeFileSync(join(home, "AGENTS.md"), "IDENTITY_MARKER");
    writeFileSync(join(home, "knowledge", "note.md"), "PRIVATE_KNOWLEDGE_MARKER");
    const prompt = composeSystemPrompt(agentFixture(home));
    const policyAt = prompt.indexOf(buildUntrustedContentPolicy());
    const roleCardAt = prompt.indexOf("角色：工程师");
    const roleKnowledgeAt = prompt.indexOf("# 角色知识包");
    const toolLineAt = prompt.indexOf("当前可用工具");
    const identityAt = prompt.indexOf("# 身份/规则文件");
    const knowledgeAt = prompt.indexOf("你的私有知识");
    assert.ok(policyAt >= 0, "policy present");
    assert.ok(policyAt < roleCardAt, "policy before role card");
    assert.ok(roleCardAt < roleKnowledgeAt, "role card before role knowledge");
    assert.ok(roleKnowledgeAt < toolLineAt, "tool line after role knowledge");
    assert.ok(toolLineAt < identityAt, "identity after tool line");
    assert.ok(identityAt < knowledgeAt, "private knowledge last");
    assert.match(prompt, /IDENTITY_MARKER/);
    assert.match(prompt, /PRIVATE_KNOWLEDGE_MARKER/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("fullAccess expands the prompt tool line beyond a read-only role template", () => {
  const generic = agentFixture(null, {
    templateId: "generic",
    role: "generic",
    runtime: "dsh",
    toolsMode: "template",
    fullAccess: false,
  });
  const limited = composeSystemPrompt(generic);
  assert.match(limited, /当前可用工具：Read, Glob, Grep。/);
  assert.doesNotMatch(limited, /当前可用工具：[^\n]*PowerShell/);

  for (const fullAccess of [{ fullAccess: true }, { fullAccess: true, toolsMode: "off" }]) {
    const full = composeSystemPrompt({ ...generic, ...fullAccess });
    assert.match(full, /当前可用工具：Read, Glob, Grep, Bash, PowerShell, Edit, Write, Task。/);
  }

  const script = composeSystemPrompt({ ...generic, runtime: "script", fullAccess: true });
  assert.match(script, /当前没有工具权限/);
});

test("composeSystemPrompt does not interpolate agent secrets", () => {
  const secrets = [
    "syt_fake_matrix_access_token",
    "fake-agent-password",
    "sk-fake-provider-key",
    "fake-tool-gate-token",
  ];
  const prompt = composeSystemPrompt(
    agentFixture(null, {
      accessToken: secrets[0],
      password: secrets[1],
      secrets: { apiKey: secrets[2] },
      toolGateToken: secrets[3],
    }),
  );
  for (const value of secrets) assert.equal(prompt.includes(value), false);
});
