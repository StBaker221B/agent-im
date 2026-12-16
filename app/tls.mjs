import { readFileSync } from "node:fs";

/** Return HTTPS options when both cert/key paths are configured; null for HTTP. */
export function tlsOptions(env = process.env) {
  const cert = env.AGENT_IM_TLS_CERT;
  const key = env.AGENT_IM_TLS_KEY;
  if (!cert || !key) return null;
  return { cert: readFileSync(cert), key: readFileSync(key) };
}
