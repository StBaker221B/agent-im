import test from "node:test";
import assert from "node:assert/strict";
import { CHAT_EMOJIS, insertEmojiAt } from "../../web/src/emoji-input.mjs";

test("chat emoji picker includes reactions and common communication symbols", () => {
  for (const emoji of ["👍", "❤️", "😂", "🙏", "🎉", "👀", "✅", "🤖"]) {
    assert.ok(CHAT_EMOJIS.includes(emoji));
  }
});

test("emoji insertion replaces the active selection and returns the next caret", () => {
  assert.deepEqual(insertEmojiAt("hello world", "🚀", 5, 5), {
    value: "hello🚀 world",
    caret: 7,
  });
  assert.deepEqual(insertEmojiAt("hello old", "🎉", 6, 9), {
    value: "hello 🎉",
    caret: 8,
  });
  assert.deepEqual(insertEmojiAt("", "👍"), { value: "👍", caret: 2 });
});
