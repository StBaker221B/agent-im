import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_LANGUAGE,
  LANGUAGE_KEY,
  applyLanguage,
  initLanguage,
  loadLanguage,
  normalizeLanguage,
  saveLanguage,
  setLanguage,
  subscribeLanguage,
  t,
} from "../../web/src/i18n.mjs";
import { searchErrorText, searchFilterSummary, searchWarningText } from "../../web/src/lib/search-i18n.mjs";

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    dump: () => Object.fromEntries(map),
  };
}

test("language normalization, storage and applyLanguage", () => {
  assert.equal(DEFAULT_LANGUAGE, "zh");
  assert.equal(normalizeLanguage("en"), "en");
  assert.equal(normalizeLanguage("zh-CN"), "zh");
  assert.equal(normalizeLanguage("en-US"), "en");
  assert.equal(normalizeLanguage("fr"), "zh");
  const storage = memoryStorage();
  assert.equal(loadLanguage(storage), "zh");
  saveLanguage("en", storage);
  assert.equal(storage.dump()[LANGUAGE_KEY], "en");
  assert.equal(loadLanguage(storage), "en");
  const root = { lang: "", dataset: {} };
  assert.equal(applyLanguage("en", root), "en");
  assert.equal(root.lang, "en");
  assert.equal(root.dataset.lang, "en");
  assert.equal(applyLanguage("fr", root), "zh");
  assert.equal(root.lang, "zh-CN");
});

test("setLanguage notifies subscribers and t resolves zh/en with vars/fallback", () => {
  const seen = [];
  const unsubscribe = subscribeLanguage((language) => seen.push(language));
  try {
    const storage = memoryStorage();
    setLanguage("en", { storage, root: { lang: "", dataset: {} } });
    assert.deepEqual(seen, ["en"]);
    assert.equal(t("search.emptyTitle", { q: "hello" }), "No messages found for “hello”");
    assert.equal(
      t("search.warning.matrix_failed"),
      "Server search is unavailable; showing recent messages only",
    );
    assert.equal(t("missing.key"), "missing.key");
    setLanguage("zh", { storage, root: { lang: "", dataset: {} } });
    assert.equal(t("search.emptyTitle", { q: "hello" }), "没有找到包含「hello」的消息");
    assert.equal(storage.dump()[LANGUAGE_KEY], "zh");
  } finally {
    unsubscribe();
  }
});

test("initLanguage applies stored language without callbacks", () => {
  const storage = memoryStorage({ [LANGUAGE_KEY]: "en" });
  const root = { lang: "", dataset: {} };
  assert.equal(initLanguage({ storage, root }), "en");
  assert.equal(root.dataset.lang, "en");
  initLanguage({ storage: memoryStorage(), root: { lang: "", dataset: {} } });
  assert.equal(t("common.retry"), "重试");
});

test("search i18n helpers localize errors, warnings and filter summaries", () => {
  const en = (key, vars) => t(key, vars, "en");
  const zh = (key, vars) => t(key, vars, "zh");
  assert.equal(
    searchErrorText({ message: "invalid_time_range" }, en),
    "Start time cannot be later than end time",
  );
  assert.equal(searchErrorText({ status: 429 }, en), "Searching too frequently; try again shortly");
  assert.equal(searchErrorText({ status: 404 }, zh), "会话不存在或无权访问");
  const warning = searchWarningText(["matrix_failed", "matrix_failed", "order_not_recent"], en, "en");
  assert.equal(warning.includes("Server search is unavailable"), true);
  assert.equal(warning.includes("ordering is unreliable"), true);
  assert.equal(warning.split("Server search is unavailable").length, 2, "deduplicates repeated warnings");
  assert.equal(searchWarningText(["unknown"], zh, "zh"), "");
  const summaryEn = searchFilterSummary(
    { roomId: "!r", sender: "@a:b", from: 1700000000000, to: null, type: ["task"] },
    [{ id: "!r", name: "Room" }],
    en,
  );
  assert.equal(summaryEn[0], "Room: Room");
  assert.equal(summaryEn[1], "Sender: @a:b");
  assert.equal(summaryEn[2].startsWith("Time: "), true);
  assert.equal(summaryEn[3], "Type: Task");
});
