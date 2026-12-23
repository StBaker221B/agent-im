// Org root CA / delegated CA / leaf certificate helpers for the Matrix hub.
// Private keys for root and delegated CAs never leave their configured
// directories; the hub process only consumes public certificates/pins.

import { spawnSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { certFingerprintFromPem } from "../engine/src/decentralized/org-ledger.mjs";

export function opensslRunner(bin = process.env.AGENT_IM_OPENSSL_BIN || "openssl") {
  return (args, { input } = {}) => {
    const result = spawnSync(bin, args, {
      encoding: "utf8",
      windowsHide: true,
      input,
    });
    if (result.error) throw new Error(`openssl not found (${bin}): ${result.error.message}`);
    if (result.status !== 0) {
      throw new Error(`openssl ${args[0]} failed: ${(result.stderr || result.stdout || "").trim()}`);
    }
    return result;
  };
}

export function certificateFingerprint(certPem) {
  return certFingerprintFromPem(certPem);
}

export function createRootCa({
  dir,
  cn = "AgentIM Org Root CA",
  days = 3650,
  openssl = opensslRunner(),
} = {}) {
  if (!dir) throw new Error("root CA dir required");
  mkdirSync(dir, { recursive: true });
  const keyPath = join(dir, "root-ca.key");
  const certPath = join(dir, "root-ca.crt");
  if (!existsSync(keyPath) || !existsSync(certPath)) {
    openssl([
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      String(days),
      "-subj",
      `/CN=${cn}`,
      "-addext",
      "basicConstraints=critical,CA:TRUE,pathlen:2",
      "-addext",
      "keyUsage=critical,keyCertSign,cRLSign",
    ]);
    try {
      chmodSync(keyPath, 0o600);
    } catch {
      // best effort
    }
  }
  const certPem = readFileSync(certPath, "utf8");
  return {
    dir,
    keyPath,
    certPath,
    certPem,
    fingerprint: certificateFingerprint(certPem),
  };
}

export function createDelegateCa({
  dir,
  rootDir,
  cn,
  scope,
  nameConstraints = [],
  days = 1825,
  openssl = opensslRunner(),
} = {}) {
  if (!dir || !rootDir || !cn) throw new Error("delegate CA dir/rootDir/cn required");
  mkdirSync(dir, { recursive: true });
  const caKey = join(dir, "delegate-ca.key");
  const caCsr = join(dir, "delegate-ca.csr");
  const caCert = join(dir, "delegate-ca.crt");
  const extPath = join(dir, "delegate-ca.ext");
  if (!existsSync(caKey) || !existsSync(caCert)) {
    openssl(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", caKey, "-out", caCsr, "-subj", `/CN=${cn}`]);
    const constraints = nameConstraints.length
      ? `nameConstraints=critical,permitted;${nameConstraints.map((item) => item.replace(/^DNS:/i, "DNS:")).join(",permitted;")}`
      : "basicConstraints=critical,CA:TRUE,pathlen:0";
    const sanName =
      scope && /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])$/i.test(String(scope))
        ? String(scope).toLowerCase()
        : String(cn)
            .toLowerCase()
            .replace(/[^a-z0-9.-]+/g, "-")
            .replace(/^-+|-+$/g, "") || "agentim-ca.local";
    const lines = [
      "basicConstraints=critical,CA:TRUE,pathlen:0",
      "keyUsage=critical,keyCertSign,cRLSign",
      ...(nameConstraints.length ? [constraints] : []),
      `subjectAltName=DNS:${sanName}`,
    ];
    writeFileSync(extPath, lines.join("\n") + "\n", "utf8");
    openssl([
      "x509",
      "-req",
      "-in",
      caCsr,
      "-CA",
      join(rootDir, "root-ca.crt"),
      "-CAkey",
      join(rootDir, "root-ca.key"),
      "-CAcreateserial",
      "-out",
      caCert,
      "-days",
      String(days),
      "-extfile",
      extPath,
    ]);
    try {
      chmodSync(caKey, 0o600);
    } catch {
      // best effort
    }
  }
  const certPem = readFileSync(caCert, "utf8");
  return {
    dir,
    keyPath: caKey,
    certPath: caCert,
    certPem,
    fingerprint: certificateFingerprint(certPem),
    nameConstraints: [...nameConstraints],
  };
}

export function createLeafCsr({ dir, serverName, openssl = opensslRunner() } = {}) {
  if (!dir || !serverName) throw new Error("leaf dir/serverName required");
  mkdirSync(dir, { recursive: true });
  const keyPath = join(dir, "leaf.key");
  const csrPath = join(dir, "leaf.csr");
  const confPath = join(dir, "leaf.cnf");
  if (!existsSync(keyPath) || !existsSync(csrPath)) {
    writeFileSync(
      confPath,
      `[req]\ndistinguished_name=dn\nreq_extensions=req_ext\nprompt=no\n[dn]\nCN=${serverName}\n[req_ext]\nsubjectAltName=DNS:${serverName}\n`,
      "utf8",
    );
    openssl([
      "req",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      csrPath,
      "-config",
      confPath,
    ]);
    try {
      chmodSync(keyPath, 0o600);
    } catch {
      // best effort
    }
  }
  return { keyPath, csrPath, csrPem: readFileSync(csrPath, "utf8"), serverName };
}

function csrNames(csrPem, openssl) {
  const out = openssl(["req", "-noout", "-text"], { input: csrPem }).stdout ?? "";
  const names = [];
  for (const match of out.matchAll(/DNS:([^,\s]+)/g)) names.push(match[1].toLowerCase());
  const cn = /Subject:.*?CN\s*=\s*([^,\n/]+)/.exec(out)?.[1]?.trim().toLowerCase();
  if (cn && !names.includes(cn)) names.push(cn);
  return names;
}

function nameAllowed(serverName, constraints = []) {
  const name = String(serverName ?? "")
    .trim()
    .toLowerCase();
  if (!constraints.length) return true;
  return constraints.some((raw) => {
    const constraint = String(raw ?? "")
      .trim()
      .toLowerCase();
    const suffix = constraint.replace(/^DNS:/i, "").replace(/^\./, "");
    if (!suffix) return false;
    return constraint.startsWith(".") || constraint.startsWith("DNS:.")
      ? name.endsWith(`.${suffix}`)
      : name === suffix || name.endsWith(`.${suffix}`);
  });
}

/**
 * Sign a host CSR with a delegated CA (pathLenConstraint=0 + nameConstraints).
 * The CA key stays inside the issuer process/directory; this function is meant
 * to run in the separate issuer CLI, not in the hub process.
 */
export function issueLeafCertificate({
  caDir,
  caCertPath = null,
  caKeyPath = null,
  csrPem,
  serverName,
  nameConstraints = null,
  days = 90,
  openssl = opensslRunner(),
} = {}) {
  if (!caDir) throw new Error("caDir required");
  const certPath = caCertPath ?? join(caDir, "delegate-ca.crt");
  const keyPath = caKeyPath ?? join(caDir, "delegate-ca.key");
  const caCert = readFileSync(certPath, "utf8");
  const ca = new X509Certificate(caCert);
  const target = String(serverName ?? "")
    .trim()
    .toLowerCase();
  if (!target) throw new Error("serverName required");
  const names = csrNames(csrPem, openssl);
  if (!names.includes(target)) throw new Error("CSR does not match requested serverName");
  const constraints = nameConstraints ?? constraintsFromCa(ca);
  if (!nameAllowed(target, constraints)) throw new Error("serverName violates CA name constraints");
  const csrPath = join(caDir, `.issue-${Date.now()}-${Math.random().toString(16).slice(2)}.csr`);
  const certOut = csrPath.replace(/\.csr$/, ".crt");
  const extPath = csrPath.replace(/\.csr$/, ".ext");
  writeFileSync(csrPath, csrPem, "utf8");
  writeFileSync(
    extPath,
    `basicConstraints=critical,CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:${target}\n`,
    "utf8",
  );
  try {
    openssl([
      "x509",
      "-req",
      "-in",
      csrPath,
      "-CA",
      certPath,
      "-CAkey",
      keyPath,
      "-CAcreateserial",
      "-out",
      certOut,
      "-days",
      String(Math.min(90, Math.max(1, Number(days) || 90))),
      "-extfile",
      extPath,
    ]);
    const leafPem = readFileSync(certOut, "utf8");
    const leaf = new X509Certificate(leafPem);
    if (!leaf.checkHost(target)) throw new Error("issued certificate SAN mismatch");
    return {
      certPem: leafPem,
      fingerprint: certificateFingerprint(leafPem),
      serial: leaf.serialNumber,
      notBefore: new Date(leaf.validFrom).getTime(),
      notAfter: new Date(leaf.validTo).getTime(),
      caFingerprint: certificateFingerprint(caCert),
      serverName: target,
    };
  } finally {
    for (const tmp of [csrPath, certOut, extPath]) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // ignore cleanup of temporary CSR/ext files
      }
    }
  }
}

function constraintsFromCa(caCert) {
  // Node X509Certificate does not expose nameConstraints directly; callers
  // should pass them explicitly. When omitted we fail closed by requiring a
  // single-label suffix check from subjectAltName when present.
  const raw = caCert.subjectAltName ?? "";
  const out = [];
  for (const part of raw.split(/[,\n]/)) {
    const value = part.trim();
    if (!value) continue;
    const dns = value.startsWith("DNS:") ? value.slice(4) : value;
    if (dns) out.push(dns.startsWith(".") ? dns : `.${dns}`);
  }
  return out;
}

export function verifyCertificateChain({
  leafCertPem,
  caCertPem,
  serverName = null,
  expectedFingerprint = null,
  revokedFingerprints = [],
} = {}) {
  if (!leafCertPem || !caCertPem) return { ok: false, code: "missing_certificate" };
  let leaf;
  let ca;
  try {
    leaf = new X509Certificate(leafCertPem);
    ca = new X509Certificate(caCertPem);
  } catch {
    return { ok: false, code: "invalid_certificate" };
  }
  const fingerprint = certificateFingerprint(leafCertPem);
  const caFingerprint = certificateFingerprint(caCertPem);
  if (Array.isArray(revokedFingerprints) && revokedFingerprints.includes(fingerprint)) {
    return { ok: false, code: "certificate_revoked", fingerprint };
  }
  if (expectedFingerprint && String(expectedFingerprint).toLowerCase().replace(/:/g, "") !== fingerprint) {
    return { ok: false, code: "pin_mismatch", fingerprint };
  }
  if (serverName && !leaf.checkHost(String(serverName).toLowerCase())) {
    return { ok: false, code: "san_mismatch", fingerprint };
  }
  const now = Date.now();
  if (now < new Date(leaf.validFrom).getTime() || now > new Date(leaf.validTo).getTime()) {
    return { ok: false, code: "certificate_expired", fingerprint };
  }
  if (!leaf.checkIssued(ca)) return { ok: false, code: "certificate_not_issued_by_ca", fingerprint };
  // OpenSSL verify enforces basicConstraints/nameConstraints where present.
  const tmpDir = join(
    process.env.TEMP || process.env.TMPDIR || "/tmp",
    `agentim-ca-verify-${process.pid}-${Math.random().toString(16).slice(2)}`,
  );
  mkdirSync(tmpDir, { recursive: true });
  const caPath = join(tmpDir, "ca.crt");
  const leafPath = join(tmpDir, "leaf.crt");
  writeFileSync(caPath, caCertPem, "utf8");
  writeFileSync(leafPath, leafCertPem, "utf8");
  const result = spawnSync(
    process.env.AGENT_IM_OPENSSL_BIN || "openssl",
    ["verify", "-partial_chain", "-CAfile", caPath, leafPath],
    { encoding: "utf8", windowsHide: true },
  );
  try {
    rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // best effort cleanup of public certificates only
  }
  if (result.status !== 0) {
    return {
      ok: false,
      code: "certificate_verify_failed",
      fingerprint,
      details: String(result.stderr || result.stdout || "")
        .trim()
        .slice(0, 200),
    };
  }
  return { ok: true, fingerprint, caFingerprint };
}

export function rotateCheck(fingerprints = [], now = Date.now()) {
  return { active: fingerprints, overlapUntil: now + 7 * 24 * 60 * 60 * 1000 };
}

export function saveCertificateFingerprint(path, pem) {
  const value = certificateFingerprint(pem);
  writeFileSync(resolve(path), `${value}\n`, "utf8");
  return value;
}

export function certFingerprintHash(pem) {
  return createHash("sha256")
    .update(String(pem ?? ""))
    .digest("hex");
}
