// Independent CA/issuer helper CLI for Mode F hub deployments.
//
// Root CA creation/keys belong on offline admin media; delegated CA keys are
// held by this separate issuer process/account, never by the hub process.
//
// Usage:
//   node scripts/hub-ca-issuer.mjs root --dir <offline-root-dir> [--cn <name>]
//   node scripts/hub-ca-issuer.mjs delegate --root-dir <dir> --dir <issuer-dir>
//       --cn <name> --scope <scope> [--name-constraints DNS:.b1.example.test]
//   node scripts/hub-ca-issuer.mjs csr --dir <edge-leaf-dir> --server-name <sni>
//   node scripts/hub-ca-issuer.mjs issue --ca-dir <issuer-dir> --csr <file>
//       --server-name <sni> [--name-constraints DNS:.b1.example.test] [--days 90]
//   node scripts/hub-ca-issuer.mjs verify --leaf <pem> --ca <pem> --server-name <sni> [--pin <fp>]

import { readFileSync } from "node:fs";
import {
  createDelegateCa,
  createLeafCsr,
  createRootCa,
  issueLeafCertificate,
  verifyCertificateChain,
} from "../app/hub-ca.mjs";

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  return value && !value.startsWith("--") ? value : true;
}

function multiArg(name) {
  const out = [];
  for (let i = 0; i < process.argv.length; i += 1) {
    if (process.argv[i] === `--${name}`) {
      const value = process.argv[i + 1];
      if (value && !value.startsWith("--")) out.push(value);
    }
  }
  return out;
}

const command = process.argv[2];
if (!command || command === "--help" || command === "-h") {
  console.log("usage: node scripts/hub-ca-issuer.mjs <root|delegate|csr|issue|verify> [options]");
  process.exit(command ? 0 : 2);
}

if (command === "root") {
  const dir = arg("dir");
  if (!dir || dir === true) throw new Error("--dir required");
  const ca = createRootCa({ dir: String(dir), cn: String(arg("cn") ?? "AgentIM Org Root CA") });
  console.log(
    JSON.stringify(
      {
        ok: true,
        role: "root",
        certPath: ca.certPath,
        fingerprint: ca.fingerprint,
        keyInDir: ca.dir,
      },
      null,
      2,
    ),
  );
} else if (command === "delegate") {
  const dir = arg("dir");
  const rootDir = arg("root-dir");
  const cn = arg("cn");
  const scope = arg("scope");
  if (!dir || !rootDir || !cn) throw new Error("--dir --root-dir --cn required");
  const nameConstraints = multiArg("name-constraints");
  const ca = createDelegateCa({
    dir: String(dir),
    rootDir: String(rootDir),
    cn: String(cn),
    scope: scope && scope !== true ? String(scope) : undefined,
    nameConstraints: nameConstraints.length
      ? nameConstraints
      : scope && /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])$/i.test(String(scope))
        ? [`DNS:.${String(scope)}`]
        : [],
  });
  console.log(
    JSON.stringify(
      {
        ok: true,
        role: "delegate",
        certPath: ca.certPath,
        fingerprint: ca.fingerprint,
        nameConstraints: ca.nameConstraints,
      },
      null,
      2,
    ),
  );
} else if (command === "csr") {
  const dir = arg("dir");
  const serverName = arg("server-name");
  if (!dir || !serverName) throw new Error("--dir --server-name required");
  const csr = createLeafCsr({ dir: String(dir), serverName: String(serverName) });
  console.log(
    JSON.stringify({ ok: true, role: "csr", csrPath: csr.csrPath, serverName: csr.serverName }, null, 2),
  );
} else if (command === "issue") {
  const caDir = arg("ca-dir");
  const csrPath = arg("csr");
  const serverName = arg("server-name");
  if (!caDir || !csrPath || !serverName) throw new Error("--ca-dir --csr --server-name required");
  const nameConstraints = multiArg("name-constraints");
  const issued = issueLeafCertificate({
    caDir: String(caDir),
    csrPem: readFileSync(String(csrPath), "utf8"),
    serverName: String(serverName),
    ...(nameConstraints.length ? { nameConstraints } : {}),
    days: Number(arg("days") ?? 90),
  });
  // Never print or log the CA private key; only the issued public leaf.
  console.log(JSON.stringify({ ok: true, role: "issue", ...issued }, null, 2));
} else if (command === "verify") {
  const leafPath = arg("leaf");
  const caPath = arg("ca");
  const serverName = arg("server-name");
  const pin = arg("pin");
  if (!leafPath || !caPath) throw new Error("--leaf --ca required");
  const result = verifyCertificateChain({
    leafCertPem: readFileSync(String(leafPath), "utf8"),
    caCertPem: readFileSync(String(caPath), "utf8"),
    serverName: serverName && serverName !== true ? String(serverName) : null,
    expectedFingerprint: pin && pin !== true ? String(pin) : null,
  });
  console.log(JSON.stringify({ role: "verify", ...result }, null, 2));
  process.exit(result.ok ? 0 : 1);
} else {
  throw new Error(`unknown command: ${command}`);
}
