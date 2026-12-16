// Platform-side child-process environment policy. Agent IM owns this; adapters
// should only receive the resulting env, not carry per-agent cleanup logic.
//
// App and gateway processes are often launched from inside a Claude Code
// session. That session exports model aliases like `deepseek-flash[1m]`, which
// the Claude CLI rejects (`unrecognized_model`). Keep real base URL/auth
// settings, strip only the parent session's aliases and nested markers.

const SESSION_ENV_KEYS = new Set([
  "CLAUDECODE",
  "CLAUDE_PID",
  "CLAUDE_AGENT_SDK_VERSION",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_EXECPATH",
]);

export function sanitizeAgentEnv(env = {}) {
  const out = { ...env };
  for (const key of [
    "ANTHROPIC_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
  ]) {
    if (/\[[^\]]*\]/.test(String(out[key] ?? ""))) delete out[key];
  }
  for (const key of SESSION_ENV_KEYS) delete out[key];
  for (const key of Object.keys(out)) {
    if (key.startsWith("CLAUDE_CODE_")) delete out[key];
  }
  return out;
}

/** Apply the policy in-place to a process env; returns the removed keys. */
export function applyAgentEnvPolicy(target = process.env) {
  const cleaned = sanitizeAgentEnv(target);
  const removed = [];
  for (const key of Object.keys(target)) {
    if (!(key in cleaned)) {
      delete target[key];
      removed.push(key);
    }
  }
  return removed;
}
