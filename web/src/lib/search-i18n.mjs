const ERROR_KEYS = {
  invalid_query: "search.error.invalid_query",
  invalid_sender: "search.error.invalid_sender",
  invalid_time_range: "search.error.invalid_time_range",
  invalid_type: "search.error.invalid_type",
  invalid_cursor: "search.error.invalid_cursor",
  rate_limited: "search.error.rate_limited",
  search_busy: "search.error.search_busy",
  "room not found": "search.error.room_not_found",
};

export function searchErrorText(error, t) {
  const code = String(error?.code || error?.message || "").trim();
  if (ERROR_KEYS[code]) return t(ERROR_KEYS[code]);
  if (error?.status === 404) return t("search.error.room_not_found");
  if (error?.status === 429) return t("search.error.rate_limited");
  return code || t("search.error.generic");
}

export function searchWarningText(warnings, t, language = "zh") {
  const parts = [];
  for (const code of Array.isArray(warnings) ? warnings : []) {
    const key = `search.warning.${code}`;
    const value = t(key);
    if (value && value !== key && !parts.includes(value)) parts.push(value);
  }
  return parts.join(language === "en" ? "; " : "；");
}

function localDate(ms) {
  if (ms === null || ms === undefined) return "";
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function searchFilterSummary(filters, rooms, t) {
  const f = filters ?? {};
  const parts = [];
  if (f.roomId) {
    const room = (rooms ?? []).find((item) => item.id === f.roomId);
    parts.push(`${t("search.room")}: ${room?.name || f.roomId}`);
  }
  if (f.sender) parts.push(`${t("search.sender")}: ${f.sender}`);
  if (f.from !== null && f.from !== undefined) {
    parts.push(
      `${t("search.time")}: ${localDate(f.from)} ~ ${f.to !== null && f.to !== undefined ? localDate(f.to) : "—"}`,
    );
  } else if (f.to !== null && f.to !== undefined) {
    parts.push(`${t("search.time")}: — ~ ${localDate(f.to)}`);
  }
  if (Array.isArray(f.type) && f.type.length) {
    parts.push(`${t("search.type")}: ${f.type.map((item) => t(`search.type.${item}`)).join(", ")}`);
  }
  return parts;
}
