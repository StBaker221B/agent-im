/**
 * Platform helpers shared by the sidebar command trigger and palette footer.
 * Shortcut listening itself accepts both ctrlKey and metaKey; only the visible
 * hint needs to match the current platform (Windows/Linux: Ctrl+K, Apple: ⌘K).
 */
export function isMacPlatform(nav = typeof navigator === "undefined" ? null : navigator) {
  const platform = String(nav?.userAgentData?.platform ?? nav?.platform ?? "");
  const ua = String(nav?.userAgent ?? "");
  return /mac|iphone|ipad|ipod/i.test(platform) || /macintosh|mac os x/i.test(ua);
}

export function commandShortcutLabel(nav = typeof navigator === "undefined" ? null : navigator) {
  return isMacPlatform(nav) ? "⌘K" : "Ctrl+K";
}

export function commandShortcutFooter(nav = typeof navigator === "undefined" ? null : navigator) {
  return `${commandShortcutLabel(nav)} 随时打开`;
}

export function commandTriggerTitle(nav = typeof navigator === "undefined" ? null : navigator) {
  return `命令栏（${commandShortcutLabel(nav)}）`;
}

export function commandTriggerAriaLabel(nav = typeof navigator === "undefined" ? null : navigator) {
  return `打开命令栏（${commandShortcutLabel(nav)}）`;
}
