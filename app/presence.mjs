export const PRESENCE_ONLINE_MS = 60_000;
export const PRESENCE_AWAY_MS = 5 * 60_000;

/** @returns {"online"|"away"|"offline"} */
export function presenceState(entry, now = Date.now()) {
  if (!entry) return "offline";
  if (entry.status === "offline") return "offline";
  if (entry.status === "away") return "away";
  const at = Number(entry.at) || 0;
  if (!at) return "offline";
  const age = Math.max(0, now - at);
  if (age <= PRESENCE_ONLINE_MS) return "online";
  if (age <= PRESENCE_AWAY_MS) return "away";
  return "offline";
}

export function presenceSummary(entries = {}, now = Date.now()) {
  return Object.fromEntries(Object.entries(entries).map(([id, entry]) => [id, presenceState(entry, now)]));
}
