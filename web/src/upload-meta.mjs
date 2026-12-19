// Client-side upload limit label; the actual limit comes from /api/bootstrap
// `upload.maxMb` (server env AGENT_IM_UPLOAD_MAX_MB, default 25MB).
export const DEFAULT_UPLOAD_MAX_MB = 25;

export function uploadLimitLabel(maxMb = DEFAULT_UPLOAD_MAX_MB) {
  const value = Number(maxMb);
  const mb = Number.isFinite(value) && value > 0 ? value : DEFAULT_UPLOAD_MAX_MB;
  return `${Number.isInteger(mb) ? mb : Number(mb.toFixed(2))}MB`;
}

export function uploadHint(maxMb = DEFAULT_UPLOAD_MAX_MB) {
  return `Enter 发送 · Shift+Enter 换行 · @ 提及 agent · @all 全员 · 可粘贴图片/文件 · 附件 ≤${uploadLimitLabel(maxMb)}`;
}
