import test from "node:test";
import assert from "node:assert/strict";
import {
  APPEARANCE_KEYS,
  DEFAULT_APPEARANCE,
  appearanceSkinLabel,
  appearanceStyleLabel,
  appearanceThemeLabel,
  applyAppearance,
  loadAppearance,
  normalizeAppearance,
  resolveTheme,
  saveAppearance,
  systemPrefersDark,
} from "../../web/src/appearance.mjs";

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return data.has(key) ? data.get(key) : null;
    },
    setItem(key, value) {
      data.set(key, String(value));
    },
    dump: () => Object.fromEntries(data),
  };
}

test("appearance defaults to auto/system (S1/default), normalizes invalid values, and migrates legacy prefs", () => {
  assert.deepEqual(DEFAULT_APPEARANCE, { theme: "auto", skin: "default", style: "s1" });
  const fresh = memoryStorage();
  assert.deepEqual(loadAppearance(fresh), DEFAULT_APPEARANCE);
  assert.deepEqual(fresh.dump(), {}, "fresh load must not write localStorage");

  assert.deepEqual(normalizeAppearance({ theme: "neon", skin: "unknown", style: "s9" }), DEFAULT_APPEARANCE);
  assert.deepEqual(normalizeAppearance({ theme: "warm", skin: "cyan", style: "s2" }), {
    theme: "warm",
    skin: "cyan",
    style: "s2",
  });

  // Phase 1 auto-saved "light" without an explicit marker: migrate to auto.
  const legacyLight = memoryStorage({ [APPEARANCE_KEYS.theme]: "light" });
  assert.deepEqual(loadAppearance(legacyLight), { theme: "auto", skin: "default", style: "s1" });
  assert.equal(legacyLight.dump()[APPEARANCE_KEYS.theme], "auto");

  // Old dark/warm were manual choices and stay as-is.
  const legacyDark = memoryStorage({ [APPEARANCE_KEYS.theme]: "dark" });
  assert.deepEqual(loadAppearance(legacyDark), { theme: "dark", skin: "default", style: "s1" });
  assert.equal(legacyDark.dump()[APPEARANCE_KEYS.theme], "dark");
  const legacyWarm = memoryStorage({ [APPEARANCE_KEYS.theme]: "warm" });
  assert.deepEqual(loadAppearance(legacyWarm), { theme: "warm", skin: "default", style: "s1" });
  assert.equal(legacyWarm.dump()[APPEARANCE_KEYS.theme], "warm");

  // A manual light selection carries the explicit marker and is preserved.
  const explicitLight = memoryStorage({
    [APPEARANCE_KEYS.theme]: "light",
    [APPEARANCE_KEYS.explicit]: "1",
  });
  assert.deepEqual(loadAppearance(explicitLight), {
    theme: "light",
    skin: "default",
    style: "s1",
  });
  assert.equal(explicitLight.dump()[APPEARANCE_KEYS.theme], "light");

  assert.equal(appearanceThemeLabel("auto"), "跟随系统");
  assert.equal(appearanceThemeLabel("dark"), "深色");
  assert.equal(appearanceSkinLabel("compact"), "紧凑");
  assert.equal(appearanceStyleLabel("s3"), "S3 Agent 指挥台");
  assert.equal(appearanceStyleLabel("s2"), "S2 三栏工作台优先");
});

test("system prefers-color-scheme resolves auto and explicit themes override it", () => {
  assert.equal(resolveTheme("auto", true), "dark");
  assert.equal(resolveTheme("auto", false), "light");
  assert.equal(resolveTheme("light", true), "light");
  assert.equal(resolveTheme("dark", false), "dark");
  assert.equal(resolveTheme("warm", true), "warm");
  assert.equal(
    systemPrefersDark((query) => ({ matches: query === "(prefers-color-scheme: dark)" })),
    true,
  );
  assert.equal(
    systemPrefersDark(() => ({ matches: false })),
    false,
  );
  assert.equal(systemPrefersDark(null), false);
});

test("appearance persists to localStorage keys and applies resolved data-theme/colorScheme", () => {
  const storage = memoryStorage();
  const saved = saveAppearance({ theme: "dark", skin: "rose", style: "s2" }, storage);
  assert.deepEqual(saved, { theme: "dark", skin: "rose", style: "s2" });
  assert.deepEqual(storage.dump(), {
    [APPEARANCE_KEYS.theme]: "dark",
    [APPEARANCE_KEYS.skin]: "rose",
    [APPEARANCE_KEYS.style]: "s2",
    [APPEARANCE_KEYS.explicit]: "1",
  });
  assert.deepEqual(loadAppearance(storage), saved);

  const nonExplicit = memoryStorage();
  saveAppearance({ theme: "light" }, nonExplicit, { explicit: false });
  assert.equal(nonExplicit.dump()[APPEARANCE_KEYS.explicit], undefined);
  assert.equal(nonExplicit.dump()[APPEARANCE_KEYS.theme], "light");

  const root = { dataset: {}, style: {} };
  applyAppearance(saved, root, { prefersDark: true });
  assert.deepEqual(root.dataset, { theme: "dark", skin: "rose", style: "s2" });
  assert.equal(root.style.colorScheme, "dark");

  applyAppearance({ theme: "warm" }, root, { prefersDark: true });
  assert.deepEqual(root.dataset, { theme: "warm", skin: "default", style: "s1" });
  assert.equal(root.style.colorScheme, "light");

  applyAppearance({ theme: "auto" }, root, { prefersDark: true });
  assert.deepEqual(root.dataset, { theme: "dark", skin: "default", style: "s1" });
  assert.equal(root.style.colorScheme, "dark");
  applyAppearance({ theme: "auto" }, root, { prefersDark: false });
  assert.deepEqual(root.dataset, { theme: "light", skin: "default", style: "s1" });
  assert.equal(root.style.colorScheme, "light");

  // Explicit light stays light even when the OS is dark.
  applyAppearance({ theme: "light" }, root, { prefersDark: true });
  assert.deepEqual(root.dataset, { theme: "light", skin: "default", style: "s1" });
  assert.equal(root.style.colorScheme, "light");
});
