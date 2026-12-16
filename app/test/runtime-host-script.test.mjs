import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const hostScript = resolve(here, "..", "..", "scripts", "runtime-host.mjs");

async function runEchoHost({ approvalDemo = false } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-host-echo-"));
  const events = [];
  let sent = false;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    res.setHeader("Content-Type", "application/json");
    if (req.url.endsWith("/heartbeat")) {
      res.end(JSON.stringify({ host: { agents: ["@echo:localhost"], status: "online" } }));
      return;
    }
    if (req.method === "GET" && req.url.endsWith("/control-events")) {
      res.end(JSON.stringify({ event: null }));
      return;
    }
    if (req.url.endsWith("/turns/next")) {
      if (sent) {
        res.end(JSON.stringify({ turn: null }));
        return;
      }
      sent = true;
      res.end(
        JSON.stringify({
          turn: {
            turnId: "echo1",
            agentId: "@echo:localhost",
            roomId: "!r:localhost",
            threadId: "main",
            envelope: {
              message: {
                id: "$m1",
                roomId: "!r:localhost",
                threadId: "main",
                sender: "@human:localhost",
                senderKind: "human",
                text: "hello echo",
                createdAt: Date.now(),
              },
              recentMessages: [],
              attention: "direct_mention",
            },
          },
        }),
      );
      return;
    }
    if (req.method === "POST" && req.url.includes("/turns/")) {
      events.push(JSON.parse(body || "{}"));
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const env = {
    ...process.env,
    AGENT_IM_SERVER: `http://127.0.0.1:${server.address().port}`,
    AGENT_IM_HOST_ID: "host_echo",
    AGENT_IM_HOST_TOKEN: "token",
    AGENT_IM_HOST_MODE: "echo",
    AGENT_IM_HOST_POLL_MS: "250",
    AGENT_IM_HOST_DATA: dataDir,
  };
  if (approvalDemo) env.AGENT_IM_HOST_APPROVAL_DEMO = "1";
  else delete env.AGENT_IM_HOST_APPROVAL_DEMO;
  const child = spawn(process.execPath, [hostScript], { env, stdio: ["ignore", "pipe", "pipe"] });
  try {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !events.some((event) => event.type === "turn_end")) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
    assert.ok(
      events.some((event) => event.type === "turn_end"),
      "host should post turn_end",
    );
    return events;
  } finally {
    child.kill();
    server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

test("runtime host executes a script agentConfig and posts its events", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-host-runtime-"));
  const events = [];
  let sent = false;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    res.setHeader("Content-Type", "application/json");
    if (req.url.endsWith("/heartbeat")) {
      res.end(JSON.stringify({ host: { agents: ["@script:localhost"], status: "online" } }));
      return;
    }
    if (req.method === "GET" && req.url.endsWith("/control-events")) {
      res.end(JSON.stringify({ event: null }));
      return;
    }
    if (req.url.endsWith("/turns/next")) {
      if (sent) {
        res.end(JSON.stringify({ turn: null }));
        return;
      }
      sent = true;
      res.end(
        JSON.stringify({
          turn: {
            turnId: "t1",
            agentId: "@script:localhost",
            roomId: "!r:localhost",
            threadId: "main",
            envelope: {
              message: {
                id: "$m1",
                roomId: "!r:localhost",
                threadId: "main",
                sender: "@human:localhost",
                senderKind: "human",
                text: "请复核",
                createdAt: Date.now(),
              },
              recentMessages: [],
              attention: "direct_mention",
            },
            agentConfig: {
              id: "@script:localhost",
              name: "script-peer",
              runtime: "script",
              script: "reviewer",
            },
          },
        }),
      );
      return;
    }
    if (req.method === "POST" && req.url.includes("/turns/")) {
      const event = JSON.parse(body || "{}");
      events.push(event);
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const child = spawn(process.execPath, [hostScript], {
    env: {
      ...process.env,
      AGENT_IM_SERVER: `http://127.0.0.1:${server.address().port}`,
      AGENT_IM_HOST_ID: "host_test",
      AGENT_IM_HOST_TOKEN: "token",
      AGENT_IM_HOST_MODE: "runtime",
      AGENT_IM_HOST_POLL_MS: "250",
      AGENT_IM_HOST_DATA: dataDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !events.some((event) => event.type === "turn_end")) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
    assert.ok(
      events.some((event) => event.type === "turn_end"),
      "host should post turn_end",
    );
    assert.ok(
      events.some((event) => event.type === "message" && event.text),
      "host should post a message",
    );
  } finally {
    child.kill();
    server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("runtime host polls host control events and acts on approval responses", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-host-control-"));
  const authorizations = [];
  let controls = 0;
  const server = createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    res.setHeader("Content-Type", "application/json");
    if (req.url.endsWith("/heartbeat")) {
      res.end(JSON.stringify({ host: { agents: ["@echo:localhost"], status: "online" } }));
      return;
    }
    if (req.url.endsWith("/turns/next")) {
      res.end(JSON.stringify({ turn: null }));
      return;
    }
    if (req.method === "GET" && req.url.endsWith("/control-events")) {
      controls += 1;
      authorizations.push(req.headers.authorization);
      if (controls === 1) {
        res.end(
          JSON.stringify({
            event: {
              type: "approval_response",
              turnId: "t-control",
              approvalId: "ap_control",
              action: "allow",
              choice: "allow",
              reason: "reviewed",
            },
          }),
        );
      } else {
        res.end(JSON.stringify({ event: null }));
      }
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const child = spawn(process.execPath, [hostScript], {
    env: {
      ...process.env,
      AGENT_IM_SERVER: `http://127.0.0.1:${server.address().port}`,
      AGENT_IM_HOST_ID: "host_control",
      AGENT_IM_HOST_TOKEN: "token",
      AGENT_IM_HOST_MODE: "echo",
      AGENT_IM_HOST_POLL_MS: "250",
      AGENT_IM_HOST_DATA: dataDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString();
  });
  try {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !/APPROVAL RESPONSE/.test(stdout)) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
    assert.match(stdout, /APPROVAL RESPONSE t-control: ap_control action=allow choice=allow reason=reviewed/);
    assert.ok(controls > 0, "host should poll control events");
    assert.equal(authorizations[0], "Bearer token");
  } finally {
    child.kill();
    server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("runtime host echo approval demo is opt-in and explicitly labeled", async () => {
  const enabled = await runEchoHost({ approvalDemo: true });
  const request = enabled.find((event) => event.type === "approval_request");
  const response = enabled.find((event) => event.type === "approval_response");
  assert.ok(request, "demo should post an approval_request");
  assert.equal(request.demo, true);
  assert.equal(request.turnId, "echo1");
  assert.equal(request.tool, "demo.echo");
  assert.equal(request.risk, "low");
  assert.deepEqual(request.options, ["allow", "deny"]);
  assert.ok(response, "demo should post an approval_response shape");
  assert.equal(response.demo, true);
  assert.equal(response.approvalId, request.approvalId);
  assert.equal(response.action, "deny");
  assert.match(response.reason, /demo/i);
  assert.ok(
    enabled.findIndex((event) => event.type === "approval_request") <
      enabled.findIndex((event) => event.type === "approval_response"),
    "request should be posted before the demo response",
  );
  assert.equal(enabled.at(-1).type, "turn_end");

  const disabled = await runEchoHost({ approvalDemo: false });
  assert.equal(
    disabled.some((event) => event.type === "approval_request" || event.type === "approval_response"),
    false,
  );
});
