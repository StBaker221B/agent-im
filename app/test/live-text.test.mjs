import { test } from "node:test";
import assert from "node:assert/strict";
import { formatLiveText } from "../../web/src/lib/live-text.js";

test("short or already multi-line live text is unchanged", () => {
  assert.equal(formatLiveText("收到。"), "收到。");
  assert.equal(formatLiveText("第一行\n第二行"), "第一行\n第二行");
});

test("long single-paragraph live text gets sentence breaks", () => {
  const text =
    "先看现状，确认入口和可拖拽区域。缺的是边缘 resize 和最小尺寸。我按方案实现。构建通过。现在做功能性验证。";
  const out = formatLiveText(`${text}${text}${text}${text}`);
  assert.ok(out.length > 140);
  assert.ok(out.includes("\n"));
  assert.ok(out.startsWith("先看现状"));
});

test("inline code is not broken at its punctuation", () => {
  const text = `开头${"`a。b`"}${"。".repeat(80)}`;
  const out = formatLiveText(text);
  assert.ok(out.includes("`a。b`"));
});
