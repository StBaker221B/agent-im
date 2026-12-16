export function dayOf(value) {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value ?? ""));
  return match ? match[1] : null;
}

export function inWindow(value, start, end) {
  const day = dayOf(value);
  if (!day) return false;
  return day > start && day < end;
}

export function filterByWindow(rows, start, end) {
  return rows.filter((row) => inWindow(row.date, start, end));
}
