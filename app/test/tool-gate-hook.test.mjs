import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const hook = resolve(here, "..", "..", "scripts", "claude-tool-gate.mjs");

function runHook(env, event) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [hook], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => resolveRun({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(event));
  });
}

async function gateServer(answer) {
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body);
    assert.equal(parsed.agentId, "@a:localhost");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(answer));
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  return { server, url: `http://127.0.0.1:${server.address().port}/gate` };
}

const event = { tool_name: "Write", tool_input: { file_path: "x" }, tool_use_id: "toolu_1" };

test("hook allows when the control plane allows", async () => {
  const { server, url } = await gateServer({ allow: true, reason: "approved_once" });
  try {
    const result = await runHook(
      {
        AGENT_IM_TOOL_GATE_URL: url,
        AGENT_IM_TOOL_GATE_TOKEN: "secret",
        AGENT_IM_TOOL_GATE_AGENT: "@a:localhost",
      },
      event,
    );
    assert.equal(result.code, 0);
    assert.match(result.stdout, /permissionDecision/);
    assert.match(result.stdout, /allow/);
  } finally {
    server.close();
  }
});

test("hook emits permissionDecision=deny when the control plane denies", async () => {
  const { server, url } = await gateServer({
    allow: false,
    message: "needs human approval",
    approvalId: "apr_1",
  });
  try {
    const result = await runHook(
      {
        AGENT_IM_TOOL_GATE_URL: url,
        AGENT_IM_TOOL_GATE_TOKEN: "secret",
        AGENT_IM_TOOL_GATE_AGENT: "@a:localhost",
      },
      event,
    );
    assert.equal(result.code, 0);
    assert.match(result.stdout, /permissionDecision/);
    assert.match(result.stdout, /deny/);
    assert.match(result.stdout, /needs human approval/);
  } finally {
    server.close();
  }
});

test("hook fails closed without configuration", async () => {
  const result = await runHook({}, event);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /deny/);
  assert.match(result.stdout, /missing hook configuration/);
});
