// Detect prose decision requests and extract explicit choices.

export const DECISION_TTL_MS = {
  prose: 60 * 60_000,
  ask_human: 24 * 60 * 60_000,
  tool: 24 * 60 * 60_000,
};

export const TRAY_VISIBLE = 3;

export const DECISION_DISMISS_CHUNK_SIZE = 200;

const MENTION_TOKEN = "@[\\p{L}\\p{N}._=-]+(?::[A-Za-z0-9.-]+)?";

const STATUS_OPENER =
  /^(?:继续中|状态如下|已生效|已完成|现状|进度|进展|状态|结果|汇报|回报|总结|执行完毕|自测通过|测试通过|已提交|已推送|已合并|已部署|已修复|已收到|已确认|收到|完毕|完成了|DONE\b|BLOCK\b|FAIL\b|Done\b|Completed\b|Status\b)/iu;

const DESCRIPTIVE_MENTION =
  /(?:待|等待|等|由|交由|留给|需|需要|要等|仍待|尚待|还需|风险|阻塞)\s*(?:@[\p{L}\p{N}._=-]+(?::[A-Za-z0-9.-]+)?|[A-Za-z][A-Za-z0-9._=-]*)?\s*(?:确认|决定|拍板|批准|授权|放行)/u;

const CLAUSE_BOUNDARY = /[。！？!?；;]|(?<![0-9])\.(?=\s|$)/g;
const COMPLETED_AFTER_MENTION =
  /^(?:[事项工作流程检查任务进度内容问题情况项]{0,8})?[，,\s]*(?:(?:均已|均|都已经|已经|已|全部|都|基本|陆续|彻底|完全)*)(?:完成|解决|解除|结束|终止|取消|关闭|撤下|撤除|撤回|失效|清零|清空|归零|办结|了结|结清|收尾|归档|搞定|处理完(?:毕)?|处理掉|(?:处理|确认|核对|检查|审批)?完毕)/u;

const UNRESOLVED_AFTER_MENTION =
  /(?:尚未|还未|仍未|还没|没有|未完成|未处理|未解决|未清零|未结束|部分|一部分|仍在|还在|仍待|待处理|待定|待确认|正在|继续)/u;

function clauseBefore(text, index) {
  const prior = text.slice(0, index);
  let start = 0;
  CLAUSE_BOUNDARY.lastIndex = 0;
  let match;
  while ((match = CLAUSE_BOUNDARY.exec(prior))) {
    start = match.index + match[0].length;
  }
  return prior.slice(start);
}

function hasPriorNarrativeMention(text, index) {
  const clause = clauseBefore(text, index);
  const regex = new RegExp(DESCRIPTIVE_MENTION.source, "gu");
  let match;
  while ((match = regex.exec(clause))) {
    const after = clause.slice(match.index + match[0].length);
    if (COMPLETED_AFTER_MENTION.test(after) && !UNRESOLVED_AFTER_MENTION.test(after)) {
      if (match.index === regex.lastIndex) regex.lastIndex += 1;
      continue;
    }
    return true;
  }
  return false;
}

const STRONG_REQUEST_BODIES = [
  "需要你(?:放行|批准|决定|确认|授权|许可|拍板)",
  "请给一句",
  "是否允许",
  "允许(?:我|我们)(?:跑|执行|继续)",
  "need your (?:approval|decision|permission)",
  "approval required",
  "permission required",
  "please approve",
];

const DESCRIPTIVE_PREFIX = /(?:等待|交由|留给|仍待|尚待|还需|需要|要等|待|等|由|需)\s*$/u;

function stripCodeBlocksAndQuotes(text) {
  const lines = String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n");
  const kept = [];
  let fenced = false;
  let fenceChar = "";
  for (const line of lines) {
    const fence = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      const char = fence[1][0];
      if (!fenced) {
        fenced = true;
        fenceChar = char;
      } else if (char === fenceChar) {
        fenced = false;
      }
      continue;
    }
    if (fenced) continue;
    if (/^\s*>/.test(line)) continue;
    kept.push(line);
  }
  return kept.join("\n");
}

function stripOpenerMarkers(line) {
  let value = String(line ?? "").trim();
  let previous;
  do {
    previous = value;
    value = value
      .replace(/^>\s*/, "")
      .replace(/^#{1,6}\s*/, "")
      .replace(/^[-*+]\s+/, "")
      .replace(/^\*\*/, "")
      .trimStart();
    value = value.replace(new RegExp(`^${MENTION_TOKEN}\\s*`, "u"), "").trimStart();
  } while (value !== previous);
  return value.replace(/\*\*\s*$/, "").trim();
}

function findStrongRequest(text) {
  for (const body of STRONG_REQUEST_BODIES) {
    const flags = "iu";
    if (body.startsWith("允许")) {
      const regex = new RegExp(body, `${flags}g`);
      let match;
      while ((match = regex.exec(text))) {
        const before = text.slice(Math.max(0, match.index - 2), match.index);
        if (!/(?:已|已经)$/.test(before)) return match[0];
        if (match.index === regex.lastIndex) regex.lastIndex += 1;
      }
      continue;
    }
    const match = new RegExp(body, flags).exec(text);
    if (match) return match[0];
  }
  return null;
}

function findAddressedRequests(text) {
  const patterns = [
    new RegExp(
      `请\\s*(?:${MENTION_TOKEN}\\s*)?(?:你\\s*)?(?:批准|授权|确认|决定|放行|拍板|选择|纠正)`,
      "giu",
    ),
    new RegExp(`${MENTION_TOKEN}\\s*(?:请\\s*)?(?:确认|决定|拍板|选择|纠正|批准|授权|放行)`, "giu"),
  ];
  const matches = [];
  for (const regex of patterns) {
    let match;
    while ((match = regex.exec(text))) {
      const before = text.slice(Math.max(0, match.index - 8), match.index);
      matches.push({
        text: match[0],
        index: match.index,
        descriptive: DESCRIPTIVE_PREFIX.test(before),
      });
      if (match.index === regex.lastIndex) regex.lastIndex += 1;
    }
  }
  matches.sort((a, b) => a.index - b.index);
  for (const entry of matches) {
    if (entry.descriptive) continue;
    const before = text.slice(Math.max(0, entry.index - 8), entry.index);
    if (DESCRIPTIVE_PREFIX.test(before)) {
      entry.descriptive = true;
      continue;
    }
    if (hasPriorNarrativeMention(text, entry.index)) entry.descriptive = true;
  }
  return matches;
}

function stripAt(value) {
  return String(value ?? "")
    .trim()
    .replace(/^@/, "")
    .toLowerCase();
}

function idParts(value) {
  const full = stripAt(value);
  return { full, local: full.split(":")[0] };
}

function mentionMatchesId(mention, id) {
  if (id === null || id === undefined || id === "") return false;
  const mentioned = idParts(mention);
  const target = idParts(id);
  if (!mentioned.full || !target.full) return false;
  return mentioned.full === target.full || mentioned.local === target.local;
}

function iterableIds(agentIds) {
  if (!agentIds) return [];
  if (Array.isArray(agentIds) || agentIds instanceof Set) return [...agentIds];
  if (typeof agentIds.keys === "function") return [...agentIds.keys()];
  if (typeof agentIds[Symbol.iterator] === "function") return [...agentIds];
  return [];
}

function matchedTargetsAgent(matched, agentIds) {
  const ids = iterableIds(agentIds);
  if (!ids.length) return false;
  const mentions = String(matched ?? "").match(new RegExp(`@[\\p{L}\\p{N}._=-]+(?::[A-Za-z0-9.-]+)?`, "gu"));
  if (!mentions?.length) return false;
  return mentions.some((mention) => ids.some((id) => mentionMatchesId(mention, id)));
}

export function classifyProseDecision(text) {
  const cleaned = stripCodeBlocksAndQuotes(text);
  let opener = "";
  for (const line of cleaned.split("\n")) {
    if (!line.trim()) continue;
    const candidate = stripOpenerMarkers(line);
    if (candidate) {
      opener = candidate;
      break;
    }
  }
  if (opener && STATUS_OPENER.test(opener)) {
    return { kind: "status", matched: opener };
  }

  const strong = findStrongRequest(cleaned);
  if (strong) return { kind: "ask", matched: strong };

  const addressed = findAddressedRequests(cleaned);
  const askMatches = addressed.filter((entry) => !entry.descriptive);
  if (askMatches.length) {
    const withMention = askMatches.find((entry) => entry.text.includes("@"));
    const chosen = withMention ?? askMatches[0];
    return { kind: "ask", matched: chosen.text };
  }
  const descriptive = addressed.find((entry) => entry.descriptive);
  if (descriptive) return { kind: "descriptive", matched: descriptive.text };
  return { kind: "none" };
}

export function looksLikeDecision(text) {
  return classifyProseDecision(text).kind === "ask";
}

export function proseDecisionVerdict(
  message,
  { humanId = null, agentIds = [], replyParentSender = null } = {},
) {
  const classification = classifyProseDecision(message?.text);
  if (classification.kind !== "ask") {
    return { show: false, reason: classification.kind };
  }

  const firstLine =
    String(message?.text ?? "")
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .find((line) => line.trim()) ?? "";
  let rest = firstLine.trimStart();
  const leadingMentions = [];
  const leadPattern = new RegExp(`^${MENTION_TOKEN}\\s*`, "u");
  while (rest) {
    const match = leadPattern.exec(rest);
    if (!match) break;
    leadingMentions.push(match[0].trim());
    rest = rest.slice(match[0].length);
  }
  if (leadingMentions.length > 0 && leadingMentions.every((mention) => !mentionMatchesId(mention, humanId))) {
    return { show: false, reason: "to-agent" };
  }

  if (matchedTargetsAgent(classification.matched, agentIds)) {
    return { show: false, reason: "to-agent" };
  }

  if (
    message?.replyTo &&
    replyParentSender &&
    iterableIds(agentIds).some((id) => mentionMatchesId(replyParentSender, id))
  ) {
    return { show: false, reason: "reply-to-agent" };
  }

  return { show: true, reason: "ask" };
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

function compareCardsNewestFirst(a, b) {
  const timeDiff = (Number(b.message?.createdAt) || 0) - (Number(a.message?.createdAt) || 0);
  if (timeDiff !== 0) return timeDiff;
  const idA = String(a.message?.id ?? "");
  const idB = String(b.message?.id ?? "");
  return idA < idB ? -1 : idA > idB ? 1 : 0;
}

export function chunkDecisionIds(ids, size = DECISION_DISMISS_CHUNK_SIZE) {
  if (!Array.isArray(ids)) return [];
  const numeric = Number(size);
  const limit =
    Number.isFinite(numeric) && Math.floor(numeric) > 0 ? Math.floor(numeric) : DECISION_DISMISS_CHUNK_SIZE;
  const chunks = [];
  for (let index = 0; index < ids.length; index += limit) {
    chunks.push(ids.slice(index, index + limit));
  }
  return chunks;
}

export async function dismissDecisionChunks(ids, submit, { chunkSize = DECISION_DISMISS_CHUNK_SIZE } = {}) {
  const chunks = chunkDecisionIds(ids, chunkSize);
  if (typeof submit !== "function") return { ok: false, completed: 0, total: chunks.length };
  let completed = 0;
  for (const chunk of chunks) {
    let ok;
    try {
      const result = await submit(chunk);
      ok = result !== false;
    } catch {
      ok = false;
    }
    if (!ok) return { ok: false, completed, total: chunks.length };
    completed += 1;
  }
  return { ok: true, completed, total: chunks.length };
}

export function composeDecisionTray(
  cards = [],
  { now = Date.now(), ttl = DECISION_TTL_MS, visible = TRAY_VISIBLE } = {},
) {
  const list = Array.isArray(cards) ? cards.filter((card) => card?.message?.id) : [];
  const sorted = [...list].sort(compareCardsNewestFirst);
  const active = [];
  const expired = [];
  for (const card of sorted) {
    const cardTtl = Number(ttl?.[card.kind] ?? DECISION_TTL_MS.ask_human);
    const age = Number(now) - (Number(card.message.createdAt) || 0);
    if (age > cardTtl) expired.push(card);
    else active.push(card);
  }
  const limit = Math.max(0, Number(visible) || 0);
  const visibleActive = active.slice(0, limit);
  const hiddenActiveCount = active.length - visibleActive.length;
  return {
    active,
    expired,
    visibleActive,
    hiddenActiveCount,
    hiddenTotal: hiddenActiveCount + expired.length,
    expiredCount: expired.length,
    dismissIds: [...active, ...expired].map((card) => card.message.id),
  };
}
