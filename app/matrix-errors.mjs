// Classify Matrix client-server errors that need control-plane cleanup.

export function isMembershipLeftError(err) {
  if (err?.errcode !== "M_FORBIDDEN") return false;
  const message = String(err?.message ?? err?.body?.error ?? "");
  return /membership.*leave|membership.*not\s*['"]?join/i.test(message);
}
