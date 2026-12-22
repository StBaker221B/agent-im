import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApprovalStore } from "../approvals.mjs";
import { decideToolGate, isReadOnlyPowerShell } from "../tool-gate.mjs";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "agentim-gate-"));
  const approvals = new ApprovalStore({ path: join(dir, "approvals.json") });
  return { dir, approvals };
}

const template = { tools: { allow: ["Read", "Write", "Edit"] }, readOnly: false };
const mediumTemplate = { tools: { allow: ["Read", "Write", "Edit", "Skill"] }, readOnly: false };
const agent = { id: "@a:localhost", toolGate: true, toolsMode: "template", approvedTools: [] };

test("safe tools and tool-allowlisted calls run without approval", () => {
  const { dir, approvals } = setup();
  try {
    assert.equal(decideToolGate({ agent, template, tool: "Read", approvals }).allow, true);
    assert.equal(
      decideToolGate({ agent: { ...agent, approvedTools: ["Write"] }, template, tool: "Write", approvals })
        .reason,
      "tool_allowlisted",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("withdrawn or blocked approvals are final denials and never consumed", () => {
  const { dir, approvals } = setup();
  try {
    const created = decideToolGate({
      agent,
      template,
      tool: "Write",
      roomId: "!r:localhost",
      approvals,
    });
    assert.equal(created.reason, "created");
    approvals.withdraw({ ids: [created.approvalId], by: "@a:localhost", reason: "问题已解决" });
    assert.equal(
      approvals.consumeApproved({ agentId: agent.id, roomId: "!r:localhost", tool: "Write" }),
      null,
    );
    const denied = decideToolGate({
      agent,
      template,
      tool: "Write",
      roomId: "!r:localhost",
      approvalId: created.approvalId,
      approvals,
    });
    assert.equal(denied.allow, false);
    assert.equal(denied.reason, "withdrawn");
    assert.equal(denied.final, true);
    assert.equal(denied.approvalId, created.approvalId);
    assert.match(denied.message, /已被撤回/);

    // isBlocked guard on a still-pending approval also returns withdrawn/final.
    const pending = decideToolGate({
      agent,
      template,
      tool: "Edit",
      roomId: "!r:localhost",
      approvals,
    });
    assert.equal(pending.reason, "created");
    approvals.isBlocked = () => true;
    const blocked = decideToolGate({
      agent,
      template,
      tool: "Edit",
      roomId: "!r:localhost",
      approvalId: pending.approvalId,
      approvals,
    });
    assert.equal(blocked.allow, false);
    assert.equal(blocked.reason, "withdrawn");
    assert.equal(blocked.final, true);
    assert.match(blocked.message, /已被撤回/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gated writes outside the workspace are denied", () => {
  const { dir, approvals } = setup();
  try {
    const cwd = join(dir, "workspace");
    const denied = decideToolGate({
      agent: { ...agent, cwd },
      template,
      tool: "Write",
      toolInput: { file_path: join(dir, "outside.txt") },
      approvals,
    });
    assert.equal(denied.allow, false);
    assert.equal(denied.reason, "path_outside_workspace");

    const inside = decideToolGate({
      agent: { ...agent, cwd },
      template,
      tool: "Write",
      toolInput: { file_path: join(cwd, "inside.txt") },
      approvals,
    });
    assert.notEqual(inside.reason, "path_outside_workspace");

    const readOutside = decideToolGate({
      agent: { ...agent, cwd, workspaceOnly: true },
      template,
      tool: "Read",
      toolInput: { file_path: join(dir, "outside.txt") },
      approvals,
    });
    assert.equal(readOutside.allow, false);
    assert.equal(readOutside.reason, "path_outside_workspace");
    assert.equal(
      decideToolGate({
        agent: { ...agent, cwd },
        template,
        tool: "Read",
        toolInput: { file_path: join(dir, "outside.txt") },
        approvals,
      }).allow,
      true,
    );
    const shell = decideToolGate({
      agent: { ...agent, cwd, workspaceOnly: true },
      template,
      tool: "PowerShell",
      toolInput: { command: "Get-Content ..\\outside.txt" },
      approvals,
    });
    assert.equal(shell.allow, false);
    assert.equal(shell.reason, "shell_bypasses_workspace");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("high-risk tools create one pending approval and deny the call", () => {
  const { dir, approvals } = setup();
  try {
    const first = decideToolGate({
      agent,
      template,
      tool: "Write",
      roomId: "!r:localhost",
      approvals,
    });
    assert.equal(first.allow, false);
    assert.equal(first.reason, "created");
    assert.ok(first.approvalId);
    const second = decideToolGate({ agent, template, tool: "Write", roomId: "!r:localhost", approvals });
    assert.equal(second.reason, "pending");
    assert.equal(second.approvalId, first.approvalId);

    approvals.decide(first.approvalId, { action: "allow", by: "usr_a" });
    const third = decideToolGate({ agent, template, tool: "Write", roomId: "!r:localhost", approvals });
    assert.equal(third.allow, true);
    assert.equal(third.reason, "approved_once");
    const fourth = decideToolGate({ agent, template, tool: "Write", roomId: "!r:localhost", approvals });
    assert.equal(fourth.allow, false);
    assert.equal(fourth.reason, "created");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mode=off disables the gate for high-risk and read-only calls", () => {
  const { dir, approvals } = setup();
  try {
    const high = decideToolGate({ agent, template, tool: "Write", approvals, mode: "off" });
    assert.equal(high.allow, true);
    assert.equal(high.reason, "approval_mode_off");
    const readonly = decideToolGate({
      agent: { ...agent, toolGate: false },
      template: { ...template, readOnly: true },
      tool: "PowerShell",
      toolInput: { command: "Remove-Item -Recurse -Force x" },
      approvals,
      forceGate: true,
      mode: "off",
    });
    assert.equal(readonly.allow, true);
    assert.equal(readonly.reason, "approval_mode_off");
    assert.equal(approvals.list({ status: "pending" }).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mode=high_risk lets medium-risk tools through and gates high-risk tools", () => {
  const { dir, approvals } = setup();
  try {
    const medium = decideToolGate({
      agent,
      template: mediumTemplate,
      tool: "Skill",
      approvals,
      mode: "high_risk",
    });
    assert.equal(medium.allow, true);
    assert.equal(medium.reason, "below_mode_threshold");
    assert.equal(approvals.list({ status: "pending" }).length, 0);

    const high = decideToolGate({
      agent,
      template: mediumTemplate,
      tool: "Write",
      approvals,
      mode: "high_risk",
    });
    assert.equal(high.allow, false);
    assert.equal(high.reason, "created");
    assert.equal(approvals.get(high.approvalId).risk, "high");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mode=all gates medium-risk tools; safe tools still pass", () => {
  const { dir, approvals } = setup();
  try {
    const medium = decideToolGate({
      agent,
      template: mediumTemplate,
      tool: "Skill",
      approvals,
      mode: "all",
    });
    assert.equal(medium.allow, false);
    assert.equal(medium.reason, "created");
    assert.equal(approvals.get(medium.approvalId).risk, "medium");

    const safe = decideToolGate({
      agent,
      template: mediumTemplate,
      tool: "Read",
      approvals,
      mode: "all",
    });
    assert.equal(safe.allow, true);
    assert.equal(safe.reason, "safe_tool");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gate approval carries timeoutAction and requestedBy", () => {
  const { dir, approvals } = setup();
  try {
    const result = decideToolGate({
      agent,
      template,
      tool: "Write",
      approvals,
      mode: "high_risk",
      timeoutAction: "deny",
      requestedBy: "usr_requester",
    });
    const stored = approvals.get(result.approvalId);
    assert.equal(stored.timeoutAction, "deny");
    assert.equal(stored.requestedBy, "usr_requester");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unavailable tools are denied without creating an approval", () => {
  const { dir, approvals } = setup();
  try {
    const result = decideToolGate({ agent, template, tool: "Bash", approvals });
    assert.equal(result.allow, false);
    assert.equal(result.reason, "tool_not_available");
    assert.equal(approvals.list({ status: "pending" }).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("read-only templates only allow simple read-only PowerShell", () => {
  const { dir, approvals } = setup();
  try {
    const readonly = { ...agent, toolGate: false };
    const readonlyTemplate = { ...template, readOnly: true };
    assert.equal(
      decideToolGate({
        agent: readonly,
        template: readonlyTemplate,
        tool: "PowerShell",
        toolInput: { command: "Get-ChildItem -Force" },
        approvals,
        forceGate: true,
      }).reason,
      "readonly_shell",
    );
    assert.equal(
      decideToolGate({
        agent: readonly,
        template: readonlyTemplate,
        tool: "PowerShell",
        toolInput: { command: "Get-ChildItem | Remove-Item" },
        approvals,
        forceGate: true,
      }).allow,
      false,
    );
    assert.equal(
      decideToolGate({
        agent: readonly,
        template: readonlyTemplate,
        tool: "PowerShell",
        toolInput: { command: "Get-Content x; Remove-Item y" },
        approvals,
        forceGate: true,
      }).allow,
      false,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("read-only PowerShell allows only listed cmdlets with simple arguments", () => {
  const allowed = [
    "Get-ChildItem",
    "Get-ChildItem -Force",
    "get-childitem -Path . -Recurse -ErrorAction SilentlyContinue",
    "Get-Content -Path ./README.md -TotalCount 20",
    "Get-Item C:\\tmp\\a.txt",
    "Get-Location",
    "Get-Process -Name node",
    "Get-Command Get-ChildItem",
    "Get-Help Get-ChildItem",
    "Get-Member -Name Length",
    "Test-Path C:\\tmp",
    "Resolve-Path ../app",
    'Select-String -Pattern "foo bar" -Path ./a.txt',
    "Select-Object -Property Name, Id",
    "Measure-Object -InputObject 42",
    "Get-ChildItem *.mjs",
  ];
  for (const command of allowed) {
    assert.equal(isReadOnlyPowerShell({ command }), true, command);
  }
});

test("read-only PowerShell rejects subexpressions, call operators, braces and splatting", () => {
  const denied = [
    "Test-Path (Remove-Item -Recurse -Force x)",
    "Get-Item (& 'evil.exe')",
    "Get-ChildItem { Remove-Item -Recurse -Force x }",
    "Get-Content {Get-Process}",
    "Get-Command & evil.exe",
    "Get-ChildItem @args",
    "Get-ChildItem @(Get-Process)",
    "Get-Content $(Get-Process)",
    "Get-Content `$(Get-Process)",
    'Get-Content "$(Get-Process)"',
    "Get-ChildItem -Path x; Remove-Item y",
    "Get-ChildItem | Remove-Item",
    "Get-ChildItem > out.txt",
    "Get-ChildItem < in.txt",
    "Get-ChildItem\nRemove-Item x",
    "Get-Content $env:TEMP",
    "Get-ChildItem -Path x # comment",
    "Remove-Item x",
    "Get-ChildItemx",
    "Invoke-Expression Get-Process",
  ];
  for (const command of denied) {
    assert.equal(isReadOnlyPowerShell({ command }), false, command);
  }
  assert.equal(isReadOnlyPowerShell({ command: "" }), false);
  assert.equal(isReadOnlyPowerShell({}), false);
  assert.equal(isReadOnlyPowerShell(null), false);
});

test("read-only gate denies command-substitution vectors in tool input", () => {
  const { dir, approvals } = setup();
  try {
    const readonly = { ...agent, toolGate: false };
    const readonlyTemplate = { ...template, readOnly: true };
    for (const command of [
      "Test-Path (Remove-Item -Recurse -Force x)",
      "Get-Item (& 'evil.exe')",
      "Get-ChildItem { Remove-Item -Recurse -Force x }",
      "Get-Command & evil.exe",
    ]) {
      const result = decideToolGate({
        agent: readonly,
        template: readonlyTemplate,
        tool: "PowerShell",
        toolInput: { command },
        approvals,
        forceGate: true,
      });
      assert.equal(result.allow, false, command);
      assert.equal(result.reason, "readonly_shell_denied", command);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tool gate uses the execution root for file writes", () => {
  const { dir, approvals } = setup();
  try {
    const executionRoot = join(dir, "workspace");
    const gated = { ...agent, cwd: join(dir, "agent-home"), approvedTools: ["Write"] };
    const inside = decideToolGate({
      agent: gated,
      template,
      tool: "Write",
      toolInput: { file_path: join(executionRoot, "src", "a.js") },
      executionRoot,
      approvals,
    });
    assert.equal(inside.allow, true);
    assert.equal(inside.reason, "tool_allowlisted");

    const unresolved = decideToolGate({
      agent: gated,
      template,
      tool: "Write",
      toolInput: { file_path: join(executionRoot, "src", "a.js") },
      executionRoot: null,
      requireExecutionRoot: true,
      approvals,
    });
    assert.equal(unresolved.allow, false);
    assert.equal(unresolved.reason, "workspace_unresolved");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Codex Bash hook tool matches platform shell allowlists and approvals", () => {
  const { dir, approvals } = setup();
  try {
    const shellTemplate = { tools: { allow: ["Bash", "PowerShell"] }, readOnly: false };
    const first = decideToolGate({
      agent: { ...agent, id: "@b:localhost" },
      template: shellTemplate,
      tool: "Bash",
      approvals,
    });
    assert.notEqual(first.reason, "tool_not_available");
    assert.equal(first.allow, false);
    assert.ok(first.approvalId, "high-risk shell asks for approval");
    const approved = decideToolGate({
      agent: { ...agent, id: "@c:localhost", approvedTools: ["PowerShell"] },
      template: shellTemplate,
      tool: "Bash",
      approvals,
    });
    assert.equal(approved.allow, true);
    assert.equal(approved.reason, "tool_allowlisted");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("toolgate-two-lanes-same-tool keeps approval records lane-scoped", () => {
  const { dir, approvals } = setup();
  try {
    const laneA = {
      laneKey: "@a:localhost|!room:localhost|main",
      slotId: "lane-session-1",
      turnId: "turn-a",
      epoch: "1:1",
    };
    const laneB = {
      laneKey: "@a:localhost|!room:localhost|thread-2",
      slotId: "lane-session-2",
      turnId: "turn-b",
      epoch: "1:2",
    };
    const request = (scope) =>
      decideToolGate({
        agent: { ...agent, cwd: dir },
        template,
        tool: "Write",
        toolInput: { file_path: join(dir, "a.txt") },
        roomId: "!room:localhost",
        approvals,
        ...scope,
      });

    const firstA = request(laneA);
    const firstB = request(laneB);
    assert.equal(firstA.reason, "created");
    assert.equal(firstB.reason, "created");
    assert.notEqual(firstA.approvalId, firstB.approvalId);
    const savedA = approvals.get(firstA.approvalId);
    assert.equal(savedA.laneKey, laneA.laneKey);
    assert.equal(savedA.slotId, laneA.slotId);
    assert.equal(savedA.turnId, laneA.turnId);
    assert.equal(savedA.epoch, laneA.epoch);

    approvals.decide(firstA.approvalId, { action: "allow" });
    assert.equal(
      approvals.consumeApproved({
        agentId: agent.id,
        roomId: "!room:localhost",
        tool: "Write",
        ...laneB,
      }),
      null,
    );
    assert.equal(request(laneB).approvalId, firstB.approvalId);
    const consumedA = approvals.consumeApproved({
      agentId: agent.id,
      roomId: "!room:localhost",
      tool: "Write",
      ...laneA,
    });
    assert.equal(consumedA.id, firstA.approvalId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("toolgate-stale-after-cancel blocks old approvals from another turn", () => {
  const { dir, approvals } = setup();
  try {
    const scope = {
      laneKey: "@a:localhost|!room:localhost|main",
      slotId: "lane-session-1",
      turnId: "turn-a",
      epoch: "1:1",
    };
    const created = decideToolGate({
      agent: { ...agent, cwd: dir },
      template,
      tool: "Write",
      toolInput: { file_path: join(dir, "a.txt") },
      roomId: "!room:localhost",
      approvals,
      ...scope,
    });
    const nextAttempt = approvals.create({
      agentId: agent.id,
      roomId: "!room:localhost",
      tool: "Write",
      risk: "high",
      ...scope,
      epoch: "1:2",
    });
    const stale = approvals.markStale({
      agentId: agent.id,
      laneKey: scope.laneKey,
      slotId: scope.slotId,
      turnId: scope.turnId,
      epoch: scope.epoch,
      reason: "turn_cancelled",
    });
    assert.deepEqual(
      stale.map((approval) => approval.id),
      [created.approvalId],
    );
    assert.equal(approvals.get(created.approvalId).status, "stale");
    assert.equal(approvals.get(nextAttempt.id).status, "pending");
    assert.equal(approvals.decide(created.approvalId, { action: "allow" }).status, "stale");
    assert.equal(
      approvals.consumeApproved({
        agentId: agent.id,
        roomId: "!room:localhost",
        tool: "Write",
        ...scope,
      }),
      null,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("waiting tool gate polls the same approval and consumes it once after approval", () => {
  const { dir, approvals } = setup();
  try {
    const scope = {
      roomId: "!room:localhost",
      laneKey: "@a:localhost|!room:localhost|main",
      slotId: "lane-session-1",
      turnId: "turn-wait",
      epoch: "1:1",
    };
    const request = (approvalId = null) =>
      decideToolGate({
        agent: { ...agent, cwd: dir },
        template,
        tool: "Write",
        toolInput: { file_path: join(dir, "a.txt") },
        approvals,
        waitForApproval: true,
        approvalId,
        ...scope,
      });

    const created = request();
    assert.equal(created.reason, "created");
    assert.equal(created.wait, true);
    assert.equal(approvals.get(created.approvalId).waitForApproval, true);

    const waiting = request(created.approvalId);
    assert.equal(waiting.reason, "pending");
    assert.equal(waiting.wait, true);
    assert.equal(waiting.approvalId, created.approvalId);
    assert.equal(approvals.list({ limit: 100 }).length, 1, "polling must not create another approval");

    approvals.decide(created.approvalId, { action: "allow" });
    const approved = request(created.approvalId);
    assert.equal(approved.allow, true);
    assert.equal(approved.reason, "approved_once");

    const spent = request(created.approvalId);
    assert.equal(spent.allow, false);
    assert.equal(spent.final, true);
    assert.equal(spent.reason, "approval_no_longer_valid");
    assert.equal(approvals.list({ limit: 100 }).length, 1, "consumed approval is not recreated");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a denied pending approval stays final instead of creating a new approval", () => {
  const { dir, approvals } = setup();
  try {
    const scope = {
      roomId: "!room:localhost",
      laneKey: "@a:localhost|!room:localhost|main",
      slotId: "lane-session-2",
      turnId: "turn-deny",
      epoch: "1:2",
    };
    const request = (approvalId = null) =>
      decideToolGate({
        agent: { ...agent, cwd: dir },
        template,
        tool: "Write",
        toolInput: { file_path: join(dir, "b.txt") },
        approvals,
        waitForApproval: true,
        approvalId,
        ...scope,
      });

    const created = request();
    approvals.decide(created.approvalId, { action: "deny", reason: "no" });
    const denied = request(created.approvalId);
    assert.equal(denied.allow, false);
    assert.equal(denied.final, true);
    assert.equal(denied.reason, "denied");
    assert.equal(approvals.list({ limit: 100 }).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
