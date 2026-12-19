import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const css = await readFile(new URL("../../web/src/styles.css", import.meta.url), "utf8");

function parseRootTokens() {
  const base = {};
  const themed = {};
  const skinned = {};
  const themedSkinned = {};
  const re = /^(:root(?:\[[^\]]+\])*)\s*\{([^}]*)\}/gm;
  for (const match of css.matchAll(re)) {
    const selector = match[1];
    const body = match[2];
    const tokens = {};
    for (const token of body.matchAll(/(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{3,6})\s*;/g)) {
      tokens[token[1]] = token[2].toLowerCase();
    }
    if (!Object.keys(tokens).length) continue;
    const theme = selector.match(/data-theme="([^"]+)"/)?.[1] ?? null;
    const skin = selector.match(/data-skin="([^"]+)"/)?.[1] ?? null;
    if (!theme && !skin) Object.assign(base, tokens);
    else if (theme && !skin) themed[theme] = { ...(themed[theme] ?? {}), ...tokens };
    else if (!theme && skin) skinned[skin] = { ...(skinned[skin] ?? {}), ...tokens };
    else if (theme && skin) {
      themedSkinned[`${theme}/${skin}`] = {
        ...(themedSkinned[`${theme}/${skin}`] ?? {}),
        ...tokens,
      };
    }
  }
  return { base, themed, skinned, themedSkinned };
}

function channel(value) {
  const c = value / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function luminance(hex) {
  let value = hex.replace("#", "");
  if (value.length === 3) {
    value = [...value].map((ch) => ch + ch).join("");
  }
  const [r, g, b] = [0, 2, 4].map((index) => channel(parseInt(value.slice(index, index + 2), 16)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(foreground, background) {
  const [lighter, darker] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (lighter + 0.05) / (darker + 0.05);
}

const parsed = parseRootTokens();
const themes = ["light", "dark", "warm"];
const skins = ["default", "cyan", "rose", "compact"];

function tokensFor(theme, skin) {
  const out = { ...parsed.base, ...(parsed.themed[theme] ?? {}) };
  if (skin !== "default") Object.assign(out, parsed.skinned[skin] ?? {});
  if (theme !== "light") {
    Object.assign(out, parsed.themedSkinned[`${theme}/${skin}`] ?? {});
  }
  return out;
}

const surfaces = ["bg", "panel", "sidebar", "chat-bg", "bubble", "hover", "active"];
const textTokens = ["ink", "muted", "faint", "ok", "warn", "danger"];
const accentTokens = ["accent-text"];

test("all theme/skin text tokens reach WCAG AA contrast >= 4.5:1 on every surface", () => {
  assert.ok(Object.keys(parsed.base).length > 10, "parsed :root tokens");
  const failures = [];
  for (const theme of themes) {
    for (const skin of skins) {
      const tokens = tokensFor(theme, skin);
      for (const fg of [...textTokens, ...accentTokens]) {
        assert.ok(tokens[`--${fg}`], `missing --${fg} in ${theme}/${skin}`);
        for (const surface of surfaces) {
          assert.ok(tokens[`--${surface}`], `missing --${surface} in ${theme}/${skin}`);
          const ratio = contrast(tokens[`--${fg}`], tokens[`--${surface}`]);
          if (ratio < 4.5) {
            failures.push(
              `${theme}/${skin} --${fg}(${tokens[`--${fg}`]}) on --${surface}(${tokens[`--${surface}`]}) = ${ratio.toFixed(2)}`,
            );
          }
        }
      }
    }
  }
  assert.deepEqual(failures, [], failures.join("\n"));
});

test("own bubble, mention and badge pairs reach WCAG AA contrast >= 4.5:1 across themes/skins", () => {
  const failures = [];
  for (const theme of themes) {
    for (const skin of skins) {
      const tokens = tokensFor(theme, skin);
      const pairs = [
        ["--own-ink", "--own"],
        ["--mention-ink", "--mention-bg"],
        ["--bubble-ink", "--bubble"],
        ["#ffffff", "--own"],
      ];
      for (const [fg, bg] of pairs) {
        const foreground = fg.startsWith("#") ? fg : tokens[fg];
        const background = tokens[bg];
        assert.ok(foreground && background, `missing pair ${fg}/${bg} in ${theme}/${skin}`);
        const ratio = contrast(foreground, background);
        if (ratio < 4.5) {
          failures.push(`${theme}/${skin} ${fg} on ${bg} = ${ratio.toFixed(2)}`);
        }
      }
    }
  }
  assert.deepEqual(failures, [], failures.join("\n"));
});
