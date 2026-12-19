// Context lifecycle guard: when a turn ends near the model's context limit,
// write a handoff snapshot and start a fresh session instead of silently
// letting the next turn overflow. Pure decision logic, tested without a model.

export const DEFAULT_AUTO_HANDOFF_PERCENT = 0.75;
export const DEFAULT_AUTO_HANDOFF_COOLDOWN_MS = 30 * 60_000;
export const DEFAULT_CONTEXT_WINDOW = 200_000;

// Conservative per-model windows; an explicit agent.contextWindow always wins.
const MODEL_WINDOWS = [
  { match: /claude-(opus|sonnet)-4|claude-3[-.]7|claude-3[-.]5/i, window: 200_000 },
  { match: /deepseek/i, window: 128_000 },
  { match: /gpt-5|codex/i, window: 272_000 },
  { match: /o3|o4/i, window: 200_000 },
];

export function contextWindowForModel(model, { fallback = DEFAULT_CONTEXT_WINDOW } = {}) {
  const name = String(model ?? "").trim();
  if (!name) return fallback;
  for (const row of MODEL_WINDOWS) {
    if (row.match.test(name)) return row.window;
  }
  return fallback;
}
// Runtime-agnostic session rotation is opt-in. Long-running deployments should
// not be rotated by an arbitrary turn/age cap; context usage drives handoff.
// Set `agent.maxSessionTurns` or `agent.maxSessionAgeMs` to enable a fallback.
export const DEFAULT_MAX_SESSION_TURNS = 0;
export const DEFAULT_MAX_SESSION_AGE_MS = 0;

export function contextPercentOf(usage, contextWindow) {
  const window = Number(contextWindow) || 0;
  const tokens = Number(usage?.input_tokens ?? usage?.inputTokens ?? 0) || 0;
  if (window <= 0 || tokens <= 0) return null;
  return Math.min(1, tokens / window);
}

/**
 * Generic session rotation for every runtime: turn count or wall-clock age is
 * a proxy for context growth when a runtime does not report comparable tokens.
 * @returns {{due: boolean, reason: string|null, turns: number, ageMs: number}}
 */
export function sessionRotationDecision({ agent, turns = 0, ageMs = 0 } = {}) {
  const maxTurns = Number(agent?.maxSessionTurns) || DEFAULT_MAX_SESSION_TURNS;
  const maxAgeMs = Number(agent?.maxSessionAgeMs) || DEFAULT_MAX_SESSION_AGE_MS;
  if (!agent || agent.autoHandoff === false) {
    return { due: false, reason: null, turns, ageMs };
  }
  if (maxTurns > 0 && turns >= maxTurns) {
    return { due: true, reason: "max_session_turns", turns, ageMs };
  }
  if (maxAgeMs > 0 && ageMs >= maxAgeMs) {
    return { due: true, reason: "max_session_age", turns, ageMs };
  }
  return { due: false, reason: null, turns, ageMs };
}

/** @returns {{due: boolean, percent: number|null, threshold: number}} */
export function autoHandoffDecision({
  agent,
  usage,
  now = Date.now(),
  lastAt = 0,
  cooldownMs = DEFAULT_AUTO_HANDOFF_COOLDOWN_MS,
} = {}) {
  const threshold = Number(agent?.autoHandoffPercent) || DEFAULT_AUTO_HANDOFF_PERCENT;
  const percent = contextPercentOf(usage, agent?.contextWindow);
  if (!agent || agent.autoHandoff === false) return { due: false, percent, threshold };
  if (percent === null) return { due: false, percent, threshold };
  if (percent < threshold) return { due: false, percent, threshold };
  if (lastAt && now - lastAt < cooldownMs) return { due: false, percent, threshold };
  return { due: true, percent, threshold };
}
