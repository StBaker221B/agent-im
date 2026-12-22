// Decision-card helpers shared by the UI. Prose rules live in
// app/decision-rules.mjs so the control plane and the UI cannot drift.

import {
  classifyProseDecision,
  decisionChoices,
  extractDecisionOptions,
  looksLikeDecision,
  proseDecisionVerdict,
} from "../../../app/decision-rules.mjs";

export {
  classifyProseDecision,
  decisionChoices,
  extractDecisionOptions,
  looksLikeDecision,
  proseDecisionVerdict,
};

export const TRAY_VISIBLE = 3;

export const DECISION_DISMISS_CHUNK_SIZE = 200;

function toolFromRequestText(text) {
  const match = /申请工具[：:]\s*([^\s（(，,。]+)/.exec(String(text ?? ""));
  return match?.[1] ?? "工具";
}

/** Shared terminal view attached by the server: invalidated or answered. */
export function decisionState(message) {
  return message?.decision ?? null;
}

export function isDecisionTerminal(message) {
  return Boolean(decisionState(message));
}

/** Neutral age hint; never affects counts or whether a card can be answered. */
export function decisionWaitLabel(createdAt, now = Date.now()) {
  const created = Number(createdAt);
  if (!Number.isFinite(created) || created <= 0) return "";
  const age = Number(now) - created;
  if (!Number.isFinite(age) || age < 60 * 60_000) return "";
  const hours = Math.floor(age / (60 * 60_000));
  if (hours >= 48) return `已等待 ${Math.floor(hours / 24)} 天`;
  return `已等待 ${hours} 小时`;
}

export function filterPendingDecisions(
  messages,
  {
    humanId = null,
    agentsById = new Map(),
    agentIds = [],
    messageById = new Map(),
    dismissedDecisions = [],
  } = {},
) {
  const list = Array.isArray(messages) ? messages : [];
  const dismissed = new Set(Array.isArray(dismissedDecisions) ? dismissedDecisions : []);
  const byId =
    messageById instanceof Map
      ? messageById
      : new Map((Array.isArray(messageById) ? messageById : []).map((item) => [item.id, item]));
  const agentOf = (id) => (agentsById instanceof Map ? agentsById.get(id) : (agentsById?.[id] ?? null));
  const pending = [];
  for (const message of list) {
    if (!message?.id) continue;
    if (decisionState(message)) continue;
    if (message.sender === humanId) continue;
    if (dismissed.has(message.id)) continue;
    if (list.some((item) => item.sender === humanId && item.replyTo === message.id)) continue;
    if (message.intent === "ask_human") {
      pending.push({ kind: "ask_human", message });
      continue;
    }
    if (message.intent === "tool_request") {
      const tool = message.tool ?? toolFromRequestText(message.text);
      const agent = agentOf(message.sender);
      if (agent?.toolsMode !== "full" && !(agent?.approvedTools ?? []).includes(tool)) {
        pending.push({ kind: "tool", message, tool });
      }
      continue;
    }
    if (message.intent === "room_request") continue;
    const verdict = proseDecisionVerdict(message, {
      humanId,
      agentIds,
      replyParentSender: message.replyTo ? (byId.get(message.replyTo)?.sender ?? null) : null,
    });
    if (verdict.show) pending.push({ kind: "prose", message });
  }
  return pending;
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

export function composeDecisionTray(cards = [], { visible = TRAY_VISIBLE } = {}) {
  const list = Array.isArray(cards) ? cards.filter((card) => card?.message?.id) : [];
  const sorted = [...list].sort(compareCardsNewestFirst);
  const active = sorted;
  const limit = Math.max(0, Number(visible) || 0);
  const visibleActive = active.slice(0, limit);
  const hiddenActiveCount = active.length - visibleActive.length;
  return {
    active,
    visibleActive,
    hiddenActiveCount,
    hiddenTotal: hiddenActiveCount,
    dismissIds: active.map((card) => card.message.id),
  };
}
