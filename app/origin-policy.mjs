// Host/Origin allowlist construction for the HTTP control plane.
//
// Loopback is always accepted for local development. Extra origins configured
// through AGENT_IM_ALLOWED_ORIGINS are accepted for both the Origin header and
// the matching Host header, so binding to 0.0.0.0 or a LAN interface works for
// browsers on other hosts without opening the API to arbitrary Host headers.

export function extraAllowedOrigins(raw = "") {
  return String(raw ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

function parseOrigin(value) {
  try {
    const url = new URL(String(value));
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return { origin: url.origin, host: url.host };
  } catch {
    return null;
  }
}

export function buildOriginPolicy({ hostName, port, extraOrigins = [] }) {
  const parsedExtra = extraOrigins.map(parseOrigin).filter(Boolean);
  const allowedOrigins = new Set([
    `http://${hostName}:${port}`,
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    "http://127.0.0.1:5173",
    "http://localhost:5173",
    ...parsedExtra.map((entry) => entry.origin),
  ]);
  const allowedHosts = new Set([
    `${hostName}:${port}`,
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `[::1]:${port}`,
    ...parsedExtra.map((entry) => entry.host),
  ]);
  return { allowedHosts, allowedOrigins };
}
