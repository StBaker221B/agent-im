/** Summarize per-agent delivery for a message; targeted = mentioned agents. */
export function summarizeDelivery(statuses = {}, mentions = []) {
  const entries = Object.entries(statuses ?? {});
  if (!entries.length) return null;
  const readOf = (list) => list.filter(([, status]) => status === "read" || status === "processed").length;
  const targeted = entries.filter(([id]) => mentions.includes(id));
  return {
    total: entries.length,
    delivered: entries.filter(([, status]) => status !== "pending").length,
    read: readOf(entries),
    statuses: Object.fromEntries(entries),
    targeted: targeted.length
      ? {
          total: targeted.length,
          read: readOf(targeted),
          statuses: Object.fromEntries(targeted),
        }
      : null,
  };
}
