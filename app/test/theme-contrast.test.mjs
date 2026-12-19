import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const css = await readFile(new URL("../../web/src/styles.css", import.meta.url), "utf8");
const webSrc = fileURLToPath(new URL("../../web/src", import.meta.url));

async function readSourceFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await readSourceFiles(full)));
    } else if (/\.(jsx?|mjs|css)$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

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
  if (value.length === 3) value = [...value].map((ch) => ch + ch).join("");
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

test("theme tokens reach WCAG AA >= 4.5:1 for every theme/skin and surface", () => {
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
            failures.push(`${theme}/${skin} --${fg} on --${surface}: ${ratio.toFixed(2)}`);
          }
        }
      }
    }
  }
  assert.deepEqual(failures, []);
});

test("focus-visible uses a 2px accessible outline token plus lightbox white override", () => {
  assert.match(
    css,
    /:focus-visible\s*\{[^}]*outline:\s*2px\s+solid\s+var\(--accent-text\)/,
    "global focus-visible 2px accent-text outline",
  );
  assert.match(
    css,
    /\.image-lightbox\s+:focus-visible\s*\{[^}]*outline-color:\s*#fff/,
    "lightbox focus ring on dark backdrop",
  );
  for (const theme of themes) {
    for (const skin of skins) {
      const tokens = tokensFor(theme, skin);
      // Accent text is guaranteed >= 4.5:1 on panel/bg, so the focus ring is
      // above the 3:1 non-text UI contrast minimum for every theme/skin.
      assert.ok(contrast(tokens["--accent-text"], tokens["--panel"]) >= 3);
      assert.ok(contrast(tokens["--accent-text"], tokens["--bg"]) >= 3);
    }
  }
});

test("no font-size declaration below 12px in styles or inline styles", async () => {
  const failures = [];
  const cssFiles = (await readSourceFiles(webSrc)).filter((file) => file.endsWith(".css"));
  for (const file of cssFiles) {
    const source = await readFile(file, "utf8");
    for (const match of source.matchAll(/font-size\s*:\s*([0-9]*\.?[0-9]+)px/g)) {
      const value = Number(match[1]);
      if (value < 12) {
        const line = source.slice(0, match.index).split(/\r?\n/).length;
        failures.push(`${path.relative(webSrc, file)}:${line} font-size:${value}px`);
      }
    }
  }
  for (const file of await readSourceFiles(webSrc)) {
    if (!/\.(jsx?|mjs)$/.test(file)) continue;
    const source = await readFile(file, "utf8");
    for (const match of source.matchAll(/fontSize\s*:\s*["']?([0-9]*\.?[0-9]+)(px)?["']?/g)) {
      const value = Number(match[1]);
      if (value < 12) {
        const line = source.slice(0, match.index).split(/\r?\n/).length;
        failures.push(`${path.relative(webSrc, file)}:${line} fontSize:${value}`);
      }
    }
  }
  assert.deepEqual(failures, []);
});

test("touch-target and narrow-lightbox regressions are encoded in styles", () => {
  assert.match(css, /\.image-lightbox-close\s*\{[^}]*width:\s*44px;[^}]*height:\s*44px;/s);
  assert.match(css, /\.image-lightbox-btn\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/s);
  assert.match(css, /\.modal-head\s+\.icon-btn\s*\{[^}]*width:\s*44px;[^}]*height:\s*44px;/s);
  assert.match(css, /\.mobile-nav-item\s*\{[^}]*min-height:\s*58px;/s);
  assert.match(
    css,
    /@media \(max-width: 860px\)[\s\S]*\.app button\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/,
  );
  assert.match(
    css,
    /@media \(max-width: 640px\)[\s\S]*\.image-lightbox-nav\s*\{[^}]*top:\s*auto;[^}]*bottom:/,
  );
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
});
