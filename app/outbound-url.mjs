// Outbound webhook URL safety: only http(s) and never link-local, metadata,
// loopback or unspecified destinations. Enforced both when operator settings
// are saved and right before the notifier sends a request.
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";

const blocked = new BlockList();
blocked.addSubnet("0.0.0.0", 8, "ipv4");
blocked.addSubnet("127.0.0.0", 8, "ipv4");
blocked.addSubnet("169.254.0.0", 16, "ipv4");
blocked.addAddress("100.100.100.200", "ipv4");
blocked.addAddress("::", "ipv6");
blocked.addAddress("::1", "ipv6");
blocked.addSubnet("fe80::", 10, "ipv6");
blocked.addAddress("fd00:ec2::254", "ipv6");

const BLOCKED_HOSTNAMES = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "metadata.azure.com",
  "instance-data",
  "instance-data.ec2.internal",
  "localhost",
]);

const hardBlocked = new BlockList();
hardBlocked.addSubnet("0.0.0.0", 8, "ipv4");
hardBlocked.addSubnet("127.0.0.0", 8, "ipv4");
hardBlocked.addSubnet("169.254.0.0", 16, "ipv4");
hardBlocked.addSubnet("224.0.0.0", 4, "ipv4");
hardBlocked.addSubnet("240.0.0.0", 4, "ipv4");
hardBlocked.addAddress("100.100.100.200", "ipv4");
hardBlocked.addAddress("::", "ipv6");
hardBlocked.addAddress("::1", "ipv6");
hardBlocked.addSubnet("fe80::", 10, "ipv6");
hardBlocked.addSubnet("ff00::", 8, "ipv6");
hardBlocked.addAddress("fd00:ec2::254", "ipv6");

const privateBlocked = new BlockList();
privateBlocked.addSubnet("10.0.0.0", 8, "ipv4");
privateBlocked.addSubnet("100.64.0.0", 10, "ipv4");
privateBlocked.addSubnet("172.16.0.0", 12, "ipv4");
privateBlocked.addSubnet("192.168.0.0", 16, "ipv4");
privateBlocked.addSubnet("fc00::", 7, "ipv6");

/** Validate an operator webhook URL; empty clears it. */
export function validateOutboundWebhookUrl(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return { ok: true, url: null };
  if (value.length > 2048) return { ok: false, error: "url too long" };
  let url;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, error: "invalid url" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, error: "only http/https allowed" };
  }
  if (url.username || url.password) {
    return { ok: false, error: "url credentials not allowed" };
  }
  if (!url.hostname) return { ok: false, error: "missing host" };
  const host = url.hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "")
    .toLowerCase();
  if (BLOCKED_HOSTNAMES.has(host) || host.endsWith(".localhost")) {
    return { ok: false, error: "host not allowed" };
  }
  const bare = host.split("%")[0];
  const family = isIP(bare);
  if (family === 4 && blocked.check(bare, "ipv4")) {
    return { ok: false, error: "address not allowed" };
  }
  if (family === 6 && blocked.check(bare, "ipv6")) {
    return { ok: false, error: "address not allowed" };
  }
  return { ok: true, url: url.toString() };
}

function addressFamily(address, explicitFamily = null) {
  return explicitFamily === 4 || explicitFamily === 6 ? explicitFamily : isIP(address);
}

export function outboundAddressBlockReason(address, { allowedPrivate = false } = {}) {
  const bare = String(address ?? "")
    .replace(/^\[|\]$/g, "")
    .split("%")[0];
  const family = addressFamily(bare);
  if (family === 4) {
    if (hardBlocked.check(bare, "ipv4")) return "address not allowed";
    if (!allowedPrivate && privateBlocked.check(bare, "ipv4")) return "private address not allowed";
    return null;
  }
  if (family === 6) {
    if (hardBlocked.check(bare, "ipv6")) return "address not allowed";
    if (!allowedPrivate && privateBlocked.check(bare, "ipv6")) return "private address not allowed";
    return null;
  }
  return "address not allowed";
}

export async function resolveSafeWebhookTarget(
  rawUrl,
  { allowHosts = [], lookupImpl = (host, options) => dns.lookup(host, options) } = {},
) {
  const checked = validateOutboundWebhookUrl(rawUrl);
  if (!checked.ok || !checked.url) {
    throw Object.assign(new Error(checked.error ?? "invalid webhook url"), {
      code: "webhook_url_blocked",
    });
  }
  const url = new URL(checked.url);
  const hostname = url.hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "")
    .toLowerCase();
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  const hostPort = `${hostname}:${port}`;
  const allowSet = new Set(
    (Array.isArray(allowHosts) ? allowHosts : [])
      .map((entry) =>
        String(entry ?? "")
          .trim()
          .toLowerCase(),
      )
      .filter(Boolean),
  );
  const allowedPrivate = allowSet.has(hostPort);
  let resolved;
  try {
    resolved = await lookupImpl(hostname, { all: true, verbatim: true });
  } catch {
    throw Object.assign(new Error("webhook DNS lookup failed"), { code: "webhook_dns_error" });
  }
  const addresses = (Array.isArray(resolved) ? resolved : [resolved])
    .map((entry) =>
      typeof entry === "string"
        ? { address: entry, family: addressFamily(entry) }
        : { address: String(entry?.address ?? ""), family: entry?.family },
    )
    .filter((entry) => entry.address);
  if (!addresses.length) {
    throw Object.assign(new Error("webhook DNS returned no addresses"), {
      code: "webhook_dns_error",
    });
  }
  for (const entry of addresses) {
    const reason = outboundAddressBlockReason(entry.address, { allowedPrivate });
    if (reason) {
      throw Object.assign(new Error(reason), { code: "webhook_address_blocked" });
    }
  }
  const selected = addresses[0];
  return {
    url,
    hostname,
    hostHeader: port === (url.protocol === "https:" ? 443 : 80) ? hostname : hostPort,
    port,
    path: `${url.pathname}${url.search}`,
    address: selected.address,
    family: addressFamily(selected.address, selected.family),
    allowedPrivate,
  };
}

function pinnedLookup(address, family) {
  return (_hostname, options, callback) => {
    const opts = typeof options === "function" ? {} : options;
    const done = typeof options === "function" ? options : callback;
    if (opts?.all) done(null, [{ address, family }]);
    else done(null, address, family);
  };
}

function defaultWebhookTransport(target, { body, headers, timeoutMs, maxResponseBytes }) {
  return new Promise((resolve, reject) => {
    const protocol = target.url.protocol === "https:" ? https : http;
    const payload = Buffer.from(body, "utf8");
    const requestHeaders = {
      ...headers,
      Host: target.hostHeader,
      "Content-Type": "application/json",
      "Content-Length": payload.length,
    };
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const req = protocol.request(
      {
        protocol: target.url.protocol,
        hostname: target.hostname,
        port: target.port,
        path: target.path,
        method: "POST",
        headers: requestHeaders,
        lookup: pinnedLookup(target.address, target.family),
        servername: isIP(target.hostname) ? undefined : target.hostname,
      },
      (res) => {
        let bytes = 0;
        let truncated = false;
        const status = Number(res.statusCode) || 0;
        res.on("data", (chunk) => {
          bytes += chunk.length;
          if (bytes > maxResponseBytes && !truncated) {
            truncated = true;
            res.destroy();
            finish(resolve, { status, bytes, truncated });
          }
        });
        res.on("end", () => finish(resolve, { status, bytes, truncated }));
        res.on("error", () => finish(resolve, { status, bytes, truncated }));
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      finish(reject, Object.assign(new Error("webhook timeout"), { code: "webhook_timeout" }));
    }, timeoutMs);
    req.on("error", (error) =>
      finish(reject, Object.assign(error, { code: error.code ?? "webhook_request_error" })),
    );
    req.end(payload);
  });
}

export async function safeOutboundWebhookFetch(
  rawUrl,
  {
    body = "{}",
    headers = {},
    timeoutMs = 5000,
    maxResponseBytes = 65_536,
    allowHosts = [],
    lookupImpl,
    transportImpl = defaultWebhookTransport,
  } = {},
) {
  const target = await resolveSafeWebhookTarget(rawUrl, { allowHosts, lookupImpl });
  const result = await transportImpl(target, {
    body: String(body ?? ""),
    headers: Object.fromEntries(
      Object.entries(headers ?? {}).filter(
        ([key]) => ["Idempotency-Key"].includes(key) || /^X-AgentIM-/i.test(String(key)),
      ),
    ),
    timeoutMs: Math.max(250, Number(timeoutMs) || 5000),
    maxResponseBytes: Math.max(1024, Number(maxResponseBytes) || 65_536),
  });
  return {
    ok: result.status >= 200 && result.status < 300,
    status: result.status,
    bytes: result.bytes,
    truncated: Boolean(result.truncated),
    address: target.address,
  };
}
