// Detect emoji-only message bodies so the chat can render them in a larger
// display size without touching normal text messages.

const EMOJI_GRAPHEME =
  /^(?:\p{Extended_Pictographic}(?:\p{Emoji_Modifier})?(?:\uFE0F)?(?:\u200D\p{Extended_Pictographic}(?:\p{Emoji_Modifier})?(?:\uFE0F)?)*|[\u{1F1E6}-\u{1F1FF}]{2}|[0-9#*]\uFE0F?\u20E3)$/u;

function graphemes(text) {
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    return [...new Intl.Segmenter("en", { granularity: "grapheme" }).segment(text)].map(
      (item) => item.segment,
    );
  }
  return [...text];
}

/**
 * Returns a CSS class for emoji-only text (bigger for fewer emoji), or null
 * when the message contains normal text / too many characters.
 */
export function emojiOnlyClass(text) {
  const raw = String(text ?? "").trim();
  if (!raw || raw.length > 80) return null;
  const parts = graphemes(raw);
  if (parts.length > 12) return null;
  let count = 0;
  for (const part of parts) {
    if (/^\s+$/u.test(part)) continue;
    if (!EMOJI_GRAPHEME.test(part)) return null;
    count += 1;
  }
  if (!count) return null;
  if (count === 1) return "emoji-only emoji-only-xl";
  if (count <= 3) return "emoji-only emoji-only-lg";
  return "emoji-only emoji-only-md";
}

export function isEmojiOnly(text) {
  return Boolean(emojiOnlyClass(text));
}
