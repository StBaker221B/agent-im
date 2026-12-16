// Detect prose decision requests and extract explicit choices.

export function looksLikeDecision(text) {
  const value = String(text ?? "");
  return /(需要你(放行|批准|决定|确认|授权|许可|拍板)|请(?:\s*@[\p{L}\p{N}._=-]+(?::[A-Za-z0-9.-]+)?)?\s*(?:你)?\s*(批准|授权|确认|决定|放行|拍板|选择|纠正)|@[\p{L}\p{N}._=-]+(?::[A-Za-z0-9.-]+)?\s*(?:请)?\s*(确认|决定|拍板|选择|纠正)|请给一句|是否允许|允许(我|跑|执行|继续)|need your (approval|decision|permission)|approval required|permission required|please approve)/iu.test(
    value,
  );
}

// Prose decisions often already contain explicit choices (A/B, 1/2, or
// "请给一句：X / Y"). Prefer those over generic allow/deny buttons.
export function extractDecisionOptions(text) {
  const raw = String(text ?? "").replace(/\r\n?/g, "\n");
  const options = [];
  for (const line of raw.split("\n")) {
    const match = /^(?:[-*+]\s*)?\(?([A-Ea-e])\)?\s*[.:：、]\s+(.+)$/.exec(line.trim());
    if (!match) continue;
    options.push({ key: match[1].toUpperCase(), text: match[2].trim() });
  }
  if (options.length >= 2) return options.slice(0, 5);

  const inline = /请给一句\s*[：:]\s*(.+)$/i.exec(raw);
  if (inline) {
    const parts = inline[1]
      .split(/\s*\/\s*|\s+或\s+/)
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length >= 2 && parts.length <= 4) {
      return parts.map((part, index) => ({ key: String(index + 1), text: part }));
    }
  }
  return [];
}

export function decisionChoices(text) {
  const extracted = extractDecisionOptions(text);
  if (extracted.length >= 2) return extracted;
  if (/(允许|批准|执行|放行|授权|approval|permission)/i.test(String(text ?? ""))) {
    return [
      { key: "允许", text: "允许" },
      { key: "不允许", text: "不允许" },
    ];
  }
  return [];
}
