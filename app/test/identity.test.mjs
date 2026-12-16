import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeSystemPrompt, readIdentityFiles } from "../store.mjs";

test("identity files are injected in AGENTS/SOUL/IDENTITY/USER/MEMORY order", () => {
  const home = mkdtempSync(join(tmpdir(), "agentim-identity-"));
  try {
    mkdirSync(join(home, "knowledge"));
    writeFileSync(join(home, "MEMORY.md"), "memory");
    writeFileSync(join(home, "AGENTS.md"), "agents");
    writeFileSync(join(home, "SOUL.md"), "soul");
    writeFileSync(join(home, "IDENTITY.md"), "identity");
    writeFileSync(join(home, "USER.md"), "user");
    const text = readIdentityFiles(home);
    const order = ["AGENTS.md", "SOUL.md", "IDENTITY.md", "USER.md", "MEMORY.md"].map((name) =>
      text.indexOf(name),
    );
    assert.deepEqual(
      [...order].sort((a, b) => a - b),
      order,
    );
    const prompt = composeSystemPrompt({
      name: "a",
      displayName: "A",
      templateId: "generic",
      role: "generic",
      agentHome: home,
      systemPrompt: "base",
    });
    assert.match(prompt, /# 身份\/规则文件/);
    assert.match(prompt, /agents/);
    assert.match(prompt, /memory/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
