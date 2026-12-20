import test from "node:test";
import assert from "node:assert/strict";
import {
  commandShortcutFooter,
  commandShortcutLabel,
  commandTriggerAriaLabel,
  commandTriggerTitle,
  isMacPlatform,
} from "../../web/src/platform.mjs";

test("command shortcut hint shows Ctrl+K on Windows/Linux and ⌘K on macOS", () => {
  const windows = { platform: "Win32", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edg/159.0" };
  const linux = { platform: "Linux x86_64", userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0" };
  const mac = {
    platform: "MacIntel",
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15",
  };
  assert.equal(isMacPlatform(windows), false);
  assert.equal(isMacPlatform(linux), false);
  assert.equal(isMacPlatform(mac), true);
  assert.equal(commandShortcutLabel(windows), "Ctrl+K");
  assert.equal(commandShortcutLabel(linux), "Ctrl+K");
  assert.equal(commandShortcutLabel(mac), "⌘K");
  assert.equal(commandShortcutFooter(windows), "Ctrl+K 随时打开");
  assert.equal(commandShortcutFooter(mac), "⌘K 随时打开");
  assert.equal(commandTriggerTitle(windows), "命令栏（Ctrl+K）");
  assert.equal(commandTriggerTitle(mac), "命令栏（⌘K）");
  assert.equal(commandTriggerAriaLabel(windows), "打开命令栏（Ctrl+K）");
  assert.equal(commandTriggerAriaLabel(mac), "打开命令栏（⌘K）");
});

test("command shortcut hint prefers userAgentData.platform when available", () => {
  assert.equal(
    commandShortcutLabel({ userAgentData: { platform: "macOS" }, platform: "Win32", userAgent: "Windows" }),
    "⌘K",
  );
  assert.equal(
    commandShortcutLabel({
      userAgentData: { platform: "Windows" },
      platform: "MacIntel",
      userAgent: "Windows",
    }),
    "Ctrl+K",
  );
  assert.equal(
    commandTriggerAriaLabel({
      userAgentData: { platform: "macOS" },
      platform: "Win32",
      userAgent: "Windows",
    }),
    "打开命令栏（⌘K）",
  );
});
