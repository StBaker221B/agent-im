export function clampRoomMenuPosition({ x, y, width, height, viewportWidth, viewportHeight, margin = 8 }) {
  const maxX = Math.max(margin, viewportWidth - width - margin);
  const maxY = Math.max(margin, viewportHeight - height - margin);
  return {
    x: Math.max(margin, Math.min(x, maxX)),
    y: Math.max(margin, Math.min(y, maxY)),
  };
}

export function isRoomMenuKey(event) {
  return event.key === "ContextMenu" || (event.shiftKey && event.key === "F10");
}
