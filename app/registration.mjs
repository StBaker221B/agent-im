// Self-registration policy. "open" keeps the intranet convenience default;
// "invite" requires a deployment-supplied code; "closed" disables the endpoint.

import { timingSafeEqual } from "node:crypto";

const CLOSED = new Set(["0", "false", "off", "closed", "disabled"]);

export function registrationConfig(env = process.env) {
  const raw = String(env.AGENT_IM_REGISTRATION ?? "open")
    .trim()
    .toLowerCase();
  const mode = CLOSED.has(raw) ? "closed" : raw === "invite" ? "invite" : "open";
  const code = String(env.AGENT_IM_REGISTRATION_CODE ?? "");
  return { mode, requiresInvite: mode === "invite", codeConfigured: Boolean(code) };
}

export function inviteCodeMatches(input, expected) {
  const a = Buffer.from(String(input ?? ""));
  const b = Buffer.from(String(expected ?? ""));
  if (!a.length || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
