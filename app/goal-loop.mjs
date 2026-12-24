// Minimal local single-agent goal loop state machine + prompt/control parser.
// No org/hub layer: callers run the runner on the host that owns the agent.

import { normalizeGoalLoop } from "./goals.mjs";

const MAX_MARKER_TEXT = 4000;
const DEFAULT_ITERATION_TIMEOUT_MS = 5 * 60_000;

export function parseGoalControl(text) {
  const raw = String(text ?? "");
  const pick = (name) => {
    const re = new RegExp(`(?:^|\\n)\\s*(?:>|#)?\\s*${name}\\s*:\\s*([^\\n]+)`, "i");
    const m = re.exec(raw);
    return m ? m[1].trim().slice(0, MAX_MARKER_TEXT) : null;
  };
  const waitRaw = pick("GOAL_WAIT");
  let waitMs = null;
  if (waitRaw !== null) {
    const n = Number(String(waitRaw).replace(/ms$/i, "").trim());
    if (Number.isFinite(n) && n >= 0) waitMs = Math.trunc(n);
  }
  return {
    checkpoint: pick("GOAL_CHECKPOINT"),
    next: pick("GOAL_NEXT"),
    waitMs,
    done: pick("GOAL_DONE"),
    blocked: pick("GOAL_BLOCKED"),
    askHuman: pick("ASK_HUMAN"),
  };
}

export function goalLoopPrompt(goal, { verification = false } = {}) {
  const loop = normalizeGoalLoop(goal?.loop);
  const lines = [
    verification ? "[目标验收复核]" : "[自主目标迭代]",
    `目标：${goal?.title ?? ""}`,
    goal?.description ? `描述：${goal.description}` : null,
    goal?.acceptance ? `验收标准：${goal.acceptance}` : null,
    `当前轮次：${Number(goal?.iteration) || 0}/${loop.maxIterations}`,
    goal?.lastCheckpoint ? `上轮 checkpoint：${goal.lastCheckpoint}` : "上轮 checkpoint：无",
    goal?.lastEvidence?.length ? `已有证据：${goal.lastEvidence.join("; ")}` : null,
    goal?.noProgressRounds ? `连续无进展轮数：${goal.noProgressRounds}` : null,
    "",
    verification
      ? "请只依据验收标准核对已有证据：满足则输出 `GOAL_DONE: <证据>`；不满足则输出 `GOAL_CHECKPOINT: <缺失项>` 并给出 `GOAL_NEXT: <下一步>`。"
      : "本轮只做一个可验证的推进步骤。完成后用以下控制行汇报：`GOAL_CHECKPOINT: <进展/结论>`，可选 `GOAL_NEXT: <下一步>`、`GOAL_WAIT: <毫秒>`；全部验收满足才输出 `GOAL_DONE: <证据>`；需要人类决策/外部资源输出 `GOAL_BLOCKED: <原因>` 或 `ASK_HUMAN: <问题>`。不要空转或复述。",
  ];
  return lines.filter((line) => line !== null).join("\n");
}

export function selectDueGoalLoops(goals = [], now = Date.now()) {
  const at = Number(now) || Date.now();
  return (goals ?? [])
    .filter((goal) => goal && goal.status === "active" && goal.scope !== "room")
    .filter((goal) => goal.agentId && goal.loop?.enabled === true)
    .filter((goal) => ["idle", "executing", "verifying"].includes(goal.state ?? "idle"))
    .filter((goal) => {
      const next = goal.nextWakeAt ? Date.parse(goal.nextWakeAt) : NaN;
      return !Number.isFinite(next) || next <= at;
    })
    .sort(
      (a, b) =>
        Number(b.priority || 0) - Number(a.priority || 0) ||
        String(a.createdAt || "").localeCompare(String(b.createdAt || "")),
    );
}

export function applyGoalTurn(goal, text, { now = Date.now(), tokens = 0, durationMs = 0 } = {}) {
  const at = Number(now) || Date.now();
  const iso = new Date(at).toISOString();
  const loop = normalizeGoalLoop(goal?.loop);
  const ctl = parseGoalControl(text);
  const beforeState = goal?.state ?? "idle";
  const verification =
    beforeState === "verifying" || Boolean(goal?.stallReason === "awaiting_self_verification");
  const iteration = Math.max(0, Number(goal?.iteration) || 0);
  const startedAt = goal?.lastProgressAt ? Date.parse(goal.lastProgressAt) : NaN;
  const startAt = Number.isFinite(startedAt) ? startedAt : Date.parse(goal?.createdAt ?? "") || at;
  const totalTokens = (Number(goal?.usedTokens) || 0) + Math.max(0, Number(tokens) || 0);
  const totalDuration = (Number(goal?.usedDurationMs) || 0) + Math.max(0, Number(durationMs) || 0);
  const next = {
    ...goal,
    loop,
    iteration: iteration + 1,
    lastIterationAt: iso,
    usedTokens: totalTokens,
    usedDurationMs: totalDuration,
    updatedAt: iso,
  };
  const run = {
    goalId: goal?.id ?? null,
    iteration: next.iteration,
    startedAt: new Date(at).toISOString(),
    finishedAt: iso,
    checkpoint: ctl.checkpoint ?? goal?.lastCheckpoint ?? null,
    nextPlan: ctl.next,
    evidence: ctl.done ? [ctl.done] : [],
    tokens: Math.max(0, Number(tokens) || 0),
    durationMs: Math.max(0, Number(durationMs) || 0),
  };
  if (ctl.blocked || ctl.askHuman) {
    next.state = "waiting_human";
    next.stallReason = ctl.blocked ?? ctl.askHuman;
    next.nextWakeAt = null;
    run.status = "blocked";
    return { goal: next, run, control: ctl };
  }
  if (ctl.done) {
    next.lastCheckpoint = ctl.done;
    next.lastEvidence = [...new Set([...(next.lastEvidence ?? []), ctl.done])].slice(-50);
    if (!loop.requireVerification || verification) {
      next.state = "done";
      next.status = "done";
      next.stopReason = verification ? "verified" : "done";
      next.nextWakeAt = null;
      run.status = "done";
      return { goal: next, run, control: ctl };
    }
    if (loop.verifier === "owner") {
      next.state = "waiting_human";
      next.stallReason = "awaiting_owner_verification";
      next.nextWakeAt = null;
      run.status = "done";
      return { goal: next, run, control: ctl };
    }
    next.state = "verifying";
    next.stallReason = null;
    const wait = loop.minIntervalMs;
    next.nextWakeAt = new Date(at + wait).toISOString();
    run.status = "succeeded";
    run.nextWakeAt = next.nextWakeAt;
    return { goal: next, run, control: ctl };
  }
  if (verification) {
    // Failed self-verification: treat missing acceptance as no progress toward done.
    next.state = "executing";
  }
  const checkpoint = ctl.checkpoint ?? null;
  const changed = Boolean(checkpoint && checkpoint !== (goal?.lastCheckpoint ?? null));
  const hasWork = changed || Boolean(ctl.next);
  if (checkpoint) next.lastCheckpoint = checkpoint;
  if (hasWork) {
    next.noProgressRounds = 0;
    next.lastProgressAt = iso;
  } else {
    next.noProgressRounds = (Number(goal?.noProgressRounds) || 0) + 1;
  }
  if (next.noProgressRounds >= loop.maxNoProgressRounds) {
    next.state = "waiting_human";
    next.stallReason = "no_progress";
    next.stopReason = "no_progress";
    next.nextWakeAt = null;
    run.status = "no_progress";
    return { goal: next, run, control: ctl };
  }
  if (next.iteration >= loop.maxIterations) {
    next.state = "failed";
    next.stopReason = "max_iterations";
    next.nextWakeAt = null;
    run.status = "failed";
    return { goal: next, run, control: ctl };
  }
  if (totalTokens > loop.maxTokens) {
    next.state = "failed";
    next.stopReason = "max_tokens";
    next.nextWakeAt = null;
    run.status = "failed";
    return { goal: next, run, control: ctl };
  }
  if (totalDuration > loop.maxDurationMs || at - startAt > loop.maxDurationMs) {
    next.state = "failed";
    next.stopReason = "max_duration";
    next.nextWakeAt = null;
    run.status = "failed";
    return { goal: next, run, control: ctl };
  }
  const base = ctl.waitMs !== null && ctl.waitMs > 0 ? ctl.waitMs : loop.minIntervalMs;
  const backoff = hasWork
    ? base
    : Math.min(loop.maxIntervalMs, base * 2 ** Math.min(6, next.noProgressRounds));
  const wait = Math.max(loop.minIntervalMs, Math.min(loop.maxIntervalMs, backoff));
  next.state = hasWork ? "executing" : "idle";
  next.stallReason = null;
  next.nextWakeAt = new Date(at + wait).toISOString();
  run.status = hasWork ? "succeeded" : "no_progress";
  run.nextWakeAt = next.nextWakeAt;
  return { goal: next, run, control: ctl };
}

export class GoalLoopRunner {
  constructor({
    store,
    wake,
    audit = null,
    now = Date.now,
    intervalMs = 1000,
    iterationTimeoutMs = DEFAULT_ITERATION_TIMEOUT_MS,
  } = {}) {
    this.iterationTimeoutMs = Math.max(10_000, Number(iterationTimeoutMs) || DEFAULT_ITERATION_TIMEOUT_MS);
    if (!store || typeof store.list !== "function") throw new Error("GoalLoopRunner requires a goal store");
    if (typeof wake !== "function") throw new Error("GoalLoopRunner requires wake(goal, prompt)");
    this.store = store;
    this.wake = wake;
    this.audit = typeof audit === "function" ? audit : null;
    this.now = now;
    this.intervalMs = Math.max(200, Number(intervalMs) || 1000);
    this.running = new Set();
    this.pending = new Map();
    this.timer = null;
  }

  isRunning(goalId) {
    return this.running.has(goalId);
  }

  #expirePending(now) {
    for (const [goalId, info] of this.pending.entries()) {
      const goal = this.store.get(goalId);
      if (!goal || goal.status !== "active") {
        this.pending.delete(goalId);
        this.running.delete(goalId);
        continue;
      }
      const timeout = Math.min(
        Number(info.loop?.maxDurationMs) || 30 * 60_000,
        Math.max(30_000, Number(this.iterationTimeoutMs) || DEFAULT_ITERATION_TIMEOUT_MS),
      );
      if (now - info.startedAt < timeout) continue;
      this.pending.delete(goalId);
      this.running.delete(goalId);
      this.store.update(goalId, {
        state: "waiting_human",
        stallReason: "iteration_timeout",
        nextWakeAt: null,
      });
      this.audit?.({ kind: "goal_iteration_timeout", goalId, agentId: goal.agentId, result: "timeout" });
    }
  }

  async tick() {
    const now = this.now();
    this.#expirePending(now);
    const due = selectDueGoalLoops(this.store.list({ status: "active" }), now);
    const started = [];
    for (const goal of due) {
      if (this.running.has(goal.id)) continue;
      if (!goal.agentId) continue;
      const verification = goal.state === "verifying";
      const prompt = goalLoopPrompt(goal, { verification });
      this.running.add(goal.id);
      this.pending.set(goal.id, { startedAt: now, loop: goal.loop ?? {} });
      const nextState = verification ? "verifying" : "executing";
      this.store.update(goal.id, { state: nextState });
      this.audit?.({
        kind: "goal_iteration_start",
        goalId: goal.id,
        agentId: goal.agentId,
        iteration: Number(goal.iteration) || 0,
        verification,
        result: "ok",
      });
      started.push(goal.id);
      try {
        await this.wake({ ...goal, state: nextState }, prompt, { verification });
      } catch (err) {
        this.running.delete(goal.id);
        this.pending.delete(goal.id);
        this.audit?.({
          kind: "goal_iteration_wake_failed",
          goalId: goal.id,
          error: String(err?.message ?? err).slice(0, 200),
          result: "failed",
        });
        this.store.update(goal.id, { state: "waiting_human", stallReason: "wake_failed", nextWakeAt: null });
      }
    }
    return started;
  }

  complete(goalId, text, { tokens = 0, durationMs = 0 } = {}) {
    const goal = this.store.get(goalId);
    this.running.delete(goalId);
    this.pending.delete(goalId);
    if (!goal || goal.status !== "active") return null;
    const { goal: next, run } = applyGoalTurn(goal, text, { now: this.now(), tokens, durationMs });
    this.store.update(goalId, next);
    this.audit?.({
      kind: "goal_iteration_end",
      goalId,
      state: next.state,
      status: run.status,
      iteration: next.iteration,
      result: run.status,
    });
    return run;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch(() => {});
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
