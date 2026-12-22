import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApprovalStore } from "../approvals.mjs";

function store(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agentim-approvals-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return {
    dir,
    path: join(dir, "approvals.json"),
    store: new ApprovalStore({ path: join(dir, "approvals.json"), ...options }),
  };
}

const base = {
  agentId: "@bot:localhost",
  roomId: "!room:localhost",
  tool: "PowerShell",
  risk: "high",
  requestedBy: "@admin:localhost",
};

test("create/list/get persists pending approvals", (t) => {
  const { path, store: approvals } = store(t);
  const approval = approvals.create(base);
  assert.match(approval.id, /^apr_/);
  assert.equal(approval.status, "pending");
  assert.equal(approvals.list({ status: "pending" }).length, 1);
  assert.equal(approvals.get(approval.id).tool, "PowerShell");
  const reopened = new ApprovalStore({ path });
  assert.equal(reopened.get(approval.id).status, "pending");
});

test("decide allow/deny/pause only works on pending or paused", (t) => {
  const { store: approvals } = store(t);
  const a = approvals.create(base);
  assert.throws(() => approvals.decide(a.id, { action: "maybe" }), /allow, deny or pause/);
  const allowed = approvals.decide(a.id, { action: "allow", by: "@admin:localhost", choice: ["A"] });
  assert.equal(allowed.status, "approved");
  assert.deepEqual(allowed.choice, ["A"]);
  assert.equal(approvals.decide(a.id, { action: "deny" }).status, "approved");

  const b = approvals.create({ ...base, tool: "git push" });
  assert.equal(approvals.decide(b.id, { action: "pause", reason: "need human" }).status, "paused");
  assert.equal(approvals.decide(b.id, { action: "deny", reason: "no" }).status, "denied");
});

test("allowed approval is consumed once within its validity window", (t) => {
  let clock = Date.now();
  const { path, store: approvals } = store(t, { now: () => clock });
  const approval = approvals.create(base);
  const allowed = approvals.decide(approval.id, { action: "allow", by: "@admin:localhost" });
  assert.equal(allowed.status, "approved");
  assert.equal(allowed.consumeBy, clock + 10 * 60 * 1000);

  clock += 60_000;
  const consumed = approvals.consumeApproved(base);
  assert.equal(consumed?.id, approval.id);
  assert.equal(consumed.consumedAt, new Date(clock).toISOString());
  assert.equal(approvals.consumeApproved(base), null);

  const reopened = new ApprovalStore({ path, now: () => clock });
  assert.equal(reopened.consumeApproved(base), null);
});

test("consumeApproved can target the pending hook's exact approval id", (t) => {
  let clock = Date.now();
  const { store: approvals } = store(t, { now: () => clock });
  const first = approvals.create({ ...base, waitForApproval: true });
  const second = approvals.create({ ...base, waitForApproval: true });
  approvals.decide(first.id, { action: "allow" });
  approvals.decide(second.id, { action: "allow" });

  const consumed = approvals.consumeApproved({ ...base, approvalId: first.id });
  assert.equal(consumed?.id, first.id);
  assert.equal(approvals.get(first.id).consumedAt, new Date(clock).toISOString());
  assert.equal(approvals.get(second.id).consumedAt, undefined);
  assert.equal(approvals.consumeApproved({ ...base, approvalId: second.id })?.id, second.id);
});

test("allowed approval expires after its consume window", (t) => {
  let clock = Date.now();
  const { store: approvals } = store(t, { now: () => clock });
  const approval = approvals.create(base);
  approvals.decide(approval.id, { action: "allow", consumeTtlMs: 5_000 });
  assert.equal(approval.consumeBy, clock + 5_000);

  clock += 5_001;
  assert.equal(approvals.consumeApproved(base), null);
  assert.equal(approvals.get(approval.id).status, "approved");
  assert.equal(approvals.get(approval.id).consumedAt, undefined);
});

test("legacy approved approvals without consumeBy are never consumed", (t) => {
  const { path, store: approvals } = store(t);
  const approval = approvals.create(base);
  approvals.decide(approval.id, { action: "allow" });
  const state = JSON.parse(readFileSync(path, "utf8"));
  delete state.approvals[0].consumeBy;
  writeFileSync(path, JSON.stringify(state));

  const reopened = new ApprovalStore({ path });
  assert.equal(reopened.consumeApproved(base), null);
  assert.equal(reopened.get(approval.id).status, "approved");
});

test("denied approvals are never consumable", (t) => {
  const { store: approvals } = store(t);
  const approval = approvals.create(base);
  approvals.decide(approval.id, { action: "deny" });
  assert.equal(approvals.consumeApproved(base), null);
});

test("consume expiry does not invalidate always-allow grants", (t) => {
  let clock = Date.now();
  const { store: approvals } = store(t, { now: () => clock });
  const approval = approvals.create(base);
  approvals.decide(approval.id, {
    action: "allow",
    alwaysAllow: true,
    grantTtlMs: 60 * 60 * 1000,
  });
  assert.equal(approvals.isAlwaysAllowed(base), true);

  clock += 10 * 60 * 1000 + 1;
  assert.equal(approvals.consumeApproved(base), null);
  assert.equal(approvals.isAlwaysAllowed(base), true);
  assert.equal(approvals.listGrants({ agentId: base.agentId, roomId: base.roomId }).length, 1);
});

test("timeout pauses by default and can deny when configured", (t) => {
  let clock = Date.now();
  const { store: approvals } = store(t, { now: () => clock });
  const paused = approvals.create({ ...base, timeoutMs: 1_000, timeoutAction: "pause" });
  const denied = approvals.create({ ...base, tool: "rm", timeoutMs: 1_000, timeoutAction: "deny" });
  clock += 1_001;
  assert.equal(approvals.tick(), 2);
  assert.equal(approvals.get(paused.id).status, "paused");
  assert.equal(approvals.get(denied.id).status, "denied");
  assert.equal(approvals.get(denied.id).reason, "timeout");
});

test("always allow is room+agent+tool scoped with TTL", (t) => {
  let clock = Date.now();
  const { store: approvals } = store(t, { now: () => clock });
  const approval = approvals.create(base);
  approvals.decide(approval.id, {
    action: "allow",
    alwaysAllow: true,
    grantTtlMs: 60_000,
  });
  assert.equal(approvals.isAlwaysAllowed(base), true);
  assert.equal(approvals.isAlwaysAllowed({ ...base, roomId: "!other:localhost" }), false);
  assert.equal(approvals.isAlwaysAllowed({ ...base, tool: "git push" }), false);
  clock += 60_001;
  assert.equal(approvals.isAlwaysAllowed(base), false);
});

test("multi-select options survive create/decide", (t) => {
  const { store: approvals } = store(t);
  const approval = approvals.create({ ...base, options: ["A", "B", "C"], risk: "medium" });
  const decided = approvals.decide(approval.id, { action: "allow", choice: ["A", "C"] });
  assert.deepEqual(decided.options, ["A", "B", "C"]);
  assert.deepEqual(decided.choice, ["A", "C"]);
});

test("always-allow grants can be listed and revoked", (t) => {
  const { store: approvals } = store(t);
  const approval = approvals.create(base);
  approvals.decide(approval.id, { action: "allow", alwaysAllow: true });
  assert.equal(approvals.listGrants({ agentId: base.agentId }).length, 1);
  assert.equal(approvals.revokeGrant({ agentId: base.agentId, roomId: base.roomId, tool: base.tool }), true);
  assert.equal(approvals.isAlwaysAllowed(base), false);
  assert.equal(approvals.revokeGrant({ agentId: base.agentId, roomId: base.roomId, tool: base.tool }), false);
});

test("withdraw moves pending/paused approvals to withdrawn and keeps decided ones", (t) => {
  const { path, store: approvals } = store(t);
  const pending = approvals.create(base);
  const paused = approvals.create({ ...base, tool: "Write" });
  approvals.decide(paused.id, { action: "pause" });
  const approved = approvals.create({ ...base, tool: "Edit" });
  approvals.decide(approved.id, { action: "allow", by: "@admin:localhost" });
  const denied = approvals.create({ ...base, tool: "Read" });
  approvals.decide(denied.id, { action: "deny", by: "@admin:localhost" });

  const result = approvals.withdraw({
    ids: [pending.id, paused.id, approved.id, denied.id, "apr_missing"],
    by: "@agent:localhost",
    reason: "问题已解决",
    at: 1_700_000_000_000,
  });
  assert.deepEqual(result.withdrawn.sort(), [pending.id, paused.id].sort());
  assert.deepEqual(result.alreadyDecided.sort(), [approved.id, denied.id].sort());
  assert.equal(approvals.get(pending.id).status, "withdrawn");
  assert.equal(approvals.get(pending.id).by ?? approvals.get(pending.id).decidedBy, "@agent:localhost");
  assert.equal(approvals.get(pending.id).reason, "问题已解决");
  assert.equal(approvals.get(paused.id).status, "withdrawn");
  assert.equal(approvals.get(approved.id).status, "approved");
  assert.equal(approvals.get(denied.id).status, "denied");
  assert.equal(approvals.list({ status: "pending" }).length, 0);
  assert.equal(approvals.list({ status: "paused" }).length, 0);
  assert.equal(approvals.statusCounts().withdrawn, 2);
  const reopened = new ApprovalStore({ path });
  assert.equal(reopened.get(pending.id).status, "withdrawn");
  // withdraw is idempotent; decided approvals are never rewritten by decide().
  const again = reopened.withdraw({ ids: [pending.id], by: "x", reason: "again" });
  assert.deepEqual(again, { withdrawn: [], alreadyDecided: [] });
  assert.equal(reopened.decide(pending.id, { action: "allow" }).status, "withdrawn");
});

test("decide/tick append approvals outbox only for terminal decisions", (t) => {
  let clock = 1_700_000_000_000;
  const { path, store: approvals } = store(t, { now: () => clock });
  const allowed = approvals.create(base);
  approvals.decide(allowed.id, { action: "allow", by: "@admin:localhost" });
  assert.deepEqual(approvals.outboxEntries(), [
    { op: "decision_answer", approvalId: allowed.id, at: clock, by: "@admin:localhost", status: "approved" },
  ]);
  const paused = approvals.create({ ...base, tool: "Write" });
  approvals.decide(paused.id, { action: "pause", by: "@admin:localhost" });
  assert.equal(approvals.outboxEntries().length, 1, "pause is not terminal");
  const denied = approvals.create({ ...base, tool: "Edit" });
  approvals.decide(denied.id, { action: "deny", by: "@admin:localhost" });
  assert.equal(approvals.outboxEntries().length, 2);
  const timedOut = approvals.create({ ...base, tool: "PowerShell", timeoutMs: 1_000, timeoutAction: "deny" });
  clock += 2_000;
  approvals.tick();
  const deniedEntry = approvals.outboxEntries().find((entry) => entry.approvalId === timedOut.id);
  assert.equal(deniedEntry.status, "denied");
  assert.equal(deniedEntry.by, "timeout");
  const cleared = approvals.clearOutbox([deniedEntry]);
  assert.equal(cleared, true);
  assert.equal(
    approvals.outboxEntries().some((entry) => entry.approvalId === timedOut.id),
    false,
  );
  const reopened = new ApprovalStore({ path, now: () => clock });
  assert.equal(Array.isArray(reopened.outboxEntries()), true);
});

test("legacy approvals.json normalizes outbox and decisionMessageId", (t) => {
  const { path } = store(t);
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      approvals: [
        {
          id: "apr_legacy",
          agentId: base.agentId,
          roomId: base.roomId,
          tool: "Bash",
          risk: "high",
          status: "approved",
          createdAt: new Date().toISOString(),
          expiresAt: Date.now() + 60_000,
        },
      ],
      grants: [],
    }),
  );
  const reopened = new ApprovalStore({ path });
  assert.deepEqual(reopened.outboxEntries(), []);
  assert.equal(reopened.get("apr_legacy").decisionMessageId, null);
});

test("isBlocked keeps tick from rewriting a pending approval while withdraw is pending", (t) => {
  let clock = 1_700_000_000_000;
  let blocked = true;
  const { store: approvals } = store(t, {
    now: () => clock,
    isBlocked: () => blocked,
  });
  const approval = approvals.create({ ...base, timeoutMs: 1_000, timeoutAction: "deny" });
  clock += 5_000;
  assert.equal(approvals.tick(), 0, "blocked pending approval is skipped by tick");
  assert.equal(approvals.get(approval.id).status, "pending");
  blocked = false;
  assert.equal(approvals.tick(), 1);
  assert.equal(approvals.get(approval.id).status, "denied");
  assert.equal(approvals.get(approval.id).reason, "timeout");
});

test("linkDecisionMessage stores and persists explicit card link", (t) => {
  const { path, store: approvals } = store(t);
  const approval = approvals.create(base);
  assert.equal(approval.decisionMessageId, null);
  const linked = approvals.linkDecisionMessage(approval.id, "$evt-1");
  assert.equal(linked.decisionMessageId, "$evt-1");
  const reopen = new ApprovalStore({ path });
  assert.equal(reopen.get(approval.id).decisionMessageId, "$evt-1");
  assert.equal(approvals.linkDecisionMessage("apr_missing", "$x"), null);
});
