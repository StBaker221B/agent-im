import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  appendFileSync,
  existsSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MemoryBroker,
  SharedMemoryStore,
  buildTurnMemoryEntries,
  MEMORY_LIMITS,
} from "../agent-shared-memory.mjs";

const AGENT = "@agent:fake";

function tempHome(t) {
  const home = mkdtempSync(join(tmpdir(), "agent-im-memory-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function brokerFor(t, home, options = {}) {
  const auditEvents = [];
  const broker = new MemoryBroker({
    agentHomeFor: (agentId) => (agentId === AGENT ? home : null),
    audit: { write: (entry) => auditEvents.push(entry) },
    autoRetry: false,
    ...options,
  });
  t.after(() => broker.close());
  return { broker, auditEvents };
}

test("memory-duplicate-delivery-single-commit", async (t) => {
  const home = tempHome(t);
  const { broker, auditEvents } = brokerFor(t, home);
  const payload = {
    agentId: AGENT,
    turnId: "turn-dup-1",
    laneKey: `${AGENT}|!a:fake|main`,
    roomId: "!a:fake",
    threadId: "main",
    replyText: "已完成 info1\nMEMORY: fact | key1 | info1",
  };
  const [first, second, third] = await Promise.all([
    broker.commitTurn(payload),
    broker.commitTurn(payload),
    broker.commitTurn(payload),
  ]);
  const statuses = [first.status, second.status, third.status].sort();
  assert.deepEqual(statuses, ["committed", "duplicate", "duplicate"]);
  const store = broker.storeFor(AGENT);
  const logLines = readFileSync(store.logPath, "utf8").trim().split("\n").filter(Boolean);
  assert.equal(logLines.length, 1);
  assert.equal(store.snapshot().memoryVersion, 1);
  const committedAudits = auditEvents.filter((entry) => entry.kind === "memory_committed");
  assert.equal(committedAudits.length, 1);
  assert.equal(committedAudits[0].turnId, "turn-dup-1");
  // A later distinct turn still appends with the next seq (idempotency is per turn).
  const next = await broker.commitTurn({
    ...payload,
    turnId: "turn-dup-2",
    replyText: "MEMORY: decision | k2 | info2",
  });
  assert.equal(next.status, "committed");
  assert.deepEqual(next.seqs, [2]);
  assert.equal(next.memoryVersion, 2);
});

test("memory-reply-sent-commit-failed-retry", async (t) => {
  const home = tempHome(t);
  const { broker, auditEvents } = brokerFor(t, home);
  let replyCount = 0; // reply is sent outside the broker once, before commit
  replyCount += 1;
  const store = broker.storeFor(AGENT);
  const originalCommit = store.commit.bind(store);
  let failures = 1;
  store.commit = (payload) => {
    if (failures > 0) {
      failures -= 1;
      throw new Error("simulated disk full");
    }
    return originalCommit(payload);
  };
  const payload = {
    agentId: AGENT,
    turnId: "turn-retry-1",
    laneKey: `${AGENT}|!a:fake|main`,
    roomId: "!a:fake",
    replyText: "已完成 info1\nMEMORY: fact | key1 | info1",
  };
  const pending = await broker.commitTurn(payload);
  assert.equal(pending.status, "pending");
  assert.equal(pending.attempts, 1);
  assert.equal(broker.pendingCount(), 1);
  assert.equal(replyCount, 1);
  assert.equal(auditEvents.filter((entry) => entry.kind === "memory_commit_failed").length, 1);
  assert.equal(store.snapshot().memoryVersion, 0);
  assert.equal(store.hasCommit("turn-retry-1"), false);

  const flushed = await broker.flushPending();
  assert.equal(flushed[0].status, "committed");
  assert.equal(broker.pendingCount(), 0);
  assert.equal(replyCount, 1);
  assert.equal(store.snapshot().memoryVersion, 1);
  const duplicate = await broker.commitTurn(payload);
  assert.equal(duplicate.status, "duplicate");
  assert.equal(store.entries.length, 1);
  assert.equal(auditEvents.filter((entry) => entry.kind === "memory_committed").length, 1);
  assert.equal(auditEvents.filter((entry) => entry.kind === "memory_commit_recovered").length, 1);
});

test("memory-crash-append-or-rename-recovers", (t) => {
  const home = tempHome(t);
  const dir = join(home, "memory");
  const auditEvents = [];
  const store = new SharedMemoryStore(dir, {
    audit: (entry) => auditEvents.push(entry),
  });
  store.commit({
    agentId: AGENT,
    turnId: "turn-crash-1",
    laneKey: "lane-a",
    entries: [{ kind: "fact", key: "key1", summary: "info1", refs: {} }],
  });
  store.commit({
    agentId: AGENT,
    turnId: "turn-crash-2",
    laneKey: "lane-b",
    entries: [{ kind: "profile", key: "displayName", summary: "新名字", refs: {} }],
  });
  assert.equal(store.version, 2);
  // Simulate an append crash mid-line and a crash during profile rename.
  appendFileSync(store.logPath, '{"seq":3,"prevSeq":2,"kind":"fact"');
  unlinkSync(store.profilePath);
  writeFileSync(`${store.profilePath}.tmp-99999-1`, '{"broken":');
  const reloaded = new SharedMemoryStore(dir, {
    audit: (entry) => auditEvents.push(entry),
  }).load();
  assert.equal(reloaded.mode, "recovered");
  assert.equal(reloaded.version, 2);
  assert.equal(reloaded.entries.length, 2);
  assert.equal(reloaded.snapshot().profile.displayName, "新名字");
  assert.equal(
    readdirSync(dir).some((name) => name.startsWith("profile.json.tmp")),
    false,
  );
  assert.equal(
    auditEvents.some((entry) => entry.kind === "memory_recovered" && entry.reason === "partial_append_tail"),
    true,
  );
  // The repaired log continues with the next seq.
  const next = reloaded.commit({
    agentId: AGENT,
    turnId: "turn-crash-3",
    laneKey: "lane-a",
    entries: [{ kind: "fact", key: "key2", summary: "info2", refs: {} }],
  });
  assert.equal(next.status, "committed");
  assert.deepEqual(next.seqs, [3]);
  const reloadedAgain = new SharedMemoryStore(dir).load();
  assert.equal(reloadedAgain.version, 3);
  assert.equal(reloadedAgain.mode, "normal");
});

test("memory-corrupt-fail-closed", (t) => {
  const home = tempHome(t);
  const dir = join(home, "memory");
  const auditEvents = [];
  let now = 1_800_000_000_000;
  const store = new SharedMemoryStore(dir, {
    now: () => now,
    audit: (entry) => auditEvents.push(entry),
  });
  store.commit({
    agentId: AGENT,
    turnId: "turn-good-1",
    laneKey: "lane-a",
    entries: [{ kind: "profile", key: "displayName", summary: "原名字", refs: {} }],
  });
  const goodProfile = readFileSync(store.profilePath, "utf8");
  const originalLog = readFileSync(store.logPath, "utf8");
  // Corrupt the middle of the log and remove the snapshot (no usable restore).
  const corruptBody = `${originalLog}{"seq":2,"prevSeq":1,"kind":"fact" BROKEN}\n`;
  writeFileSync(store.logPath, corruptBody);
  rmSync(store.snapshotPath, { force: true });
  const reloaded = new SharedMemoryStore(dir, {
    now: () => now + 1000,
    audit: (entry) => auditEvents.push(entry),
  }).load();
  assert.equal(reloaded.mode, "read_only");
  assert.equal(reloaded.readOnly, true);
  assert.equal(reloaded.snapshot().readOnly, true);
  const corruptFiles = readdirSync(dir).filter((name) => name.startsWith("memory.log.jsonl.corrupt-"));
  assert.equal(corruptFiles.length, 1);
  assert.equal(readFileSync(join(dir, corruptFiles[0]), "utf8"), corruptBody);
  assert.equal(
    auditEvents.some((entry) => entry.kind === "memory_corrupt" && entry.failClosed === true),
    true,
  );
  // Fail-closed: do not overwrite profile/log or append to the corrupt log.
  const result = reloaded.commit({
    agentId: AGENT,
    turnId: "turn-pending-1",
    laneKey: "lane-b",
    entries: [{ kind: "fact", key: "key2", summary: "info2", refs: {} }],
  });
  assert.equal(result.status, "read_only_pending");
  assert.equal(readFileSync(store.profilePath, "utf8"), goodProfile);
  assert.equal(existsSync(store.logPath), false);
  const pendingLines = readFileSync(store.pendingPath, "utf8").trim().split("\n");
  assert.equal(pendingLines.length, 1);
  assert.equal(JSON.parse(pendingLines[0]).turnId, "turn-pending-1");
});

test("memory-limits-redaction-and-profile-snapshot", async (t) => {
  const home = tempHome(t);
  const { broker } = brokerFor(t, home);
  const longText = `password=supersecret token: abcdefghijklmnop ${"很长的内容".repeat(200)}`;
  const entries = buildTurnMemoryEntries({
    agentId: AGENT,
    turnId: "turn-limits-1",
    roomId: "!a:fake",
    threadId: "main",
    replyText: "",
    facts: [
      ...Array.from({ length: 30 }, (_, index) => ({ key: `k${index}`, summary: `fact ${index}` })),
      { key: "leak", summary: longText },
    ],
    decisions: [{ key: "d1", summary: "decision one" }],
    profilePatches: { displayName: "研究助手", tone: "简洁" },
  });
  assert.ok(entries.length <= MEMORY_LIMITS.maxEntriesPerTurn);
  const profileEntries = entries.filter((entry) => entry.kind === "profile");
  assert.equal(profileEntries.length, 2);
  const leaked = buildTurnMemoryEntries({
    agentId: AGENT,
    turnId: "turn-limits-leak",
    replyText: "",
    facts: [{ key: "leak", summary: longText }],
  });
  assert.equal(leaked.length, 1);
  assert.equal(/supersecret|abcdefghijklmnop/.test(leaked[0].summary), false);
  assert.ok(leaked[0].summary.includes("[redacted]"));
  assert.ok(leaked[0].summary.length <= MEMORY_LIMITS.maxEntryChars);
  const totalBytes = entries.reduce(
    (sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry), "utf8") + 1,
    0,
  );
  assert.ok(totalBytes <= MEMORY_LIMITS.maxTurnBytes);
  const result = await broker.commitTurn({
    agentId: AGENT,
    turnId: "turn-limits-1",
    laneKey: "lane-a",
    replyText: "",
    facts: entries
      .filter((entry) => entry.kind === "fact")
      .map((entry) => ({ key: entry.key, summary: entry.summary })),
    decisions: entries
      .filter((entry) => entry.kind === "decision")
      .map((entry) => ({ key: entry.key, summary: entry.summary })),
    profilePatches: { displayName: "研究助手", tone: "简洁" },
  });
  assert.equal(result.status, "committed");
  const store = broker.storeFor(AGENT);
  for (const entry of store.entries) {
    assert.ok(entry.summary.length <= MEMORY_LIMITS.maxEntryChars);
    assert.equal(/supersecret|abcdefghijklmnop/.test(entry.summary), false);
  }
  const snap = await broker.snapshot(AGENT);
  assert.equal(snap.profile.displayName, "研究助手");
  assert.ok(store.entries.some((entry) => entry.summary.includes("decision one")));
  assert.equal(snap.entries.length, MEMORY_LIMITS.recentLimit);
  assert.ok(Object.keys(snap.topics).length > 0);
});

test("memory-startup-recovery-from-audit", async (t) => {
  const home = tempHome(t);
  const auditEvents = [];
  const broker = new MemoryBroker({
    agentHomeFor: (agentId) => (agentId === AGENT ? home : null),
    audit: { write: (entry) => auditEvents.push(entry) },
    autoRetry: false,
  });
  t.after(() => broker.close());
  const auditPath = join(home, "audit.jsonl");
  writeFileSync(
    auditPath,
    [
      JSON.stringify({
        kind: "outbound",
        agentId: AGENT,
        turnId: "turn-recover-1",
        text: "已完成\nMEMORY: fact | key1 | info1",
      }),
      JSON.stringify({ kind: "memory_committed", agentId: AGENT, turnId: "turn-already-done" }),
    ].join("\n") + "\n",
  );
  const turns = [
    {
      id: "turn-recover-1",
      agentId: AGENT,
      status: "sent",
      laneKey: "lane-a",
      roomId: "!a:fake",
      threadId: "main",
    },
    {
      id: "turn-already-done",
      agentId: AGENT,
      status: "sent",
      laneKey: "lane-b",
      roomId: "!b:fake",
      threadId: "main",
    },
    {
      id: "turn-failed",
      agentId: AGENT,
      status: "failed",
      laneKey: "lane-c",
      roomId: "!c:fake",
      threadId: "main",
    },
  ];
  const first = await broker.recoverFromAudit({ turns, auditPath });
  assert.equal(first.recovered.length, 1);
  assert.equal(first.recovered[0].turnId, "turn-recover-1");
  assert.equal(first.failed.length, 0);
  const store = broker.storeFor(AGENT);
  assert.equal(store.snapshot().memoryVersion, 1);
  assert.equal(store.entries[0].summary.includes("info1"), true);
  const second = await broker.recoverFromAudit({ turns, auditPath });
  assert.equal(second.recovered.length, 0);
  assert.equal(store.snapshot().memoryVersion, 1);
});

test("memory-concurrent-seq-100-turns", async (t) => {
  const home = tempHome(t);
  const { broker } = brokerFor(t, home);
  const results = await Promise.all(
    Array.from({ length: 100 }, (_, index) =>
      broker.commitTurn({
        agentId: AGENT,
        turnId: `turn-concurrent-${index}`,
        laneKey: `${AGENT}|!room${index % 2}:fake|main`,
        roomId: `!room${index % 2}:fake`,
        replyText: `已完成\nMEMORY: fact | k${index} | info${index}`,
      }),
    ),
  );
  assert.equal(
    results.every((result) => result.status === "committed"),
    true,
  );
  const store = broker.storeFor(AGENT);
  assert.equal(store.version, 100);
  assert.deepEqual(
    store.entries.map((entry) => entry.seq),
    Array.from({ length: 100 }, (_, index) => index + 1),
  );
  for (let index = 1; index < store.entries.length; index += 1) {
    assert.equal(store.entries[index].prevSeq, store.entries[index - 1].seq);
  }
  const lines = readFileSync(store.logPath, "utf8").trim().split("\n");
  assert.equal(lines.length, 100);
  const snap = await broker.snapshot(AGENT, { limit: 12 });
  assert.equal(snap.memoryVersion, 100);
  assert.equal(snap.entries.length, 12);
});

test("memory-ingest-turn-single-entry-and-base-version", async (t) => {
  const home = tempHome(t);
  const { broker, auditEvents } = brokerFor(t, home);
  const first = await broker.ingestTurn({
    agentId: AGENT,
    turnId: "turn-bv-1",
    laneKey: `${AGENT}|!a:fake|main`,
    baseVersion: 0,
    envelope: { message: { id: "$evt-1", roomId: "!a:fake", threadId: "main" } },
    replyText: "",
    toolEvents: [{ name: "Read", input: { file_path: "C:/private/raw-transcript.txt", content: "secret" } }],
  });
  assert.equal(first.status, "committed");
  assert.equal(first.baseVersion, 0);
  assert.equal(first.baseVersionStale, false);
  const store = broker.storeFor(AGENT);
  assert.equal(store.entries.length, 1);
  assert.equal(store.entries[0].baseVersion, 0);
  assert.equal(store.entries[0].summary.includes("tools: Read"), true);
  assert.equal(store.entries[0].summary.includes("raw-transcript"), false);
  assert.equal(store.entries[0].refs.eventId, "$evt-1");
  assert.equal(store.commits.get("turn-bv-1").baseVersion, 0);

  const second = await broker.ingestTurn({
    agentId: AGENT,
    turnId: "turn-bv-2",
    laneKey: `${AGENT}|!b:fake|main`,
    baseVersion: 0,
    envelope: { message: { id: "$evt-2", roomId: "!b:fake", threadId: "main" } },
    replyText: "MEMORY: profile | displayName | 新名字",
  });
  assert.equal(second.status, "committed");
  assert.equal(second.baseVersion, 0);
  assert.equal(second.baseVersionStale, true);
  assert.equal(store.entries.at(-1).baseVersion, 0);
  assert.equal(store.commits.get("turn-bv-2").baseVersion, 0);
  assert.equal(
    auditEvents.some(
      (entry) =>
        entry.kind === "memory_committed" &&
        entry.turnId === "turn-bv-2" &&
        entry.baseVersion === 0 &&
        entry.baseVersionStale === true,
    ),
    true,
  );

  const duplicate = await broker.ingestTurn({
    agentId: AGENT,
    turnId: "turn-bv-2",
    baseVersion: 0,
    replyText: "should not append",
  });
  assert.equal(duplicate.status, "duplicate");
  assert.equal(duplicate.baseVersion, 0);
  assert.equal(store.entries.length, 2);

  broker.close();
  assert.equal(broker.isClosed(), true);
  const afterClose = await broker.ingestTurn({
    agentId: AGENT,
    turnId: "turn-after-close",
    baseVersion: 2,
    replyText: "MEMORY: fact | k | must not write",
  });
  assert.equal(afterClose.status, "skipped");
  assert.equal(afterClose.reason, "broker_closed");
  assert.equal(store.entries.length, 2);
  assert.equal(
    auditEvents.some(
      (entry) => entry.kind === "memory_commit_failed" && entry.error === "memory_broker_closed",
    ),
    true,
  );
});
