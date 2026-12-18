import test from "node:test";
import assert from "node:assert/strict";
import { OrgHostRuntime } from "../org-host-runtime.mjs";

async function collect(runtime, session, envelope) {
  const out = [];
  for await (const event of runtime.send(session, envelope)) out.push(event);
  return out;
}

test("OrgHostRuntime sends signed org-host exec requests and streams NDJSON events", async () => {
  const calls = [];
  const orgHost = {
    sharedHost(hostId) {
      return hostId === "host_ubuntu" ? { hostId, name: "ubuntu-server" } : null;
    },
    async signedFetchTo(hostId, path, options) {
      calls.push({ hostId, path, options });
      const body =
        JSON.stringify({ type: "text", text: "hello" }) + "\n" + JSON.stringify({ type: "turn_end" }) + "\n";
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "application/x-ndjson" },
      });
    },
  };
  const runtime = new OrgHostRuntime({
    agentId: "@agent:local",
    targetHostId: "host_ubuntu",
    orgHost,
    agentConfig: { id: "@agent:local", runtime: "script", cwd: "/local/path" },
  });
  const session = await runtime.ensureSession({ roomId: "!r", threadId: "main" });
  const events = [];
  for await (const event of runtime.send(session, { message: { id: "m1", roomId: "!r" } })) {
    events.push(event);
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].hostId, "host_ubuntu");
  assert.equal(calls[0].path, "/api/net/exec/turn");
  assert.equal(calls[0].options.method, "POST");
  assert.equal(calls[0].options.body.agentConfig.cwd, null, "remote cwd must not be sent");
  assert.equal(calls[0].options.body.envelope.message.id, "m1");
  assert.deepEqual(events, [{ type: "text", text: "hello" }, { type: "turn_end" }]);
  assert.deepEqual(await runtime.health(), [
    { key: "org:host_ubuntu", alive: true, target: "ubuntu-server" },
  ]);
  assert.equal(await runtime.resetSessions(), false);
});

test("OrgHostRuntime surfaces org-host errors", async () => {
  const runtime = new OrgHostRuntime({
    agentId: "@agent:local",
    targetHostId: "host_offline",
    orgHost: {
      async signedFetchTo() {
        return new Response(JSON.stringify({ error: "remote execution disabled on this host" }), {
          status: 403,
        });
      },
    },
    agentConfig: { id: "@agent:local", runtime: "script" },
  });
  await assert.rejects(
    collect(runtime, { key: "s" }, { message: { id: "m1" } }),
    /org host turn failed \(host_offline\): 403/,
  );
  const missing = new OrgHostRuntime({
    agentId: "@agent:local",
    targetHostId: "host_x",
    orgHost: null,
    agentConfig: { id: "@agent:local", runtime: "script" },
  });
  await assert.rejects(
    collect(missing, { key: "s" }, { message: { id: "m1" } }),
    /org network is not available/,
  );
});
