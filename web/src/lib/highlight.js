// Literal (non-regex) highlight + snippet helpers for search results.
// Split into plain segments so React renders text nodes (never innerHTML).

export function splitHighlight(text, query) {
  const source = String(text ?? "");
  const needle = String(query ?? "").trim();
  if (!needle) return source ? [{ text: source, hit: false }] : [];
  const lower = source.toLowerCase();
  const needleLower = needle.toLowerCase();
  const parts = [];
  let last = 0;
  let index = lower.indexOf(needleLower);
  while (index >= 0) {
    if (index > last) parts.push({ text: source.slice(last, index), hit: false });
    parts.push({ text: source.slice(index, index + needle.length), hit: true });
    last = index + needle.length;
    index = lower.indexOf(needleLower, last);
  }
  if (last < source.length) parts.push({ text: source.slice(last), hit: false });
  return parts;
}

export function makeSnippet(text, query, { max = 120, before = 30 } = {}) {
  const flat = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!flat) return "";
  const needle = String(query ?? "").trim();
  const index = needle ? flat.toLowerCase().indexOf(needle.toLowerCase()) : -1;
  if (index < 0) {
    return flat.length > max ? `${flat.slice(0, max)}…` : flat;
  }
  const start = Math.max(0, index - before);
  const end = Math.min(flat.length, start + max);
  const body = flat.slice(start, end);
  return `${start > 0 ? "…" : ""}${body}${end < flat.length ? "…" : ""}`;
}
