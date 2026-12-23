// Mode F local split-TLS federation gateway with per-server_name leaf pinning.
//
// Tuwunel trusts only this gateway's local CA and resolves all federated
// server_names to the loopback gateway. For each incoming TLS connection the
// gateway terminates the local TLS segment, opens a second TLS connection to
// the pinned upstream (validating chain, nameConstraints, SAN, revocation and
// the ledger-pinned leaf fingerprint), and then pipes bytes without writing
// plaintext to disk or logs. A pin mismatch closes both connections and emits
// fed_pin_mismatch.

import tls from "node:tls";
import { createHash, X509Certificate } from "node:crypto";
import { ensureGatewayLeafMaterial } from "./hub-ca-runtime.mjs";
import { verifyCertificateChain } from "./hub-ca.mjs";
import { normalizeSniName } from "./hub-relay.mjs";

function certPemFromDer(raw) {
  if (!raw) return "";
  const b64 =
    Buffer.from(raw)
      .toString("base64")
      .match(/.{1,64}/g)
      ?.join("\n") ?? "";
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
}

/**
 * Inbound half of the Mode F split-TLS gateway: presents the host's real
 * delegated-CA leaf to remote federating servers, verifies the inbound SNI
 * matches the host server_name, then opens a separate local TLS leg to the
 * loopback Tuwunel federation listener and validates that local certificate.
 */
export function createFedInboundGateway({
  listenHost = "127.0.0.1",
  listenPort = 8448,
  serverName,
  leafKeyPem,
  leafCertPem,
  certificateChainPems = [],
  expectedLeafFingerprint = null,
  localTunnel = {},
  audit = () => {},
  handshakeTimeoutMs = 10_000,
} = {}) {
  const normalizedServerName = normalizeSniName(serverName);
  if (!normalizedServerName) throw new Error("inbound gateway requires serverName");
  if (!leafKeyPem || !leafCertPem) throw new Error("inbound gateway requires real leaf key/cert");
  if (!localTunnel?.host || !Number.isInteger(Number(localTunnel.port))) {
    throw new Error("inbound gateway requires localTunnel host/port");
  }
  const actualFingerprint = (() => {
    try {
      return createHash("sha256").update(new X509Certificate(leafCertPem).raw).digest("hex");
    } catch {
      return null;
    }
  })();
  if (
    expectedLeafFingerprint &&
    String(actualFingerprint ?? "")
      .toLowerCase()
      .replace(/:/g, "") !== String(expectedLeafFingerprint).toLowerCase().replace(/:/g, "")
  ) {
    throw new Error("gateway real leaf does not match ledger pinned fingerprint");
  }
  let active = 0;
  const server = tls.createServer(
    {
      key: leafKeyPem,
      cert: [leafCertPem, ...(Array.isArray(certificateChainPems) ? certificateChainPems : [])].join("\n"),
      minVersion: "TLSv1.2",
      requestCert: false,
      rejectUnauthorized: false,
    },
    (socket) => {
      active += 1;
      const sni = normalizeSniName(socket.servername);
      if (sni && sni !== normalizedServerName) {
        audit({ kind: "fed_inbound_sni_reject", code: "sni_mismatch", result: "denied" });
        socket.destroy();
        active -= 1;
        return;
      }
      socket.pause();
      let tunnel = null;
      let closed = false;
      let timer = null;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (timer) clearTimeout(timer);
        active = Math.max(0, active - 1);
        socket.destroy();
        tunnel?.destroy();
      };
      timer = setTimeout(() => {
        audit({ kind: "fed_inbound_timeout", result: "denied" });
        cleanup();
      }, handshakeTimeoutMs);
      timer.unref?.();
      tunnel = tls.connect({
        host: localTunnel.host,
        port: Number(localTunnel.port),
        servername: localTunnel.serverName ?? "localhost",
        rejectUnauthorized: false,
        minVersion: "TLSv1.2",
      });
      tunnel.once("secureConnect", () => {
        clearTimeout(timer);
        const peer = tunnel.getPeerCertificate(true);
        const localLeafPem = certPemFromDer(peer?.raw);
        if (!localLeafPem) {
          audit({ kind: "fed_inbound_local_cert_reject", code: "missing_certificate", result: "denied" });
          cleanup();
          return;
        }
        if (localTunnel.caCertPem) {
          const check = verifyCertificateChain({
            leafCertPem: localLeafPem,
            caCertPem: localTunnel.caCertPem,
            serverName: localTunnel.serverName ?? null,
            expectedFingerprint: localTunnel.expectedFingerprint ?? null,
            ...(localTunnel.openssl ? { openssl: localTunnel.openssl } : {}),
          });
          if (!check.ok) {
            audit({
              kind: "fed_inbound_local_cert_reject",
              code: check.code ?? "local_cert_invalid",
              result: "denied",
            });
            cleanup();
            return;
          }
        }
        audit({ kind: "fed_inbound_pin_ok", sni: normalizedServerName, result: "ok" });
        socket.pipe(tunnel);
        tunnel.pipe(socket);
        socket.resume();
      });
      tunnel.on("error", (err) => {
        if (!closed) {
          audit({
            kind: "fed_inbound_tunnel_error",
            code: String(err?.code ?? "tunnel_error").slice(0, 60),
            result: "denied",
          });
        }
        cleanup();
      });
      socket.on("error", () => cleanup());
      socket.on("close", () => cleanup());
      tunnel.on("close", () => cleanup());
    },
  );
  server.on("tlsClientError", (err, socket) => {
    audit({
      kind: "fed_inbound_tls_error",
      code: String(err?.code ?? "tls_error").slice(0, 60),
      result: "denied",
    });
    socket?.destroy?.();
  });
  return {
    server,
    fingerprint: actualFingerprint,
    async listen() {
      await new Promise((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(listenPort, listenHost, () => {
          server.off("error", rejectListen);
          resolveListen();
        });
      });
      return { host: listenHost, port: server.address().port };
    },
    close() {
      return new Promise((resolveClose) => server.close(resolveClose));
    },
  };
}

export function createFedGateway({
  listenHost = "127.0.0.1",
  listenPort = 0,
  assetDir,
  upstreams = {},
  openssl = null,
  audit = () => {},
  handshakeTimeoutMs = 10_000,
  onPinMismatch = null,
  revokedFingerprints = [],
} = {}) {
  if (!assetDir) throw new Error("assetDir required");
  const normalized = new Map();
  for (const [rawSni, cfg] of Object.entries(upstreams ?? {})) {
    const sni = normalizeSniName(rawSni);
    if (!sni) throw new Error(`invalid federation SNI: ${rawSni}`);
    if (!cfg?.host || !Number.isInteger(Number(cfg.port))) {
      throw new Error(`invalid federation upstream for ${sni}`);
    }
    normalized.set(sni, {
      host: String(cfg.host),
      port: Number(cfg.port),
      pinnedFingerprint: String(cfg.pinnedFingerprint ?? cfg.leafFingerprint ?? "")
        .toLowerCase()
        .replace(/:/g, ""),
      caCertPem: String(cfg.caCertPem ?? cfg.caPem ?? ""),
      revokedFingerprints: Array.isArray(cfg.revokedFingerprints) ? cfg.revokedFingerprints : [],
      relayTarget: Boolean(cfg.relayTarget),
    });
  }
  const material = ensureGatewayLeafMaterial({
    assetDir,
    serverNames: [...normalized.keys()],
    openssl,
  });
  const contexts = new Map();
  const contextFor = (sni) => {
    if (contexts.has(sni)) return contexts.get(sni);
    const leaf = material.leafFor(sni);
    if (!leaf) return null;
    const ctx = tls.createSecureContext({ key: leaf.keyPem, cert: leaf.certPem });
    contexts.set(sni, ctx);
    return ctx;
  };
  let active = 0;
  const server = tls.createServer(
    {
      key: material.caKeyPem,
      cert: material.caCertPem,
      requestCert: false,
      rejectUnauthorized: false,
      SNICallback(servername, cb) {
        const sni = normalizeSniName(servername);
        if (!sni || !normalized.has(sni)) {
          audit({
            kind: "fed_gateway_sni_reject",
            sni: sni ?? null,
            code: "unknown_server_name",
            result: "denied",
          });
          cb(new Error("unknown federation server_name"));
          return;
        }
        const ctx = contextFor(sni);
        if (!ctx) {
          audit({ kind: "fed_gateway_sni_reject", sni, code: "missing_leaf", result: "denied" });
          cb(new Error("missing gateway leaf"));
          return;
        }
        cb(null, ctx);
      },
    },
    (socket) => {
      active += 1;
      const sni = normalizeSniName(socket.servername);
      const cfg = sni ? normalized.get(sni) : null;
      if (!cfg) {
        audit({ kind: "fed_gateway_sni_reject", sni: sni ?? null, code: "missing_sni", result: "denied" });
        socket.destroy();
        active -= 1;
        return;
      }
      socket.pause();
      let upstream = null;
      let closed = false;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        active = Math.max(0, active - 1);
        socket.destroy();
        upstream?.destroy();
      };
      const timer = setTimeout(() => {
        audit({ kind: "fed_gateway_timeout", sni, result: "denied" });
        cleanup();
      }, handshakeTimeoutMs);
      timer.unref?.();
      const failPin = (code, details = null) => {
        clearTimeout(timer);
        audit({ kind: "fed_pin_mismatch", sni, code, ...(details ? { details } : {}), result: "denied" });
        onPinMismatch?.({ sni, code, details });
        cleanup();
      };
      upstream = tls.connect({
        host: cfg.host,
        port: cfg.port,
        servername: sni,
        rejectUnauthorized: false,
        minVersion: "TLSv1.2",
      });
      upstream.once("secureConnect", () => {
        clearTimeout(timer);
        const peer = upstream.getPeerCertificate(true);
        const chain = [];
        let cursor = peer;
        let depth = 0;
        while (cursor && cursor.raw && depth < 6) {
          chain.push(cursor);
          cursor =
            cursor.issuerCertificate && cursor.issuerCertificate !== cursor ? cursor.issuerCertificate : null;
          depth += 1;
        }
        const leafPem = chain[0]
          ? `-----BEGIN CERTIFICATE-----\n${chain[0].raw
              .toString("base64")
              .match(/.{1,64}/g)
              .join("\n")}\n-----END CERTIFICATE-----\n`
          : "";
        if (!leafPem) return failPin("missing_leaf_certificate");
        const verification = verifyCertificateChain({
          leafCertPem: leafPem,
          caCertPem: cfg.caCertPem,
          serverName: sni,
          expectedFingerprint: cfg.pinnedFingerprint || null,
          revokedFingerprints: [
            ...(Array.isArray(revokedFingerprints) ? revokedFingerprints : []),
            ...cfg.revokedFingerprints,
          ],
          ...(openssl ? { openssl } : {}),
        });
        if (!verification.ok) {
          const code = verification.code === "pin_mismatch" ? "pin_mismatch" : verification.code;
          return failPin(code, verification.details ?? null);
        }
        audit({
          kind: "fed_gateway_pin_ok",
          sni,
          fingerprint: verification.fingerprint,
          result: "ok",
        });
        socket.pipe(upstream);
        upstream.pipe(socket);
        socket.resume();
      });
      upstream.on("error", (err) => {
        clearTimeout(timer);
        if (!closed) {
          audit({
            kind: "fed_gateway_upstream_error",
            sni,
            code: String(err?.code ?? "upstream_error").slice(0, 60),
            result: "denied",
          });
        }
        cleanup();
      });
      socket.on("error", () => cleanup());
      socket.on("close", () => cleanup());
      upstream.on("close", () => cleanup());
    },
  );
  server.on("tlsClientError", (err, socket) => {
    audit({
      kind: "fed_gateway_tls_error",
      code: String(err?.code ?? "tls_error").slice(0, 60),
      result: "denied",
    });
    socket?.destroy?.();
  });
  return {
    server,
    upstreams: normalized,
    material,
    async listen() {
      await new Promise((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(listenPort, listenHost, () => {
          server.off("error", rejectListen);
          resolveListen();
        });
      });
      return { host: listenHost, port: server.address().port };
    },
    close() {
      return new Promise((resolveClose) => server.close(resolveClose));
    },
  };
}

export function gatewayCaBundlePem(material) {
  return material?.caCertPem ?? "";
}

export function gatewayUpstreamConfigFromLedger({ orgState, hostId, endpointOverride = null } = {}) {
  const host = orgState?.hosts?.[hostId];
  const cert = orgState?.hostCerts?.[hostId];
  const caId = cert?.caId ?? null;
  const ca = caId ? orgState?.cas?.[caId] : null;
  const endpoint = endpointOverride ?? host?.endpoint ?? "";
  if (!host || !cert || !endpoint) return null;
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  return {
    sni: host.matrixServerName || cert.serverName,
    host: url.hostname,
    port: Number(url.port) || (url.protocol === "https:" ? 443 : 80),
    pinnedFingerprint: cert.leafCertFingerprint,
    caCertPem: ca?.certPem ?? cert.caCertPem ?? "",
    revokedFingerprints: cert.revokedAt ? [cert.leafCertFingerprint] : [],
  };
}
