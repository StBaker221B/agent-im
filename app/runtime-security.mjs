// Honest per-runtime security posture. `toolGate` means a pre-tool hook can
// deny a call; `toolsOff` means the runtime has no tools at all. Everything
// else (prompt-only "reviewer is careful") is explicitly unprotected.

export const RUNTIME_SECURITY = Object.freeze({
  claude: { preToolGate: "enforced", sandbox: "process-allowlist" },
  codex: { preToolGate: "wired", sandbox: "process-allowlist" },
  hermes: { preToolGate: "unsupported", sandbox: "none" },
  openclaw: { preToolGate: "unsupported", sandbox: "none" },
  dsh: { preToolGate: "unsupported", sandbox: "none" },
  script: { preToolGate: "unsupported", sandbox: "none" },
});

export function runtimeSecurity(runtime, agent = {}) {
  const base = RUNTIME_SECURITY[runtime] ?? { preToolGate: "unknown", sandbox: "none" };
  const fullAccess = Boolean(agent?.fullAccess);
  const gate =
    !fullAccess &&
    Boolean(agent?.toolGate) &&
    (base.preToolGate === "enforced" || base.preToolGate === "wired");
  const toolsOff = agent?.toolsMode === "off";
  const protectedBy = gate ? "tool_gate" : toolsOff ? "tools_off" : null;
  return {
    runtime: runtime ?? null,
    preToolGate: base.preToolGate,
    sandbox: fullAccess ? "none" : base.sandbox,
    toolGate: gate,
    fullAccess,
    toolsOff,
    protected: Boolean(protectedBy),
    protectedBy,
    warning: fullAccess
      ? "full access: filesystem, network and shell are unrestricted; the role and workspace lease are advisory"
      : protectedBy === null
        ? "tools execute without a pre-tool gate or OS sandbox; isolation is prompt-only"
        : null,
  };
}

export function toolGateSupported(runtime) {
  const posture = RUNTIME_SECURITY[runtime];
  return posture?.preToolGate === "enforced" || posture?.preToolGate === "wired";
}
