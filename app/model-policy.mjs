// Shared agent model policy validation. Keep this pure so createAgent and
// updateAgent (and unit tests) use the exact same rules without side effects.

export const FORBIDDEN_AGENT_MODEL_PREFIX = "deepseek-v4-pro";

export function normalizeAgentModel(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text || null;
}

export function isForbiddenAgentModel(value) {
  const normalized = normalizeAgentModel(value);
  if (!normalized) return false;
  const lower = normalized.toLowerCase();
  const modelName = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
  return modelName.startsWith(FORBIDDEN_AGENT_MODEL_PREFIX);
}

export function validateAgentModel(value) {
  const model = normalizeAgentModel(value);
  if (model && isForbiddenAgentModel(model)) {
    return {
      ok: false,
      model,
      error: `model "${model}" is not allowed (forbidden model: ${FORBIDDEN_AGENT_MODEL_PREFIX}); use deepseek-flash or another allowed model`,
    };
  }
  return { ok: true, model };
}
