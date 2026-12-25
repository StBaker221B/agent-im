import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

test("external bridge polls wait, runs runtime command, sends reply and acks", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-im-bridge-test-"));
  const replies = [];
  const acks = [];
  const mockRuntime = join(root, "mock-runtime.cjs");
  writeFileSync(
    mockRuntime,
    'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write("REPLY:"+(s.includes("hello")?"ok":"none")));\n',
  );
  let waitCalls = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const send = (status, payload) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (req.headers.authorization !== "Bearer aim_agt_test") return send(401, { error: "unauthorized" });
      if (req.method === "GET" && url.pathname === "/api/agent/v1/whoami") {
        return send(200, { agent: { id: "@ext:test", name: "ext" }, scopes: ["agent:read", "agent:send"] });
      }
      if (req.method === "GET" && url.pathname === "/api/agent/v1/wait") {
        waitCalls += 1;
        if (waitCalls === 1) {
          return send(200, {
            events: [
              { eventId: "$evt1", roomId: "!room:test", threadId: "main", status: "pending", createdAt: 1 },
            ],
            nextCursor: "curl-1",
            hasMore: false,
          });
        }
        return send(200, { events: [], nextCursor: "curl-1", hasMore: false });
      }
      if (
        req.method === "GET" &&
        url.pathname.startsWith("/api/agent/v1/rooms/") &&
        url.pathname.endsWith("/messages")
      ) {
        return send(200, {
          messages: [
            { id: "$evt1", sender: "@human:test", senderName: "human", kind: "human", text: "hello ext" },
          ],
        });
      }
      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/agent/v1/rooms/") &&
        url.pathname.endsWith("/messages")
      ) {
        replies.push(JSON.parse(body));
        return send(200, { eventId: "$reply1" });
      }
      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/agent/v1/inbox/") &&
        url.pathname.endsWith("/ack")
      ) {
        acks.push(JSON.parse(body));
        return send(200, { ok: true });
      }
      send(404, { error: "not found", path: url.pathname });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const script = join(process.cwd(), "scripts", "agent-im-bridge.mjs");
  const child = spawn(
    process.execPath,
    [
      script,
      "--runtime",
      "command",
      "--command",
      `"${process.execPath}" "${mockRuntime}"`,
      "--max-events",
      "1",
      "--quiet",
    ],
    {
      env: { ...process.env, AGENT_IM_URL: `http://127.0.0.1:${port}`, AGENT_IM_AGENT_TOKEN: "aim_agt_test" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("bridge timed out"));
    }, 15_000);
    child.on("exit", (exitCode) => {
      clearTimeout(timer);
      resolve(exitCode);
    });
  });
  server.close();
  try {
    assert.equal(code, 0, stderr);
    assert.equal(replies.length, 1);
    assert.match(replies[0].text, /REPLY:/);
    assert.equal(acks.length, 1);
    assert.equal(acks[0].status, "processed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("external bridge cancels the running runtime when an interrupt control event arrives", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-im-bridge-cancel-"));
  const replies = [];
  const acks = [];
  const mockRuntime = join(root, "slow-runtime.cjs");
  writeFileSync(
    mockRuntime,
    'process.stdin.resume();process.stdin.on("end",()=>{});setInterval(()=>{},1000);setTimeout(()=>{process.stdout.write("TOO_LATE");process.exit(0);},15000);\n',
  );
  let waitCalls = 0;
  let controlCalls = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const send = (status, payload) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (req.headers.authorization !== "Bearer aim_agt_test") return send(401, { error: "unauthorized" });
      if (req.method === "GET" && url.pathname === "/api/agent/v1/whoami") {
        return send(200, { agent: { id: "@ext:test", name: "ext" }, scopes: ["agent:read", "agent:send"] });
      }
      if (req.method === "GET" && url.pathname === "/api/agent/v1/control") {
        controlCalls += 1;
        const after = url.searchParams.get("after") || "0";
        if (controlCalls === 1 || after !== "0") {
          return send(200, { events: [], nextCursor: after });
        }
        return send(200, {
          events: [
            {
              id: "ctl_1",
              seq: 1,
              type: "interrupt",
              roomId: null,
              scope: "all",
              reason: "test stop",
              at: Date.now(),
            },
          ],
          nextCursor: "1",
        });
      }
      if (req.method === "GET" && url.pathname === "/api/agent/v1/wait") {
        waitCalls += 1;
        if (waitCalls === 1) {
          return send(200, {
            events: [
              { eventId: "$evt1", roomId: "!room:test", threadId: "main", status: "pending", createdAt: 1 },
            ],
            nextCursor: "curl-1",
            hasMore: false,
          });
        }
        return send(200, { events: [], nextCursor: "curl-1", hasMore: false });
      }
      if (
        req.method === "GET" &&
        url.pathname.startsWith("/api/agent/v1/rooms/") &&
        url.pathname.endsWith("/messages")
      ) {
        return send(200, {
          messages: [
            { id: "$evt1", sender: "@human:test", senderName: "human", kind: "human", text: "hello ext" },
          ],
        });
      }
      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/agent/v1/rooms/") &&
        url.pathname.endsWith("/messages")
      ) {
        replies.push(JSON.parse(body));
        return send(200, { eventId: "$reply1" });
      }
      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/agent/v1/inbox/") &&
        url.pathname.endsWith("/ack")
      ) {
        acks.push(JSON.parse(body));
        return send(200, { ok: true });
      }
      send(404, { error: "not found", path: url.pathname });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const script = join(process.cwd(), "scripts", "agent-im-bridge.mjs");
  const startedAt = Date.now();
  const child = spawn(
    process.execPath,
    [
      script,
      "--runtime",
      "command",
      "--command",
      `"${process.execPath}" "${mockRuntime}"`,
      "--max-events",
      "1",
      "--quiet",
    ],
    {
      env: { ...process.env, AGENT_IM_URL: `http://127.0.0.1:${port}`, AGENT_IM_AGENT_TOKEN: "aim_agt_test" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  let code;
  try {
    code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("bridge cancel test timed out"));
      }, 10_000);
      child.on("exit", (exitCode) => {
        clearTimeout(timer);
        resolve(exitCode);
      });
    });
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolveClose) => server.close(resolveClose));
  }
  try {
    assert.equal(code, 0, stderr);
    assert.ok(Date.now() - startedAt < 9000, "bridge should stop promptly after interrupt");
    assert.equal(replies.length, 0, "interrupted runtime must not send a reply");
    assert.equal(acks.length, 1);
    assert.equal(acks[0].status, "skipped");
    assert.ok(controlCalls >= 2, "bridge polls the control channel while running");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
