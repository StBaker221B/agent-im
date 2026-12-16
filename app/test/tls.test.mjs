import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tlsOptions } from "../tls.mjs";

test("tls options are opt-in and read cert/key files", (t) => {
  assert.equal(tlsOptions({}), null);
  assert.equal(tlsOptions({ AGENT_IM_TLS_CERT: "cert" }), null);
  const dir = mkdtempSync(join(tmpdir(), "agentim-tls-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cert = join(dir, "cert.pem");
  const key = join(dir, "key.pem");
  writeFileSync(cert, "CERT");
  writeFileSync(key, "KEY");
  const options = tlsOptions({ AGENT_IM_TLS_CERT: cert, AGENT_IM_TLS_KEY: key });
  assert.equal(options.cert.toString(), "CERT");
  assert.equal(options.key.toString(), "KEY");
});
