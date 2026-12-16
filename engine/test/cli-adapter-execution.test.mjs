import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliAdapter } from "../src/cli-adapter.mjs";

test("CliAdapter spawns the turn in execution.cwd and uses the effective role", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-cli-exec-"));
  try {
    const calls = [];
    let seenReadOnly = null;
    let seenFullAccess = null;
    const profile = {
      name: "fake",
      command: process.execPath,
      shell: false,
      promptMode: "stdin",
      buildArgs: ({ role, fullAccess }) => {
        seenReadOnly = role?.readOnly;
        seenFullAccess = fullAccess;
        return ["-e", 'process.stdout.write(JSON.stringify({type:"final",text:"ok"}) + "\\n")'];
      },
      parseLine: (line) => {
        const ev = JSON.parse(line);
        return ev.type === "final" ? [{ type: "turn_end", text: ev.text }] : [];
      },
    };
    const adapter = new CliAdapter(profile, {
      agentId: "@fake:localhost",
      agentName: "fake",
      cwd: process.cwd(),
      promptDir: dir,
      fullAccess: true,
      spawnFn: (command, args, opts) => {
        calls.push(opts.cwd);
        return spawn(command, args, opts);
      },
    });
    const session = await adapter.ensureSession({ roomId: "r1", threadId: "main" });
    const events = [];
    for await (const ev of adapter.send(
      session,
      {
        message: {
          roomId: "r1",
          threadId: "main",
          sender: "human",
          senderKind: "human",
          mentions: ["fake"],
          text: "hi",
          createdAt: Date.now(),
        },
        recentMessages: [],
        attention: "direct_mention",
      },
      { cwd: dir, readOnly: true },
    )) {
      events.push(ev);
    }
    await adapter.close();
    assert.equal(calls[0], dir);
    assert.equal(seenReadOnly, true);
    assert.equal(seenFullAccess, true);
    assert.equal(events.at(-1).type, "turn_end");
    assert.equal(events.at(-1).text, "ok");
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows can hold the child's cwd briefly; the temp dir is disposable.
    }
  }
});
