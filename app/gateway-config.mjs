// AGENT_IM_GATEWAY selects where the Matrix gateway loop runs.
//
// - "inprocess" (default) keeps the existing single-process behaviour.
// - "process" runs the gateway in a child process over Node IPC.
//
// Invalid values fail fast instead of silently falling back to the default.

export const GATEWAY_MODES = Object.freeze(["inprocess", "process"]);

export function gatewayModeFromEnv(env = process.env) {
  const raw = String(env.AGENT_IM_GATEWAY ?? "")
    .trim()
    .toLowerCase();
  if (!raw) return "inprocess";
  if (raw === "inprocess") return "inprocess";
  if (raw === "process") return "process";
  throw new Error(`AGENT_IM_GATEWAY must be one of ${GATEWAY_MODES.join("|")} (got "${raw}")`);
}
