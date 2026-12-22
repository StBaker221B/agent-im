import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { certificateFingerprint, opensslRunner } from "./hub-ca.mjs";

export function ensureGatewayLeafMaterial({ assetDir, serverNames = [], openssl = null } = {}) {
  if (!assetDir) throw new Error("assetDir required");
  const runner = openssl ?? opensslRunner();
  mkdirSync(assetDir, { recursive: true });
  const caKeyPath = join(assetDir, "gateway-ca.key");
  const caCertPath = join(assetDir, "gateway-ca.crt");
  if (!existsSync(caKeyPath) || !existsSync(caCertPath)) {
    runner([
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      caKeyPath,
      "-out",
      caCertPath,
      "-days",
      "3650",
      "-subj",
      "/CN=AgentIM Federation Gateway CA",
      "-addext",
      "basicConstraints=critical,CA:TRUE,pathlen:0",
      "-addext",
      "keyUsage=critical,keyCertSign,cRLSign",
    ]);
  }
  const caKeyPem = readFileSync(caKeyPath, "utf8");
  const caCertPem = readFileSync(caCertPath, "utf8");
  const caFingerprint = certificateFingerprint(caCertPem);
  const leaves = new Map();
  const leafFor = (rawName) => {
    const sni = String(rawName ?? "")
      .trim()
      .toLowerCase();
    if (!sni) return null;
    if (leaves.has(sni)) return leaves.get(sni);
    const dir = join(assetDir, "leaves", sni.replace(/[^a-z0-9.-]/g, "_"));
    mkdirSync(dir, { recursive: true });
    const keyPath = join(dir, "leaf.key");
    const certPath = join(dir, "leaf.crt");
    const csrPath = join(dir, "leaf.csr");
    const confPath = join(dir, "leaf.cnf");
    if (!existsSync(keyPath) || !existsSync(certPath) || !existsSync(csrPath)) {
      writeFileSync(
        confPath,
        `[req]\ndistinguished_name=dn\nreq_extensions=req_ext\nprompt=no\n[dn]\nCN=${sni}\n[req_ext]\nsubjectAltName=DNS:${sni}\n`,
        "utf8",
      );
      runner([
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
      const extPath = join(dir, "leaf.ext");
      writeFileSync(
        extPath,
        `basicConstraints=critical,CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:${sni}\n`,
        "utf8",
      );
      runner([
        "x509",
        "-req",
        "-in",
        csrPath,
        "-CA",
        caCertPath,
        "-CAkey",
        caKeyPath,
        "-CAcreateserial",
        "-out",
        certPath,
        "-days",
        "825",
        "-extfile",
        extPath,
      ]);
    }
    const leaf = {
      keyPem: readFileSync(keyPath, "utf8"),
      certPem: readFileSync(certPath, "utf8"),
      csrPem: readFileSync(csrPath, "utf8"),
      serverName: sni,
      caCertPem,
      caFingerprint,
    };
    leaves.set(sni, leaf);
    return leaf;
  };
  for (const name of serverNames) leafFor(name);
  return {
    assetDir,
    caKeyPath,
    caCertPath,
    caKeyPem,
    caCertPem,
    caFingerprint,
    leafFor,
  };
}
