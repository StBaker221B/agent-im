import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, runChecks, validateSpec } from "../../scripts/functional-check.mjs";

function writeSpec(t, spec) {
  const dir = mkdtempSync(join(tmpdir(), "agentim-functional-check-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "spec.json");
  writeFileSync(file, JSON.stringify(spec));
  return file;
}

async function startServer(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  );
  return `http://127.0.0.1:${server.address().port}`;
}

function captureOutput() {
  const lines = [];
  return {
    lines,
    log: (line) => lines.push(String(line)),
    error: (line) => lines.push(String(line)),
  };
}

test("validateSpec applies defaults and normalizes methods", () => {
  const steps = validateSpec([
    { name: " health ", method: "get", path: "/api/health", contains: "ok" },
    { name: "create", method: "POST", path: "/api/things?x=1", body: { a: 1 }, expectStatus: 201 },
  ]);

  assert.equal(steps[0].name, "health");
  assert.equal(steps[0].method, "GET");
  assert.equal(steps[0].expectStatus, 200);
  assert.equal(steps[0].contains, "ok");
  assert.deepEqual(steps[1].body, { a: 1 });
  assert.equal(steps[1].expectStatus, 201);
});

test("validateSpec rejects malformed specs", () => {
  assert.throws(() => validateSpec(null), /array/);
  assert.throws(() => validateSpec([]), /at least one/);
  assert.throws(() => validateSpec([null]), /must be an object/);
  assert.throws(() => validateSpec([{ method: "GET", path: "/x" }]), /name/);
  assert.throws(() => validateSpec([{ name: "x", method: "TRACE", path: "/x" }]), /method/);
  assert.throws(() => validateSpec([{ name: "x", method: "GET", path: "api/x" }]), /path/);
  assert.throws(() => validateSpec([{ name: "x", method: "GET", path: "//other/x" }]), /path/);
  assert.throws(() => validateSpec([{ name: "x", method: "GET", path: "/x", body: {} }]), /body/);
  assert.throws(
    () => validateSpec([{ name: "x", method: "GET", path: "/x", expectStatus: 99 }]),
    /expectStatus/,
  );
  assert.throws(
    () => validateSpec([{ name: "x", method: "GET", path: "/x", expectStatus: "200" }]),
    /expectStatus/,
  );
  assert.throws(() => validateSpec([{ name: "x", method: "GET", path: "/x", contains: 1 }]), /contains/);

  const circular = {};
  circular.self = circular;
  assert.throws(
    () => validateSpec([{ name: "x", method: "POST", path: "/x", body: circular }]),
    /JSON-serializable/,
  );
});

test("--dry-run validates a spec without reading a token or sending requests", async (t) => {
  const goodSpec = writeSpec(t, [{ name: "health", method: "GET", path: "/api/health" }]);
  let requests = 0;
  const output = captureOutput();
  const code = await main([goodSpec, "--dry-run"], {
    env: { AGENT_IM_TOKEN: "dry-run-token-must-not-print" },
    fetchImpl: async () => {
      requests += 1;
      throw new Error("network should not be used");
    },
    log: output.log,
    error: output.error,
  });

  assert.equal(code, 0);
  assert.equal(requests, 0);
  assert.match(output.lines.join("\n"), /PASS health \(dry-run: spec valid\)/);
  assert.match(output.lines.join("\n"), /DRY RUN: 1 checks validated; no requests sent/);
  assert.ok(!output.lines.join("\n").includes("dry-run-token-must-not-print"));

  const badSpec = writeSpec(t, [{ name: "health", method: "GET", path: "api/health" }]);
  const badOutput = captureOutput();
  const badCode = await main([badSpec, "--dry-run"], {
    env: {},
    fetchImpl: async () => {
      requests += 1;
      throw new Error("network should not be used");
    },
    log: badOutput.log,
    error: badOutput.error,
  });
  assert.equal(badCode, 1);
  assert.equal(requests, 0);
  assert.match(badOutput.lines.join("\n"), /FAIL spec/);
});

test("runs JSON and text checks against a local server with a Bearer token", async (t) => {
  const requests = [];
  const baseUrl = await startServer(t, async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const path = new URL(req.url, "http://127.0.0.1").pathname;
    requests.push({
      method: req.method,
      path,
      authorization: req.headers.authorization,
      contentType: req.headers["content-type"],
      body,
    });

    if (req.method === "GET" && path === "/api/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "POST" && path === "/api/echo") {
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ received: JSON.parse(body) }));
      return;
    }
    if (req.method === "GET" && path === "/api/text") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("plain response body");
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  const specPath = writeSpec(t, [
    { name: "health", method: "GET", path: "/api/health", contains: '"ok":true' },
    {
      name: "echo",
      method: "POST",
      path: "/api/echo",
      body: { message: "hi" },
      expectStatus: 201,
      contains: '"message":"hi"',
    },
    { name: "text", method: "GET", path: "/api/text", contains: "plain response" },
  ]);
  const output = captureOutput();
  const token = "test-secret-token";
  const code = await main(
    [specPath, "--base-url", baseUrl, "--token-env", "TEST_TOKEN", "--timeout-ms", "1000"],
    {
      env: { TEST_TOKEN: token },
      log: output.log,
      error: output.error,
    },
  );

  assert.equal(code, 0);
  assert.equal(requests.length, 3);
  assert.ok(requests.every((request) => request.authorization === `Bearer ${token}`));
  assert.equal(requests[1].method, "POST");
  assert.match(requests[1].contentType, /^application\/json/);
  assert.deepEqual(JSON.parse(requests[1].body), { message: "hi" });
  assert.equal((output.lines.join("\n").match(/^PASS /gm) ?? []).length, 4);
  assert.match(output.lines.join("\n"), /PASS 3\/3 checks passed/);
  assert.ok(!output.lines.join("\n").includes(token));
});

test("reports status, content, and timeout failures and exits nonzero", async (t) => {
  const baseUrl = await startServer(t, async (req, res) => {
    const path = new URL(req.url, "http://127.0.0.1").pathname;
    if (path === "/wrong-status") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (path === "/wrong-body") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("actual response that must not be printed");
      return;
    }
    if (path === "/slow") {
      setTimeout(() => {
        if (!res.destroyed) res.end("too late");
      }, 500);
      return;
    }
    res.writeHead(404).end();
  });

  const specPath = writeSpec(t, [
    { name: "status", method: "GET", path: "/wrong-status" },
    { name: "content", method: "GET", path: "/wrong-body", contains: "expected phrase" },
    { name: "slow", method: "GET", path: "/slow" },
  ]);
  const output = captureOutput();
  const token = "failure-secret-token";
  const code = await main(
    [specPath, "--base-url", baseUrl, "--token-env", "TEST_TOKEN", "--timeout-ms", "100"],
    {
      env: { TEST_TOKEN: token },
      log: output.log,
      error: output.error,
    },
  );

  const text = output.lines.join("\n");
  assert.equal(code, 1);
  assert.match(text, /FAIL status — expected HTTP 200, got 401/);
  assert.match(text, /FAIL content — response body did not contain the expected text/);
  assert.match(text, /FAIL slow — timed out after 100ms/);
  assert.match(text, /FAIL 3\/3 checks failed/);
  assert.ok(!text.includes("actual response that must not be printed"));
  assert.ok(!text.includes(token));
});

test("runChecks dry-run returns structured results without sending requests", async () => {
  let requests = 0;
  const results = await runChecks([{ name: "health", method: "GET", path: "/api/health" }], {
    baseUrl: "http://127.0.0.1:9",
    dryRun: true,
    fetchImpl: async () => {
      requests += 1;
      throw new Error("network should not be used");
    },
  });

  assert.equal(requests, 0);
  assert.equal(results.length, 1);
  assert.equal(results[0].ok, true);
  assert.equal(results[0].dryRun, true);
});
