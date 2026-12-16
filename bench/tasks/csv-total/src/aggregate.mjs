export function parseCsv(text) {
  return String(text ?? "")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => line.split(",").map((part) => part.trim()));
}

export function totalAmount(text) {
  const rows = parseCsv(text).slice(2);
  return rows.reduce((sum, row) => sum + Number(row[1] || 0), 0);
}
