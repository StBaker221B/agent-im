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
  const received = { body: null, bodies: [] };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body);
    received.body = parsed;
    received.bodies.push(parsed);
    assert.equal(parsed.agentId, "@a:localhost");
    const reply =
      typeof answer === "function" ? await answer(parsed, received.bodies.length - 1) : { body: answer };
    res.writeHead(reply.status ?? 200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(reply.body));
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  return { server, url: `http://127.0.0.1:${server.address().port}/gate`, received };
}

const event = { tool_name: "Write", tool_input: { file_path: "x" }, tool_use_id: "toolu_1" };

test("hook allows when the control plane allows", async () => {
  const { server, url, received } = await gateServer({ allow: true, reason: "approved_once" });
  try {
    const result = await runHook(
      {
        AGENT_IM_TOOL_GATE_URL: url,
        AGENT_IM_TOOL_GATE_TOKEN: "secret",
        AGENT_IM_TOOL_GATE_AGENT: "@a:localhost",
        AGENT_IM_LANE_KEY: "@a:localhost|!room:localhost|main",
        AGENT_IM_SLOT_ID: "lane-session-1",
        AGENT_IM_TURN_ID: "child-env-turn-must-not-win",
      },
      event,
    );
    assert.equal(result.code, 0);
    assert.match(result.stdout, /permissionDecision/);
    assert.match(result.stdout, /allow/);
    assert.equal(received.body.laneKey, "@a:localhost|!room:localhost|main");
    assert.equal(received.body.slotId, "lane-session-1");
    assert.equal(received.body.turnId, undefined);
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

test("hook waits while approval is pending and consumes approval once", async () => {
  const { server, url, received } = await gateServer((_body, index) => {
    if (index === 0) {
      return {
        body: {
          allow: false,
          reason: "created",
          approvalId: "apr_1",
          wait: true,
          expiresAt: Date.now() + 2_000,
        },
      };
    }
    return {
      body: {
        allow: true,
        reason: "approved_once",
        approvalId: "apr_1",
      },
    };
  });
  try {
    const result = await runHook(
      {
        AGENT_IM_TOOL_GATE_URL: url,
        AGENT_IM_TOOL_GATE_TOKEN: "secret",
        AGENT_IM_TOOL_GATE_AGENT: "@a:localhost",
        AGENT_IM_LANE_KEY: "@a:localhost|!room:localhost|main",
        AGENT_IM_SLOT_ID: "lane-session-1",
        AGENT_IM_TURN_ID: "child-env-turn-must-not-win",
        AGENT_IM_TOOL_GATE_WAIT_MS: "1500",
        AGENT_IM_TOOL_GATE_POLL_MS: "10",
      },
      event,
    );
    assert.equal(result.code, 0);
    assert.match(result.stdout, /"permissionDecision":"allow"/);
    assert.equal(received.bodies.length, 2);
    assert.equal(received.bodies[0].waitForApproval, true);
    assert.equal(received.bodies[0].approvalId, undefined);
    assert.equal(received.bodies[1].waitForApproval, true);
    assert.equal(received.bodies[1].approvalId, "apr_1");
    for (const body of received.bodies) {
      assert.equal(body.turnId, undefined);
      assert.equal(body.laneKey, "@a:localhost|!room:localhost|main");
      assert.equal(body.slotId, "lane-session-1");
    }
  } finally {
    server.close();
  }
});

test("hook fails closed when a pending approval becomes stale", async () => {
  const { server, url, received } = await gateServer((_body, index) => {
    if (index === 0) {
      return {
        body: {
          allow: false,
          reason: "pending",
          approvalId: "apr_stale",
          wait: true,
          expiresAt: Date.now() + 2_000,
        },
      };
    }
    return {
      status: 409,
      body: {
        error: "approval is stale; the target turn or lane is no longer active",
        code: "approval_stale",
      },
    };
  });
  try {
    const result = await runHook(
      {
        AGENT_IM_TOOL_GATE_URL: url,
        AGENT_IM_TOOL_GATE_TOKEN: "secret",
        AGENT_IM_TOOL_GATE_AGENT: "@a:localhost",
        AGENT_IM_LANE_KEY: "@a:localhost|!room:localhost|main",
        AGENT_IM_SLOT_ID: "lane-session-1",
        AGENT_IM_TOOL_GATE_WAIT_MS: "1500",
        AGENT_IM_TOOL_GATE_POLL_MS: "10",
      },
      event,
    );
    assert.equal(result.code, 0);
    assert.match(result.stdout, /"permissionDecision":"deny"/);
    assert.match(result.stdout, /approval is stale/);
    assert.equal(received.bodies.length, 2);
    assert.equal(received.bodies[1].approvalId, "apr_stale");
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
