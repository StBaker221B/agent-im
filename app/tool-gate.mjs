// Pure PreToolUse gate policy. The hook process asks the control plane; this
// module decides whether the call is safe, already approved, pending, or
// needs a fresh ApprovalStore entry.

import { allowedToolsFor } from "./tool-policy.mjs";
import { isInsideWorkspace, readToolPath, toolFilePath } from "./workspace-boundary.mjs";

const SAFE_TOOLS = new Set(["Read", "Glob", "Grep", "WebSearch", "WebFetch", "TodoWrite", "NotebookRead"]);
const HIGH_RISK = new Set(["Bash", "PowerShell", "Write", "Edit", "NotebookEdit", "Agent", "Task"]);

export function toolRisk(tool) {
  if (HIGH_RISK.has(tool)) return "high";
  if (SAFE_TOOLS.has(tool)) return "low";
  return "medium";
}

// Read-only templates may run one structurally simple command from this
// explicit allowlist. Arguments are limited to inert path/parameter
// characters: ( ) { } & @ $ ; | < > # newlines and backticks are all absent,
// so the command cannot start a second process or evaluate code. Quotes are
// inert because $ and backticks (interpolation/escape) are rejected too.
// Deny by default; false negatives are acceptable.
const READONLY_PS_CMDLETS = new Set([
  "get-childitem",
  "get-content",
  "get-item",
  "get-location",
  "get-process",
  "get-command",
  "get-help",
  "get-member",
  "test-path",
  "resolve-path",
  "measure-object",
  "select-string",
  "select-object",
]);
const PS_SAFE_ARG = /^[A-Za-z0-9_.\\/:*?,"'-]+$/;

const READONLY_BASH_CMDS = new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "pwd",
  "find",
  "grep",
  "rg",
  "wc",
  "stat",
  "file",
  "echo",
  "which",
  "uname",
  "date",
]);

/** Read-only templates may run simple read-only POSIX shell commands only. */
export function isReadOnlyBash(input) {
  const command = String(input?.command ?? "").trim();
  if (!command) return false;
  const [cmd, ...args] = command.split(/[ \t]+/);
  if (!READONLY_BASH_CMDS.has(cmd)) return false;
  return args.every((arg) => PS_SAFE_ARG.test(arg));
}

export function isReadOnlyShell(tool, input) {
  return tool === "PowerShell" ? isReadOnlyPowerShell(input) : isReadOnlyBash(input);
}

/** Read-only templates may use simple read-only PowerShell commands only. */
export function isReadOnlyPowerShell(input) {
  const command = String(input?.command ?? "").trim();
  if (!command) return false;
  const [cmdlet, ...args] = command.split(/[ \t]+/);
  if (!READONLY_PS_CMDLETS.has(cmdlet.toLowerCase())) return false;
  return args.every((arg) => PS_SAFE_ARG.test(arg));
}

export function decideToolGate({
  agent,
  template,
  tool,
  toolInput = null,
  roomId = null,
  turnId = null,
  laneKey = null,
  slotId = null,
  epoch = null,
  approvalId = null,
  waitForApproval = false,
  approvals,
  forceGate = false,
  mode = "high_risk",
  timeoutAction = "pause",
  timeoutMs = 10 * 60 * 1000,
  requestedBy = null,
  executionRoot = null,
  requireExecutionRoot = false,
} = {}) {
  // mode=off disables the gate entirely; high_risk only gates HIGH risk
  // tools; all gates every non-safe tool. Unknown modes fall back to the
  // conservative default.
  if (mode === "off") return { allow: true, reason: "approval_mode_off" };
  if (!agent?.toolGate && !forceGate) return { allow: true, reason: "gate_disabled" };
  if (!tool) return { allow: false, reason: "missing_tool", message: "tool name missing" };
  if (requireExecutionRoot && !executionRoot) {
    return {
      allow: false,
      reason: "workspace_unresolved",
      message: "workspace task has no resolved execution root",
    };
  }
  const workspaceRoot = executionRoot ?? agent.cwd;
  const filePath =
    toolFilePath(tool, toolInput) ?? (agent.workspaceOnly ? readToolPath(tool, toolInput) : null);
  if (filePath && workspaceRoot && isInsideWorkspace(workspaceRoot, filePath) === false) {
    return {
      allow: false,
      reason: "path_outside_workspace",
      message: `拒绝写入 workspace 之外的路径：${filePath}`,
    };
  }
  if (agent.workspaceOnly && ["Bash", "PowerShell", "Shell"].includes(tool)) {
    return {
      allow: false,
      reason: "shell_bypasses_workspace",
      message: "workspaceOnly 已开启，shell 工具无法保证只读 cwd",
    };
  }
  if (SAFE_TOOLS.has(tool)) return { allow: true, reason: "safe_tool" };
  const toolsMode = agent.toolsMode ?? (agent.toolsEnabled ? "template" : "off");
  // A read-only role is a default, not a hard cap: full mode explicitly
  // unlocks write-capable shell tools for it.
  if (template?.readOnly && ["Bash", "PowerShell", "Shell"].includes(tool) && toolsMode !== "full") {
    if (isReadOnlyShell(tool, toolInput)) return { allow: true, reason: "readonly_shell" };
    return {
      allow: false,
      reason: "readonly_shell_denied",
      message: "只读角色只允许简单只读 shell 命令",
    };
  }
  // Claude exposes PowerShell on Windows while Codex's PreToolUse hook always
  // reports "Bash" for its shell tool (and Claude/other CLIs may send "Shell").
  // Treat the shell aliases as the same capability for allowlist checks.
  const shellLike = (name) => ["Bash", "PowerShell", "Shell"].includes(String(name ?? ""));
  const approvedTools = agent.approvedTools ?? [];
  const approvedMatch =
    approvedTools.includes(tool) || (shellLike(tool) && approvedTools.some((name) => shellLike(name)));
  if (approvedMatch) return { allow: true, reason: "tool_allowlisted" };
  const allowed = allowedToolsFor(template, toolsMode, approvedTools);
  const allowedMatch = allowed.includes(tool) || (shellLike(tool) && allowed.some((name) => shellLike(name)));
  if (!allowedMatch) {
    return { allow: false, reason: "tool_not_available", message: `${tool} 不在本 agent 的工具权限内` };
  }
  const risk = toolRisk(tool);
  if (mode !== "all" && risk !== "high") {
    return { allow: true, reason: "below_mode_threshold" };
  }
  if (approvals.isAlwaysAllowed({ agentId: agent.id, roomId, tool })) {
    return { allow: true, reason: "always_allow" };
  }
  const requestedApproval = approvalId ? (approvals.get?.(String(approvalId).trim()) ?? null) : null;
  if (approvalId) {
    const sameScope =
      requestedApproval &&
      requestedApproval.agentId === agent.id &&
      (requestedApproval.roomId ?? null) === (roomId ?? null) &&
      requestedApproval.tool === tool &&
      (requestedApproval.laneKey ?? null) === (laneKey ?? null) &&
      (requestedApproval.slotId ?? null) === (slotId ?? null) &&
      (requestedApproval.turnId ?? null) === (turnId ?? null) &&
      (requestedApproval.epoch ?? null) === (epoch ?? null);
    if (!sameScope) {
      return {
        allow: false,
        reason: "approval_scope_mismatch",
        approvalId: requestedApproval?.id ?? String(approvalId),
        final: true,
        message: "审批请求已失效或与当前工具调用不匹配",
      };
    }
    const blockedByDecision =
      requestedApproval.status === "withdrawn" || approvals.isBlocked?.(requestedApproval) === true;
    if (blockedByDecision) {
      return {
        allow: false,
        reason: "withdrawn",
        approvalId: requestedApproval.id,
        expiresAt: requestedApproval.expiresAt,
        final: true,
        message: `工具 ${tool} 的审批已被撤回`,
      };
    }
    if (requestedApproval.status === "approved") {
      const approved = approvals.consumeApproved?.({
        approvalId: requestedApproval.id,
        agentId: agent.id,
        roomId,
        tool,
        laneKey,
        slotId,
        turnId,
        epoch,
      });
      if (approved) {
        return {
          allow: true,
          reason: "approved_once",
          approvalId: approved.id,
          expiresAt: approved.expiresAt,
        };
      }
      return {
        allow: false,
        reason: "approval_no_longer_valid",
        approvalId: requestedApproval.id,
        final: true,
        expiresAt: requestedApproval.expiresAt,
        message: `工具 ${tool} 的审批已过期或已使用`,
      };
    }
    if (requestedApproval.status === "pending") {
      return {
        allow: false,
        reason: "pending",
        approvalId: requestedApproval.id,
        expiresAt: requestedApproval.expiresAt,
        wait: Boolean(requestedApproval.waitForApproval),
        message: `工具 ${tool} 等待人类批准（${requestedApproval.id}）`,
      };
    }
    const labels = {
      denied: "已拒绝",
      paused: "已暂停",
      stale: "已失效",
      withdrawn: "已撤回",
    };
    return {
      allow: false,
      reason: requestedApproval.status,
      approvalId: requestedApproval.id,
      expiresAt: requestedApproval.expiresAt,
      final: true,
      message: `工具 ${tool} 的审批${labels[requestedApproval.status] ?? `状态为 ${requestedApproval.status}`}`,
    };
  }
  const approved = approvals.consumeApproved?.({
    agentId: agent.id,
    roomId,
    tool,
    laneKey,
    slotId,
    turnId,
    epoch,
  });
  if (approved) return { allow: true, reason: "approved_once", approvalId: approved.id };
  const pending = approvals
    .list({ status: "pending", agentId: agent.id, roomId, limit: 100 })
    .find(
      (approval) =>
        approval.tool === tool &&
        (approval.laneKey ?? null) === (laneKey ?? null) &&
        (laneKey == null ||
          ((approval.slotId ?? null) === (slotId ?? null) &&
            (approval.turnId ?? null) === (turnId ?? null) &&
            (approval.epoch ?? null) === (epoch ?? null))),
    );
  if (pending) {
    if (approvals.isBlocked?.(pending) === true) {
      return {
        allow: false,
        reason: "withdrawn",
        approvalId: pending.id,
        expiresAt: pending.expiresAt,
        final: true,
        message: `工具 ${tool} 的审批已被撤回`,
      };
    }
    return {
      allow: false,
      reason: "pending",
      approvalId: pending.id,
      expiresAt: pending.expiresAt,
      wait: Boolean(pending.waitForApproval),
      message: `工具 ${tool} 等待人类批准（${pending.id}）`,
    };
  }
  const approval = approvals.create({
    agentId: agent.id,
    roomId,
    turnId,
    laneKey,
    slotId,
    epoch,
    tool,
    risk,
    requestedBy,
    timeoutMs,
    timeoutAction: timeoutAction === "deny" ? "deny" : "pause",
    waitForApproval,
  });
  return {
    allow: false,
    reason: "created",
    approvalId: approval.id,
    expiresAt: approval.expiresAt,
    wait: Boolean(approval.waitForApproval),
    message: `工具 ${tool} 需要人类批准（${approval.id}），已加入待办`,
  };
}
