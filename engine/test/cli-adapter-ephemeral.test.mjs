import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { CliAdapter } from "../src/cli-adapter.mjs";
import { cliRuntimeProfile } from "../src/cli-runtimes.mjs";

function fakeChild(output) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.stdin.on("data", () => {
    child.stdout.write(output);
    setImmediate(() => child.emit("exit", 0, null));
  });
  child.kill = () => child.emit("exit", 0, "SIGKILL");
  return child;
}

test("CliAdapter capability detection reports existing CLI profiles as unsupported for L2", async () => {
  for (const name of ["codex", "hermes", "openclaw", "dsh"]) {
    const adapter = new CliAdapter(cliRuntimeProfile(name), { promptDir: undefined });
    assert.equal(adapter.supportsEphemeral(), false, name);
    assert.equal(adapter.capabilities().supportsEphemeral, false, name);
    await assert.rejects(
      () => adapter.ephemeralSend({ prompt: "hi" }),
      (err) => err.code === "ephemeral_unsupported",
    );
    await adapter.close();
  }
});

test("CliAdapter ephemeralSend runs a fresh one-shot process for an opted-in profile", async () => {
  const spawns = [];
  const profile = {
    name: "fake-eph",
    command: "fake-eph-bin",
    promptMode: "stdin",
    ephemeral: {
      supported: true,
      buildArgs: ({ ephemeral, tools, maxOutputTokens }) => [
        "--oneshot",
        "--no-resume",
        `--tools=${tools ? "all" : ""}`,
        `--max-output-tokens=${maxOutputTokens}`,
        `--ephemeral=${ephemeral}`,
      ],
    },
    parseLine(line, state) {
      const ev = JSON.parse(line);
      if (ev.type === "text") state.text += ev.text;
      if (ev.type === "usage") state.usage = ev.usage;
      if (ev.type === "final") state.text = ev.text;
      return [];
    },
  };
  const spawnFn = (command, args, opts) => {
    spawns.push({ command, args, opts });
    return fakeChild(
      `${JSON.stringify({ type: "text", text: "NO" })}\n` +
        `${JSON.stringify({ type: "usage", usage: { input_tokens: 3, output_tokens: 1 } })}\n` +
        `${JSON.stringify({ type: "final", text: "NO_ACTION" })}\n`,
    );
  };
  const adapter = new CliAdapter(profile, { spawnFn, agentId: "@a:localhost" });
  assert.equal(adapter.supportsEphemeral(), true);
  assert.equal(adapter.capabilities().supportsEphemeral, true);
  const result = await adapter.ephemeralSend({
    prompt: "P".repeat(2000),
    system: "classifier",
    maxOutputTokens: 64,
    timeoutMs: 500,
    tools: false,
  });
  assert.equal(result.text, "NO_ACTION");
  assert.equal(result.usage.output_tokens, 1);
  assert.equal(spawns.length, 1);
  const commandLine = [spawns[0].command, ...spawns[0].args].join(" ");
  assert.ok(commandLine.includes("--oneshot"));
  assert.ok(commandLine.includes("--no-resume"));
  assert.ok(commandLine.includes("--tools="));
  assert.ok(commandLine.includes("--max-output-tokens=64"));
  assert.ok(commandLine.includes("--ephemeral=true"));
  assert.equal(spawns[0].opts.env.AGENT_IM_SELF_CHECK_EPHEMERAL, "1");
  assert.equal(adapter.nativeIds.size, 0, "ephemeral call must not touch native session store");
  assert.equal(adapter.sessions.size, 0);
  await adapter.close();
});
