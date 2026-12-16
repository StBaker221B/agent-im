// Display-only fallback for streaming bubbles: some models emit a long turn
// summary as one paragraph with no newlines. Keep the model's text intact,
// but break long single-paragraph live text at sentence boundaries so the
// reader sees the output in order instead of a wall of text.
export function formatLiveText(text) {
  const value = String(text ?? "");
  if (value.includes("\n") || value.length < 140) return value;
  return value
    .split(/(`[^`]*`)/g)
    .map((part) =>
      part.startsWith("`")
        ? part
        : part.replace(/([。！？!?])\s*(?=\S)/g, "$1\n").replace(/([.])\s+(?=[A-Z])/g, "$1\n"),
    )
    .join("");
}
