import { test } from "node:test";
import assert from "node:assert/strict";
import { decisionChoices, extractDecisionOptions, looksLikeDecision } from "../../web/src/lib/decisions.js";

test("intake prose asking a named human to confirm is a decision", () => {
  assert.equal(looksLikeDecision("请 @erin 确认两点：范围是否指桌面端或内容缩放；目标分辨率是多少。"), true);
});

test("a correct-me ask is a decision", () => {
  assert.equal(looksLikeDecision("如果实际指图片缩放，请 @erin 纠正。"), true);
});

test("status prose without an ask is not a decision", () => {
  assert.equal(looksLikeDecision("已完成，现状如下：两个测试都通过了。"), false);
});

test("prose without explicit options does not default to allow/deny", () => {
  assert.deepEqual(decisionChoices("请 @erin 确认两点：范围是否指桌面端或内容缩放。"), []);
});

test("approval prose still offers allow/deny", () => {
  assert.deepEqual(decisionChoices("需要你批准我执行这个命令。"), [
    { key: "允许", text: "允许" },
    { key: "不允许", text: "不允许" },
  ]);
});

test("A/B options are extracted", () => {
  assert.deepEqual(extractDecisionOptions("A. 桌面端\nB. 内容缩放"), [
    { key: "A", text: "桌面端" },
    { key: "B", text: "内容缩放" },
  ]);
});
