// User appearance preferences: theme / skin / style. Stored in localStorage as
// individual keys and applied as data attributes on <html> so CSS tokens can
// switch without touching layout or server state.

export const APPEARANCE_THEMES = [
  { id: "auto", label: "跟随系统", description: "按系统深浅色偏好自动切换浅色/深色" },
  { id: "light", label: "浅色", description: "明亮清爽的浅色界面" },
  { id: "dark", label: "深色", description: "低光环境下更舒适" },
  { id: "warm", label: "暖色 · 青", description: "暖灰底色搭配青色强调" },
];

export const APPEARANCE_SKINS = [
  { id: "default", label: "默认", description: "蓝色强调 / 标准密度" },
  { id: "cyan", label: "青蓝", description: "青蓝强调色" },
  { id: "rose", label: "玫红", description: "玫红强调色" },
  { id: "compact", label: "紧凑", description: "更紧凑的间距与字号" },
];

export const APPEARANCE_STYLES = [
  {
    id: "s1",
    label: "S1 经典 IM 优先",
    description: "左分组侧栏 + 会话列表 + 主聊天区（默认）",
    available: true,
  },
  {
    id: "s2",
    label: "S2 三栏工作台优先",
    description: "左侧图标导航栏 + 会话列表列 + 主工作区",
    available: true,
  },
  {
    id: "s3",
    label: "S3 Agent 指挥台",
    description: "深色侧边导航 + 指挥台总览（Agent/目标/会话/快速入口）",
    available: true,
  },
];

export const DEFAULT_APPEARANCE = Object.freeze({
  theme: "auto",
  skin: "default",
  style: "s1",
});

export const APPEARANCE_KEYS = Object.freeze({
  theme: "agentim.theme",
  skin: "agentim.skin",
  style: "agentim.style",
  explicit: "agentim.theme.explicit",
});

function pick(value, options, fallback) {
  const id = String(value ?? "").trim();
  return options.some((item) => item.id === id) ? id : fallback;
}

export function normalizeAppearance(input = {}) {
  return {
    theme: pick(input?.theme, APPEARANCE_THEMES, DEFAULT_APPEARANCE.theme),
    skin: pick(input?.skin, APPEARANCE_SKINS, DEFAULT_APPEARANCE.skin),
    style: pick(input?.style, APPEARANCE_STYLES, DEFAULT_APPEARANCE.style),
  };
}

function resolveStorage(storage) {
  if (storage !== undefined) return storage;
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function loadAppearance(storage = undefined) {
  const store = resolveStorage(storage);
  if (!store) return { ...DEFAULT_APPEARANCE };
  const read = (key) => {
    try {
      return store.getItem(key);
    } catch {
      return null;
    }
  };
  const rawTheme = read(APPEARANCE_KEYS.theme);
  const explicit = read(APPEARANCE_KEYS.explicit) === "1";
  // Phase 1 auto-saved its light default into localStorage without an explicit
  // marker. Treat that legacy value as "auto" (follow system) once on load;
  // explicit light/dark/warm choices (new marker or old dark/warm) are kept.
  const migratedTheme = rawTheme === "light" && !explicit ? "auto" : rawTheme;
  if (rawTheme === "light" && !explicit) {
    try {
      store.setItem(APPEARANCE_KEYS.theme, "auto");
    } catch {
      // Storage could be unavailable; the in-memory auto value still applies.
    }
  }
  return normalizeAppearance({
    theme: migratedTheme,
    skin: read(APPEARANCE_KEYS.skin),
    style: read(APPEARANCE_KEYS.style),
  });
}

/**
 * Persist a user-selected appearance. Only manual selection calls this; page
 * mounts and system-theme changes apply without writing storage.
 */
export function saveAppearance(appearance, storage = undefined, { explicit = true } = {}) {
  const normalized = normalizeAppearance(appearance);
  const store = resolveStorage(storage);
  if (!store) return normalized;
  try {
    store.setItem(APPEARANCE_KEYS.theme, normalized.theme);
    store.setItem(APPEARANCE_KEYS.skin, normalized.skin);
    store.setItem(APPEARANCE_KEYS.style, normalized.style);
    if (explicit) store.setItem(APPEARANCE_KEYS.explicit, "1");
  } catch {
    // localStorage may be unavailable (private mode/quota); appearance still
    // applies for the current session.
  }
  return normalized;
}

export function systemPrefersDark(matchMediaFn = undefined) {
  const fn = matchMediaFn ?? globalThis.matchMedia;
  try {
    return Boolean(typeof fn === "function" && fn("(prefers-color-scheme: dark)")?.matches);
  } catch {
    return false;
  }
}

/** Resolve a theme preference to the concrete CSS theme written to data-theme. */
export function resolveTheme(theme, prefersDark = false) {
  const value = pick(theme, APPEARANCE_THEMES, DEFAULT_APPEARANCE.theme);
  if (value === "auto") return prefersDark ? "dark" : "light";
  return value;
}

export function applyAppearance(appearance = DEFAULT_APPEARANCE, root = undefined, options = {}) {
  const normalized = normalizeAppearance(appearance);
  const prefersDark = options?.prefersDark !== undefined ? Boolean(options.prefersDark) : systemPrefersDark();
  const resolvedTheme = resolveTheme(normalized.theme, prefersDark);
  const element = root === undefined ? globalThis.document?.documentElement : root;
  if (element?.dataset) {
    element.dataset.theme = resolvedTheme;
    element.dataset.skin = normalized.skin;
    element.dataset.style = normalized.style;
  }
  if (element?.style) {
    element.style.colorScheme = resolvedTheme === "dark" ? "dark" : "light";
  }
  return normalized;
}

export function appearanceThemeLabel(id) {
  return APPEARANCE_THEMES.find((item) => item.id === normalizeAppearance({ theme: id }).theme)?.label ?? "";
}

export function appearanceSkinLabel(id) {
  return APPEARANCE_SKINS.find((item) => item.id === normalizeAppearance({ skin: id }).skin)?.label ?? "";
}

export function appearanceStyleLabel(id) {
  return APPEARANCE_STYLES.find((item) => item.id === normalizeAppearance({ style: id }).style)?.label ?? "";
}
