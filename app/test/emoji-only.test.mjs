import test from "node:test";
import assert from "node:assert/strict";
import { emojiOnlyClass, isEmojiOnly } from "../../web/src/emoji-only.mjs";

test("emoji-only messages get size classes by emoji count and normal text stays plain", () => {
  assert.equal(emojiOnlyClass("😀"), "emoji-only emoji-only-xl");
  assert.equal(emojiOnlyClass("👍🏽"), "emoji-only emoji-only-xl");
  assert.equal(emojiOnlyClass("❤️"), "emoji-only emoji-only-xl");
  assert.equal(emojiOnlyClass("1️⃣"), "emoji-only emoji-only-xl");
  assert.equal(emojiOnlyClass("🇨🇳"), "emoji-only emoji-only-xl");
  assert.equal(emojiOnlyClass("👨‍👩‍👧‍👦"), "emoji-only emoji-only-xl");
  assert.equal(emojiOnlyClass("😀 😀"), "emoji-only emoji-only-lg");
  assert.equal(emojiOnlyClass("😀😀😀"), "emoji-only emoji-only-lg");
  assert.equal(emojiOnlyClass("😀👍🎉❤️"), "emoji-only emoji-only-md");

  assert.equal(emojiOnlyClass("hello"), null);
  assert.equal(emojiOnlyClass("😀 hello"), null);
  assert.equal(emojiOnlyClass("赞"), null);
  assert.equal(emojiOnlyClass("123"), null);
  assert.equal(emojiOnlyClass(""), null);
  assert.equal(emojiOnlyClass(null), null);
  assert.equal(isEmojiOnly("🚀"), true);
  assert.equal(isEmojiOnly("🚀 launch"), false);
});
