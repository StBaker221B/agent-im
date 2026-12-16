// Pure status-diff helper for host offline/recovery notifications.

export function diffHostStatus(previous, hosts) {
  const next = new Map();
  const transitions = [];
  for (const host of hosts ?? []) {
    next.set(host.id, host.status);
    const before = previous?.get(host.id);
    if (!before || before === host.status) continue;
    if (before !== "offline" && host.status === "offline") {
      transitions.push({ host, from: before, to: host.status, kind: "offline" });
    } else if (before === "offline" && host.status === "online") {
      transitions.push({ host, from: before, to: host.status, kind: "recovered" });
    }
  }
  return { next, transitions };
}
