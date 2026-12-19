export const CHAT_EMOJIS = [
  "😀",
  "😄",
  "😂",
  "🤣",
  "😊",
  "😍",
  "🥳",
  "😎",
  "🤔",
  "😅",
  "😭",
  "😡",
  "👍",
  "👎",
  "👏",
  "🙏",
  "👀",
  "✅",
  "❌",
  "🔥",
  "🎉",
  "❤️",
  "💯",
  "🤖",
];

export function insertEmojiAt(value, emoji, start = value.length, end = start) {
  const text = String(value ?? "");
  const from = Math.max(0, Math.min(text.length, Number.isInteger(start) ? start : text.length));
  const to = Math.max(from, Math.min(text.length, Number.isInteger(end) ? end : from));
  return {
    value: text.slice(0, from) + emoji + text.slice(to),
    caret: from + emoji.length,
  };
}
