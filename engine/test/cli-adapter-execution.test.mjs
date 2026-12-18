import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliAdapter, resolveWindowsCommandShim } from "../src/cli-adapter.mjs";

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

test(
  "windows npm .cmd shim is bypassed so args with embedded quotes survive",
  { skip: process.platform !== "win32" },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentim-cli-shim-"));
    try {
      const entry = join(dir, "entry.mjs");
      const shim = join(dir, "fake-cli.cmd");
      writeFileSync(
        entry,
        'process.stdout.write(JSON.stringify({type:"final",text:process.argv[2]}) + "\\n");\n',
        "utf8",
      );
      writeFileSync(shim, '@ECHO off\nnode "%dp0%\\entry.mjs" %*\n', "utf8");
      const resolved = resolveWindowsCommandShim(shim);
      assert.equal(resolved.command, process.execPath);
      assert.deepEqual(resolved.argsPrefix, [entry]);
      const quotedArg = 'hooks.PreToolUse=[{matcher=".*",command="\\"C:\\\\x y\\\\n.exe\\""}]';
      const profile = {
        name: "fake",
        command: shim,
        promptMode: "stdin",
        buildArgs: () => [quotedArg],
        parseLine: (line) => {
          const ev = JSON.parse(line);
          return ev.type === "final" ? [{ type: "turn_end", text: ev.text }] : [];
        },
      };
      const adapter = new CliAdapter(profile, {
        agentId: "@fake:localhost",
        agentName: "fake",
        cwd: dir,
        promptDir: dir,
      });
      const session = await adapter.ensureSession({ roomId: "r1", threadId: "main" });
      const events = [];
      for await (const ev of adapter.send(session, {
        message: {
          roomId: "r1",
          threadId: "main",
          sender: "human",
          senderKind: "human",
          mentions: [],
          text: "hi",
          createdAt: Date.now(),
        },
        recentMessages: [],
        attention: "direct_mention",
      })) {
        events.push(ev);
      }
      await adapter.close();
      assert.equal(events.at(-1).type, "turn_end");
      assert.equal(events.at(-1).text, quotedArg);
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // Windows may hold the child's cwd briefly; the temp dir is disposable.
      }
    }
  },
);
