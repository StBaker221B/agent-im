// Pure helpers for configuring a Tuwunel homeserver as a LAN federation node.
//
// The actual certificate generation and file writing live in
// scripts/setup-node-federation.mjs; these helpers keep the generated config
// deterministic and testable.

const DEFAULT_IP_RANGE_DENYLIST = [
  "127.0.0.0/8",
  "0.0.0.0/8",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "100.64.0.0/10",
  "192.0.0.0/24",
  "169.254.0.0/16",
  "192.88.99.0/24",
  "198.18.0.0/15",
  "192.0.2.0/24",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "::1/128",
  "::/128",
  "fe80::/10",
  "fc00::/7",
  "2001:db8::/32",
  "ff00::/8",
  "fec0::/10",
];

const PRIVATE_LAN_RANGES = new Set(["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"]);

export function federationDenylist({ allowLoopback = false, extraDeny = [] } = {}) {
  const list = DEFAULT_IP_RANGE_DENYLIST.filter((range) => {
    if (PRIVATE_LAN_RANGES.has(range)) return false;
    if (allowLoopback && range === "127.0.0.0/8") return false;
    return true;
  });
  for (const entry of Array.isArray(extraDeny) ? extraDeny : []) {
    const value = String(entry ?? "").trim();
    if (value && !list.includes(value)) list.push(value);
  }
  return list;
}

export function federationDnsRecords({ serverName, host }) {
  const name = String(serverName ?? "").trim();
  const address = String(host ?? "").trim();
  if (!name || !address) throw new Error("serverName and host are required");
  return [{ type: "A", name, value: address }];
}

function tomlString(value) {
  return String(value ?? "")
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\n", "\\n");
}

export function buildTuwunelFederationConfig({
  serverName,
  databasePath,
  host = "0.0.0.0",
  httpPort = 8008,
  federationPort = 8448,
  certPath,
  keyPath,
  registrationToken = "",
  dnsServers = [],
  allowLoopback = false,
  extraDeny = [],
  enableFederation = true,
  dualProtocol = true,
  trustedServers = [],
} = {}) {
  const name = String(serverName ?? "").trim();
  if (!/^[A-Za-z0-9.-]{1,253}$/.test(name) || name.startsWith("-") || name.endsWith("-")) {
    throw new Error("serverName must be a hostname");
  }
  const listenHost = String(host ?? "").trim() || "0.0.0.0";
  if (!/^[A-Za-z0-9.:_-]+$/.test(listenHost)) throw new Error("host must be an IP or hostname");
  if (!databasePath || !certPath || !keyPath) {
    throw new Error("databasePath, certPath and keyPath are required");
  }
  const http = Number(httpPort);
  const federation = Number(federationPort);
  if (!Number.isInteger(http) || http <= 0 || http > 65535) throw new Error("bad httpPort");
  if (!Number.isInteger(federation) || federation <= 0 || federation > 65535) {
    throw new Error("bad federationPort");
  }
  const dns = (Array.isArray(dnsServers) ? dnsServers : [])
    .map((value) => String(value ?? "").trim())
    .filter(Boolean);
  const deny = federationDenylist({ allowLoopback, extraDeny });
  const ports = [...new Set([http, federation])];
  const token = String(registrationToken ?? "").trim();
  const trusted = (Array.isArray(trustedServers) ? trustedServers : [])
    .map((value) => String(value ?? "").trim())
    .filter(Boolean);
  return [
    "[global]",
    `server_name = "${tomlString(name)}"`,
    `database_path = "${tomlString(databasePath)}"`,
    "",
    "[global.http.listen]",
    `address = ["${tomlString(listenHost)}"]`,
    `port = [${ports.join(", ")}]`,
    "",
    "[global.tls]",
    `certs = "${tomlString(certPath)}"`,
    `key = "${tomlString(keyPath)}"`,
    `dual_protocol = ${dualProtocol ? "true" : "false"}`,
    "",
    "[global.federation]",
    `enable = ${enableFederation ? "true" : "false"}`,
    "",
    "[global.federation.keys]",
    `trusted_servers = [${trusted.map((server) => `"${tomlString(server)}"`).join(", ")}]`,
    "",
    "[global.registration]",
    `enable = ${token ? "true" : "false"}`,
    ...(token ? [`token = "${tomlString(token)}"`] : []),
    "",
    "[global.network.dns]",
    `servers = [${dns.map((server) => `"${tomlString(server)}"`).join(", ")}]`,
    "",
    "[global.network.http]",
    "ip_range_denylist = [",
    ...deny.map((range) => `  "${tomlString(range)}",`),
    "]",
    "",
  ].join("\n");
}
