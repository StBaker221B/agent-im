/** Apply the opt-in auto-recovery policy to a live gateway (local mode). */
export function applyAutoRecoveryPolicy(gateway, policy = {}) {
  if (!gateway) return null;
  const maxAutoRetries = Math.min(5, Math.max(1, Number(policy.maxAutoRetries) || 1));
  gateway.autoReplay = Boolean(policy.autoReplay);
  gateway.autoRetry = Boolean(policy.autoRetry);
  gateway.maxAutoRetries = maxAutoRetries;
  return {
    autoReplay: gateway.autoReplay,
    autoRetry: gateway.autoRetry,
    maxAutoRetries,
  };
}
