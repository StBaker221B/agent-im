// Mode F shared L4 TCP relay with strict SNI routing. It never terminates TLS
// and never inspects or logs application payload bytes; it only parses the
// TLS ClientHello extension needed to route the connection by server_name.

import net from "node:net";

export function normalizeSniName(value) {
  let name = String(value ?? "")
    .trim()
    .toLowerCase();
  if (name.endsWith(".")) name = name.slice(0, -1);
  if (!/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(name)) return null;
  if (name.includes("..")) return null;
  return name;
}

/**
 * Extract the SNI host_name from a TLS ClientHello record buffer.
 * Returns {status:"ok", sni, consumed} | {status:"need_more"} | {status:"invalid"}.
 */
export function parseClientHelloSni(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 5) return { status: "need_more" };
  if (buffer[0] !== 0x16) return { status: "invalid" }; // handshake content type
  const recordVersion = buffer.readUInt16BE(1);
  if (recordVersion !== 0x0301 && recordVersion !== 0x0303 && recordVersion !== 0x0302) {
    return { status: "invalid" };
  }
  const recordLen = buffer.readUInt16BE(3);
  if (recordLen < 4 || recordLen > 16384 + 2048) return { status: "invalid" };
  if (buffer.length < 5 + recordLen) return { status: "need_more" };
  const record = buffer.subarray(5, 5 + recordLen);
  if (record[0] !== 0x01) return { status: "invalid" }; // ClientHello handshake type
  const handshakeLen = record.readUIntBE(1, 3);
  if (handshakeLen < 38 || record.length < 4 + handshakeLen) {
    if (record.length < 4 + handshakeLen) return { status: "need_more" };
    return { status: "invalid" };
  }
  let offset = 4;
  offset += 2; // legacy version
  offset += 32; // random
  if (offset >= record.length) return { status: "invalid" };
  const sessionIdLen = record[offset];
  offset += 1 + sessionIdLen;
  if (offset + 2 > record.length) return { status: "invalid" };
  const cipherLen = record.readUInt16BE(offset);
  offset += 2 + cipherLen;
  if (offset + 1 > record.length) return { status: "invalid" };
  const compressionLen = record[offset];
  offset += 1 + compressionLen;
  if (offset === record.length) return { status: "ok", sni: null, consumed: 5 + recordLen };
  if (offset + 2 > record.length) return { status: "invalid" };
  const extensionsLen = record.readUInt16BE(offset);
  offset += 2;
  const extEnd = Math.min(record.length, offset + extensionsLen);
  let sni = null;
  while (offset + 4 <= extEnd) {
    const type = record.readUInt16BE(offset);
    const len = record.readUInt16BE(offset + 2);
    offset += 4;
    if (offset + len > extEnd) return { status: "invalid" };
    if (type === 0x0000) {
      if (len < 5) return { status: "invalid" };
      const listLen = record.readUInt16BE(offset);
      if (listLen + 2 > len) return { status: "invalid" };
      let p = offset + 2;
      const listEnd = offset + 2 + listLen;
      while (p + 3 <= listEnd) {
        const nameType = record[p];
        const nameLen = record.readUInt16BE(p + 1);
        p += 3;
        if (p + nameLen > listEnd) return { status: "invalid" };
        if (nameType === 0x00) {
          sni = record.subarray(p, p + nameLen).toString("ascii");
          break;
        }
        p += nameLen;
      }
      if (sni !== null) break;
    }
    offset += len;
  }
  if (sni === null) return { status: "ok", sni: null, consumed: 5 + recordLen };
  const normalized = normalizeSniName(sni);
  if (!normalized) return { status: "invalid" };
  return { status: "ok", sni: normalized, consumed: 5 + recordLen };
}

/**
 * Validate relay route map. Routes are keyed by SNI and point to upstream
 * host/port. No default backend; targets must not point at the relay itself or
 * another relay endpoint; scopes are optional suffix allowlists.
 */
export function validateRelayRoutes(routes = {}, { relayEndpoints = [], relayListen = null } = {}) {
  const safe = new Map();
  const relaySet = new Set(
    [...(Array.isArray(relayEndpoints) ? relayEndpoints : []), ...(relayListen ? [relayListen] : [])]
      .map((item) =>
        String(item ?? "")
          .trim()
          .toLowerCase(),
      )
      .filter(Boolean),
  );
  for (const [rawSni, route] of Object.entries(routes ?? {})) {
    const sni = normalizeSniName(rawSni);
    if (!sni) throw new Error(`invalid relay SNI: ${rawSni}`);
    if (!route || typeof route !== "object") throw new Error(`invalid relay route: ${sni}`);
    const host = String(route.host ?? "").trim();
    const port = Number(route.port);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`invalid relay target for ${sni}`);
    }
    const endpoint = `${host.toLowerCase()}:${port}`;
    if (relaySet.has(endpoint) || relaySet.has(host.toLowerCase())) {
      throw new Error(`relay target loop rejected for ${sni}`);
    }
    const scope = route.scope ? String(route.scope).toLowerCase() : null;
    if (scope && !(sni === scope || sni.endsWith(`.${scope}`))) {
      throw new Error(`relay SNI outside scope for ${sni}`);
    }
    safe.set(sni, {
      sni,
      host,
      port,
      scope,
      relayTarget: Boolean(route.relayTarget),
    });
  }
  return safe;
}

export function resolveRelayRoute(sni, routes = {}) {
  const normalized = normalizeSniName(sni);
  if (!normalized) return { ok: false, code: "sni_missing" };
  const map = routes instanceof Map ? routes : new Map(Object.entries(routes));
  const route = map.get(normalized);
  if (!route) return { ok: false, code: "sni_unknown" };
  if (route.relayTarget) return { ok: false, code: "relay_loop_rejected" };
  const scope = route.scope ? String(route.scope).toLowerCase() : null;
  if (scope && !(normalized === scope || normalized.endsWith(`.${scope}`))) {
    return { ok: false, code: "sni_scope_rejected" };
  }
  return { ok: true, route };
}

/**
 * Start a strict SNI L4 TCP relay. It peeks only the first TLS ClientHello to
 * learn SNI, then pipes bytes both ways without terminating TLS.
 */
export async function startSniRelay({
  listenHost = "127.0.0.1",
  listenPort = 0,
  routes = {},
  relayEndpoints = [],
  maxConnections = 256,
  connectTimeoutMs = 5000,
  handshakeTimeoutMs = 5000,
  maxClientHelloBytes = 16384,
  audit = () => {},
} = {}) {
  const routeMap = validateRelayRoutes(routes, {
    relayEndpoints,
    relayListen: `${listenHost}:${listenPort}`,
  });
  let active = 0;
  const server = net.createServer((client) => {
    if (active >= maxConnections) {
      audit({ kind: "hub_relay_sni_reject", code: "relay_overloaded", result: "denied" });
      client.destroy();
      return;
    }
    active += 1;
    let closed = false;
    let upstream = null;
    let buffer = Buffer.alloc(0);
    const cleanup = () => {
      if (closed) return;
      closed = true;
      active -= 1;
      client.destroy();
      upstream?.destroy();
    };
    const timer = setTimeout(() => {
      audit({ kind: "hub_relay_sni_reject", code: "sni_timeout", result: "denied" });
      cleanup();
    }, handshakeTimeoutMs);
    timer.unref?.();
    const onData = (chunk) => {
      if (closed) return;
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > maxClientHelloBytes) {
        clearTimeout(timer);
        audit({ kind: "hub_relay_sni_reject", code: "client_hello_too_large", result: "denied" });
        cleanup();
        return;
      }
      const parsed = parseClientHelloSni(buffer);
      if (parsed.status === "need_more") return;
      clearTimeout(timer);
      client.off("data", onData);
      if (parsed.status !== "ok" || !parsed.sni) {
        audit({
          kind: "hub_relay_sni_reject",
          code: parsed.status === "ok" && !parsed.sni ? "sni_missing" : "sni_invalid",
          result: "denied",
        });
        cleanup();
        return;
      }
      const resolved = resolveRelayRoute(parsed.sni, routeMap);
      if (!resolved.ok) {
        audit({ kind: "hub_relay_sni_reject", code: resolved.code, sni: parsed.sni, result: "denied" });
        cleanup();
        return;
      }
      const target = resolved.route;
      const start = () => {
        upstream = net.connect({ host: target.host, port: target.port });
        let upBytes = 0;
        let downBytes = 0;
        const connectTimer = setTimeout(() => {
          audit({ kind: "hub_relay_sni_reject", code: "connect_timeout", sni: parsed.sni, result: "denied" });
          cleanup();
        }, connectTimeoutMs);
        connectTimer.unref?.();
        upstream.once("connect", () => {
          clearTimeout(connectTimer);
          audit({ kind: "hub_relay_connect", sni: parsed.sni, result: "ok" });
          // Replay parsed ClientHello and then pipe raw encrypted bytes.
          upstream.write(buffer);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.on("data", (d) => {
          upBytes += d.length;
        });
        client.on("data", (d) => {
          if (upstream) downBytes += d.length;
        });
        upstream.on("error", (err) => {
          clearTimeout(connectTimer);
          audit({
            kind: "hub_relay_sni_reject",
            code: "upstream_unreachable",
            sni: parsed.sni,
            error: String(err?.code ?? "error").slice(0, 40),
            result: "denied",
          });
          cleanup();
        });
        upstream.on("close", () => {
          audit({
            kind: "hub_relay_closed",
            sni: parsed.sni,
            toUpstreamBytes: upBytes,
            toClientBytes: downBytes,
            result: "closed",
          });
          cleanup();
        });
        client.on("error", () => cleanup());
        client.on("close", () => cleanup());
      };
      start();
    };
    client.on("data", onData);
    client.on("error", () => cleanup());
    client.on("close", () => cleanup());
  });
  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(listenPort, listenHost, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
  const address = server.address();
  return {
    server,
    host: listenHost,
    port: address.port,
    routes: routeMap,
    close: () => new Promise((resolveClose) => server.close(resolveClose)),
  };
}
