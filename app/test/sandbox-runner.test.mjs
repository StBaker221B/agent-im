import test from "node:test";
import assert from "node:assert/strict";
import { buildDockerArgs } from "../sandbox-runner.mjs";

test("docker sandbox args lock down network, root fs, env and resources", () => {
  const argv = buildDockerArgs({
    image: "agent-im-runner:latest",
    workspace: "/tmp/ws",
    command: "claude",
    args: ["-p", "hello"],
    env: { HOME: "/workspace", FOO: "bar" },
  });
  assert.deepEqual(argv.slice(0, 3), ["run", "--rm", "-i"]);
  assert.ok(argv.includes("--network=none"));
  assert.ok(argv.includes("--read-only"));
  assert.ok(argv.includes("--security-opt=no-new-privileges"));
  assert.ok(argv.includes("/tmp/ws:/workspace"));
  assert.deepEqual(argv.slice(-8), [
    "-e",
    "HOME=/workspace",
    "-e",
    "FOO=bar",
    "agent-im-runner:latest",
    "claude",
    "-p",
    "hello",
  ]);
  assert.ok(argv.includes("--pids-limit=256"));
  assert.ok(argv.includes("--memory=2048m"));
  assert.ok(argv.includes("--cpus=2"));
  assert.ok(!argv.includes("--privileged"));
});

test("docker sandbox args reject bad env keys and missing inputs", () => {
  assert.throws(
    () =>
      buildDockerArgs({
        image: "x",
        workspace: "/w",
        command: "claude",
        env: { "bad-key": "x" },
      }),
    /bad env key/,
  );
  assert.throws(() => buildDockerArgs({ workspace: "/w", command: "c" }), /image is required/);
  assert.throws(() => buildDockerArgs({ image: "i", command: "c" }), /workspace is required/);
  assert.throws(() => buildDockerArgs({ image: "i", workspace: "/w" }), /command is required/);
});
