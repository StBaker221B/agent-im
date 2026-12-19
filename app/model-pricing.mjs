// Model price table for non-Claude runtimes.
//
// Source: DeepSeek API docs (2026-11-25):
// https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
// Prices are CNY per 1M tokens. Peak hours are Beijing time Mon-Fri
// 09:00-12:00 and 14:00-18:00; all other times are off-peak (half price).
// Chinese public holidays are not handled here (documented limitation).

export const DEFAULT_USD_CNY = 7.2;

const CNY_PER_MILLION = {
  "deepseek-flash": {
    cacheHit: { peak: 0.04, offPeak: 0.02 },
    cacheMiss: { peak: 2, offPeak: 1 },
    output: { peak: 8, offPeak: 4 },
  },
  "deepseek-v4-pro": {
    cacheHit: { peak: 0.3, offPeak: 0.15 },
    cacheMiss: { peak: 9, offPeak: 4.5 },
    output: { peak: 27, offPeak: 13.5 },
  },
};

const ALIASES = {
  "deepseek-v4-flash": "deepseek-flash",
  "deepseek-v4-flash-vision-exp": "deepseek-flash",
};

export function resolveModel(model) {
  const key = String(model ?? "")
    .trim()
    .toLowerCase();
  return ALIASES[key] ?? (CNY_PER_MILLION[key] ? key : null);
}

export function isPeakTime(at = new Date()) {
  const beijing = new Date(at.getTime() + 8 * 60 * 60 * 1000);
  const day = beijing.getUTCDay(); // 0 Sun .. 6 Sat
  if (day === 0 || day === 6) return false;
  const hour = beijing.getUTCHours() + beijing.getUTCMinutes() / 60;
  return (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18);
}

function tokenCount(usage, keys) {
  for (const key of keys) {
    const value = Number(usage?.[key]);
    if (Number.isFinite(value) && value > 0) return value;
  }
  return 0;
}

/**
 * Estimate CNY/USD for one usage record. Returns null for unknown models.
 * `model` may be an alias; `at` defaults to now.
 */
export function estimateCost({ model, usage, at = new Date(), usdCny = DEFAULT_USD_CNY }) {
  const resolved = resolveModel(model);
  if (!resolved) return null;
  const peak = isPeakTime(at);
  const period = peak ? "peak" : "offPeak";
  const table = CNY_PER_MILLION[resolved];
  const cacheHit = tokenCount(usage, [
    "cache_read_input_tokens",
    "prompt_cache_hit_tokens",
    "cached_input_tokens",
  ]);
  const cacheCreation = tokenCount(usage, ["cache_creation_input_tokens", "cacheCreationInputTokens"]);
  const output = tokenCount(usage, ["output_tokens", "completion_tokens"]);
  let cacheMiss;
  if (usage && usage.uncached_input_tokens !== undefined && usage.uncached_input_tokens !== null) {
    const value = Number(usage.uncached_input_tokens);
    cacheMiss = Number.isFinite(value) && value >= 0 ? value : 0;
  } else if (
    usage &&
    usage.prompt_cache_miss_tokens !== undefined &&
    usage.prompt_cache_miss_tokens !== null
  ) {
    cacheMiss = Number(usage.prompt_cache_miss_tokens) || 0;
  } else if (
    usage &&
    usage.cached_input_tokens !== undefined &&
    usage.cache_read_input_tokens === undefined
  ) {
    // Legacy Codex/OpenAI raw usage: input_tokens includes cached tokens.
    cacheMiss = Math.max(0, tokenCount(usage, ["input_tokens", "prompt_tokens"]) - cacheHit);
  } else if (usage && usage.cache_read_input_tokens !== undefined) {
    // Legacy Claude raw usage: input_tokens excludes cache_read.
    cacheMiss = tokenCount(usage, ["input_tokens", "prompt_tokens"]) + cacheCreation;
  } else {
    cacheMiss = tokenCount(usage, ["input_tokens", "prompt_tokens"]);
  }
  const cny =
    (cacheHit / 1_000_000) * table.cacheHit[period] +
    (cacheMiss / 1_000_000) * table.cacheMiss[period] +
    (output / 1_000_000) * table.output[period];
  const rate = Number(usdCny) > 0 ? Number(usdCny) : DEFAULT_USD_CNY;
  return {
    model: resolved,
    peak,
    cny,
    usd: cny / rate,
    assumed: true,
  };
}

export function defaultModelForRuntime(runtime, env = process.env) {
  if (["claude"].includes(runtime)) return null;
  if (["codex", "hermes", "openclaw", "dsh"].includes(runtime)) {
    return String(env.AGENT_IM_DEFAULT_MODEL ?? "").trim() || null;
  }
  return null;
}
