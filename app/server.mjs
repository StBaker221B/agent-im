// Agent IM MVP: control plane + gateway host + web API.
//
// One loopback process owns the human session, the agent workers and the
// web client. The browser talks to /api only; Matrix tokens never leave this
// process.
//
//   npm run start            # http://127.0.0.1:8790
//   npm run start -- --port 8890
//
// The web build lives in ../web/dist. For UI development run Vite there and
// proxy /api to this server.

import "../engine/src/config.mjs";
import httpModule, { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import net from "node:net";
import {
  existsSync,
  chmodSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Store,
  agentsDir,
  dataDir,
  defaultSystemPrompt,
  localpart,
  snapshotsDir,
  teamWorkspacesDir,
  worktreesDir,
} from "./store.mjs";
import { FileSecretStore } from "./secrets.mjs";
import { createControlPipeline } from "./control-pipeline.mjs";
import { runSetupServer } from "./setup-server.mjs";
import {
  actorFromAgent,
  actorFromTask,
  actorFromUser,
  controlActorLine,
  collectOrgSystemIds,
  filterParticipantIds,
  normalizeActor,
  normalizePendingRotation,
  resolveControlIdentityMode,
  validateSystemIdentityConfig,
  validateSystemLocalpart,
} from "./system-identity.mjs";
import {
  canAccessRoom,
  canDiscoverRoom,
  canDmAgent,
  canInviteAgent,
  canManageAgent,
  canSeeAgent,
  canSeeArtifact,
  canSeeTask,
  canSuperviseAgentDm,
  sameTenant,
  scopeToTenant,
} from "./visibility.mjs";
import {
  agentBlockedPeer,
  dmMemberState,
  dmRoomName,
  dmSendBlock,
  DM_REQUEST_COOLDOWN_MS,
  DM_REQUEST_TTL_MS,
  effectiveDmPolicy,
  findActiveDmRoom,
  normalizeBlockedPeers,
  normalizeDmPolicy,
} from "./agent-dm.mjs";
import { defaultModelForRuntime, estimateCost } from "./model-pricing.mjs";
import {
  AuthStore,
  LoginLimiter,
  clearSessionCookie,
  hashToken,
  isPublicApi,
  sessionCookie,
  tokenFromHeaders,
} from "./auth.mjs";
import { AVATAR_MAX_BYTES, AvatarStore, normalizeAvatarContentType } from "./avatars.mjs";
import { AgentTokenStore } from "./agent-tokens.mjs";
import { parseAgentImRole } from "./hub-role.mjs";
import { runHubServer } from "./hub-server.mjs";
import { HubClient, hubClientConfigFromEnv } from "./hub-client.mjs";
import { HubMigrationCoordinator } from "./hub-migration.mjs";
import { HubInviteStore } from "./hub-invites.mjs";
import { createHubSetEvent } from "../engine/src/decentralized/org-ledger.mjs";
import {
  hubSettingsLinkChanged,
  loadHubSettings,
  mergeHubSettings,
  saveHubSettings,
  validateHubConnectInput,
} from "./hub-settings.mjs";
import {
  AgentLeaseStore,
  DEFAULT_LEASE_TTL_MS,
  MIN_LEASE_TTL_MS,
  MAX_LEASE_TTL_MS,
  LEASE_CLIENT_ID_RE,
} from "./agent-lease.mjs";
import { AgentIdempotencyStore } from "./agent-idempotency.mjs";
import { validateAgentModel } from "./model-policy.mjs";
import {
  coerceAgentParallelism,
  globalParallelismState,
  parallelismAuditEntries,
  parallelismState,
  readParallelismConfig,
} from "./agent-parallelism.mjs";
import { TASK_STATUSES, TaskStore, roomStateForTask } from "./tasks.mjs";
import { GOAL_STATUSES, GoalStore, goalAttentionReason, goalProgress, goalTasksFor } from "./goals.mjs";
import { GoalLoopRunner, goalLoopPrompt } from "./goal-loop.mjs";
import {
  AUTOMATION_TRIGGER_TYPES,
  AUTOMATION_WEBHOOK_MAX_BYTES,
  AutomationStore,
  AutomationWebhookLimiter,
  automationWebhookBodyHash,
  automationWebhookSecretRef,
  automationWebhookDummySignature,
  automationWebhookJsonDepthWithin,
  normalizeAutomationWebhookEventId,
  parseAutomationWebhookTimestamp,
  verifyAutomationWebhookSignature,
} from "./automations.mjs";
import { AUTOMATION_RUN_STATUSES, AutomationEngine, AutomationRunStore } from "./automation-runner.mjs";
import { auditEntryTenant, auditTenantMismatch, filterAuditTextByTenant } from "./audit-tenant.mjs";
import { adminRoomSettings, buildAdminRoomDetail, humanRoster } from "./admin-room-detail.mjs";
import {
  clearedAtFor,
  oversightAuditEvent,
  oversightBefore,
  oversightLimit,
  oversightNextCursor,
  oversightPageMeta,
  oversightScope,
} from "./admin-oversight.mjs";
import {
  adminRoomAuditEvent,
  canAdminAccessRoom,
  inviteActorCandidates,
  matrixIdentityOf,
  planAdminJoin,
  planAdminMemberAdd,
  planAdminRoomGate,
  planOwnerTransfer,
  planRoomDelete,
  planRoomSettingsUpdate,
} from "./admin-room-actions.mjs";
import {
  ancestorsOf,
  buildTaskGraph,
  buildVisibleTaskGraph,
  claimBlockers,
  claimTask,
  isClaimActive,
  planTaskRelease,
  taskDepth,
} from "./task-graph.mjs";
import { inheritWorkspaceMode, planArchiveRoom, planDecompose, planTaskRoom } from "./task-projection.mjs";
import { resolveReplyTaskBinding } from "./task-reply-binding.mjs";
import {
  planAgentClaim,
  planAgentLeaseRelease,
  planAgentRelease,
  planAncestorRollup,
  planChildOwner,
  planManualDone,
  planParentLink,
  planRoomArchiveSafety,
  planClaimSubmit,
  planTaskDispatch,
  planTaskDeleteBlockers,
  planTaskDone,
  planTerminalClaimRelease,
  planLeaseExpiry,
  planLeaseRelease,
  planLeaseRenew,
  planIdleTaskHeartbeat,
  planTaskOwnerChange,
  planTaskPatch,
  planTaskRetryReset,
  planTaskTenantAccess,
  planTaskVerify,
  sanitizeTaskAuditEntry,
  stableDecomposeKey,
  assignedTaskDueAt,
} from "./task-wiring.mjs";
import {
  createKeyedSerialQueue,
  dmSeedText,
  needsSystemForLastHumanLeave,
  resolveRoomInitiator,
  roomAfterHumanLeave,
  roomRequestMembers,
} from "./room-lifecycle.mjs";
import { isMembershipLeftError } from "./matrix-errors.mjs";
import { ApprovalStore } from "./approvals.mjs";
import { createRuntimeSyncQueue } from "./runtime-sync.mjs";
import {
  applyDecisionEffects,
  approveToolDecision,
  decisionApprovalGuard,
  decisionBlockedForApproval,
  decisionContext,
  decisionKindOf,
  finalizeDecisionAnswer,
  invalidateDecision,
  pendingDecisionsForAgent,
  reserveDecisionAnswer,
  restoreDecisionInvalidation,
  resolveApproveToolTarget,
  resolveReplyParentSender,
  rollbackDecisionAnswer,
} from "./decision-invalidation.mjs";
import { BackupManager } from "./backups.mjs";
import { rotateAuditLog } from "./audit-log.mjs";
import { HostStore } from "./hosts.mjs";
import { GatewayLease } from "./gateway-lease.mjs";
import { MediaIndex } from "./media-index.mjs";
import { IssueStore } from "./issues.mjs";
import { ArtifactStore } from "./artifacts.mjs";
import { OperatorNotifier } from "./notify.mjs";
import { safeOutboundWebhookFetch, validateOutboundWebhookUrl } from "./outbound-url.mjs";
import { buildAgentWebhookPayload, normalizeWebhookEvents, signAgentWebhook } from "./agent-webhooks.mjs";
import { UploadSessionStore } from "./upload-sessions.mjs";
import { LogPatrol } from "./log-patrol.mjs";
import { SmtpClient, smtpConfigFromEnv } from "./smtp.mjs";
import { buildHandoffMarkdown, buildStructuredHandoff } from "./handoff.mjs";
import { autoHandoffDecision, contextWindowForModel, sessionRotationDecision } from "./context-guard.mjs";
import { presenceSummary } from "./presence.mjs";
import { toEnvelope } from "./message-envelope.mjs";
import { applyAutoRecoveryPolicy } from "./auto-recovery.mjs";
import { LiveEventBuffer } from "./live-events.mjs";
import { compactLiveEvent, createLiveRelayThrottle, validateRemoteLiveEvent } from "./live-relay.mjs";
import { summarizeDelivery } from "./delivery.mjs";
import { tlsOptions } from "./tls.mjs";
import { runtimeSecurity } from "./runtime-security.mjs";
import { applyAgentEnvPolicy } from "./runtime-env.mjs";
import { inviteCodeMatches, registrationConfig } from "./registration.mjs";
import { HostTurnBroker } from "./host-turns.mjs";
import { diffHostStatus } from "./host-watch.mjs";
import { scanWorkspace } from "./workspace-usage.mjs";
import { snapshotWorkspace } from "./workspace-snapshot.mjs";
import { groupUsageByOwner } from "./usage-report.mjs";
import { decideToolGate } from "./tool-gate.mjs";
import { canDecideApproval } from "./approval-policy.mjs";
import { canManageTask } from "./task-policy.mjs";
import { countUnreadByThread } from "./threads.mjs";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";
import { FixedWindowLimiter, KeyedConcurrencyLimiter } from "./rate-limit.mjs";
import {
  MATRIX_DEADLINE_MS,
  MATRIX_ORDER_RECENT,
  MATRIX_UPSTREAM_MAX_CALLS,
  SCAN_CONCURRENCY,
  SCAN_DEADLINE_MS,
  SCAN_ROOMS_MAX,
  SCAN_SUPPLEMENT_MAX,
  SEARCH_CONCURRENCY,
  SEARCH_RATE_LIMIT,
  classifyMessage,
  decodeCursor,
  emptySearchResponse,
  encodeCursor,
  fingerprintFor,
  isLegacyCursor,
  isOlderThan,
  matchesSearch,
  mergeHomePage,
  messageMatchesFilters,
  messageTimeKey,
  orderRoomsForScan,
  parseSearchQuery,
  resultKey,
  sortResults,
} from "./search.mjs";
import { OrgExecRuntimePool, streamRuntimeTurn } from "./org-exec-runtimes.mjs";
import { TEMPLATE_IDS, TEMPLATE_LIST, getTemplate, publicTemplate } from "./role-templates.mjs";
import { completeAgentOnboarding, ensureAgentOnboarding, onboardingView } from "./agent-onboarding.mjs";
import { canInviteInRoom } from "./room-invite-policy.mjs";

import { TEAM_LIST, getTeamTemplate, publicTeam, shortRoleName } from "./team-templates.mjs";
import { normalizeApprovedTools, toolArgsFor } from "./tool-policy.mjs";
import { createWorktree, mergeWorktree, removeWorktree } from "./worktrees.mjs";
import {
  createFolderWorkspace,
  createGitWorkspace,
  workspaceBindBlocker,
  workspaceState,
} from "./workspaces.mjs";
import { createOrcaWorkspace } from "./orca-workspaces.mjs";
import { resolveExecution } from "./execution-context.mjs";
import { createMatrixAdmin } from "./matrix-admin.mjs";
import { createHost, tenantAuditWriter } from "./gateway-host.mjs";
import { createExperienceRuntime, createIssueSink } from "./experience-wiring.mjs";
import { AuditLog } from "../engine/src/audit.mjs";
import { createGatewayClient } from "./gateway-client.mjs";
import { gatewayModeFromEnv } from "./gateway-config.mjs";
import { MatrixClient } from "../engine/src/matrix-transport.mjs";
import { matrixOutboxPath } from "../engine/src/matrix-outbox.mjs";
import { CLI_RUNTIME_NAMES } from "../engine/src/cli-runtimes.mjs";
import { parseMentionIds } from "../engine/src/mentions.mjs";
import { agentTemplateIds, mergeRoleTemplates, normalizeTemplateIds } from "./composite-roles.mjs";
import { scripts as builtinScripts } from "../engine/src/script-peer.mjs";
import {
  buildOriginPolicy,
  extraAllowedOrigins,
  hostMatchesLocalAddress,
  requestOriginMatchesHost,
} from "./origin-policy.mjs";
import {
  agentWorkspacePath,
  ensureNodeWorkspaceDir,
  taskWorkspacePath,
  workspaceRootFromEnv,
} from "./node-workspaces.mjs";
import { NodeDiscovery } from "../engine/src/node-discovery.mjs";
import {
  defaultNodeEndpoint,
  lanEndpoints,
  loadOrCreateNodeIdentity,
  publicNodeInfo,
} from "./node-identity.mjs";
import { buildMatrixAgentCards, buildOrgView, normalizeOrgName } from "./matrix-org.mjs";
import { remoteOrgAgentEntry } from "./org-directory-view.mjs";
import { selectMentions } from "./mentions-view.mjs";
import { DecentralizedHost } from "./decentralized/host.mjs";
import { publicOrgState } from "../engine/src/decentralized/org-ledger.mjs";
import {
  activeOrgHosts,
  buildCaBundle,
  buildHostFederationConfig,
  dnsRecordsFromHosts,
  ensureFederationAssets,
  isFederationServerName,
  pathForTuwunel,
  peerCaCertsFromHosts,
  writeCaBundle,
  writeDnsHosts,
} from "./federation.mjs";
import { FederationDnsServer } from "./federation-dns.mjs";
import { PairingCodeStore, PeerStore, acceptPairingRequest, pairWithPeer } from "./peers.mjs";
import { PeerInbox, PeerOutbox } from "./peer-events.mjs";
import { createLocalRuntime } from "../scripts/host-adapters.mjs";

// Only runtimes with a real pre-tool hook may opt into toolGate. Codex is
// auto-wired by CliAdapter; other CLI runtimes remain prompt-only.
const TOOL_GATE_RUNTIMES = new Set(["claude", "codex"]);

const here = dirname(fileURLToPath(import.meta.url));
const webDist = process.env.AGENT_IM_WEB_DIST
  ? resolve(process.env.AGENT_IM_WEB_DIST)
  : resolve(here, "..", "web", "dist");
const portArg = process.argv.indexOf("--port");
const port = Number(portArg >= 0 ? process.argv[portArg + 1] : (process.env.PORT ?? 8790));
const hostName = String(process.env.AGENT_IM_HOST ?? "").trim() || "127.0.0.1";
const log = (...args) => console.log(...args);
const authEnabled = !/^(0|false|off|disabled)$/i.test(String(process.env.AGENT_IM_AUTH ?? "").trim());
let agentImRole;
try {
  agentImRole = parseAgentImRole(process.env.AGENT_IM_ROLE);
} catch (err) {
  console.error(`[app] ${err.message}`);
  process.exit(1);
}
if (agentImRole === "hub") {
  // P1 hub role runs a standalone communication-only server: no Store,
  // gateway host, runtime, turn store, workspace or peer/exec path is created.
  await runHubServer({ port, hostName, dataDir, log, env: process.env });
  process.exit(0);
}
if (agentImRole !== "mesh") log(`[app] role=${agentImRole}`);
if (authEnabled && !existsSync(join(dataDir, "state.json"))) {
  // Fresh instance: serve the first-run web setup page to create the host master account.
  const setupCode = await runSetupServer({ dataDir, port, hostName, webDist, log });
  process.exit(Number.isInteger(setupCode) ? setupCode : 0);
}
// The control plane owns child-runtime env policy; adapters do not.
const sanitizedEnvKeys = applyAgentEnvPolicy(process.env);
if (sanitizedEnvKeys.length) {
  log(`[app] sanitized parent agent env: ${sanitizedEnvKeys.join(", ")}`);
}

// File-backed secrets are the default for the intranet v1. Once state.json has
// references, disabling this requires restoring the pre-migration backup.
const secretsDisabled = /^(0|false|off|disabled)$/i.test(String(process.env.AGENT_IM_SECRETS ?? "").trim());
const secretStore = secretsDisabled ? null : new FileSecretStore({ path: join(dataDir, "secrets.json") });
const parallelismConfig = readParallelismConfig(process.env);
let parallelismGateSnapshot = null;
const store = new Store({ dataDir, secretStore, parallelismConfig });
if (secretStore) log("[app] secrets enabled; state.json stores references only");

function earlyAudit(entry = {}) {
  try {
    writeFileSync(
      join(dataDir, "audit.jsonl"),
      `${JSON.stringify({ ts: new Date().toISOString(), tenantId: "default", ...entry })}\n`,
      { flag: "a" },
    );
  } catch {
    // startup audit best-effort; refusal still fails closed
  }
}

let systemIdentity = store.state.systemIdentity ?? null;
const envSystemLocalpart = String(process.env.AGENT_IM_SYSTEM_LOCALPART ?? "").trim();
if (envSystemLocalpart) {
  try {
    validateSystemLocalpart(envSystemLocalpart);
    if (systemIdentity?.localpart && systemIdentity.localpart !== envSystemLocalpart) {
      throw Object.assign(
        new Error("AGENT_IM_SYSTEM_LOCALPART does not match state.systemIdentity.localpart"),
        { code: "invalid_system_localpart" },
      );
    }
  } catch (err) {
    earlyAudit({
      kind: "control_identity_invalid_localpart",
      systemId: systemIdentity?.id ?? null,
      reason: String(err.message).slice(0, 500),
    });
    console.error(`[app] invalid system identity configuration: ${err.message}`);
    process.exit(1);
  }
}
if (systemIdentity) {
  try {
    validateSystemIdentityConfig({ id: systemIdentity.id, localpart: systemIdentity.localpart });
  } catch (err) {
    earlyAudit({
      kind: "control_identity_invalid_localpart",
      systemId: systemIdentity.id ?? null,
      reason: String(err.message).slice(0, 500),
    });
    console.error(`[app] invalid system identity configuration: ${err.message}`);
    process.exit(1);
  }
}
if (secretStore?.has("system.pending")) {
  let pendingMeta;
  try {
    const pending = normalizePendingRotation(secretStore.get("system.pending"));
    pendingMeta = { mode: pending.mode, stagedAt: pending.stagedAt ?? null };
  } catch (err) {
    pendingMeta = { mode: null, error: String(err.message).slice(0, 200) };
  }
  earlyAudit({
    kind: "control_identity_pending_rotation",
    systemId: systemIdentity?.id ?? null,
    ...pendingMeta,
  });
  console.error(
    "[app] system identity rotation incomplete (system_identity_rotation_incomplete); run scripts/system-identity.mjs recover before starting",
  );
  process.exit(1);
}
let controlIdentityMode = "legacy";
let controlIdentityFallbackReason = null;
try {
  const resolvedMode = resolveControlIdentityMode({ env: process.env, systemIdentity });
  controlIdentityMode = resolvedMode.mode;
  controlIdentityFallbackReason = resolvedMode.reason;
} catch (err) {
  console.error(`[app] ${err.message}`);
  process.exit(1);
}
if (controlIdentityMode === "legacy") {
  earlyAudit({ kind: "control_sender_fallback", reason: controlIdentityFallbackReason });
}

// Auth is on by default. Set AGENT_IM_AUTH=disabled for local single-user
// loopback mode. When auth is enabled and no user exists yet, the first master
// credentials must be supplied by the deployer (AGENT_IM_ADMIN_USER +
// AGENT_IM_ADMIN_PASSWORD) or pre-created by scripts/init-instance.mjs.
const ttlHours =
  process.env.AGENT_IM_SESSION_TTL_HOURS === undefined ? 0 : Number(process.env.AGENT_IM_SESSION_TTL_HOURS);
const sessionTtlMs =
  !Number.isFinite(ttlHours) || ttlHours <= 0 ? 0 : Math.min(720, ttlHours) * 60 * 60 * 1000;
const secureCookies = process.env.AGENT_IM_SECURE_COOKIES === "1";
const auth = new AuthStore({ dataDir, sessionTtlMs });
const avatarStore = new AvatarStore({ dataDir });
const loginLimiter = new LoginLimiter();
const writeLimiter = new FixedWindowLimiter({
  limit: Math.max(10, Number(process.env.AGENT_IM_WRITE_RATE_LIMIT) || 120),
  windowMs: 60_000,
});
const searchRateLimiter = new FixedWindowLimiter({
  limit: Math.max(1, Number(process.env.AGENT_IM_SEARCH_RATE_LIMIT) || SEARCH_RATE_LIMIT),
  windowMs: 60_000,
});
const searchConcurrencyLimiter = new KeyedConcurrencyLimiter({
  limit: Math.max(1, Number(process.env.AGENT_IM_SEARCH_CONCURRENCY) || SEARCH_CONCURRENCY),
});
const agentTokens = new AgentTokenStore(join(dataDir, "agent-tokens.json"));
const agentApiReadLimiter = new FixedWindowLimiter({
  limit: Math.max(1, Number(process.env.AGENT_IM_AGENT_API_READ_RPM) || 240),
  windowMs: 60_000,
});
const agentApiWriteLimiter = new FixedWindowLimiter({
  limit: Math.max(1, Number(process.env.AGENT_IM_AGENT_API_WRITE_RPM) || 60),
  windowMs: 60_000,
});
const agentApiWaitLimiter = new KeyedConcurrencyLimiter({
  limit: Math.max(1, Number(process.env.AGENT_IM_AGENT_API_WAIT_CONCURRENCY) || 2),
});
const agentApiStreamLimiter = new KeyedConcurrencyLimiter({
  limit: Math.max(1, Number(process.env.AGENT_IM_AGENT_API_STREAM_CONCURRENCY) || 2),
});
const agentApiStreamMaxMs = (() => {
  const raw = Number(process.env.AGENT_IM_AGENT_API_STREAM_MAX_MS);
  if (!Number.isFinite(raw) || raw <= 0) return 30 * 60_000;
  return Math.max(100, Math.floor(raw));
})();
const agentApiStreamHeartbeatMs = (() => {
  const raw = Number(process.env.AGENT_IM_AGENT_API_STREAM_HEARTBEAT_MS);
  if (!Number.isFinite(raw) || raw <= 0) return 15_000;
  return Math.max(50, Math.floor(raw));
})();
const EXTERNAL_STALE_MS = Math.max(1000, Number(process.env.AGENT_IM_EXTERNAL_STALE_MS) || 900_000);
const agentApiIdempotency = new AgentIdempotencyStore({
  filePath: join(dataDir, "agent-api-idempotency.json"),
});
const agentLeases = new AgentLeaseStore({
  onAcquire: ({ agentId, clientId, expiresAt }) => {
    writeAudit({ kind: "agent_lease_acquired", agentId, clientId, expiresAt });
  },
  onRelease: (lease, reason) => {
    writeAudit({
      kind: "agent_lease_released",
      agentId: lease.agentId,
      ...(lease.clientId ? { clientId: lease.clientId } : {}),
      reason,
    });
  },
});
const agentLeaseSweepTimer = setInterval(() => agentLeases.sweep(), 500);
agentLeaseSweepTimer.unref?.();
const agentWriteLocks = new Map();
const approvals = new ApprovalStore({
  path: join(dataDir, "approvals.json"),
  isBlocked: (approval) => decisionBlockedForApproval({ store, approval }),
});
const backups = new BackupManager({ dataDir, key: process.env.AGENT_IM_BACKUP_KEY ?? null });
const hosts = new HostStore({ path: join(dataDir, "hosts.json") });
const mediaIndex = new MediaIndex({ path: join(dataDir, "media-index.json") });
const uploadMaxMb = (() => {
  const raw = Number(process.env.AGENT_IM_UPLOAD_MAX_MB);
  if (!Number.isFinite(raw) || raw <= 0) return 25;
  return Math.min(200, Math.max(1, raw));
})();
const uploadMaxBytes = Math.floor(uploadMaxMb * 1024 * 1024);
const uploadChunkBytes = Math.min(uploadMaxBytes, 4 * 1024 * 1024);
const uploadBodyLimit = Math.ceil((uploadMaxBytes * 4) / 3) + 1024 * 1024;
const agentApiMediaMaxBytes = (() => {
  const raw = Number(process.env.AGENT_IM_AGENT_API_MEDIA_MAX_BYTES);
  if (!Number.isFinite(raw) || raw <= 0) return 20 * 1024 * 1024;
  return Math.min(200 * 1024 * 1024, Math.max(1, Math.floor(raw)));
})();
const agentMediaBodyLimit = Math.ceil(uploadMaxBytes * 1.4);
const uploadSessionTtlMs = Math.max(60_000, Number(process.env.AGENT_IM_UPLOAD_TTL_MS) || 15 * 60_000);
const uploadMaxSessions = Math.max(1, Number(process.env.AGENT_IM_UPLOAD_MAX_SESSIONS) || 20);
const uploadMaxSessionsPerUser = Math.max(1, Number(process.env.AGENT_IM_UPLOAD_MAX_SESSIONS_PER_USER) || 4);
const uploadSweepMs = Math.min(
  60_000,
  Math.max(1_000, Number(process.env.AGENT_IM_UPLOAD_SWEEP_MS) || 30_000),
);
const uploadSessions = new UploadSessionStore({
  ttlMs: uploadSessionTtlMs,
  maxSessions: uploadMaxSessions,
  maxPerUser: uploadMaxSessionsPerUser,
  sweepMs: uploadSweepMs,
});

function attachmentMsgtype(contentType) {
  const type = String(contentType ?? "").toLowerCase();
  if (type.startsWith("image/")) return "m.image";
  if (type.startsWith("audio/")) return "m.audio";
  if (type.startsWith("video/")) return "m.video";
  return "m.file";
}

async function uploadAttachmentMessage(roomId, room, sender, { filename, contentType, caption, bytes }) {
  const msgtype = attachmentMsgtype(contentType);
  const info = { mimetype: contentType, size: bytes.length, name: filename };
  const mentions = caption ? mentionIdsIn(caption, room) : [];
  let mxc;
  let sent;
  try {
    mxc = await sender.client.uploadMedia(bytes, { contentType, filename });
    mediaIndex.add(mxc, roomId);
    sent = await sender.client.send(roomId, {
      threadId: "main",
      msgtype,
      text: caption || filename,
      mentions,
      url: mxc,
      info,
    });
  } catch (err) {
    if (isMembershipLeftError(err)) {
      const dropped = await dropStaleRoomMember(roomId, sender.id);
      err.leftRoom = dropped;
    }
    throw err;
  }
  store.markRead(roomId, Date.now(), sender.id);
  clearRoomInterruptFences(roomId);
  return {
    eventId: sent.eventId,
    mentions,
    message: {
      id: sent.eventId,
      sender: sender.id,
      senderName: sender.name,
      displayName: sender.displayName,
      kind: "human",
      msgtype,
      text: caption || filename,
      url: mxc,
      fileInfo: info,
      mentions,
      createdAt: Date.now(),
    },
  };
}

function leftRoomErrorResponse(res, dropped) {
  return json(res, 403, {
    error: dropped.deleted
      ? "你已不在这个房间，会话已移除"
      : "你已不在这个房间（可能已退出或被移除），已刷新会话",
    code: "left_room",
  });
}
const issues = new IssueStore({ path: join(dataDir, "issues.json") });
const artifacts = new ArtifactStore({ path: join(dataDir, "artifacts.json") });
const nodeIdentity = loadOrCreateNodeIdentity({ dataDir, name: process.env.AGENT_IM_NODE_NAME });
const peerStore = new PeerStore({ path: join(dataDir, "peers.json") });
const peerOutbox = new PeerOutbox({ path: join(dataDir, "peer-outbox.json") });
const peerInbox = new PeerInbox({ path: join(dataDir, "peer-inbox.json") });
const pairingCodes = new PairingCodeStore();
const nodeEndpoint = defaultNodeEndpoint({ port });
const peerRuntimes = new Map();
let nodeDiscovery = null;
const orgNetworkEnabled = /^(1|true|on|enabled)$/i.test(
  String(process.env.AGENT_IM_ORG_NETWORK ?? "0").trim(),
);
const discoveryDisabled = /^(0|false|off|disabled)$/i.test(
  String(process.env.AGENT_IM_NODE_DISCOVERY ?? "").trim(),
);
const peerPingRaw = process.env.AGENT_IM_PEER_PING_MS;
const peerPingMs =
  peerPingRaw !== undefined && /^(0|false|off|disabled)$/i.test(String(peerPingRaw).trim())
    ? 0
    : Math.max(1000, Number(peerPingRaw) || 15000);
let peerPingTimer = null;

async function pingPeer(peer) {
  if (!peer?.endpoint || !peer?.outboundToken) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetch(`${peer.endpoint}/api/peer/ping`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-AgentIM-Node": nodeIdentity.nodeId,
        Authorization: `Bearer ${peer.outboundToken}`,
      },
      body: "{}",
      signal: controller.signal,
    });
    if (res.ok) {
      peerStore.markSeen(peer.nodeId);
      flushPeerOutbox(peer.nodeId).catch(() => {});
    } else peerStore.markOffline(peer.nodeId);
  } catch {
    peerStore.markOffline(peer.nodeId);
  } finally {
    clearTimeout(timer);
  }
}

function startPeerPings() {
  if (!peerPingMs || peerPingTimer) return;
  const tick = () => {
    for (const peer of peerStore.all()) {
      if (peer.status === "disabled" || !peer.endpoint || !peer.outboundToken) continue;
      pingPeer(peer).catch(() => {});
    }
  };
  tick();
  peerPingTimer = setInterval(tick, peerPingMs);
  peerPingTimer.unref?.();
}

function discoveryAgents() {
  return store.agents
    .filter((agent) => agent.status !== "deleted" && agent.visibility === "public")
    .map((agent) => agent.id);
}

function refreshNodeDiscovery() {
  if (!nodeDiscovery) return;
  nodeDiscovery.agents = discoveryAgents();
  nodeDiscovery.announce();
}

const orgExecProbeCache = new Map();

async function probeOrgHostExec(hostId, { fresh = false } = {}) {
  const key = String(hostId ?? "");
  if (!key) return { online: false, remoteExecution: false };
  const cached = orgExecProbeCache.get(key);
  if (!fresh && cached && Date.now() - cached.at < 15_000) return cached;
  const target = orgHost?.sharedHost?.(key);
  if (!target) {
    const missing = { at: Date.now(), online: false, remoteExecution: false };
    orgExecProbeCache.set(key, missing);
    return missing;
  }
  let result = { at: Date.now(), online: false, remoteExecution: false };
  try {
    const res = await orgHost.signedFetchTo(key, "/api/net/exec/info", {
      method: "GET",
      signal: AbortSignal.timeout(2500),
    });
    const data = await res.json().catch(() => null);
    result = {
      at: Date.now(),
      online: Boolean(res.ok && data?.ok),
      remoteExecution: Boolean(res.ok && data?.remoteExecution),
    };
  } catch {
    // unreachable host -> offline
  }
  orgExecProbeCache.set(key, result);
  return result;
}

function hostStatusFor(agent) {
  const hostId = agent?.hostId ?? "local";
  if (hostId === "local") return "local";
  if (String(hostId).startsWith("peer:")) {
    const peer = peerStore.get(String(hostId).slice("peer:".length));
    if (!peer) return "unknown";
    return peer.status === "active" ? "online" : "offline";
  }
  if (String(hostId).startsWith("org:")) {
    const targetId = String(hostId).slice("org:".length);
    if (!orgHost?.sharedHost(targetId)) return "offline";
    const probe = orgExecProbeCache.get(targetId);
    if (!probe) return "online";
    if (!probe.online) return "offline";
    return probe.remoteExecution ? "online" : "remote-exec-disabled";
  }
  return hosts.get(hostId)?.status ?? "unknown";
}

function normalizeAgentHostId(raw) {
  const value = raw === undefined || raw === null || String(raw).trim() === "" ? "local" : String(raw).trim();
  if (value === "local") return "local";
  if (value.startsWith("peer:")) {
    if (gatewayMode === "process") {
      throw Object.assign(new Error("peer-hosted agents require AGENT_IM_GATEWAY=inprocess"), {
        status: 400,
      });
    }
    const nodeId = value.slice("peer:".length).trim();
    const peer = peerStore.get(nodeId);
    if (!peer || peer.status === "disabled") {
      throw Object.assign(new Error(`peer node not found: ${nodeId}`), { status: 400 });
    }
    return `peer:${nodeId}`;
  }
  if (value.startsWith("org:")) {
    const targetHostId = value.slice("org:".length).trim();
    if (!orgHost) throw Object.assign(new Error("org network is not available"), { status: 400 });
    if (!targetHostId || targetHostId === orgHost.hostId) {
      throw Object.assign(new Error("bad org hostId"), { status: 400 });
    }
    if (!orgHost.sharedHost(targetHostId)) {
      throw Object.assign(new Error(`org host not available in a shared organization: ${targetHostId}`), {
        status: 400,
      });
    }
    return `org:${targetHostId}`;
  }
  if (value.startsWith("host_")) {
    const host = hosts.get(value);
    if (!host || host.status === "revoked") {
      throw Object.assign(new Error(`host not found: ${value}`), { status: 400 });
    }
    return value;
  }
  throw Object.assign(new Error("bad hostId"), { status: 400 });
}

function authenticatePeerRequest(req) {
  const nodeId = String(req.headers["x-agentim-node"] ?? "").trim();
  const token = String(req.headers.authorization ?? "")
    .replace(/^Bearer\s+/i, "")
    .trim();
  if (!nodeId || !token) return null;
  if (!peerStore.verifyInbound(nodeId, token)) return null;
  schedulePeerOutboxFlush(nodeId);
  return peerStore.get(nodeId);
}

async function peerRuntimeFor(peer, agentConfig, taskId = null, toolGate = null) {
  const configHash = createHash("sha256")
    .update(JSON.stringify({ config: agentConfig, toolGate }))
    .digest("hex")
    .slice(0, 16);
  const key = `${peer.nodeId}:${agentConfig.id ?? agentConfig.name ?? "agent"}:${taskId ?? ""}:${configHash}`;
  const existing = peerRuntimes.get(key);
  if (existing && existing.type === agentConfig.runtime) return existing.runtime;
  try {
    await existing?.runtime?.close?.();
  } catch {
    // best effort
  }
  const hostData = join(dataDir, "peer-hosts", peer.nodeId);
  const nodeRoot = workspaceRootFromEnv();
  const peerWorkspaceRoot = nodeRoot ? join(nodeRoot, "peers", peer.nodeId) : null;
  const runtime = await createLocalRuntime(agentConfig, {
    hostData,
    workspaceRoot: peerWorkspaceRoot,
    taskId,
    toolGate,
    log: (...args) => log(`[peer:${peer.nodeId}]`, ...args),
  });
  if (peerRuntimes.size >= 200) {
    const [oldestKey, oldest] = peerRuntimes.entries().next().value ?? [];
    if (oldestKey) {
      peerRuntimes.delete(oldestKey);
      try {
        await oldest?.runtime?.close?.();
      } catch {
        // best effort
      }
    }
  }
  peerRuntimes.set(key, { type: agentConfig.runtime, runtime });
  return runtime;
}
const ORG_REMOTE_EXEC_PATH = join(dataDir, "org-remote-exec.json");
const ORG_EXEC_RUNTIMES = new Set(["claude", "codex", "hermes", "openclaw", "dsh", "script"]);
const orgExecActive = new KeyedConcurrencyLimiter({
  limit: Math.max(1, Number(process.env.AGENT_IM_ORG_EXEC_MAX_CONCURRENT) || 4),
});

function readOrgRemoteExecPolicy() {
  try {
    if (!existsSync(ORG_REMOTE_EXEC_PATH)) return { enabled: false, allowedSenders: [] };
    const raw = JSON.parse(readFileSync(ORG_REMOTE_EXEC_PATH, "utf8"));
    return {
      enabled: raw?.enabled === true,
      allowedSenders: Array.isArray(raw?.allowedSenders)
        ? [...new Set(raw.allowedSenders.map(String).filter(Boolean))]
        : [],
    };
  } catch {
    return { enabled: false, allowedSenders: [] };
  }
}

let orgRemoteExecPolicy = readOrgRemoteExecPolicy();

function orgRemoteExecEnvOverride() {
  const flag = String(process.env.AGENT_IM_ORG_REMOTE_EXEC ?? "")
    .trim()
    .toLowerCase();
  if (["0", "false", "off", "disabled"].includes(flag)) return false;
  if (["1", "true", "on", "enabled"].includes(flag)) return true;
  return null;
}

function orgRemoteExecStatus() {
  const override = orgRemoteExecEnvOverride();
  return {
    enabled: override === null ? orgRemoteExecPolicy.enabled : override,
    allowedSenders: [...orgRemoteExecPolicy.allowedSenders],
    source: override === null ? "policy" : "env",
  };
}

function orgRemoteExecAllowsSender(senderHostId) {
  const status = orgRemoteExecStatus();
  if (!status.enabled) return false;
  if (status.source === "env") return true;
  return status.allowedSenders.includes(String(senderHostId ?? ""));
}

function saveOrgRemoteExecPolicy(next) {
  orgRemoteExecPolicy = next;
  writeFileAtomic(ORG_REMOTE_EXEC_PATH, JSON.stringify(next, null, 2) + "\n");
  return orgRemoteExecPolicy;
}

function sanitizeClaudeExtraArgs(input) {
  if (!Array.isArray(input)) return [];
  const kept = [];
  for (let i = 0; i < input.length; i += 1) {
    const arg = String(input[i] ?? "");
    if (arg === "--tools" || arg === "--allowedTools") {
      const value = String(input[i + 1] ?? "");
      if (/^[A-Za-z0-9_,.-]*$/.test(value)) {
        kept.push(arg, value);
        i += 1;
      }
    } else if (arg === "--permission-mode") {
      const value = String(input[i + 1] ?? "");
      if (value === "dontAsk") {
        kept.push(arg, value);
        i += 1;
      }
    }
  }
  return kept;
}

function sanitizeOrgExecConfig(config) {
  if (!config || typeof config !== "object" || !ORG_EXEC_RUNTIMES.has(config.runtime)) {
    throw Object.assign(new Error("unsupported or missing agent runtime"), { status: 400 });
  }
  const safe = {
    id: String(config.id ?? "").slice(0, 200),
    name:
      String(config.name ?? "agent")
        .replace(/[^a-zA-Z0-9._-]/g, "-")
        .slice(0, 60) || "agent",
    displayName: String(config.displayName ?? "").slice(0, 120),
    runtime: config.runtime,
    model: typeof config.model === "string" ? config.model.slice(0, 100) : null,
    hermesProfile: typeof config.hermesProfile === "string" ? config.hermesProfile.slice(0, 80) : null,
    dshProfile: typeof config.dshProfile === "string" ? config.dshProfile.slice(0, 80) : null,
    sessionScope: config.sessionScope === "agent" ? "agent" : "room",
    fullAccess: Boolean(config.fullAccess),
    toolGate: false,
    cwd: null,
  };
  if (config.runtime === "script") {
    safe.script = ["reviewer", "echo", "worker"].includes(config.script) ? config.script : "reviewer";
    return safe;
  }
  safe.systemPrompt = typeof config.systemPrompt === "string" ? config.systemPrompt.slice(0, 24000) : "";
  if (config.runtime === "claude") safe.extraArgs = sanitizeClaudeExtraArgs(config.extraArgs);
  return safe;
}

const orgExecRuntimes = new OrgExecRuntimePool({
  maxEntries: 200,
  idleMs: Math.max(60_000, Number(process.env.AGENT_IM_ORG_EXEC_RUNTIME_TTL_MS) || 30 * 60_000),
});
const orgExecRuntimeTimer = setInterval(() => {
  orgExecRuntimes.prune().catch((err) => log(`[org-exec] runtime prune failed: ${err.message}`));
}, 60_000);
orgExecRuntimeTimer.unref?.();

async function orgExecRuntimeFor(senderHostId, agentConfig, taskId = null) {
  const safeSender =
    String(senderHostId || "unknown")
      .replace(/[^a-zA-Z0-9._-]/g, "-")
      .slice(0, 80) || "unknown";
  const configHash = createHash("sha256")
    .update(JSON.stringify({ config: agentConfig }))
    .digest("hex")
    .slice(0, 16);
  const key = `${safeSender}:${agentConfig.id ?? agentConfig.name ?? "agent"}:${taskId ?? ""}:${configHash}`;
  const hostData = join(dataDir, "org-exec-hosts", safeSender);
  const nodeRoot = workspaceRootFromEnv();
  const workspaceRoot = nodeRoot ? join(nodeRoot, "org-hosts", safeSender) : null;
  return orgExecRuntimes.acquire(key, agentConfig.runtime, () =>
    createLocalRuntime(agentConfig, {
      hostData,
      workspaceRoot,
      taskId,
      toolGate: null,
      log: (...args) => log(`[org-exec:${safeSender}]`, ...args),
    }),
  );
}

function sendOrgExecJson(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

async function handleOrgHostExecRequest({ res, rawBody, senderHostId }) {
  if (!orgRemoteExecStatus().enabled) {
    sendOrgExecJson(res, 403, { error: "remote execution disabled on this host" });
    return;
  }
  if (!orgRemoteExecAllowsSender(senderHostId)) {
    sendOrgExecJson(res, 403, { error: "sender host is not allowed for remote execution on this host" });
    return;
  }
  if (String(rawBody ?? "").length > 512 * 1024) {
    sendOrgExecJson(res, 413, { error: "remote turn request too large" });
    return;
  }
  let body;
  try {
    body = rawBody?.trim() ? JSON.parse(rawBody) : {};
  } catch {
    sendOrgExecJson(res, 400, { error: "invalid JSON body" });
    return;
  }
  const config = body?.agentConfig;
  if (!config || typeof config !== "object" || typeof config.runtime !== "string") {
    sendOrgExecJson(res, 400, { error: "agentConfig required" });
    return;
  }
  if (config.toolGate) {
    sendOrgExecJson(res, 400, { error: "org host execution does not support toolGate yet" });
    return;
  }
  let safeConfig;
  try {
    safeConfig = sanitizeOrgExecConfig(config);
  } catch (err) {
    sendOrgExecJson(res, err.status ?? 400, { error: err.message });
    return;
  }
  if (!orgExecActive.tryAcquire(senderHostId)) {
    sendOrgExecJson(res, 429, { error: "remote execution concurrency limit reached" });
    return;
  }
  const taskId = String(body?.taskId ?? body?.envelope?.message?.taskId ?? "").trim() || null;
  let lease;
  try {
    lease = await orgExecRuntimeFor(senderHostId, safeConfig, taskId);
  } catch (err) {
    orgExecActive.release(senderHostId);
    sendOrgExecJson(res, 400, { error: err.message });
    return;
  }
  const runtime = lease.runtime;
  writeAudit({
    kind: "org_host_exec_turn",
    senderHostId,
    agentId: safeConfig.id ?? null,
    runtime: safeConfig.runtime,
    ...(taskId ? { taskId } : {}),
  });
  let discardRuntime = false;
  try {
    res.writeHead(200, {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache",
    });
    const session = await runtime.ensureSession({
      roomId: body?.envelope?.message?.roomId ?? "!unknown",
      threadId: body?.envelope?.message?.threadId ?? "main",
    });
    const streamed = await streamRuntimeTurn({
      runtime,
      session,
      envelope: body?.envelope ?? {},
      res,
    });
    discardRuntime = streamed.discarded;
  } catch (err) {
    discardRuntime = true;
    if (!res.writableEnded && !res.destroyed) {
      res.write(`${JSON.stringify({ type: "error", error: err.message ?? String(err) })}\n`);
    }
  } finally {
    orgExecActive.release(senderHostId);
    await lease.release({ discard: discardRuntime || res.destroyed });
    if (!res.writableEnded && !res.destroyed) res.end();
  }
}
handleOrgHostExecRequest.capability = ({ senderHostId } = {}) => ({
  enabled: orgRemoteExecStatus().enabled,
  allowed: orgRemoteExecAllowsSender(senderHostId),
});

if (authEnabled) {
  if (auth.userCount === 0) {
    const password = String(process.env.AGENT_IM_ADMIN_PASSWORD ?? "");
    const username = String(process.env.AGENT_IM_ADMIN_USER ?? store.human.name ?? "").trim();
    if (!username || !password) {
      throw new Error(
        "auth is enabled but no users exist; set AGENT_IM_ADMIN_USER and AGENT_IM_ADMIN_PASSWORD, or initialize the instance with scripts/init-instance.mjs",
      );
    }
    auth.ensureAdmin({
      id: store.human.id,
      username,
      password,
      displayName: store.human.displayName || username,
      tenantId: store.human.tenantId,
    });
    log(`[app] auth enabled; created admin "${username}"`);
  } else {
    log(`[app] auth enabled; ${auth.userCount} user(s)`);
  }
} else {
  log("[app] auth disabled (AGENT_IM_AUTH=disabled)");
}

const goals = new GoalStore(join(dataDir, "goals.json"));
const goalLoopRuns = new Map();
let goalLoopRunner = null;
const agentWebhooksPath = join(dataDir, "agent-webhooks.json");
let agentWebhooksCache = null;

function loadAgentWebhooks() {
  if (agentWebhooksCache) return agentWebhooksCache;
  try {
    const raw = JSON.parse(readFileSync(agentWebhooksPath, "utf8"));
    agentWebhooksCache = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    agentWebhooksCache = {};
  }
  return agentWebhooksCache;
}

function saveAgentWebhooks(next) {
  agentWebhooksCache = next;
  writeFileAtomic(agentWebhooksPath, `${JSON.stringify(next, null, 2)}\n`);
  try {
    chmodSync(agentWebhooksPath, 0o600);
  } catch {
    /* best effort */
  }
}

async function dispatchAgentWebhook({
  agentId,
  event = "inbox",
  eventId = null,
  roomId = null,
  threadId = null,
  type = null,
}) {
  const map = loadAgentWebhooks();
  const sub = map[agentId];
  if (!sub?.url || !Array.isArray(sub.events) || !sub.events.includes(event)) return;
  const body = buildAgentWebhookPayload({ event, agentId, eventId, roomId, threadId, type });
  const timestamp = String(Date.now());
  const signature = signAgentWebhook({ secret: sub.secret, timestamp, body });
  const allowHosts = String(process.env.AGENT_IM_AGENT_WEBHOOK_ALLOWLIST ?? "")
    .split(",")
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
  try {
    const result = await safeOutboundWebhookFetch(sub.url, {
      body,
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": `${agentId}:${eventId ?? timestamp}`,
        "X-AgentIM-Event": event,
        "X-AgentIM-Timestamp": timestamp,
        "X-AgentIM-Signature": signature,
      },
      timeoutMs: 5000,
      maxResponseBytes: 8192,
      allowHosts,
    });
    writeAudit({
      kind: "agent_webhook_delivered",
      agentId,
      event,
      eventId: eventId ?? null,
      status: result.status,
      result: result.ok ? "ok" : "failed",
    });
  } catch (err) {
    writeAudit({
      kind: "agent_webhook_failed",
      agentId,
      event,
      eventId: eventId ?? null,
      error: String(err.message).slice(0, 200),
      result: "failed",
    });
  }
}
const automationRuns = new AutomationRunStore(join(dataDir, "automation-runs.json"), {
  maxRuns: Number(process.env.AGENT_IM_AUTOMATION_MAX_RUNS) || 5000,
  retentionMs: Number(process.env.AGENT_IM_AUTOMATION_RUN_RETENTION_MS) || 30 * 24 * 60 * 60_000,
});
let automationEngine = null;
const tasks = new TaskStore(join(dataDir, "tasks.json"), {
  maxTerminalTasks: Number(process.env.AGENT_IM_MAX_TASKS) || 5000,
  onChange: (task, action, meta) => {
    if (task?.goalId) goals.noteTaskActivity(task.goalId, tasks.list());
    notifyAutomationTaskChange(task, action, meta);
  },
});
const automations = new AutomationStore(join(dataDir, "automations.json"), {
  validate: (rule, previous) => validateAutomationRuleTargets(rule, previous),
});
automationEngine = new AutomationEngine({
  rules: automations,
  runs: automationRuns,
  sendRoom: (roomId, payload, meta = {}) => {
    const rule = meta?.rule ?? null;
    const actor = normalizeActor({
      id: `automation:${rule?.id ?? "automation"}`,
      kind: "automation",
      name: rule?.name || rule?.id || "自动化规则",
    });
    return sendControlMessage(roomId, payload, { event: "automation_message", actor });
  },
  resolveRoom: (rule, roomId) => resolveAutomationRoom(rule, roomId),
  resolveMentions: (text, room, explicit) => strictAutomationMentionIds(text, room, explicit),
  createTask: (rule, run, step, input) => automationCreateTask(rule, run, step, input),
  dispatchTask: (rule, run, step, input) => automationDispatchTask(rule, run, step, input),
  wakeAgent: (rule, run, step, input) => automationWakeAgent(rule, run, step, input),
  postWebhook: (rule, run, step, input) => automationPostWebhook(rule, run, step, input),
  canRunRule: automationOwnerIsValid,
  audit: writeAudit,
  log,
});
const automationWebhookLimiter = new AutomationWebhookLimiter();
const admin = createMatrixAdmin({
  homeserver: store.homeserver,
  registrationToken: store.registrationToken,
});

const kinds = new Map([[store.human.id, "human"]]);
for (const agent of store.agents) kinds.set(agent.id, "agent");
if (systemIdentity?.id) kinds.set(systemIdentity.id, "system");
for (const user of auth.listUsers()) {
  if (!user.matrixId && String(user.id).startsWith("@")) auth.setMatrixId(user.id, user.id);
  if (user.matrixId) kinds.set(user.matrixId, "human");
}
const systemIds = new Set();
if (systemIdentity?.id) systemIds.add(systemIdentity.id);
function isSystemIdentityId(id) {
  return Boolean(id) && systemIds.has(String(id));
}
const userClients = new Map();

function matrixLocalpartFor(username) {
  return (
    String(username ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9._=-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "user"
  );
}

async function provisionMatrixUser({ userId, username, displayName }) {
  if (!secretStore)
    throw Object.assign(new Error("secrets store is required for Matrix identities"), { status: 400 });
  if (!store.registrationToken) {
    throw Object.assign(new Error("Matrix registration token is not configured"), { status: 400 });
  }
  const matrixUsername = matrixLocalpartFor(username);
  const matrixPassword = randomBytes(24).toString("base64url");
  const reg = await admin.register({ username: matrixUsername, password: matrixPassword });
  if (!reg?.user_id) {
    throw Object.assign(new Error(`Matrix username already exists: ${matrixUsername}`), { status: 409 });
  }
  let token = reg.access_token;
  if (!token) {
    const session = await admin.login({ username: matrixUsername, password: matrixPassword });
    token = session?.access_token;
  }
  if (!token) throw Object.assign(new Error("Matrix login failed after registration"), { status: 502 });
  await admin.setDisplayName(token, reg.user_id, displayName || username).catch(() => {});
  secretStore.set(`user.${userId}.matrixPassword`, matrixPassword);
  secretStore.set(`user.${userId}.accessToken`, token);
  auth.setMatrixId(userId, reg.user_id);
  kinds.set(reg.user_id, "human");
  await host.setKind(reg.user_id, "human");
  nameOf.set(reg.user_id, username);
  userClients.delete(userId);
  return { matrixId: reg.user_id };
}

async function matrixTokenFor(user) {
  if (!user) return null;
  if (user.id === store.human.id || user.matrixId === store.human.id) return store.human.accessToken;
  if (!user.matrixId || !secretStore) return null;
  const ref = `user.${user.id}.accessToken`;
  let token = secretStore.get(ref);
  if (token) return token;
  const password = secretStore.get(`user.${user.id}.matrixPassword`);
  if (!password) return null;
  const session = await admin.login({ username: localpart(user.matrixId), password });
  if (!session?.access_token) return null;
  secretStore.set(ref, session.access_token);
  return session.access_token;
}

function edgeOutboxOptions(userId) {
  if (agentImRole !== "edge") return {};
  return { outboxPath: matrixOutboxPath(dataDir, userId, store.homeserver) };
}

async function clientForUser(user) {
  if (!user || user.id === store.human.id || user.matrixId === store.human.id) return human;
  if (!user.matrixId) throw Object.assign(new Error("user has no Matrix identity"), { status: 403 });
  if (userClients.has(user.id)) return userClients.get(user.id);
  const token = await matrixTokenFor(user);
  if (!token) throw Object.assign(new Error("Matrix identity unavailable"), { status: 502 });
  const client = new MatrixClient({
    homeserver: store.homeserver,
    userId: user.matrixId,
    accessToken: token,
    kinds,
    ...edgeOutboxOptions(user.matrixId),
  });
  userClients.set(user.id, client);
  return client;
}

async function readClientFor(user) {
  if (!user) return human;
  try {
    return await clientForUser(user);
  } catch {
    return human;
  }
}

function agentReadClient(agent) {
  if (!agent?.accessToken) return human;
  return new MatrixClient({
    homeserver: store.homeserver,
    userId: agent.id,
    accessToken: agent.accessToken,
    kinds,
    ...edgeOutboxOptions(agent.id),
  });
}

async function controlClientForRoom(roomId, preferredUser = null) {
  const room = store.room(roomId);
  if (!room) return human;
  const members = new Set(room.memberIds ?? []);
  if (members.has(store.human.id)) return human;
  if (preferredUser?.matrixId && members.has(preferredUser.matrixId)) {
    try {
      return await clientForUser(preferredUser);
    } catch (err) {
      log(`[app] control sender ${preferredUser.username} failed: ${err.message}`);
    }
  }
  const users = auth.listUsers().filter((user) => user.matrixId && members.has(user.matrixId));
  const owner = auth.listUsers().find((user) => user.id === room.ownerId || user.matrixId === room.ownerId);
  const pick = [owner, ...users].find((user) => user?.matrixId && members.has(user.matrixId));
  if (pick) {
    try {
      return await clientForUser(pick);
    } catch (err) {
      log(`[app] control sender ${pick.username} failed: ${err.message}`);
    }
  }
  return human;
}

let systemClient = null;
let controlPipeline = null;

function ensureSystemInRoom(roomId, options = {}) {
  if (!controlPipeline) {
    return Promise.reject(
      Object.assign(new Error("system identity is not active"), { code: "control_sender_unavailable" }),
    );
  }
  return controlPipeline.ensureSystemInRoom(roomId, options);
}

async function sendControlMessage(roomId, payload = {}, meta = {}) {
  if (!controlPipeline) {
    throw Object.assign(new Error("control pipeline unavailable"), {
      code: "control_sender_unavailable",
    });
  }
  return controlPipeline.sendControlMessage(roomId, payload, meta);
}

function taskActor(task) {
  return actorFromTask(task, {
    authUsers: auth.listUsers(),
    agents: store.agents,
    human: store.human,
    automationRules: automations.list(),
  });
}

function withActorLine(text, actor, label = "发起人") {
  const line = controlActorLine(actor, { label });
  return line ? `${text}\n${line}` : text;
}

let orgHost = null;
let hubClient = null;
let hubMigration = null;
let hubInviteStore = null;
let hubClientSettings = null;
let hubClientError = null;
let lastRemoteSystemIds = new Set();
function refreshRemoteSystemIds() {
  if (!orgHost) return [];
  const orgs = orgHost
    .listOrgs()
    .map((org) => publicOrgState(orgHost.orgState(org.orgId)))
    .filter(Boolean);
  const { systemIds: remote } = collectOrgSystemIds(orgs, {
    kinds,
    onRejected: (entry) =>
      writeAudit({
        kind: "control_identity_ledger_rejected",
        ...entry,
        at: new Date().toISOString(),
      }),
  });
  const nextRemote = new Set(remote);
  for (const id of RemoteChanged(remote)) {
    if (nextRemote.has(id)) {
      systemIds.add(id);
      kinds.set(id, "system");
      if (typeof host?.setKind === "function") {
        Promise.resolve(host.setKind(id, "system")).catch((err) =>
          log(`[app] system kind sync failed: ${err.message}`),
        );
      }
    } else {
      systemIds.delete(id);
      if (!systemIdentity?.id || systemIdentity.id !== id) {
        kinds.set(id, "unknown");
        if (typeof host?.setKind === "function") {
          Promise.resolve(host.setKind(id, "unknown")).catch((err) =>
            log(`[app] system kind sync failed: ${err.message}`),
          );
        }
      }
    }
  }
  lastRemoteSystemIds = nextRemote;
  if (typeof host?.setSystemIds === "function") {
    Promise.resolve(host.setSystemIds([...systemIds])).catch((err) =>
      log(`[app] system id sync failed: ${err.message}`),
    );
  }
  return remote;
}

function RemoteChanged(nextIds) {
  return [...new Set([...lastRemoteSystemIds, ...nextIds])];
}

function displayNameOfUser(user) {
  return user?.displayName || user?.username || localpart(user?.matrixId ?? "") || "user";
}

function recordPresence(event) {
  if (event?.type !== "presence" || !event.userId) return;
  const status =
    event.presence === "offline" ? "offline" : event.presence === "unavailable" ? "away" : "online";
  presenceSeen.set(event.userId, { at: Date.now(), status });
}

function presenceFor(viewer) {
  const tenantId = viewer?.tenantId ?? store.human.tenantId ?? "default";
  const humans = Object.fromEntries(
    auth
      .listUsers()
      .filter((user) => user.matrixId && (user.tenantId ?? "default") === tenantId)
      .map((user) => [user.matrixId, presenceSeen.get(user.matrixId) ?? null]),
  );
  const agents = Object.fromEntries(
    store.agents
      .filter((agent) => agent.status !== "deleted" && (agent.tenantId ?? "default") === tenantId)
      .map((agent) => [agent.id, host.agentStatus(agent.id)]),
  );
  return {
    humans: presenceSummary(humans),
    agents,
  };
}

async function senderContext(user) {
  const client = await clientForUser(user);
  return {
    client,
    id: user?.matrixId ?? store.human.id,
    name: user?.username ?? store.human.name,
    displayName: user ? displayNameOfUser(user) : store.human.displayName,
  };
}

async function ensureHumanSession() {
  const client = new MatrixClient({
    homeserver: store.homeserver,
    userId: store.human.id,
    accessToken: store.human.accessToken,
    kinds,
    ...(agentImRole === "edge" ? { log: (msg) => log(`[matrix:human] ${msg}`) } : {}),
    ...edgeOutboxOptions(store.human.id),
  });
  try {
    await client.whoami();
    return client;
  } catch (err) {
    log(`[app] human token rejected (${err.message}); logging in again`);
    const session = await admin.login({ username: store.human.name, password: store.human.password });
    if (!session?.access_token)
      throw new Error(
        "human login failed; check state.json credentials or re-run scripts/init-instance.mjs",
        { cause: err },
      );
    store.human.accessToken = session.access_token;
    store.save();
    return new MatrixClient({
      homeserver: store.homeserver,
      userId: store.human.id,
      accessToken: session.access_token,
      kinds,
      ...(agentImRole === "edge" ? { log: (msg) => log(`[matrix:human] ${msg}`) } : {}),
      ...edgeOutboxOptions(store.human.id),
    });
  }
}

const human = await ensureHumanSession();

async function ensureSystemSession() {
  if (!systemIdentity?.id) {
    throw Object.assign(new Error("system identity is not configured"), {
      code: "system_identity_not_configured",
    });
  }
  const makeClient = (accessToken) =>
    new MatrixClient({
      homeserver: store.homeserver,
      userId: systemIdentity.id,
      accessToken,
      kinds,
      ...(agentImRole === "edge" ? { log: (msg) => log(`[matrix:system] ${msg}`) } : {}),
      ...edgeOutboxOptions(systemIdentity.id),
    });
  if (systemIdentity.accessToken) {
    const client = makeClient(systemIdentity.accessToken);
    try {
      const who = await client.whoami();
      if (!who?.user_id || who.user_id === systemIdentity.id) return client;
    } catch (err) {
      log(`[app] system identity token rejected (${err.message}); trying password login`);
    }
  }
  if (systemIdentity.password) {
    const session = await admin.login({
      username: systemIdentity.localpart,
      password: systemIdentity.password,
    });
    if (session?.access_token && session.user_id === systemIdentity.id) {
      systemIdentity.accessToken = session.access_token;
      store.save();
      return makeClient(session.access_token);
    }
  }
  throw Object.assign(
    new Error(
      "system identity credentials are missing or rejected; run scripts/system-identity.mjs recover/reset",
    ),
    { code: "system_identity_credentials_missing" },
  );
}

if (controlIdentityMode === "system") {
  try {
    systemClient = await ensureSystemSession();
  } catch (err) {
    earlyAudit({
      kind: "control_identity_degraded",
      systemId: systemIdentity?.id ?? null,
      error: String(err.message).slice(0, 500),
    });
    console.error(`[app] system identity unavailable: ${err.message}`);
    process.exit(1);
  }
}

controlPipeline = createControlPipeline({
  store,
  admin,
  auth,
  human,
  clientForUser,
  legacyClientForRoom: controlClientForRoom,
  matrixTokenFor,
  getSystemIdentity: () => systemIdentity,
  getSystemClient: () => systemClient,
  getMode: () => controlIdentityMode,
  writeAudit,
});

async function reconcileRooms() {
  const mainId = store.human.matrixId ?? store.human.id;
  for (const room of store.rooms) {
    try {
      let client = human;
      const memberSet = new Set(room.memberIds ?? []);
      if (!memberSet.has(mainId)) {
        const localMember = auth
          .listUsers()
          .find((user) => user.status === "active" && user.matrixId && memberSet.has(user.matrixId));
        if (!localMember) continue;
        try {
          client = await clientForUser(localMember);
        } catch {
          continue;
        }
      }
      const members = filterParticipantIds(await client.members(room.id), systemIds);
      if (!members.length) continue;
      const viewerId = client.userId ?? mainId;
      const others = members.filter((member) => member !== viewerId && member !== mainId);
      // Keep the stored kind: a group with one agent still has two members.
      const patch = { memberIds: members };
      if (room.kind === "dm" && others.length === 1) patch.peerId = others[0];
      store.updateRoom(room.id, patch);
    } catch (err) {
      log(`[app] room ${room.id} reconcile failed: ${err.message}`);
    }
  }
}

await reconcileRooms();

const liveClients = new Set();
// Per-agent delivery state for bus mode. In-memory only: it mirrors the
// gateway's view of delivered/read/processed and is not a durable receipt log.
const deliveryByEvent = new Map();
const deliveryOrder = [];
const presenceSeen = new Map();
function recordDelivery(event) {
  if (event?.type !== "delivery" || !event.eventId) return;
  const current = deliveryByEvent.get(event.eventId) ?? { roomId: event.roomId ?? null, statuses: {} };
  if (event.roomId) current.roomId = event.roomId;
  Object.assign(current.statuses, event.statuses ?? {});
  if (!deliveryByEvent.has(event.eventId)) {
    deliveryOrder.push(event.eventId);
    while (deliveryOrder.length > 2000) deliveryByEvent.delete(deliveryOrder.shift());
  }
  deliveryByEvent.set(event.eventId, current);
}
function deliveryFor(eventId, mentions = []) {
  const local = deliveryByEvent.get(eventId);
  const persisted = host.gateway?.deliveryFor?.(eventId) ?? null;
  if (!local && !persisted) return null;
  return summarizeDelivery({ ...(persisted ?? {}), ...(local?.statuses ?? {}) }, mentions);
}

// Runtime-agnostic liveness: the platform tracks every in-flight turn from
// gateway events. No adapter-specific heartbeat is required.
const liveTurns = new Map();
function observeAgentEvent(event) {
  if (!event?.agentId) return;
  const now = Date.now();
  if (event.type === "turn_start") {
    liveTurns.set(event.agentId, {
      roomId: event.roomId,
      threadId: event.threadId ?? "main",
      startedAt: now,
      lastActivityAt: now,
    });
    return;
  }
  if (["turn_end", "turn_failed", "skip", "ack"].includes(event.type)) {
    liveTurns.delete(event.agentId);
    return;
  }
  if (["progress", "text_delta", "tool_use", "tool_result"].includes(event.type)) {
    const current = liveTurns.get(event.agentId);
    if (current) current.lastActivityAt = now;
  }
}

const liveEventBuffer = new LiveEventBuffer({ limit: 200 });

function liveRoomMemberIds(roomId) {
  const stored = store.room(roomId);
  if (Array.isArray(stored?.memberIds) && stored.memberIds.length) return stored.memberIds;
  const engineMembers = host?.engine?.rooms?.get?.(roomId)?.members;
  return Array.isArray(engineMembers) ? engineMembers : [];
}

function canSendLive(client, event) {
  if (!authEnabled) return true;
  if (client.token && !auth.verify(client.token)) return false;
  if (client.user) {
    if (event.roomId) {
      const room = store.room(event.roomId);
      if (room) {
        if (!canAccessRoom(client.user, room)) return false;
      } else {
        const members = liveRoomMemberIds(event.roomId);
        const userIds = [client.user.matrixId, client.user.id].filter(Boolean);
        if (!members.length || !userIds.some((id) => members.includes(id))) return false;
      }
    }
    if (event.agentId && !event.remote) {
      const agent = store.agent(event.agentId);
      if (!agent || !canSeeAgent(client.user, agent)) return false;
    }
    if (!event.roomId && !event.agentId && client.user.role !== "admin") return false;
  }
  return true;
}

function broadcastLive(event) {
  const id = liveEventBuffer.push(event);
  const data = JSON.stringify(event);
  for (const client of liveClients) {
    if (authEnabled && client.token && !auth.verify(client.token)) {
      try {
        client.res.end();
      } catch {
        // already closed
      }
      liveClients.delete(client);
      continue;
    }
    if (!canSendLive(client, event)) continue;
    try {
      client.res.write(`id: ${id}\ndata: ${data}\n\n`);
    } catch {
      liveClients.delete(client);
    }
  }
}

const liveRelayThrottle = createLiveRelayThrottle({ minIntervalMs: 150 });

/** Forward compact ephemeral agent activity to org peers that have room members. */
function relayLiveEvent(event) {
  if (!orgHost) return;
  const compact = compactLiveEvent(event);
  if (!compact || !liveRelayThrottle.shouldSend(compact)) return;
  const memberIds = liveRoomMemberIds(compact.roomId);
  if (!memberIds.length) {
    if (compact.type === "turn_start") log(`[live-relay] skip no room members room=${compact.roomId}`);
    return;
  }
  const domains = new Set(
    memberIds
      .filter((id) => String(id).startsWith("@") && String(id).includes(":"))
      .map((id) =>
        String(id)
          .slice(String(id).lastIndexOf(":") + 1)
          .toLowerCase(),
      ),
  );
  const selfId = orgHost.hostId;
  const peers = orgHost.sharedHosts();
  if (compact.type === "turn_start") {
    log(
      `[live-relay] send type=${compact.type} room=${compact.roomId} agent=${compact.agentId} members=${memberIds.length} domains=${[...domains].join(",")} peers=${peers
        .map((peer) => `${peer.hostId.slice(0, 10)}:${peer.matrixServerName}`)
        .join(",")}`,
    );
  }
  for (const peer of peers) {
    if (!peer?.hostId || peer.hostId === selfId) continue;
    const domain = String(peer.matrixServerName ?? "").toLowerCase();
    if (!domain || !domains.has(domain)) continue;
    void orgHost
      .signedFetchTo(peer.hostId, "/api/net/live", {
        body: compact,
        signal: AbortSignal.timeout(2000),
      })
      .then((res) => {
        if (compact.type === "turn_start")
          log(`[live-relay] peer ${peer.hostId.slice(0, 10)} status=${res.status}`);
      })
      .catch((err) => {
        if (compact.type === "turn_start")
          log(`[live-relay] peer ${peer.hostId.slice(0, 10)} failed: ${err.message}`);
      });
  }
}

/** Accept signed ephemeral agent activity from an org peer and fan out to local SSE. */
async function handleOrgLiveRequest({ rawBody, senderHostId }) {
  if (String(rawBody ?? "").length > 16 * 1024) {
    throw Object.assign(new Error("live activity payload too large"), { status: 413 });
  }
  let body;
  try {
    body = rawBody?.trim() ? JSON.parse(rawBody) : null;
  } catch {
    throw Object.assign(new Error("invalid JSON body"), { status: 400 });
  }
  const sender = orgHost?.sharedHost?.(senderHostId);
  if (!sender) throw Object.assign(new Error("sender host is not in a shared org"), { status: 403 });
  const event = validateRemoteLiveEvent(body, {
    hostId: senderHostId,
    matrixServerName: sender.matrixServerName,
  });
  if (!event) {
    log(
      `[live-relay] reject invalid sender=${senderHostId} server=${sender.matrixServerName} bodyType=${body?.type}`,
    );
    return;
  }
  const members = liveRoomMemberIds(event.roomId);
  if (!members.includes(event.agentId)) {
    if (event.type === "turn_start") {
      log(
        `[live-relay] skip not-member room=${event.roomId} agent=${event.agentId} members=${members.length}`,
      );
    }
    return;
  }
  if (event.type === "turn_start")
    log(`[live-relay] received type=${event.type} room=${event.roomId} agent=${event.agentId}`);
  broadcastLive(event);
}

const rotatedAudit = rotateAuditLog({
  path: join(dataDir, "audit.jsonl"),
  maxBytes: Math.max(1_000_000, Number(process.env.AGENT_IM_AUDIT_MAX_BYTES) || 50 * 1024 * 1024),
});
if (rotatedAudit) log(`[app] audit rotated: ${rotatedAudit}`);

const gatewayMode = gatewayModeFromEnv();
if (gatewayMode === "process") {
  log(
    "[app] warning: AGENT_IM_GATEWAY=process does not support peer-hosted agents; use AGENT_IM_GATEWAY=inprocess for multi-node execution",
  );
}
if (gatewayMode === "inprocess") {
  const gatewayLease = new GatewayLease({
    path: join(dataDir, "gateway.lock"),
    leaseMs: Math.max(5_000, Number(process.env.AGENT_IM_GATEWAY_LEASE_MS) || 15_000),
  });
  const leaseResult = gatewayLease.acquire();
  if (!leaseResult.ok) {
    throw new Error(
      `another gateway is already syncing (pid=${leaseResult.holder?.pid}, host=${leaseResult.holder?.hostname})`,
    );
  }
  log(`[app] gateway lease acquired (${gatewayLease.path})`);
  const leaseHeartbeat = setInterval(() => gatewayLease.heartbeat(), 5_000);
  leaseHeartbeat.unref?.();
} else {
  log("[app] gateway process mode: the child process owns the gateway lease");
}

const KNOWLEDGE_LIMITS_VIEW = { privateChars: 12000, identityPerFile: 4000, identityTotal: 10000 };

function agentHomeDir(agent) {
  return agent.agentHome ?? join(agentsDir, agent.name);
}

function safeKnowledgeName(raw) {
  const name = String(raw ?? "").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.(md|txt)$/.test(name)) {
    throw Object.assign(new Error("knowledge file name must be *.md or *.txt"), { status: 400 });
  }
  return name;
}

function readKnowledgeDir(dir, filter) {
  try {
    return readdirSync(dir)
      .filter(filter)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function knowledgeSnapshot(agent) {
  const home = agentHomeDir(agent);
  const dir = join(home, "knowledge");
  const names = readKnowledgeDir(dir, (name) => /\.(md|txt)$/i.test(name));
  const files = names.map((name) => {
    let content = "";
    try {
      content = readFileSync(join(dir, name), "utf8");
    } catch {
      // unreadable file: present with empty content
    }
    return { name, chars: content.length, bytes: Buffer.byteLength(content, "utf8"), content };
  });
  const archiveDir = join(home, "handoff-archive");
  const archives = readKnowledgeDir(archiveDir, (name) => name.endsWith(".md")).slice(-50);
  const identityFiles = ["AGENTS.md", "SOUL.md", "IDENTITY.md", "USER.md", "MEMORY.md"].map((name) => {
    try {
      const content = readFileSync(join(home, name), "utf8");
      return { name, chars: content.length };
    } catch {
      return { name, chars: 0 };
    }
  });
  return {
    files,
    identityFiles,
    archives,
    limits: KNOWLEDGE_LIMITS_VIEW,
    totalChars: files.reduce((sum, file) => sum + file.chars, 0),
  };
}

function experienceHookError(agentId, trigger, err) {
  writeAudit({
    kind: "experience_extract_error",
    agentId,
    ...(trigger ? { trigger } : {}),
    error: String(err?.code ?? err?.name ?? "error").slice(0, 80),
  });
}

async function experienceObserveTaskOutcome({ agentId, task, outcome, summary, triggerKey }) {
  const runtime = host?.experienceService;
  if (!runtime || typeof runtime.observeTaskOutcome !== "function") return null;
  try {
    return await runtime.observeTaskOutcome({
      agentId,
      task,
      outcome,
      summary,
      roomId: task?.roomId ?? null,
      triggerKey,
    });
  } catch (err) {
    experienceHookError(agentId, triggerKey, err);
    return null;
  }
}

async function experienceObserveVerification({ task, planned, by }) {
  const runtime = host?.experienceService;
  const owner = task?.owner;
  if (!runtime || typeof runtime.observeVerification !== "function" || !owner) return null;
  const agent = store.agent(owner);
  if (!agent || agent.status === "deleted") return null;
  const trigger = `verify:${task.id}:${planned?.verification?.at ?? ""}`;
  try {
    return await runtime.observeVerification({
      agentId: owner,
      task: tasks.get(task.id) ?? task,
      planned,
      by,
      triggerKey: trigger,
    });
  } catch (err) {
    experienceHookError(owner, trigger, err);
    return null;
  }
}

async function performAgentHandoff(agent, { reason = "manual", percent = null } = {}) {
  const now = new Date();
  const rooms = [];
  for (const room of store.rooms.filter((item) => item.memberIds?.includes(agent.id))) {
    try {
      const messages = (await roomMessages(room.id, 10, null, agentReadClient(agent))).map((m) =>
        messageView(m, room.id),
      );
      rooms.push({ id: room.id, name: room.name, kind: room.kind, messages });
    } catch {
      // skip unreadable room
    }
  }
  const openTasks = tasks
    .list()
    .filter((task) => task.owner === agent.id && !["done", "cancelled"].includes(task.status))
    .map(taskView);
  const markdown = buildHandoffMarkdown({ agent, rooms, tasks: openTasks, now });
  const home = agentHomeDir(agent);
  mkdirSync(join(home, "knowledge"), { recursive: true });
  const archiveDir = join(home, "handoff-archive");
  mkdirSync(archiveDir, { recursive: true });
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const archiveName = `handoff-${stamp}.md`;
  const archivePath = join(archiveDir, archiveName);
  writeFileAtomic(archivePath, markdown);
  const path = join(home, "knowledge", "handoff-latest.md");
  writeFileAtomic(path, markdown);
  const learningOn = Boolean(host?.experienceService?.isEnabled?.() ?? host?.experienceService?.enabled);
  let structuredArchivePath = null;
  let structured = null;
  if (learningOn) {
    const structuredName = `handoff-${stamp}.json`;
    structured = buildStructuredHandoff({
      agent,
      rooms,
      tasks: openTasks,
      reason,
      percent,
      now,
      handoffMarkdownName: archiveName,
      handoffMarkdown: markdown,
    });
    structuredArchivePath = join(archiveDir, structuredName);
    writeFileAtomic(structuredArchivePath, `${JSON.stringify(structured, null, 2)}\n`);
  }
  const reset = await host.resetAgentSession(agent.id);
  if (reset) sessionLifecycle.delete(agent.id);
  // The handoff summary lives in knowledge/handoff-latest.md and is only read
  // when composeSystemPrompt() builds a runtime, so rebuild the runtime now
  // (after the old session store was cleared) to inject it into the next turn.
  let reloaded = false;
  try {
    const synced = await runtimeSync.schedule(agent.id, { source: "handoff" });
    reloaded = synced?.state === "converged";
    if (!reloaded) {
      writeAudit({
        kind: "session_handoff_reload_error",
        agentId: agent.id,
        error: `runtime sync ${synced?.state ?? "unknown"}`,
      });
    }
  } catch (err) {
    writeAudit({ kind: "session_handoff_reload_error", agentId: agent.id, error: String(err) });
    log(`[app] handoff runtime reload failed ${agent.id}: ${err.message}`);
  }
  writeAudit({
    kind: "session_handoff",
    agentId: agent.id,
    path,
    archivePath,
    reset,
    reloaded,
    reason,
    percent,
    ...(learningOn
      ? {
          structuredArchivePath,
          structuredTruncated: Boolean(structured?.truncated),
        }
      : {}),
  });
  let experience = null;
  if (learningOn && structuredArchivePath) {
    const trigger = `handoff:${archiveName.replace(/\.md$/, ".json")}`;
    try {
      const observed = await host.experienceService.observeHandoff({
        agentId: agent.id,
        structuredArchivePath,
        structured,
        reason,
        now: now.getTime(),
      });
      if (observed && !observed.skipped) {
        experience = {
          version: observed.version ?? null,
          proposed: observed.proposed ?? 0,
          activated: observed.activated ?? 0,
          deduped: observed.deduped ?? 0,
          completed: observed.completed ?? null,
        };
      }
    } catch (err) {
      experienceHookError(agent.id, trigger, err);
    }
  }
  return {
    path,
    archivePath,
    reset: Boolean(reset),
    reloaded,
    rooms: rooms.map((room) => room.id),
    tasks: openTasks.length,
    ...(learningOn
      ? {
          structuredArchivePath,
          structuredTruncated: Boolean(structured?.truncated),
          experience,
        }
      : {}),
  };
}

async function maybeAutoHandoff({ agentId, usage } = {}) {
  const agent = store.agent(agentId);
  if (!agent || agent.status !== "active") return;
  const decision = autoHandoffDecision({
    agent,
    usage,
    lastAt: autoHandoffAt.get(agentId) ?? 0,
  });
  if (!decision.due) return;
  // Set the cooldown before any await so a burst cannot start two handoffs.
  autoHandoffAt.set(agentId, Date.now());
  try {
    const result = await performAgentHandoff(agent, { reason: "auto", percent: decision.percent });
    log(
      `[app] auto handoff ${agent.id} context=${(decision.percent * 100).toFixed(0)}% reset=${result.reset}`,
    );
  } catch (err) {
    writeAudit({ kind: "context_handoff_error", agentId, error: String(err) });
    log(`[app] auto handoff failed ${agent.id}: ${err.message}`);
  }
}

const autoHandoffAt = new Map();
const turnErrorAt = new Map();
// Runtime-agnostic session lifecycle: turn count and age since the last
// reset/handoff. Works even when a runtime reports no comparable token usage.
const sessionLifecycle = new Map();

function recordSessionTurn(agentId) {
  if (!agentId) return;
  const now = Date.now();
  const current = sessionLifecycle.get(agentId);
  if (!current) {
    sessionLifecycle.set(agentId, { turns: 1, since: now });
    return;
  }
  current.turns += 1;
}

/**
 * Rotate a session by turn count or age for every non-script runtime. The
 * handoff snapshot is written to knowledge/handoff-latest.md and is injected
 * into the next session's system prompt, so this is not a blind reset.
 */
async function maybeSessionRotation(agentId) {
  const agent = store.agent(agentId);
  if (!agent || agent.status !== "active" || agent.runtime === "script") return;
  if (agent.autoHandoff === false) return;
  const state = sessionLifecycle.get(agentId);
  if (!state) return;
  const decision = sessionRotationDecision({
    agent,
    turns: state.turns,
    ageMs: Date.now() - state.since,
  });
  if (!decision.due) return;
  const last = autoHandoffAt.get(agentId) ?? 0;
  if (Date.now() - last < 60_000) return;
  autoHandoffAt.set(agentId, Date.now());
  try {
    await performAgentHandoff(agent, {
      reason: decision.reason,
      percent: null,
    });
    log(`[app] session rotation ${agent.id} reason=${decision.reason} turns=${state.turns}`);
  } catch (err) {
    writeAudit({
      kind: "session_rotation_error",
      agentId: agent.id,
      reason: decision.reason,
      error: String(err),
    });
    log(`[app] session rotation failed ${agent.id}: ${err.message}`);
  }
}

/**
 * A failed runtime turn must not leave the agent silent. On fatal runtime
 * errors reset the native session once and let the gateway retry the same
 * turn with a fresh session; surface anything that still fails as an issue.
 */
async function turnErrorByAgent({ agentId, roomId, threadId, error, retried = false }) {
  const agent = store.agent(agentId);
  if (!agent || agent.status === "deleted") return { retry: false };
  const message = String(error ?? "");
  const fatal =
    /unrecognized_model|context|token (limit|window)|exceeded|exited code=1|stream disconnected|timed? ?out|overloaded/i.test(
      message,
    );
  writeAudit({
    kind: "agent_turn_error",
    agentId,
    roomId,
    threadId,
    error: message,
    fatal,
    retried,
  });
  if (!fatal) return { retry: false };
  const last = turnErrorAt.get(agentId) ?? 0;
  if (Date.now() - last < 60_000) return { retry: false };
  turnErrorAt.set(agentId, Date.now());
  let reset = false;
  try {
    reset = await host.resetAgentSession(agentId);
    if (reset) sessionLifecycle.delete(agentId);
  } catch (err) {
    log(`[app] turn-error session reset failed ${agentId}: ${err.message}`);
  }
  writeAudit({
    kind: "session_reset",
    agentId,
    reason: "turn_error",
    error: message,
    reset,
  });
  issues.create({
    source: "gateway",
    severity: "high",
    message: `agent turn failed: ${agentId}: ${message}`,
    details: { agentId, roomId, threadId, retried },
  });
  log(`[app] runtime error ${agentId}, reset=${reset}, retried=${retried}`);
  return { retry: Boolean(reset) && !retried };
}

/** Periodically reset idle agents whose last context is over the handoff line. */
async function contextWatchdog() {
  if (killed) return;
  let usage;
  try {
    usage = await usageSummary();
  } catch (err) {
    log(`[app] context watchdog usage failed: ${err.message}`);
    return;
  }
  const active = new Set(
    host.turnStore
      .list({ limit: 2000 })
      .filter((turn) => ["running", "awaiting_approval"].includes(turn.status))
      .map((turn) => turn.agentId),
  );
  for (const row of usage.agents) {
    if (row.contextPercent === null || row.contextPercent < (row.autoHandoffPercent ?? 0.75)) continue;
    const agent = store.agent(row.id);
    if (!agent || agent.status !== "active" || agent.autoHandoff === false) continue;
    if (active.has(row.id)) continue;
    const last = autoHandoffAt.get(row.id) ?? 0;
    if (Date.now() - last < 30 * 60_000) continue;
    autoHandoffAt.set(row.id, Date.now());
    try {
      await performAgentHandoff(agent, {
        reason: "auto_watchdog",
        percent: row.contextPercent,
      });
      log(`[app] context watchdog handoff ${agent.id} ${(row.contextPercent * 100).toFixed(0)}%`);
    } catch (err) {
      writeAudit({
        kind: "context_watchdog_error",
        agentId: agent.id,
        error: String(err),
      });
      log(`[app] context watchdog failed ${agent.id}: ${err.message}`);
    }
  }
}

const STUCK_TURN_MS = Number(process.env.AGENT_IM_STUCK_MS) || 6 * 60_000;

/** Platform-level stuck-turn watchdog; works for every runtime/adapter. */
async function stuckTurnWatchdog() {
  if (killed) return;
  const now = Date.now();
  for (const [agentId, info] of liveTurns) {
    if (now - info.lastActivityAt < STUCK_TURN_MS) continue;
    liveTurns.delete(agentId);
    const active = host.turnStore
      ?.list({ limit: 2000 })
      .find(
        (turn) =>
          turn.agentId === agentId &&
          turn.roomId === info.roomId &&
          turn.threadId === info.threadId &&
          ["received", "granted", "running", "awaiting_approval"].includes(turn.status),
      );
    if (host.turnStore && !active) continue;
    writeAudit({
      kind: "turn_stalled",
      agentId,
      roomId: info.roomId,
      threadId: info.threadId,
      startedAt: info.startedAt,
      lastActivityAt: info.lastActivityAt,
    });
    issues.create({
      source: "gateway",
      severity: "high",
      message: `agent turn stalled: ${agentId}`,
      details: { agentId, roomId: info.roomId, threadId: info.threadId },
    });
    try {
      await host.interruptTurn({
        roomId: info.roomId,
        threadId: info.threadId,
        agentId,
        by: store.human.id,
        reason: "watchdog: no progress",
      });
    } catch (err) {
      log(`[app] stuck-turn interrupt failed ${agentId}: ${err.message}`);
    }
    try {
      const reset = await host.resetAgentSession(agentId);
      if (reset) sessionLifecycle.delete(agentId);
    } catch (err) {
      log(`[app] stuck-turn reset failed ${agentId}: ${err.message}`);
    }
    log(`[app] stuck turn ${agentId} after ${Math.round((now - info.lastActivityAt) / 1000)}s`);
  }
}

const toolGateToken = randomBytes(32).toString("base64url");
// Host approval bindings and the control-event outbox are durable
// (app/data/host-approvals.json). In-flight turn handles remain in-memory, but
// a decision can still be delivered after a host reconnect or a control-plane
// restart; a decision for a vanished turn is queued with stale:true instead of
// being dropped. Missing bindings produce an explicit unknown_binding result.
const hostApprovalTimers = new Map();
const HOST_APPROVAL_ACTIONS = { approved: "allow", denied: "deny", paused: "pause" };
const hostTurns = new HostTurnBroker({
  onApprovalRequest: recordHostApproval,
  approvalStorePath: join(dataDir, "host-approvals.json"),
});
function hostExecutionProvider({ agentId, roomId, taskId = null } = {}) {
  const agent = store.agent(String(agentId ?? ""));
  if (!agent || agent.status === "deleted") {
    return { execution: null, claimantAgentId: null, blocker: null };
  }
  const template = getTemplate(agent.templateId) ?? getTemplate(agent.role) ?? getTemplate("generic");
  const resolved = resolveExecution({
    agentId: agent.id,
    roomId,
    taskId,
    tasks: tasks.list(),
    store,
    agentReadOnly: Boolean(template?.readOnly),
    fullAccess: Boolean(agent.fullAccess),
    runtime: agent.runtime,
  });
  // Org-host execution runs on the target host's filesystem/environment. A
  // task bound to a control-plane workspace path cannot be executed there:
  // fail explicitly instead of silently running in an empty remote workspace.
  if (String(agent.hostId ?? "").startsWith("org:") && resolved?.execution?.workspaceId) {
    return {
      execution: null,
      claimantAgentId: resolved.claimantAgentId ?? null,
      blocker: {
        code: "remote_workspace_unsupported",
        message:
          "组织节点执行无法访问本机 workspace 路径；请使用不绑定 workspace 的任务（由执行节点本地创建任务工作区），或改为在本机执行",
      },
    };
  }
  return resolved;
}

function renewTaskLease({ taskId, agentId, claimEpoch = null, now = Date.now() } = {}) {
  const task = tasks.get(String(taskId ?? ""));
  if (!task) return { ok: false, error: "task not found" };
  const planned = planLeaseRenew({ task, agentId, claimEpoch, now });
  if (planned.error) {
    writeAudit({
      kind: "workspace_lease_renew_error",
      taskId: task.id,
      agentId,
      error: planned.error.message,
    });
    return { ok: false, error: planned.error.message };
  }
  tasks.update(task.id, planned.patch);
  writeAudit({
    kind: "workspace_lease_renew",
    taskId: task.id,
    agentId,
    workspaceId: planned.patch.claim.workspaceId ?? null,
    claimEpoch: planned.patch.claim.epoch ?? null,
    leaseUntil: planned.patch.claim.leaseUntil,
  });
  return { ok: true, leaseUntil: planned.patch.claim.leaseUntil };
}

function releaseTaskLease({ taskId, agentId, claimEpoch = null, reason = null } = {}) {
  const task = tasks.get(String(taskId ?? ""));
  if (!task) return { ok: false, error: "task not found" };
  const planned = planLeaseRelease({ task, agentId, claimEpoch });
  if (planned.error) {
    writeAudit({
      kind: "workspace_lease_release_error",
      taskId: task.id,
      agentId,
      error: planned.error.message,
    });
    return { ok: false, error: planned.error.message };
  }
  tasks.update(task.id, planned.patch);
  writeAudit({
    kind: "workspace_lease_release",
    taskId: task.id,
    agentId,
    reason: reason ?? null,
  });
  return { ok: true };
}

function releaseAgentLeases(agentId, reason) {
  const patches = planAgentLeaseRelease({ tasks: tasks.list(), agentId, reason });
  for (const item of patches) {
    tasks.update(item.taskId, item.patch);
    writeAudit({
      kind: "lease_released",
      taskId: item.taskId,
      agentId,
      reason,
    });
  }
  return patches.length;
}

function expireTaskLeases(now = Date.now()) {
  let expired = 0;
  for (const candidate of tasks.list()) {
    const task = tasks.get(candidate.id);
    if (!task) continue;
    const planned = planLeaseExpiry({ task, now });
    if (!planned?.patch) continue;
    tasks.update(task.id, planned.patch);
    writeAudit({
      kind: "lease_expired",
      taskId: task.id,
      agentId: task.claim?.agentId ?? null,
      workspaceId: task.claim?.workspaceId ?? null,
      claimEpoch: task.claim?.epoch ?? null,
      status: planned.patch.status ?? task.status,
      by: "scheduler",
    });
    expired += 1;
  }
  return expired;
}

function taskAwarenessFor({ roomId = null, agentId = null } = {}) {
  return tasks
    .list()
    .filter((task) => !["done", "cancelled"].includes(task.status))
    .filter((task) => (roomId && task.roomId === roomId) || (agentId && task.owner === agentId))
    .map(taskView);
}

function goalAwarenessFor({ roomId = null, agentId = null } = {}) {
  const allTasks = tasks.list();
  return goals
    .list({
      status: "active",
      shouldInclude: (goal) =>
        Boolean(
          (agentId && goal.ownerId === agentId) ||
          (roomId && goal.roomId === roomId) ||
          (agentId && allTasks.some((task) => task.goalId === goal.id && task.owner === agentId)),
        ),
    })
    .map((goal) => ({ ...goal, progress: goalProgress(goal, allTasks), ownerName: goalOwnerName(goal) }));
}

const experienceIssueSink = createIssueSink(issues);
async function decisionInvalidatedByAgent(payload = {}) {
  const agentId = String(payload.agentId ?? "");
  const roomId = String(payload.roomId ?? "");
  const messageId = String(payload.messageId ?? "").trim();
  const room = store.room(roomId);
  const agent = store.agent(agentId);
  if (!room || !agent) {
    writeAudit({
      kind: "decision_invalidate_rejected",
      roomId: roomId || null,
      messageId: messageId || null,
      by: agentId || null,
      byKind: "agent",
      source: "agent_marker",
      reason: "not_member",
    });
    return { ok: false, status: 404, code: "not_member" };
  }
  let target = null;
  let reader = null;
  if (messageId) {
    try {
      reader = await readClientFor(null);
      target = await reader.getEvent(roomId, messageId);
    } catch {
      // target stays null -> rejected as not_found
    }
  }
  let recentMessages = [];
  try {
    recentMessages = await roomMessages(roomId, 200, null);
  } catch {
    // legacy reply fallback simply unavailable
  }
  const replyParentSender = await parentSenderForTarget(roomId, target, recentMessages, reader);
  return invalidateDecision({
    store,
    approvals,
    runtimeSync,
    roomId,
    messageId,
    target,
    actor: { id: agentId, byKind: "agent" },
    basis: payload.basis,
    reason: payload.reason,
    source: "agent_marker",
    recentMessages,
    now: Date.now(),
    ctx: decisionCtxForRoom(room),
    writeAudit,
    replyParentSender,
  });
}

function decisionAwarenessFor({ roomId, agentId, messages = [] } = {}) {
  const room = store.room(roomId);
  const agent = store.agent(agentId);
  if (!room || !agent) return null;
  return pendingDecisionsForAgent({
    store,
    approvals,
    room,
    agent,
    messages,
    now: Date.now(),
    limit: 5,
    ctx: decisionCtxForRoom(room),
  });
}

const hostHandlers = {
  taskProvider: taskAwarenessFor,
  goalProvider: goalAwarenessFor,
  experienceIssue: (payload) => {
    if (payload?.issue) experienceIssueSink?.(payload.issue);
    return { ok: true };
  },
  decisionProvider: decisionAwarenessFor,
  onDecisionInvalidate: decisionInvalidatedByAgent,
  onEvent: (event) => {
    if (event?.type === "external_inbox" && event.agentId) {
      void dispatchAgentWebhook({
        agentId: event.agentId,
        event: "inbox",
        eventId: event.eventId,
        roomId: event.roomId,
        threadId: event.threadId,
        type: event.intent,
      }).catch(() => {});
    } else if (event?.type === "external_wake" && event.agentId) {
      void dispatchAgentWebhook({
        agentId: event.agentId,
        event: "wake",
        eventId: event.eventId,
        roomId: event.roomId,
        threadId: event.threadId,
        type: event.source,
      }).catch(() => {});
    }
    if (event?.type === "turn_end" && event.agentId && event.text) {
      completeGoalFromAgentText(event.agentId, event.text);
    }
    if (event?.type === "progress") {
      observeAgentEvent(event);
      return;
    }
    recordPresence(event);
    recordDelivery(event);
    observeAgentEvent(event);
    broadcastLive(event);
    relayLiveEvent(event);
  },
  onTurnEnd: (payload) => {
    recordSessionTurn(payload.agentId);
    maybeAutoHandoff(payload);
    maybeSessionRotation(payload.agentId).catch((err) =>
      log(`[app] session rotation check failed: ${err.message}`),
    );
  },
  onToolGateTurnEnd: (payload) => {
    const stale = approvals.markStale({
      agentId: payload?.agentId,
      laneKey: payload?.laneKey,
      slotId: payload?.slotId,
      turnId: payload?.turnId,
      epoch: payload?.epoch ?? null,
      reason: payload?.reason ?? "turn_ended",
    });
    for (const approval of stale) {
      writeAudit({
        kind: "approval_stale",
        approvalId: approval.id,
        agentId: approval.agentId,
        roomId: approval.roomId ?? null,
        laneKey: approval.laneKey ?? null,
        slotId: approval.slotId ?? null,
        turnId: approval.turnId ?? null,
        epoch: approval.epoch ?? null,
        reason: payload?.reason ?? "turn_ended",
      });
    }
  },
  onTaskCreate: taskCreatedByAgent,
  onTaskAssign: taskAssignedByAgent,
  onTaskDone: taskDoneByAgent,
  onTaskBlocked: taskBlockedByAgent,
  onTaskFailed: taskFailedByAgent,
  onTaskAwaiting: taskAwaitingByAgent,
  onTaskClaim: taskClaimedByAgent,
  onTaskRelease: taskReleasedByAgent,
  onRoomRequest: roomRequestedByAgent,
  onRoomInvite: roomInvitedByAgent,
  onTurnError: turnErrorByAgent,
  onArtifact: artifactCreatedByAgent,
  resolveExecution: (payload) => hostExecutionProvider(payload),
  renewLease: (payload) => renewTaskLease(payload),
  releaseLease: (payload) => releaseTaskLease(payload),
};
// Gateway-internal events (inbound/triage_skip/tool_use/tool_*) are written by
// the Gateway itself. Inject a writer that resolves and persists tenantId at
// write time from roomId/agentId/taskId; unknown context falls back to default.
const fileAudit = new AuditLog(join(dataDir, "audit.jsonl"));
const gatewayAudit = tenantAuditWriter({
  resolveTenant: (entry) => auditTenantFor(entry),
  write: (entry) => fileAudit.write(entry),
});
const processExperienceService =
  gatewayMode === "process"
    ? createExperienceRuntime({
        dataDir,
        store,
        audit: gatewayAudit,
        enabled: process.env.AGENT_IM_LEARNING === "1",
        tasks: () => tasks.list(),
        issueStore: issues,
        agentHomeFor: (agentId) => {
          const agent = store.agent(agentId);
          if (!agent) return null;
          return agent.agentHome ?? join(dataDir, "agents", agent.name);
        },
        log,
      })
    : null;
const host =
  gatewayMode === "process"
    ? createGatewayClient({
        dataDir,
        kinds,
        experienceService: processExperienceService,
        toolGate: {
          url: `http://127.0.0.1:${port}/api/agent-tools/gate`,
          peerUrl: `${nodeEndpoint}/api/agent-tools/gate`,
          token: toolGateToken,
        },
        handlers: hostHandlers,
        log,
      })
    : await createHost({
        store,
        dataDir,
        parallelismConfig,
        kinds,
        experienceTasks: () => tasks.list(),
        issueStore: issues,
        systemIdentity,
        systemIds,
        ...hostHandlers,
        onInviteReceived: ({ sender }) => federatedInviterAllowed(sender),
        executionProvider: hostExecutionProvider,
        onLeaseRenew: renewTaskLease,
        onLeaseRelease: releaseTaskLease,
        remoteTurnBroker: hostTurns,
        hostStore: hosts,
        peers: peerStore,
        localNodeId: nodeIdentity.nodeId,
        getOrgHost: () => orgHost,
        toolGate: {
          url: `http://127.0.0.1:${port}/api/agent-tools/gate`,
          peerUrl: `${nodeEndpoint}/api/agent-tools/gate`,
          token: toolGateToken,
        },
        audit: gatewayAudit,
        log,
      });
await host.start();
if (typeof host.setSystemIds === "function") {
  await Promise.resolve(host.setSystemIds([...systemIds])).catch((err) =>
    log(`[app] system id sync failed: ${err.message}`),
  );
}
await refreshParallelismGateCache();
const runtimeSync = createRuntimeSyncQueue({
  store,
  host,
  writeAudit: (entry) => writeAudit(entry),
  maxRounds: Number(process.env.AGENT_IM_RUNTIME_SYNC_MAX_ROUNDS) || 8,
});
applyAutoRecoveryPolicy(host.gateway, store.policy);
for (const room of store.rooms) {
  if (room.paused) {
    await host.setRoomPaused({ roomId: room.id, paused: true, by: store.human.id, silent: true });
  }
}
// Any receipt that was running when the previous process stopped is stale,
// regardless of age; never leave gate calls bound to its old room.
// No turn survives a process restart: mark every running/awaiting receipt
// stale regardless of age. (The old positional call silently used the 30min
// default, leaving ghost "running" turns after a restart.)
await host.turnStore.markStale({ olderThanMs: 0 });
{
  const stale = tasks.markStale();
  if (stale) log(`[app] ${stale} active task(s) marked needsAttention after startup`);
  const recovery = tasks.recoverInterruptedActive({
    shouldRecover(task) {
      const owner = task.owner ? store.agent(task.owner) : null;
      return Boolean(owner && owner.status !== "deleted" && (!owner.hostId || owner.hostId === "local"));
    },
  });
  if (recovery.recovered.length) {
    log(`[app] ${recovery.recovered.length} interrupted task(s) queued for recovery after restart`);
  }
  if (recovery.failed.length) {
    log(`[app] ${recovery.failed.length} interrupted task(s) exhausted retries after restart`);
    for (const taskId of recovery.failed) applyAncestorRollup(taskId);
  }
}

// Catch context-overflow agents even when their last turn failed (so no
// onTurnEnd usage arrived). This is the safety net behind the per-turn handoff.
setTimeout(() => {
  contextWatchdog().catch((err) => log(`[app] context watchdog startup failed: ${err.message}`));
}, 5000).unref?.();
setInterval(() => {
  contextWatchdog().catch((err) => log(`[app] context watchdog tick failed: ${err.message}`));
}, 30_000).unref?.();
setInterval(() => {
  stuckTurnWatchdog().catch((err) => log(`[app] stuck-turn watchdog tick failed: ${err.message}`));
}, 30_000).unref?.();

// A host approval_request only becomes a human pending approval when the turn
// is already host-bound and the agent/room are still safe and visible. Demo
// requests stay wire samples. ApprovalStore owns timeout/deny/pause semantics.
function recordHostApproval({ hostId, turnId, agentId, roomId, threadId, request }) {
  try {
    const agent = store.agent(agentId);
    if (!agent || agent.status === "deleted") return;
    if ((agent.hostId ?? "local") !== hostId) return;
    const hostRecord = hosts.get(hostId);
    if (!hostRecord || hostRecord.status === "revoked") return;
    if ((hostRecord.tenantId ?? "default") !== (agent.tenantId ?? "default")) return;
    const room = roomId ? store.room(roomId) : null;
    if (!room || (room.tenantId ?? "default") !== (agent.tenantId ?? "default")) return;
    if (!Array.isArray(room.memberIds) || !room.memberIds.includes(agent.id)) return;
    if (hostTurns.bindingFor({ hostId, turnId, hostApprovalId: request.approvalId })) {
      return;
    }
    const policy = store.policy.approval ?? {};
    const approval = approvals.create({
      agentId: agent.id,
      roomId: room.id,
      threadId: threadId ?? "main",
      turnId,
      tool: request.tool,
      input: request.input ?? null,
      risk: request.risk ?? "medium",
      options: request.options ?? [],
      // Persisted origin marker: a restarted control plane can still tell that
      // this pending approval belongs to a runtime host even though the broker
      // binding (and turn) is gone.
      requestedBy: `host:${hostId}`,
      timeoutMs: policy.timeoutMs,
      timeoutAction: normalizeTimeoutAction(policy.timeoutAction),
    });
    hostTurns.registerApproval({
      approvalId: approval.id,
      hostId,
      turnId,
      hostApprovalId: request.approvalId,
      agentId: approval.agentId,
      roomId: approval.roomId,
      threadId: approval.threadId,
      options: approval.options,
    });
    scheduleHostApprovalTimeout(approval);
    writeAudit({
      kind: "approval_request",
      approvalId: approval.id,
      agentId: approval.agentId,
      roomId: approval.roomId,
      tool: approval.tool,
      risk: approval.risk,
      source: "host",
      hostId,
      turnId,
    });
    log(`[app] host approval pending ${approval.id} turn=${turnId} tool=${request.tool}`);
  } catch (err) {
    log(`[app] host approval request rejected: ${err.message}`);
  }
}

// Queue the persisted ApprovalStore decision for the owning host. Errors are
// recorded but never change an already-persisted human decision. Durable
// idempotency lives in HostApprovalStore, so a sweep/reconnect can retry this
// safely and a later duplicate returns {duplicate:true}.
function deliverHostApproval(approval) {
  if (!approval || !isHostApprovalRecord(approval)) return null;
  if (decisionBlockedForApproval({ store, approval })) return null;
  const action = HOST_APPROVAL_ACTIONS[approval.status];
  if (!action) return null;
  const binding = hostTurns.bindingForApproval(approval.id);
  if (!binding) {
    // Pre-hardening or orphaned host approval: fail closed with an explicit
    // result. The human decision stays persisted; nothing is silently claimed
    // as delivered.
    const delivery = {
      queued: false,
      reason: "unknown_binding",
      error: "no persisted host approval binding (unknown host/turn/approval)",
    };
    writeAudit({
      kind: "approval_host_delivery",
      approvalId: approval.id,
      status: approval.status,
      queued: false,
      reason: delivery.reason,
    });
    log(`[app] host approval delivery unknown binding ${approval.id}`);
    return delivery;
  }
  try {
    const result = hostTurns.respondApproval({
      hostId: binding.hostId,
      turnId: binding.turnId,
      approvalId: binding.hostApprovalId,
      action,
      choice: approval.choice ?? null,
      reason: approval.reason ?? "",
    });
    const delivery = {
      queued: true,
      duplicate: result.duplicate,
      stale: Boolean(result.stale),
      eventId: result.eventId,
      seq: result.seq,
    };
    if (!result.duplicate) {
      writeAudit({
        kind: "approval_host_delivery",
        approvalId: approval.id,
        hostId: binding.hostId,
        turnId: binding.turnId,
        action,
        queued: true,
        stale: Boolean(result.stale),
        eventId: result.eventId,
        seq: result.seq,
      });
      log(
        `[app] host approval queued ${approval.id} action=${action} event=${result.eventId}${result.stale ? " stale" : ""}`,
      );
    }
    return delivery;
  } catch (err) {
    const delivery = { queued: false, reason: "delivery_failed", error: err.message };
    writeAudit({
      kind: "approval_host_delivery",
      approvalId: approval.id,
      hostId: binding.hostId,
      turnId: binding.turnId,
      action,
      queued: false,
      error: err.message,
    });
    log(`[app] host approval delivery failed ${approval.id}: ${err.message}`);
    return delivery;
  }
}

// Timeout pause/deny is decided by ApprovalStore.tick(); this sweep is a
// fallback safety net. The per-approval timer below delivers at expiresAt
// instead of waiting for this 30s tick.
function deliverDueHostApprovals() {
  for (const binding of hostTurns.hostBindings()) {
    if (!binding.approvalId) continue;
    const approval = approvals.get(binding.approvalId);
    if (!approval || approval.status === "pending") continue;
    deliverHostApproval(approval);
  }
}

const MAX_APPROVAL_TIMER_MS = 2 ** 31 - 1;

function clearHostApprovalTimeout(approvalId) {
  const timer = hostApprovalTimers.get(approvalId);
  if (timer) clearTimeout(timer);
  hostApprovalTimers.delete(approvalId);
}

// Short timer so a host approval timeout is delivered as soon as it expires
// (previously it could lag up to 30s). Re-arms early/clamped timers.
function scheduleHostApprovalTimeout(approval) {
  if (!approval?.id || approval.status !== "pending") return;
  if (!isHostApprovalRecord(approval)) return;
  if (!hostTurns.bindingForApproval(approval.id)) return;
  clearHostApprovalTimeout(approval.id);
  const expiresAt = Number(approval.expiresAt);
  if (!Number.isFinite(expiresAt)) return;
  const delay = Math.min(MAX_APPROVAL_TIMER_MS, Math.max(50, expiresAt - Date.now() + 100));
  const timer = setTimeout(() => {
    hostApprovalTimers.delete(approval.id);
    // get() ticks the ApprovalStore, so an expired pending approval becomes
    // paused/denied before delivery.
    const current = approvals.get(approval.id);
    if (!current) return;
    if (current.status === "pending") {
      if (Number(current.expiresAt) > Date.now()) scheduleHostApprovalTimeout(current);
      return;
    }
    deliverHostApproval(current);
  }, delay);
  timer.unref?.();
  hostApprovalTimers.set(approval.id, timer);
}

function isHostApprovalRecord(approval) {
  if (!approval) return false;
  if (String(approval.requestedBy ?? "").startsWith("host:")) return true;
  return Boolean(hostTurns.bindingForApproval(approval.id));
}

// Safe read-only host metadata for the existing approvals API/UI. No web
// change is required; clients that ignore unknown fields see the same shape.
function hostApprovalMeta(approval) {
  if (!isHostApprovalRecord(approval)) return null;
  const binding = hostTurns.bindingForApproval(approval.id);
  if (!binding) {
    const requestedBy = String(approval.requestedBy ?? "");
    return {
      source: "host",
      hostId: requestedBy.startsWith("host:") ? requestedBy.slice(5) : null,
      turnId: approval.turnId ?? null,
      binding: false,
      delivery: { queued: false, reason: "unknown_binding" },
    };
  }
  const decision = binding.decision ?? null;
  return {
    source: "host",
    hostId: binding.hostId,
    turnId: binding.turnId,
    hostApprovalId: binding.hostApprovalId,
    binding: true,
    delivery: decision
      ? {
          queued: true,
          eventId: decision.eventId,
          seq: decision.seq,
          stale: Boolean(decision.stale),
          acked: Boolean(decision.ackedAt),
        }
      : { queued: false, reason: "not_decided" },
  };
}

function withHostApprovalMeta(approval) {
  const meta = hostApprovalMeta(approval);
  return meta ? { ...approval, host: meta } : approval;
}

const smtpConfig = smtpConfigFromEnv();
const smtpClient = smtpConfig ? new SmtpClient(smtpConfig) : null;
if (smtpClient) log(`[app] operator email enabled via ${smtpConfig.host}:${smtpConfig.port}`);
const operatorSystemActor = () => normalizeActor({ id: "operator", kind: "system", name: "operator" });
const notifier = new OperatorNotifier({
  getPolicy: () => store.policy,
  sendRoom: async (roomId, text, meta = {}) => {
    const room = store.room(roomId);
    if (!room) throw new Error("operator room not found");
    const payload = typeof text === "string" ? { threadId: "main", text, intent: "system_notice" } : text;
    await sendControlMessage(roomId, payload, {
      event: meta?.event ?? "operator_notify",
      actor: normalizeActor(meta?.actor) ?? operatorSystemActor(),
    });
  },
  sendEmail: smtpClient ? ({ to, subject, text }) => smtpClient.send({ to, subject, text }) : null,
});
const logPatrol = new LogPatrol({
  issueStore: issues,
  logsSummary: () => logsSummary(),
  notify: (payload) =>
    notifier.notify({ ...payload, actor: operatorSystemActor(), event: "operator_notify" }),
  log,
});
logPatrol.start();
const approvalPauseTimer = setInterval(() => {
  const paused = approvals.list({ status: "paused", limit: 200 });
  for (const approval of paused) {
    const agent = store.agent(approval.agentId);
    if (!agent || agent.status !== "active") continue;
    agent.status = "paused";
    const engineAgent = host.engine.agents.get(agent.id);
    if (engineAgent) engineAgent.paused = true;
    store.save();
    writeAudit({
      kind: "approval_timeout_pause",
      agentId: agent.id,
      approvalId: approval.id,
    });
  }
  deliverDueHostApprovals();
}, 30_000);
approvalPauseTimer.unref?.();
// Re-arm per-approval timeout delivery for host approvals that were pending
// before a control-plane restart (approvals + bindings are both on disk). A
// pending approval that expired while the control plane was down is delivered
// immediately here instead of waiting for the 30s sweep.
for (const approval of approvals.list({ status: "pending", limit: 1_000 })) {
  scheduleHostApprovalTimeout(approval);
}
for (const binding of hostTurns.hostBindings()) {
  if (!binding.approvalId || binding.decision) continue;
  const approval = approvals.get(binding.approvalId);
  if (approval && approval.status !== "pending") deliverHostApproval(approval);
}
let killed = false;
const pausedBeforeKill = new Map();

async function refreshPeerAgentRuntimes(peerNodeId) {
  const target = `peer:${peerNodeId}`;
  for (const agent of store.agents) {
    if (agent.status === "deleted" || agent.hostId !== target) continue;
    await runtimeSync
      .schedule(agent.id, { source: "peer_refresh" })
      .catch((err) => log(`[app] refresh peer runtime ${agent.name} failed: ${err.message}`));
  }
}

let killTransition = Promise.resolve();

// Serialize hard-kill transitions: gateway.stop() can take a few seconds with
// many runtimes. A resume issued while kill is still closing must run after it
// completes, otherwise both observe the old `killed` flag and the state can
// end up inverted (kill finishes last and leaves the app stopped).
function setKilled(kill) {
  const run = killTransition.then(() => applyKilled(kill));
  killTransition = run.catch(() => {});
  return run;
}

async function applyKilled(kill) {
  if (kill) {
    if (killed) return { killed: true };
    pausedBeforeKill.clear();
    for (const agent of store.agents) {
      if (agent.status === "deleted") continue;
      pausedBeforeKill.set(agent.id, agent.status);
      agent.status = "paused";
      const engineAgent = host.engine.agents.get(agent.id);
      if (engineAgent) engineAgent.paused = true;
    }
    store.save();
    await host.kill();
    killed = true;
    log("[app] hard kill engaged");
    return { killed: true };
  }
  if (!killed) return { killed: false };
  killed = false;
  for (const agent of store.agents) {
    if (agent.status === "deleted") continue;
    const previous = pausedBeforeKill.get(agent.id) ?? "active";
    agent.status = previous === "paused" ? "paused" : "active";
    const engineAgent = host.engine.agents.get(agent.id);
    if (engineAgent) engineAgent.paused = agent.status === "paused";
  }
  pausedBeforeKill.clear();
  store.save();
  await host.resume();
  log("[app] hard kill released");
  return { killed: false };
}

// Dispatch due tasks once shortly after startup, then every 30s. Tasks are
// persisted, so a restart does not lose them; an active task is not re-sent.
const taskTickMs = Math.max(500, Number(process.env.AGENT_IM_TASK_TICK_MS) || 30_000);
const taskTimer = setInterval(tickTasks, taskTickMs);
taskTimer.unref?.();
const taskHeartbeatRaw = process.env.AGENT_IM_TASK_HEARTBEAT_MS;
const taskHeartbeatMs =
  taskHeartbeatRaw === undefined
    ? 5 * 60_000
    : Number(taskHeartbeatRaw) === 0
      ? 0
      : Math.max(30_000, Number(taskHeartbeatRaw) || 5 * 60_000);
const taskHeartbeatAt = new Map();
const selfCheckRaw = process.env.AGENT_IM_AGENT_SELF_CHECK_MS;
const agentSelfCheckMs =
  selfCheckRaw === undefined
    ? 10 * 60_000
    : Number(selfCheckRaw) === 0
      ? 0
      : Math.max(1000, Number(selfCheckRaw) || 10 * 60_000);
const agentSelfCheckAt = new Map();
const selfCheckWatermarks = new Map();
const selfCheckWatermarkPath = join(dataDir, "selfcheck-watermarks.json");
function loadSelfCheckWatermarks() {
  if (!existsSync(selfCheckWatermarkPath)) return;
  try {
    const raw = JSON.parse(readFileSync(selfCheckWatermarkPath, "utf8"));
    for (const [key, value] of Object.entries(raw?.watermarks ?? {})) {
      if (!key || !value || typeof value !== "object") continue;
      selfCheckWatermarks.set(key, value);
    }
    if (selfCheckWatermarks.size) {
      log(`[app] self-check watermarks loaded: ${selfCheckWatermarks.size}`);
    }
  } catch (err) {
    log(`[app] ignoring unreadable self-check watermarks: ${err.message}`);
  }
}
function saveSelfCheckWatermarks() {
  try {
    writeFileAtomic(
      selfCheckWatermarkPath,
      `${JSON.stringify({ version: 1, watermarks: Object.fromEntries(selfCheckWatermarks) }, null, 2)}\n`,
      "utf8",
    );
  } catch (err) {
    log(`[app] self-check watermark save failed: ${err.message}`);
  }
}
function setSelfCheckWatermark(key, value) {
  selfCheckWatermarks.set(key, value);
  saveSelfCheckWatermarks();
}
loadSelfCheckWatermarks();
let hostStatus = new Map(hosts.list().map((host) => [host.id, host.status]));
const hostTimer = setInterval(() => {
  const diff = diffHostStatus(hostStatus, hosts.list());
  hostStatus = diff.next;
  for (const transition of diff.transitions) {
    const title = transition.kind === "offline" ? "Runtime host offline" : "Runtime host recovered";
    const severity = transition.kind === "offline" ? "high" : "low";
    const text = `${transition.host.name} (${transition.host.id}) ${transition.from} -> ${transition.to}`;
    writeAudit({
      kind: transition.kind === "offline" ? "host_offline" : "host_recovered",
      hostId: transition.host.id,
      status: transition.to,
    });
    notifier
      .notify({
        title,
        text,
        severity,
        actor: operatorSystemActor(),
        event: "operator_notify",
      })
      .catch(() => {});
  }
}, 30_000);
hostTimer.unref?.();
const taskBootTimer = setTimeout(tickTasks, Math.min(5_000, taskTickMs));
taskBootTimer.unref?.();
automationEngine.recover();

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  res.end(payload);
}

async function readBody(req, limit = 256 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error("request body too large"), { status: 413 });
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("invalid JSON body"), { status: 400 });
  }
}

async function readRawBody(req, limit = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error("request body too large"), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const nameOf = new Map([store.human.id, ...store.agents.map((a) => a.id)].map((id) => [id, localpart(id)]));
if (systemIdentity?.id) nameOf.set(systemIdentity.id, systemIdentity.localpart);
for (const user of auth.listUsers()) {
  if (user.matrixId) nameOf.set(user.matrixId, user.username);
}

function displayOf(id) {
  if (id === store.human.id) return store.human.displayName;
  if (systemIdentity?.id && id === systemIdentity.id) {
    return systemIdentity.displayName || "系统通知（Agent IM）";
  }
  const agent = store.agent(id);
  if (agent) return agent.displayName;
  const user = auth.listUsers().find((item) => item.matrixId === id);
  if (user) return user.displayName || user.username;
  const remoteUser = remoteUserDirectory.get(id);
  if (remoteUser) return remoteUser.displayName || remoteUser.name || localpart(id);
  return localpart(id);
}

function resolveLocalAvatarUser(identity) {
  const clean = String(identity ?? "").trim();
  if (!clean) return null;
  const user = auth.listUsers().find((item) => item.id === clean || item.matrixId === clean);
  if (user) {
    return {
      userId: user.id,
      matrixId: user.matrixId ?? null,
      tenantId: user.tenantId ?? "default",
      user,
    };
  }
  if (clean === store.human.id || (store.human.matrixId && clean === store.human.matrixId)) {
    return {
      userId: store.human.id,
      matrixId: store.human.matrixId ?? null,
      tenantId: store.human.tenantId ?? "default",
      user: store.human,
    };
  }
  return null;
}

function avatarUrlFor(identity) {
  const direct = avatarStore.urlFor(identity);
  if (direct) return direct;
  const target = resolveLocalAvatarUser(identity);
  if (!target) return null;
  return avatarStore.urlFor(target.userId) ?? avatarStore.urlFor(target.matrixId);
}

function withAvatar(user) {
  if (!user) return null;
  return { ...user, avatarUrl: avatarUrlFor(user.matrixId ?? user.id) };
}

function isHumanId(id) {
  if (isSystemIdentityId(id)) return false;
  return id === store.human.id || kinds.get(id) === "human" || remoteUserDirectory.has(id) || false;
}

function mentionDisplayName(id) {
  if (orgHost) {
    const { humans, agents } = orgDmTargets();
    const remote = humans.get(id) ?? agents.get(id);
    if (remote) return remote.displayName || remote.name || id;
  }
  const directoryUser = remoteUserDirectory.get(id);
  if (directoryUser) return directoryUser.displayName || directoryUser.name || id;
  return displayOf(id);
}

function mentionIdsIn(text, room) {
  return parseMentionIds(text, room.memberIds ?? [], {
    includeAll: true,
    localpartOf: localpart,
    displayNameOf: mentionDisplayName,
    agentOf: (id) => store.agent(id),
  }).filter((id) => !isSystemIdentityId(id));
}

function strictAutomationMentionIds(text, room, explicit = []) {
  const members = [...new Set(room?.memberIds ?? [])];
  const memberSet = new Set(members);
  const out = [];
  const add = (id) => {
    if (!memberSet.has(id) || isSystemIdentityId(id)) {
      throw Object.assign(new Error(`mention is not a room member: ${id}`), {
        code: "unresolved_mention",
      });
    }
    if (!out.includes(id)) out.push(id);
  };
  for (const id of explicit ?? []) add(String(id));
  const options = {
    includeAll: false,
    localpartOf: localpart,
    displayNameOf: mentionDisplayName,
    agentOf: (id) => store.agent(id),
  };
  const raw = String(text ?? "");
  const tokens = raw.matchAll(
    /(?<![\p{L}\p{N}._=-])@([\p{L}\p{N}](?:[\p{L}\p{N}._=-]*[\p{L}\p{N}])?(?::[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)?)/gu,
  );
  for (const match of tokens) {
    const token = `@${match[1]}`;
    const resolved = parseMentionIds(token, members, options);
    if (resolved.length !== 1) {
      throw Object.assign(new Error(`unresolved mention: ${token}`), {
        code: "unresolved_mention",
      });
    }
    add(resolved[0]);
  }
  return out;
}

async function roomMessagesPage(
  roomId,
  { limit = 100, from = null, viewer = null, client = null, ignoreRoomPrefs = false } = {},
) {
  const reader = client ?? (await readClientFor(viewer));
  const page = await reader.getMessagesPage(roomId, { limit, from });
  const rawCount = page.messages.length;
  for (const event of page.messages) {
    if (event.url) mediaIndex.add(event.url, roomId);
  }
  const edits = new Map(
    page.messages
      .filter((event) => event.kind === "edit" && event.targetId)
      .map((event) => [event.targetId, event]),
  );
  const redactions = new Map(
    page.messages
      .filter((event) => event.kind === "redaction" && event.targetId)
      .map((event) => [event.targetId, event]),
  );
  const messages = page.messages
    .filter((event) => event.kind !== "edit" && event.kind !== "redaction")
    .map((event) => {
      if (redactions.has(event.id)) {
        return {
          ...event,
          text: "",
          mentions: [],
          redacted: true,
          redactedAt: redactions.get(event.id).createdAt,
        };
      }
      const edit = edits.get(event.id);
      return edit
        ? {
            ...event,
            text: edit.text,
            msgtype: edit.msgtype,
            mentions: edit.mentions,
            edited: true,
            editedAt: edit.createdAt,
          }
        : event;
    });
  const viewerId = viewer?.matrixId ?? viewer?.id ?? null;
  const roomPref = ignoreRoomPrefs || !viewerId ? null : store.roomPref(viewerId, roomId);
  const clearedAt = clearedAtFor({ viewer, roomPref, ignoreRoomPrefs });
  const visibleMessages = messages.filter((m) => (m.createdAt ?? 0) > clearedAt);
  const reactions = {};
  const threadCounts = {};
  const threadMessages = [];
  for (const event of visibleMessages) {
    // Redacted entries are tombstones; a removed reaction must not keep
    // appearing in the reactions aggregate.
    if (event.redacted) continue;
    if (event.kind === "reaction" && event.targetId) {
      (reactions[event.targetId] ??= []).push({
        id: event.id,
        key: event.key,
        sender: event.sender,
      });
    } else if (event.text && event.threadId && event.threadId !== "main") {
      threadCounts[event.threadId] = (threadCounts[event.threadId] ?? 0) + 1;
      threadMessages.push(event);
    }
  }
  return {
    messages: visibleMessages.filter((m) => (m.text || m.redacted) && m.threadId === "main"),
    reactions,
    threadCounts,
    threadMessages,
    rawCount,
    next: page.end ?? null,
  };
}

async function roomMessages(roomId, limit = 100, viewer = null, client = null) {
  return (await roomMessagesPage(roomId, { limit, viewer, client })).messages;
}

async function roomThreadPage(roomId, rootId, { limit = 100, from = null, viewer = null } = {}) {
  const reader = await readClientFor(viewer);
  const root = await reader.getEvent(roomId, rootId);
  if (!root?.text) throw Object.assign(new Error("thread root not found"), { status: 404 });
  const page = await reader.getThread(roomId, rootId, { limit, from });
  for (const event of page.messages) {
    if (event.url) mediaIndex.add(event.url, roomId);
  }
  const reactions = {};
  for (const event of page.messages) {
    if (event.redacted || event.kind !== "reaction" || !event.targetId) continue;
    (reactions[event.targetId] ??= []).push({
      id: event.id,
      key: event.key,
      sender: event.sender,
    });
  }
  return {
    root: messageView(root, roomId),
    messages: page.messages.filter((m) => m.text).map((m) => withDecision(m, roomId)),
    reactions,
    next: page.next ?? null,
  };
}

function withDecision(object, roomId) {
  if (!object || !roomId) return object;
  const decision = store.decisionStateOf(roomId, object.id);
  return decision ? { ...object, decision } : object;
}

function messageView(m, roomId = null) {
  const view = {
    id: m.id,
    sender: m.sender,
    senderName: nameOf.get(m.sender) ?? localpart(m.sender),
    displayName: displayOf(m.sender),
    avatarUrl: avatarUrlFor(m.sender),
    kind: m.senderKind,
    msgtype: m.msgtype ?? "m.text",
    text: m.text,
    redacted: Boolean(m.redacted),
    edited: Boolean(m.edited),
    editedAt: m.editedAt ?? null,
    url: m.url ?? null,
    fileInfo: m.fileInfo ?? null,
    intent: m.intent ?? "chat",
    ...(m.systemEvent ? { systemEvent: m.systemEvent } : {}),
    ...(m.systemEvent
      ? {
          notice: {
            type: m.systemEvent,
            ...(m.actor ? { actor: m.actor } : {}),
            ...(m.taskId ? { taskId: m.taskId } : {}),
            ...(m.correlationId ? { correlationId: m.correlationId } : {}),
          },
        }
      : {}),
    ...(m.actor ? { actor: m.actor } : {}),
    tool: m.tool ?? null,
    room: m.room ?? null,
    options: m.options ?? null,
    question: m.question ?? null,
    turnId: m.turnId ?? null,
    taskId: m.taskId ?? null,
    taskOwner: m.taskOwner ?? null,
    schemaVersion: m.schemaVersion ?? null,
    correlationId: m.correlationId ?? null,
    mentions: m.mentions,
    replyTo: m.replyTo ?? null,
    threadId: m.threadId ?? "main",
    createdAt: m.createdAt,
    envelope: toEnvelope(m),
  };
  const resolvedRoomId = roomId ?? m.roomId ?? null;
  if (resolvedRoomId) {
    const decision = store.decisionStateOf(resolvedRoomId, m.id);
    if (decision) view.decision = decision;
  }
  return view;
}

function searchRoomView(room) {
  return { id: room.id, kind: room.kind, name: room.name };
}

function searchResultItem(room, message) {
  const view = messageView(message, room.id);
  return { room: searchRoomView(room), message: view, category: classifyMessage(view) };
}

function withSearchTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("search_timeout")), Math.max(1, ms));
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}

async function scanSearchRooms({ principal, principalId, query, filters, targetRoom, afterKey = null }) {
  const warnings = new Set();
  const scanned = { rooms: 0, pages: 0, events: 0 };
  const deadline = Date.now() + SCAN_DEADLINE_MS;
  const accessible = targetRoom ? [targetRoom] : store.rooms.filter((room) => canAccessRoom(principal, room));
  let rooms = accessible;
  if (!targetRoom) {
    const ordered = orderRoomsForScan(accessible, SCAN_ROOMS_MAX);
    rooms = ordered.rooms;
    if (ordered.truncated) warnings.add("scan_truncated");
  }
  const hits = [];
  const seen = new Set();
  let budgetBreached = false;
  let succeeded = 0;
  let anyFailure = false;
  const scanOne = async (room) => {
    scanned.rooms += 1;
    const clearedAt = store.roomPref(principalId, room.id)?.clearedAt ?? 0;
    let from = null;
    let roomOk = false;
    for (let page = 0; page < query.pages; page += 1) {
      if (Date.now() >= deadline) {
        budgetBreached = true;
        break;
      }
      let chunk;
      try {
        chunk = await roomMessagesPage(room.id, { limit: 100, from, viewer: principal });
        roomOk = true;
      } catch {
        anyFailure = true;
        warnings.add("scan_partial");
        break;
      }
      scanned.pages += 1;
      scanned.events += Number(chunk.rawCount ?? 0) || 0;
      for (const message of [...(chunk.messages ?? []), ...(chunk.threadMessages ?? [])]) {
        if (message.redacted) continue;
        if (!matchesSearch(message, query.q)) continue;
        const item = searchResultItem(room, message);
        if (!messageMatchesFilters(item.message, filters, clearedAt)) continue;
        if (afterKey && !isOlderThan(messageTimeKey(item), afterKey)) continue;
        const key = resultKey(item);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        hits.push(item);
      }
      if (!chunk.next) break;
      from = chunk.next;
    }
    if (roomOk) succeeded += 1;
  };
  let nextIndex = 0;
  const worker = async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= rooms.length) return;
      if (Date.now() >= deadline) {
        budgetBreached = true;
        return;
      }
      await scanOne(rooms[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(SCAN_CONCURRENCY, rooms.length) }, () => worker()));
  if (budgetBreached) warnings.add("scan_budget");
  const failedAll = anyFailure && rooms.length > 0 && succeeded === 0;
  return { hits: sortResults(hits), scanned, warnings: [...warnings], failedAll };
}

async function collectMatrixSearchItems({
  events,
  principal,
  principalId,
  filters,
  rxSet,
  bt,
  seenKeys,
  warnings,
  client,
  deadline,
}) {
  const candidates = [];
  const edits = new Map();
  for (const event of events ?? []) {
    if (!event) continue;
    if (event.kind === "redaction" || event.redacted === true) continue;
    if (event.kind === "edit") {
      if (!event.targetId || !event.roomId) continue;
      const key = `${event.roomId}|${event.targetId}`;
      const previous = edits.get(key);
      if (!previous || (Number(event.createdAt ?? 0) || 0) > (Number(previous.createdAt ?? 0) || 0)) {
        edits.set(key, event);
      }
      continue;
    }
    if (event.kind === "reaction") continue;
    candidates.push(event);
  }
  const editList = [...edits.values()];
  const resolved = [];
  let unresolved = false;
  let nextEdit = 0;
  const editWorker = async () => {
    while (true) {
      const index = nextEdit;
      nextEdit += 1;
      if (index >= editList.length) return;
      const edit = editList[index];
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        unresolved = true;
        continue;
      }
      try {
        const target = await withSearchTimeout(
          client.getEvent(edit.roomId, edit.targetId),
          Math.min(500, remaining),
        );
        if (
          !target ||
          target.redacted === true ||
          target.kind === "redaction" ||
          target.kind === "edit" ||
          target.kind === "reaction"
        ) {
          continue;
        }
        resolved.push({
          ...target,
          id: edit.targetId,
          roomId: edit.roomId,
          text: edit.text,
          msgtype: edit.msgtype ?? target.msgtype,
          mentions: edit.mentions ?? target.mentions,
          edited: true,
          editedAt: edit.createdAt,
        });
      } catch {
        unresolved = true;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(2, editList.length) }, () => editWorker()));
  if (unresolved) warnings.add("edit_unresolved");
  const items = [];
  // Resolved edits take precedence over the pre-edit event when both match.
  for (const event of [...resolved, ...candidates]) {
    const room = store.room(event.roomId);
    if (!room) continue;
    if (!canAccessRoom(principal, room)) continue;
    const clearedAt = store.roomPref(principalId, room.id)?.clearedAt ?? 0;
    const item = searchResultItem(room, event);
    if (!messageMatchesFilters(item.message, filters, clearedAt)) continue;
    const key = resultKey(item);
    if (!key || seenKeys.has(key)) continue;
    if (rxSet.has(key)) continue;
    if (bt && !isOlderThan(messageTimeKey(item), bt)) continue;
    seenKeys.add(key);
    items.push(item);
  }
  return items;
}

async function executeSearch({ authUser, searchParams }) {
  const principal = authEnabled ? authUser : store.human;
  const principalId = principal?.matrixId ?? principal?.id ?? null;
  if (!principal || !principalId) {
    return { status: 503, body: { error: "principal_unavailable" } };
  }
  const rate = searchRateLimiter.check(principalId);
  if (!rate.allowed) {
    return {
      status: 429,
      retryAfter: Math.max(1, Math.ceil(rate.retryAfterMs / 1000)),
      body: { error: "rate_limited" },
    };
  }
  const roomIdRaw = String(searchParams.get("roomId") ?? "").trim() || null;
  let targetRoom = null;
  if (roomIdRaw) {
    const room = store.room(roomIdRaw);
    if (!room || !canAccessRoom(principal, room)) {
      return { status: 404, body: { error: "room not found" } };
    }
    targetRoom = room;
  }
  const parsed = parseSearchQuery(searchParams);
  if (!parsed.ok) return { status: 400, body: { error: parsed.code } };
  const query = parsed.query;
  const filters = {
    roomId: targetRoom?.id ?? null,
    sender: query.sender,
    from: query.from,
    to: query.to,
    types: query.types,
  };
  const responseFilters = {
    roomId: filters.roomId,
    sender: filters.sender,
    from: filters.from,
    to: filters.to,
    type: [...filters.types],
  };
  if (!query.q) {
    return {
      status: 200,
      body: emptySearchResponse({ limit: query.limit, pages: query.pages, filters }),
    };
  }
  const tenantId = principal.tenantId ?? "default";
  const principalKey = principal.matrixId ?? principal.id;
  const fp = fingerprintFor({
    principalKey,
    tenantId,
    q: query.q,
    roomId: filters.roomId,
    sender: filters.sender,
    from: filters.from,
    to: filters.to,
    types: filters.types,
  });
  let cursorMode = null;
  let cursorObj = null;
  const warnings = new Set();
  if (query.cursor) {
    const decoded = decodeCursor(query.cursor);
    if (decoded.ok) {
      if (decoded.cursor.fp !== fp) {
        return { status: 400, body: { error: "invalid_cursor" } };
      }
      cursorMode = decoded.cursor.mode;
      cursorObj = decoded.cursor;
    } else if (isLegacyCursor(query.cursor)) {
      cursorMode = "m";
      cursorObj = { v: 1, fp, mode: "m", bs: query.cursor, rx: [] };
      warnings.add("legacy_cursor");
    } else {
      return { status: 400, body: { error: "invalid_cursor" } };
    }
  }
  if (!searchConcurrencyLimiter.tryAcquire(principalId)) {
    return { status: 429, retryAfter: 1, body: { error: "search_busy" } };
  }
  try {
    let matrixClient = null;
    try {
      matrixClient = (await senderContext(principal)).client;
    } catch {
      matrixClient = null;
    }
    const runMatrix = async (mode, cursor) => {
      const startBs = mode === "m" && cursor ? cursor.bs : null;
      let bs = startBs;
      let resumeBs = startBs;
      let noMore = false;
      let calls = 0;
      let matrixOk = false;
      let matrixFailed = false;
      let budgetExhausted = false;
      const eligible = [];
      const rxSet = new Set(mode === "m" && cursor?.rx ? cursor.rx : []);
      const bt = mode === "m" && cursor?.bt ? cursor.bt : null;
      const seenKeys = new Set();
      const deadline = Date.now() + MATRIX_DEADLINE_MS;
      while (eligible.length < query.limit) {
        if (calls >= MATRIX_UPSTREAM_MAX_CALLS) {
          budgetExhausted = true;
          break;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          budgetExhausted = true;
          break;
        }
        const need = query.limit - eligible.length;
        let found;
        try {
          if (!matrixClient) throw new Error("matrix_unavailable");
          found = await withSearchTimeout(
            matrixClient.search({
              term: query.q,
              limit: need,
              nextBatch: bs,
              rooms: filters.roomId ? [filters.roomId] : undefined,
              senders: filters.sender ? [filters.sender] : undefined,
              orderBy: "recent",
            }),
            remaining,
          );
        } catch {
          matrixFailed = true;
          break;
        }
        calls += 1;
        matrixOk = true;
        const items = await collectMatrixSearchItems({
          events: found?.events ?? [],
          principal,
          principalId,
          filters,
          rxSet,
          bt,
          seenKeys,
          warnings,
          client: matrixClient,
          deadline,
        });
        for (const item of items) {
          if (eligible.length >= query.limit) break;
          eligible.push(item);
        }
        const nextBatch = found?.nextBatch ? String(found.nextBatch) : null;
        if (!nextBatch) {
          noMore = true;
          resumeBs = null;
          break;
        }
        if (bs && nextBatch === bs) {
          noMore = true;
          resumeBs = null;
          break;
        }
        bs = nextBatch;
        resumeBs = nextBatch;
      }
      if (
        !matrixFailed &&
        !noMore &&
        resumeBs &&
        eligible.length < query.limit &&
        (calls >= MATRIX_UPSTREAM_MAX_CALLS || Date.now() >= deadline)
      ) {
        budgetExhausted = true;
      }
      return { eligible, resumeBs, noMore, matrixOk, matrixFailed, budgetExhausted };
    };
    const buildResponse = ({ results, nextCursor, source, scanned }) => {
      const warningList = [...warnings];
      const degraded = source === "scan" || warningList.length > 0;
      return {
        query: query.q,
        results,
        total: results.length,
        totalExact: false,
        visible: results.length,
        nextCursor,
        hasMore: Boolean(nextCursor),
        pages: query.pages,
        source,
        limit: query.limit,
        degraded,
        filters: responseFilters,
        warnings: warningList,
        scanned,
      };
    };
    if (cursorMode === "m") {
      const run = await runMatrix("m", cursorObj);
      if (run.matrixFailed) warnings.add("matrix_failed");
      if (run.budgetExhausted) warnings.add("matrix_budget");
      const results = sortResults(run.eligible);
      let nextBt = cursorObj.bt ? [...cursorObj.bt] : null;
      for (const item of results) {
        const key = messageTimeKey(item);
        if (!nextBt || isOlderThan(key, nextBt)) nextBt = key;
      }
      let nextCursor = null;
      if (MATRIX_ORDER_RECENT) {
        if (run.resumeBs) {
          const payload = { v: 1, fp, mode: "m", bs: run.resumeBs };
          if (nextBt) payload.bt = nextBt;
          if (cursorObj.rx?.length) payload.rx = cursorObj.rx;
          nextCursor = encodeCursor(payload);
        }
      } else {
        warnings.add("order_not_recent");
      }
      return {
        status: 200,
        body: buildResponse({
          results,
          nextCursor,
          source: run.matrixOk ? "matrix+scan" : "scan",
          scanned: { rooms: 0, pages: 0, events: 0 },
        }),
      };
    }
    if (cursorMode === "s") {
      const scan = await scanSearchRooms({
        principal,
        principalId,
        query,
        filters,
        targetRoom,
        afterKey: cursorObj.sk,
      });
      for (const warning of scan.warnings) warnings.add(warning);
      warnings.add("matrix_failed");
      if (scan.failedAll) warnings.add("search_unavailable");
      const sorted = scan.hits;
      const results = sorted.slice(0, query.limit);
      let nextCursor = null;
      if (sorted.length > results.length) {
        nextCursor = encodeCursor({
          v: 1,
          fp,
          mode: "s",
          sk: messageTimeKey(results[results.length - 1]),
        });
      }
      return {
        status: 200,
        body: buildResponse({ results, nextCursor, source: "scan", scanned: scan.scanned }),
      };
    }
    const run = await runMatrix("m", null);
    if (run.matrixOk) {
      if (run.matrixFailed) warnings.add("matrix_failed");
      if (run.budgetExhausted) warnings.add("matrix_budget");
      const scan = await scanSearchRooms({
        principal,
        principalId,
        query,
        filters,
        targetRoom,
      });
      for (const warning of scan.warnings) warnings.add(warning);
      const merged = mergeHomePage({
        matrixHits: run.eligible,
        scanHits: scan.hits,
        hardMax: 100,
        supplementMax: SCAN_SUPPLEMENT_MAX,
      });
      if (merged.capped) warnings.add("scan_supplement_capped");
      let nextCursor = null;
      if (MATRIX_ORDER_RECENT) {
        if (run.resumeBs) {
          const payload = { v: 1, fp, mode: "m", bs: run.resumeBs };
          if (merged.bt) payload.bt = merged.bt;
          if (merged.rx.length) payload.rx = merged.rx;
          nextCursor = encodeCursor(payload);
        }
      } else {
        warnings.add("order_not_recent");
      }
      return {
        status: 200,
        body: buildResponse({
          results: merged.results,
          nextCursor,
          source: "matrix+scan",
          scanned: scan.scanned,
        }),
      };
    }
    warnings.add("matrix_failed");
    const scan = await scanSearchRooms({
      principal,
      principalId,
      query,
      filters,
      targetRoom,
    });
    for (const warning of scan.warnings) warnings.add(warning);
    if (scan.failedAll) warnings.add("search_unavailable");
    const results = scan.hits.slice(0, query.limit);
    let nextCursor = null;
    if (scan.hits.length > results.length) {
      nextCursor = encodeCursor({
        v: 1,
        fp,
        mode: "s",
        sk: messageTimeKey(results[results.length - 1]),
      });
    }
    return {
      status: 200,
      body: buildResponse({ results, nextCursor, source: "scan", scanned: scan.scanned }),
    };
  } finally {
    searchConcurrencyLimiter.release(principalId);
  }
}

function hasDecisionOutboxWork() {
  const outbox = store.decisionOutbox;
  return (
    (outbox.approvalWithdraw?.length ?? 0) > 0 ||
    (outbox.runtimeSync?.length ?? 0) > 0 ||
    (approvals.outboxEntries?.().length ?? 0) > 0
  );
}

async function drainDecisionEffects() {
  if (!hasDecisionOutboxWork()) return null;
  const result = await applyDecisionEffects({
    store,
    approvals,
    runtimeSync,
    writeAudit,
    messagesFor: async (roomId) => {
      try {
        return await roomMessages(roomId, 200, null);
      } catch {
        return [];
      }
    },
  });
  const runtimeAgents = result?.runtimeSync?.agents ?? {};
  const runtimeSync = Object.values(runtimeAgents).filter(
    (entry) => entry?.state === "converged" || entry?.state === "agent_missing",
  ).length;
  const count = (result?.approvalWithdraw ?? 0) + (result?.decisionAnswer ?? 0) + runtimeSync;
  if (count > 0 || (result?.conflicts ?? 0) > 0) {
    writeAudit({
      kind: "decision_outbox_replayed",
      count,
      conflicts: result?.conflicts ?? 0,
      approvalWithdraw: result?.approvalWithdraw ?? 0,
      decisionAnswer: result?.decisionAnswer ?? 0,
      runtimeSync,
    });
  }
  return result;
}

function decisionCtxForRoom(room) {
  return decisionContext(store, room);
}

async function parentSenderForTarget(roomId, target, messages = [], client = null) {
  const fromMessages = resolveReplyParentSender({ event: target, messages });
  if (fromMessages || !target?.replyTo) return fromMessages;
  if (!client || typeof client.getEvent !== "function") return null;
  try {
    const parent = await client.getEvent(roomId, target.replyTo);
    return parent?.sender ?? null;
  } catch {
    return null;
  }
}

function decisionByKindForHuman(authUser, senderId = null) {
  if (!authEnabled) return "local";
  if (authUser?.role === "admin") return "admin";
  if (senderId && (senderId === store.human.id || senderId === store.human.matrixId)) return "admin";
  return "human";
}

async function roomSummary(room, viewer = null) {
  try {
    await drainDecisionEffects();
  } catch (err) {
    log(`[app] decision outbox drain failed: ${err.message}`);
  }
  let messages = [];
  let olderToken = null;
  try {
    const page = await roomMessagesPage(room.id, { limit: 100, viewer });
    messages = page.messages;
    olderToken = page.next;
  } catch (err) {
    log(`[app] messages ${room.id} failed: ${err.message}`);
  }
  const last = messages.at(-1) ?? null;
  const viewerId = viewer?.matrixId ?? viewer?.id ?? store.human.id;
  const viewerName = String(viewer?.username ?? store.human.name ?? "");
  const readTs = viewer
    ? (room.readBy?.[viewerId] ?? (viewerId === store.human.id ? room.lastReadTs : 0) ?? 0)
    : (room.lastReadTs ?? 0);
  let unreadMessages = messages.filter((m) => m.sender !== viewerId && (m.createdAt ?? 0) > readTs);
  // A full first page can hide older unread messages; read a few more pages
  // only when every visible message is unread (bounded to 500 total).
  for (let pages = 0; pages < 4 && olderToken && unreadMessages.length === messages.length; pages += 1) {
    try {
      const older = await roomMessagesPage(room.id, { limit: 100, from: olderToken, viewer });
      if (!older.messages.length) break;
      const olderUnread = older.messages.filter((m) => m.sender !== viewerId && (m.createdAt ?? 0) > readTs);
      unreadMessages = [...olderUnread, ...unreadMessages];
      messages = [...older.messages, ...messages];
      olderToken = older.next;
      if (older.messages.some((m) => (m.createdAt ?? 0) <= readTs)) break;
    } catch (err) {
      log(`[app] older messages ${room.id} failed: ${err.message}`);
      break;
    }
  }
  const unread = unreadMessages.length;
  const mentionUnread = unreadMessages.filter((m) => {
    if (m.intent === "ask_human" && store.decisionStateOf(room.id, m.id)) {
      return false;
    }
    return (
      m.mentions?.includes(viewerId) ||
      (viewerName &&
        String(m.text ?? "")
          .toLowerCase()
          .includes(`@${viewerName.toLowerCase()}`)) ||
      ["ask_human", "tool_request", "room_request"].includes(m.intent)
    );
  }).length;
  const pref = store.roomPref(viewerId, room.id) ?? {};
  let roomName = room.name;
  if (room.kind === "dm") {
    const peer = room.peerId ? store.agent(room.peerId) : null;
    if (peer) {
      roomName = peer.displayName || peer.name;
    } else {
      const humans = (room.humanMemberIds ?? room.memberIds ?? []).filter((id) => isHumanId(id));
      const other = humans.find((id) => id !== viewerId);
      if (other) roomName = displayOf(other);
    }
  }
  return {
    ...room,
    name: roomName,
    pinned: Boolean(pref.pinnedAt),
    pinnedAt: pref.pinnedAt ?? null,
    folder: pref.folder ?? "",
    muted: Boolean(pref.muted),
    dismissedDecisions: Array.isArray(pref.dismissedDecisions) ? pref.dismissedDecisions : [],
    hidden:
      Boolean(pref.hidden) && (!last || (last.createdAt ?? 0) <= (pref.hiddenAt ?? Number.MAX_SAFE_INTEGER)),
    isMember: (room.memberIds ?? []).includes(viewerId),
    members: (room.memberIds ?? [])
      .filter((id) => !isSystemIdentityId(id))
      .map((id) => ({
        id,
        name: nameOf.get(id) ?? localpart(id),
        displayName: displayOf(id),
        avatarUrl: avatarUrlFor(id),
        kind: isHumanId(id) ? "human" : "agent",
        role: store.agent(id)?.role ?? null,
        roles: store.agent(id)?.roles ?? [],
        isSelf: id === viewerId,
      })),
    humanless: !(room.memberIds ?? []).filter((id) => !isSystemIdentityId(id)).some((id) => isHumanId(id)),
    leaderName: room.leaderId
      ? (store.agent(room.leaderId)?.displayName ??
        auth.listUsers().find((item) => item.id === room.leaderId)?.displayName ??
        room.leaderId)
      : null,
    lastMessage: last ? messageView(last, room.id) : null,
    unread,
    mentionUnread,
    activity: host.roomActivity(room.id),
  };
}

async function mentionsSummary(viewer, limit = 100, { includeRead = false } = {}) {
  const viewerId = viewer?.matrixId ?? viewer?.id ?? store.human.id;
  const viewerName = String(viewer?.username ?? store.human.name ?? "");
  const rooms = store.rooms.filter((room) => !authEnabled || canAccessRoom(viewer, room));
  const lists = await Promise.all(
    rooms.map(async (room) => {
      let messages;
      try {
        messages = await roomMessages(room.id, 100, viewer);
      } catch {
        return [];
      }
      const readTs =
        viewer && viewerId !== store.human.id ? (room.readBy?.[viewerId] ?? 0) : (room.lastReadTs ?? 0);
      const out = [];
      for (const message of messages) {
        if (message.sender === viewerId) continue;
        const text = String(message.text ?? "");
        const mentioned =
          message.mentions?.includes(viewerId) ||
          (viewerName && text.toLowerCase().includes(`@${viewerName.toLowerCase()}`)) ||
          ["ask_human", "tool_request", "room_request"].includes(message.intent);
        if (!mentioned) continue;
        out.push({
          room: { id: room.id, name: room.name, kind: room.kind },
          message: {
            ...messageView(message, room.id),
            delivery: deliveryFor(message.id, message.mentions),
          },
          unread: (message.createdAt ?? 0) > readTs,
        });
      }
      return out;
    }),
  );
  const mentions = lists.flat().sort((a, b) => (b.message.createdAt ?? 0) - (a.message.createdAt ?? 0));
  // By default only unread mentions are returned: once a mention/request has
  // been read (room opened / jumped to), it drops out of the 提到我 list and
  // the sidebar count stays consistent. Callers can pass includeRead for history.
  return { mentions: selectMentions(mentions, { includeRead }).slice(0, limit) };
}

function roomDirectory(user, searchParams) {
  const q = String(searchParams.get("q") ?? "")
    .trim()
    .toLowerCase();
  return store.rooms
    .filter((room) => !authEnabled || canDiscoverRoom(user, room))
    .filter(
      (room) =>
        !q ||
        String(room.name ?? "")
          .toLowerCase()
          .includes(q),
    )
    .map((room) => ({
      id: room.id,
      name: room.name,
      kind: room.kind,
      visibility: room.visibility ?? "private",
      ownerId: room.ownerId ?? null,
      memberCount: room.memberIds?.length ?? 0,
      isMember: Boolean(user && room.memberIds?.includes(user.matrixId ?? user.id)),
      createdAt: room.createdAt ?? null,
    }))
    .slice(0, 200);
}

function adminRoomView(room, viewer = null) {
  const users = scopeToTenant(auth.listUsers(), viewer);
  const sameTenantHuman = !viewer || sameTenant(store.human, viewer);
  const allUsers =
    users.some((user) => user.id === store.human.id || user.matrixId === store.human.id) || !sameTenantHuman
      ? users
      : [...users, store.human];
  const activeUsers = allUsers.filter((user) => user.status !== "deleted");
  const humanIds = new Set(activeUsers.map((user) => user.matrixId).filter(Boolean));
  if (sameTenantHuman) humanIds.add(store.human.matrixId ?? store.human.id);
  const humanCount = (room.memberIds ?? []).filter((id) => humanIds.has(id)).length;
  const agentCount = (room.memberIds ?? []).filter((id) => store.agent(id)).length;
  const owner =
    activeUsers.find((user) => user.id === room.ownerId || user.matrixId === room.ownerId) ?? null;
  const viewerId = viewer?.matrixId ?? viewer?.id ?? (authEnabled ? null : store.human.id);
  return {
    id: room.id,
    name: room.name,
    kind: room.kind,
    visibility: room.visibility ?? "private",
    ownerId: room.ownerId ?? null,
    ownerName: owner ? owner.displayName || owner.username || owner.name : null,
    ownerless: !owner,
    humanless: humanCount === 0,
    humanCount,
    agentCount,
    memberCount: (room.memberIds ?? []).length,
    paused: Boolean(room.paused),
    pausedReason: room.pausedReason ?? null,
    invitePolicy: room.invitePolicy ?? null,
    speakingMode: room.speakingMode ?? null,
    createdAt: room.createdAt ?? null,
    isMember: Boolean(viewerId && (room.memberIds ?? []).includes(viewerId)),
  };
}

function orgView(user = null) {
  return buildOrgView({ auth, store, user });
}

async function bootstrap(user = null) {
  // Refresh remote org humans before summarizing rooms so room members carry
  // the correct kind (human vs agent) and the latest display name.
  const remoteUsers = await remoteOrgUsers().catch(() => []);
  const sharedOrgHosts = orgHost ? orgHost.sharedHosts() : [];
  const orgHostProbes = new Map(
    await Promise.all(sharedOrgHosts.map(async (host) => [host.hostId, await probeOrgHostExec(host.hostId)])),
  );
  const orgHosts = sharedOrgHosts.map((host) => {
    const probe = orgHostProbes.get(host.hostId);
    return {
      hostId: host.hostId,
      name: host.name,
      matrixServerName: host.matrixServerName || "",
      orgIds: host.orgIds,
      orgNames: host.orgNames,
      online: Boolean(probe?.online),
      remoteExecution: Boolean(probe?.remoteExecution),
    };
  });
  const orgHostNameById = new Map(orgHosts.map((host) => [`org:${host.hostId}`, host.name]));
  const rooms = await Promise.all(
    store.rooms
      .filter((room) => !authEnabled || canAccessRoom(user, room))
      .map((room) => roomSummary(room, user)),
  );
  rooms.sort((a, b) => (b.lastMessage?.createdAt ?? 0) - (a.lastMessage?.createdAt ?? 0));
  const publicById = new Map(store.publicAgents().map((agent) => [agent.id, agent]));
  const agents = store.agents
    .filter((agent) => agent.status !== "deleted")
    .filter((agent) => !authEnabled || canSeeAgentRead(user, agent))
    .map((agent) => ({
      ...publicById.get(agent.id),
      kind: "agent",
      // Runtime status (idle/working/offline) is for display; the settings
      // form needs the stored active/paused flag.
      status: host.agentStatus(agent.id),
      paused: agent.status === "paused",
      hostStatus: hostStatusFor(agent),
      ...(agent.hostId && orgHostNameById.has(agent.hostId)
        ? { hostName: orgHostNameById.get(agent.hostId) }
        : {}),
      security: runtimeSecurity(agent.runtime, agent),
      ...parallelismForAgent(agent),
    }));
  const viewer = user ?? store.human;
  const viewerId = viewer.matrixId ?? viewer.id ?? store.human.id;
  const humans = authEnabled
    ? auth
        .listUsers()
        .filter(
          (item) =>
            item.status !== "deleted" &&
            item.matrixId &&
            !isSystemIdentityId(item.matrixId) &&
            item.matrixId !== viewerId &&
            (item.tenantId ?? "default") === (viewer.tenantId ?? store.human.tenantId ?? "default"),
        )
        .map((item) => ({
          id: item.matrixId,
          name: item.username,
          displayName: item.displayName || item.username,
          avatarUrl: avatarUrlFor(item.matrixId ?? item.id),
          role: item.role ?? "member",
          kind: "human",
        }))
    : [];
  // Contacts directory: merge humans/public agents from joined organizations
  // (the embedded decentralized org ledger) into the Matrix bootstrap payload.
  const orgs = [];
  const orgAgents = [];
  const knownHumanIds = new Set(humans.map((human) => human.id));
  for (const remoteUser of remoteUsers) {
    if (!remoteUser?.id || knownHumanIds.has(remoteUser.id) || knownHumanIds.has(remoteUser.matrixId))
      continue;
    if (isSystemIdentityId(remoteUser.id) || isSystemIdentityId(remoteUser.matrixId)) continue;
    knownHumanIds.add(remoteUser.id);
    humans.push(remoteUser);
  }
  if (orgHost) {
    const humanById = new Map(humans.map((human) => [human.id, human]));
    const seenAgents = new Set(agents.map((agent) => agent.id));
    for (const org of orgHost.listOrgs()) {
      if (!org.member) continue;
      const pub = publicOrgState(orgHost.orgState(org.orgId));
      if (!pub || pub.dissolved) continue;
      orgs.push({
        orgId: org.orgId,
        name: pub.name || org.name,
        role: org.role,
        member: true,
        hostJoined: Boolean(org.hostJoined),
      });
      const adminIds = new Set((pub.admins ?? []).map((admin) => admin.id));
      const hostNames = new Map((pub.hosts ?? []).map((host) => [host.hostId, host.name || host.hostId]));
      const hostMatrixIds = new Map(
        (pub.hosts ?? []).map((host) => [host.hostId, host.masterMatrixId || ""]),
      );
      for (const member of pub.members ?? []) {
        if (!member?.id || member.id === orgHost.masterId) continue;
        let entry = humanById.get(member.id);
        if (!entry) {
          const fallback = String(member.id)
            .replace(/^user_/, "")
            .slice(0, 8);
          const freshProfile =
            (member.hosts ?? [])
              .map((hostId) => remoteUserDirectory.get(hostMatrixIds.get(hostId)))
              .find(Boolean) ?? null;
          entry = {
            id: member.id,
            kind: "human",
            name: freshProfile?.username || member.name || member.displayName || fallback,
            username: freshProfile?.username || member.name || member.displayName || fallback,
            displayName: freshProfile?.displayName || member.displayName || member.name || fallback,
            role: "member",
            isAdmin: false,
            orgIds: [],
            orgNames: [],
            hosts: [],
            hostNames: [],
          };
          humanById.set(member.id, entry);
          humans.push(entry);
        }
        if (adminIds.has(member.id)) entry.isAdmin = true;
        entry.role = entry.isAdmin ? "admin" : "member";
        if (!entry.orgIds.includes(org.orgId)) {
          entry.orgIds.push(org.orgId);
          entry.orgNames.push(pub.name || org.name);
        }
        for (const hostId of member.hosts ?? []) {
          if (!entry.hosts.includes(hostId)) entry.hosts.push(hostId);
          const hostName = hostNames.get(hostId) || hostId;
          if (!entry.hostNames.includes(hostName)) entry.hostNames.push(hostName);
          const matrixId = hostMatrixIds.get(hostId);
          if (matrixId && !entry.matrixId) entry.matrixId = matrixId;
        }
      }
      for (const card of orgHost.directoryAgents(org.orgId)) {
        if (!card?.agentId || seenAgents.has(card.agentId)) continue;
        seenAgents.add(card.agentId);
        orgAgents.push(
          remoteOrgAgentEntry(card, {
            orgId: org.orgId,
            orgName: pub.name || org.name,
            hostNames,
            ownerName: humanById.get(card.ownerId)?.displayName ?? null,
          }),
        );
      }
    }
  }
  const goalRows = goals
    .list({
      tenantId: viewer.tenantId ?? "default",
      shouldInclude: (goal) => goalVisible(goal, user),
    })
    .map((goal) => goalView(goal, user));
  return {
    human: {
      id: viewerId,
      name: viewer.username ?? viewer.name ?? localpart(viewer.matrixId ?? viewer.id ?? ""),
      displayName: viewer.displayName ?? viewer.name ?? store.human.displayName,
      avatarUrl: avatarUrlFor(viewerId),
      role: viewer.role ?? null,
    },
    humans: humans.map((item) => ({
      ...item,
      avatarUrl: item.avatarUrl ?? avatarUrlFor(item.matrixId ?? item.id) ?? null,
    })),
    orgs,
    homeserver: store.homeserver,
    serverName: store.serverName,
    agents: [...agents, ...orgAgents],
    goals: goalRows,
    presence: presenceFor(viewer),
    rooms,
    policy: store.policy,
    emergencyStop: emergencyStopView(user),
    parallelism: globalParallelismState(parallelismConfig, gatewayParallelismGate()),
    upload: { maxMb: uploadMaxMb, maxBytes: uploadMaxBytes, chunkBytes: uploadChunkBytes },
    node: publicNodeInfo(nodeIdentity, { endpoint: nodeEndpoint }),
    orgHosts,
    nodePeers: peerStore.list().map((peer) => ({
      nodeId: peer.nodeId,
      name: peer.name,
      status: peer.status,
    })),
    totalUnread: rooms.reduce((n, r) => n + r.unread, 0),
    totalMentions: rooms.reduce((n, r) => n + r.mentionUnread, 0),
    killed,
  };
}

async function usageSummary(user = null) {
  const today = new Date().toISOString().slice(0, 10);
  const visibleAgents =
    !authEnabled || !user ? store.agents : store.agents.filter((agent) => canManageAgent(user, agent));
  const rows = new Map(
    visibleAgents.map((a) => [
      a.id,
      {
        id: a.id,
        name: a.name,
        displayName: a.displayName,
        runtime: a.runtime,
        model: a.model ?? defaultModelForRuntime(a.runtime),
        todayTurns: 0,
        todayCost: 0,
        totalTurns: 0,
        totalCost: 0,
        estimatedCost: 0,
        estimated: false,
        dailyBudgetUsd: Number(a.dailyBudgetUsd) || 0,
        contextWindow: Number(a.contextWindow) || 0,
        lastInputTokens: 0,
        contextPercent: null,
        overBudget: false,
        cacheReadTokens: 0,
        uncachedInputTokens: 0,
        outputTokens: 0,
        cacheHitRate: null,
        origins: {},
      },
    ]),
  );
  let text = "";
  try {
    text = await readFile(join(dataDir, "audit.jsonl"), "utf8");
  } catch {
    // no usage yet
  }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (
      entry &&
      (entry.kind === "session_reset" || (entry.kind === "session_handoff" && entry.reset)) &&
      entry.agentId
    ) {
      const resetRow = rows.get(entry.agentId);
      if (resetRow) resetRow.lastInputTokens = 0;
      continue;
    }
    if (!entry || entry.kind !== "usage" || !entry.agentId) continue;
    const row = rows.get(entry.agentId);
    if (!row) continue;
    const realCost = Number(entry.costUsd) || 0;
    let cost = realCost;
    if (!(realCost > 0)) {
      const at = entry.ts ? new Date(entry.ts) : new Date();
      const estimate = estimateCost({
        model: row.model,
        usage: entry.usage,
        at: Number.isNaN(at.getTime()) ? new Date() : at,
      });
      if (estimate) {
        cost = estimate.usd;
        row.estimatedCost += estimate.usd;
        row.estimated = true;
        row.model = estimate.model;
      }
    }
    const inputTokens = Number(entry.usage?.input_tokens ?? entry.usage?.inputTokens ?? 0);
    if (Number.isFinite(inputTokens) && inputTokens > 0) row.lastInputTokens = inputTokens;
    const cacheRead = Number(
      entry.usage?.cache_read_input_tokens ??
        entry.usage?.cached_input_tokens ??
        entry.usage?.cachedInputTokens ??
        entry.usage?.prompt_cache_hit_tokens ??
        0,
    );
    const uncachedReported = Number(
      entry.usage?.uncached_input_tokens ??
        (entry.usage?.prompt_cache_miss_tokens != null ? entry.usage.prompt_cache_miss_tokens : NaN),
    );
    const uncached = Number.isFinite(uncachedReported)
      ? Math.max(0, uncachedReported)
      : Math.max(0, inputTokens - (Number.isFinite(cacheRead) ? cacheRead : 0));
    const outputTokens = Number(entry.usage?.output_tokens ?? entry.usage?.completion_tokens ?? 0);
    if (Number.isFinite(cacheRead) && cacheRead > 0) row.cacheReadTokens += cacheRead;
    if (Number.isFinite(uncached) && uncached > 0) row.uncachedInputTokens += uncached;
    if (Number.isFinite(outputTokens) && outputTokens > 0) row.outputTokens += outputTokens;
    const origin = String(entry.origin ?? "turn").slice(0, 40) || "turn";
    const originBucket = (row.origins[origin] ??= {
      turns: 0,
      cost: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      uncachedInputTokens: 0,
    });
    originBucket.turns += 1;
    originBucket.cost += cost;
    if (Number.isFinite(inputTokens) && inputTokens > 0) originBucket.inputTokens += inputTokens;
    if (Number.isFinite(outputTokens) && outputTokens > 0) originBucket.outputTokens += outputTokens;
    if (Number.isFinite(cacheRead) && cacheRead > 0) originBucket.cacheReadTokens += cacheRead;
    if (Number.isFinite(uncached) && uncached > 0) originBucket.uncachedInputTokens += uncached;
    row.totalTurns += 1;
    row.totalCost += cost;
    if (String(entry.ts ?? "").slice(0, 10) === today) {
      row.todayTurns += 1;
      row.todayCost += cost;
    }
  }
  const agents = [...rows.values()];
  for (const row of agents) {
    row.overBudget = row.dailyBudgetUsd > 0 && row.todayCost >= row.dailyBudgetUsd;
    row.contextPercent =
      row.contextWindow > 0 && row.lastInputTokens > 0
        ? Math.min(1, row.lastInputTokens / row.contextWindow)
        : null;
    const billedInput = row.cacheReadTokens + row.uncachedInputTokens;
    row.cacheHitRate = billedInput > 0 ? row.cacheReadTokens / billedInput : null;
  }
  const origins = {};
  for (const row of agents) {
    for (const [origin, bucket] of Object.entries(row.origins ?? {})) {
      const target = (origins[origin] ??= {
        turns: 0,
        cost: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        uncachedInputTokens: 0,
      });
      target.turns += bucket.turns;
      target.cost += bucket.cost;
      target.inputTokens += bucket.inputTokens;
      target.outputTokens += bucket.outputTokens;
      target.cacheReadTokens += bucket.cacheReadTokens;
      target.uncachedInputTokens += bucket.uncachedInputTokens;
    }
  }
  const owners = groupUsageByOwner(agents, authEnabled ? auth.listUsers() : []);
  return {
    today,
    agents,
    owners,
    origins,
    totalTurns: agents.reduce((n, a) => n + a.totalTurns, 0),
    totalCost: agents.reduce((n, a) => n + a.totalCost, 0),
    estimatedCost: agents.reduce((n, a) => n + a.estimatedCost, 0),
    todayTurns: agents.reduce((n, a) => n + a.todayTurns, 0),
    todayCost: agents.reduce((n, a) => n + a.todayCost, 0),
    cacheReadTokens: agents.reduce((n, a) => n + a.cacheReadTokens, 0),
    uncachedInputTokens: agents.reduce((n, a) => n + a.uncachedInputTokens, 0),
    outputTokens: agents.reduce((n, a) => n + a.outputTokens, 0),
    cacheHitRate:
      agents.reduce((n, a) => n + a.cacheReadTokens + a.uncachedInputTokens, 0) > 0
        ? agents.reduce((n, a) => n + a.cacheReadTokens, 0) /
          agents.reduce((n, a) => n + a.cacheReadTokens + a.uncachedInputTokens, 0)
        : null,
  };
}

const LOG_ERROR = /\b(error|exception|failed|failure|timeout|ECONNREFUSED|ENOENT|crash)\b/i;

function redactLogLine(line) {
  return String(line)
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[redacted]")
    .replace(/((?:token|password|secret|api[_-]?key)\s*[=:]\s*)\S+/gi, "$1[redacted]")
    .slice(0, 300);
}

async function logsSummary() {
  const out = { generatedAt: new Date().toISOString(), logs: {}, audit: {} };
  for (const file of ["server.log", "server.err.log"]) {
    let text = "";
    try {
      text = await readFile(join(dataDir, file), "utf8");
    } catch {
      // not created yet
    }
    const lines = text.slice(-200_000).split("\n").filter(Boolean);
    const errors = lines.filter((line) => LOG_ERROR.test(line));
    out.logs[file] = {
      lines: lines.length,
      errorLines: errors.length,
      samples: errors.slice(-5).map(redactLogLine),
    };
  }
  let auditText = "";
  try {
    auditText = await readFile(join(dataDir, "audit.jsonl"), "utf8");
  } catch {
    // no audit yet
  }
  const since = Date.now() - 24 * 60 * 60_000;
  const errorKinds = new Set([
    "turn_error",
    "send_error",
    "session_error",
    "turn_timeout",
    "task_dispatch_error",
    "task_status_error",
    "task_create_error",
    "room_create_error",
    "budget_skip",
    "paused_skip",
    "bounded",
    "loop_guard",
  ]);
  const counts = {};
  for (const line of auditText.split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry?.kind || !errorKinds.has(entry.kind)) continue;
    const ts = Date.parse(entry.ts ?? "");
    if (Number.isFinite(ts) && ts < since) continue;
    counts[entry.kind] = (counts[entry.kind] ?? 0) + 1;
  }
  out.audit = { last24h: counts };
  return out;
}

function validateUsername(username) {
  if (!/^[a-z0-9._=-]{1,32}$/.test(username)) {
    throw Object.assign(new Error("ID 只能是小写字母、数字和 . _ = -，长度 1–32"), { status: 400 });
  }
  if (store.agent(username)) throw Object.assign(new Error("这个 ID 已经存在"), { status: 409 });
}

const TOOL_MODES = new Set(["template", "full", "off"]);

function normalizeTriage(input = {}) {
  const out = {};
  if (input.cooldownMs !== undefined) {
    const value = Number(input.cooldownMs);
    if (!Number.isFinite(value) || value < 0 || value > 600_000)
      throw Object.assign(new Error("bad triage.cooldownMs"), { status: 400 });
    out.cooldownMs = value;
  }
  if (input.maxTurnsPerHour !== undefined) {
    const value = Number(input.maxTurnsPerHour);
    if (!Number.isInteger(value) || value < 0 || value > 1000)
      throw Object.assign(new Error("bad triage.maxTurnsPerHour"), { status: 400 });
    out.maxTurnsPerHour = value;
  }
  if (input.skipAcks !== undefined) out.skipAcks = Boolean(input.skipAcks);
  return out;
}

function toolsModeOf(body, fallback = "template") {
  if (TOOL_MODES.has(body.toolsMode)) return body.toolsMode;
  if (body.toolsEnabled === false) return "off";
  if (body.toolsEnabled === true) return "template";
  return fallback;
}

function validatedAgentModel(value) {
  const result = validateAgentModel(value);
  if (!result.ok) {
    throw Object.assign(new Error(result.error), { status: 400, code: "forbidden_model" });
  }
  return result.model;
}

function normalizeHermesProfile(raw) {
  const value = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (!value) return null;
  // Hermes profile ids: lowercase alnum plus _/-, max 64 chars; "default" is
  // the built-in profile alias. Named profiles are selected via `hermes -p`.
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(value)) {
    throw Object.assign(new Error("hermesProfile 只能是小写字母、数字、_、-，长度 1–64"), {
      status: 400,
    });
  }
  return value;
}

function parseRoles(body) {
  const list = Array.isArray(body.roles)
    ? body.roles.map(String).filter(Boolean)
    : String(body.roles ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
  // Template ids are added by the server; keep them out of user tags.
  return list.filter((r) => !TEMPLATE_IDS.includes(r));
}

async function createAgent(body, actor = null) {
  const username = String(body.username ?? "")
    .trim()
    .toLowerCase();
  const displayName = String(body.displayName ?? "").trim() || username;
  const allowedRuntimes = new Set(["claude", "script", ...CLI_RUNTIME_NAMES]);
  const runtime = allowedRuntimes.has(body.runtime) ? body.runtime : "claude";
  const parallelism = coerceAgentParallelism(body.parallelism, {
    runtime,
    config: parallelismConfig,
  });
  if (body.toolGate && !TOOL_GATE_RUNTIMES.has(runtime)) {
    throw Object.assign(new Error("toolGate is supported for Claude and Codex runtimes"), {
      status: 400,
    });
  }
  const requestedTemplateIds = Array.isArray(body.templateIds) ? body.templateIds : [];
  if (requestedTemplateIds.some((id) => !TEMPLATE_IDS.includes(String(id)))) {
    throw Object.assign(new Error("bad templateIds"), { status: 400 });
  }
  const templateIds = normalizeTemplateIds(
    TEMPLATE_IDS.includes(body.templateId) ? body.templateId : requestedTemplateIds[0] || "generic",
    requestedTemplateIds,
  );
  const templateId = templateIds[0];
  const template = getTemplate(templateId);
  const tags = parseRoles(body);
  const roles = [...new Set([...templateIds, ...tags])];
  // CLI runtimes have native tool controls, but the prompt still needs to
  // know which tools are intended (e.g. a Codex verifier must run tests).
  const toolsRuntime = runtime === "claude" || CLI_RUNTIME_NAMES.includes(runtime);
  const toolsMode = toolsRuntime ? toolsModeOf(body, "template") : "off";
  const toolsEnabled = toolsMode !== "off";
  let cwd = null;
  if (body.cwd) {
    cwd = resolve(String(body.cwd));
    if (!existsSync(cwd)) throw Object.assign(new Error("cwd not found"), { status: 400 });
  }
  validateUsername(username);
  const modelInput = validatedAgentModel(body.model);
  const selfCheckL2 = body.selfCheckL2 !== undefined ? parseSelfCheckL2(body.selfCheckL2) : undefined;
  const selfCheckModel =
    body.selfCheckModel !== undefined ? parseSelfCheckModel(body.selfCheckModel) : undefined;
  const hostId = body.hostId !== undefined ? normalizeAgentHostId(body.hostId) : "local";
  const driver = body.driver === "external" ? "external" : "gateway";
  if (hostId !== "local" && !hostId.startsWith("peer:") && body.toolGate) {
    throw Object.assign(new Error("remote runtime host does not support toolGate yet"), { status: 400 });
  }
  const nodeWorkspaceRoot = workspaceRootFromEnv();
  if (!cwd && nodeWorkspaceRoot && hostId === "local") {
    cwd = ensureNodeWorkspaceDir(agentWorkspacePath(nodeWorkspaceRoot, username));
  }

  const password = randomBytes(18).toString("base64url");
  const hermesProfile = normalizeHermesProfile(body.hermesProfile);
  const account = await admin.registerOrLogin({ username, password, displayName });
  await admin.setDisplayName(account.accessToken, account.userId, displayName);
  const ownerId = actor?.id ?? store.human.id;
  const tenantId = actor?.tenantId ?? store.human.tenantId ?? "default";
  let teamIds = [];
  if (body.teamIds !== undefined) {
    if (!Array.isArray(body.teamIds)) {
      throw Object.assign(new Error("teamIds must be an array"), { status: 400 });
    }
    teamIds = [...new Set(body.teamIds.map(String))];
    for (const teamId of teamIds) {
      const team = store.team(teamId);
      if (!team || team.tenantId !== tenantId) {
        throw Object.assign(new Error(`team not found: ${teamId}`), { status: 400 });
      }
    }
  }

  const model = modelInput ?? undefined;
  const defaultContextWindow = contextWindowForModel(model ?? defaultModelForRuntime(runtime));
  const dmPolicy =
    body.dmPolicy !== undefined
      ? normalizeDmPolicy(body.dmPolicy)
      : { mode: "whitelist", allowlist: [], notify: "off" };
  const blockedPeers = body.blockedPeers !== undefined ? normalizeBlockedPeers(body.blockedPeers) : [];
  const agent = {
    id: account.userId,
    name: username,
    username,
    displayName,
    password,
    accessToken: account.accessToken,
    runtime,
    model,
    hermesProfile,
    driver,
    tenantId,
    ownerId,
    visibility: ["private", "team", "public"].includes(body.visibility) ? body.visibility : "public",
    dmPolicy,
    blockedPeers,
    ...(teamIds.length ? { teamIds } : {}),
    ...(hostId !== "local" ? { hostId } : {}),
    role: template.role,
    templateId,
    templateIds,
    script:
      runtime === "script"
        ? builtinScripts[String(body.script ?? "")]
          ? String(body.script)
          : "reviewer"
        : undefined,
    roles,
    domains: [],
    systemPrompt:
      String(body.systemPrompt ?? "").trim() ||
      defaultSystemPrompt({ displayName, name: username, roles: [template.name, ...tags] }),
    wakePolicy: WAKE_POLICIES.has(body.wakePolicy)
      ? body.wakePolicy
      : runtime === "script"
        ? "mention_only"
        : (template.defaultWakePolicy ?? "human_all"),
    toolsMode,
    toolsEnabled,
    dailyBudgetUsd: Math.max(0, Number(body.dailyBudgetUsd) || 0),
    parallelism,
    // Operator policy: no app-side context threshold by default. The model's
    // own window still applies; set a positive contextWindow per agent to
    // re-enable the usage alert and auto-handoff.
    contextWindow:
      body.contextWindow !== undefined ? Math.max(0, Number(body.contextWindow) || 0) : defaultContextWindow,
    toolGate: Boolean(body.toolGate),
    fullAccess: body.fullAccess !== false,
    workspaceOnly: Boolean(body.workspaceOnly),
    autoHandoff: body.autoHandoff !== false,
    autoHandoffPercent:
      body.autoHandoffPercent !== undefined
        ? Math.min(1, Math.max(0.5, Number(body.autoHandoffPercent) || 0.75))
        : 0.75,
    ...(body.selfCheck !== undefined ? { selfCheck: Boolean(body.selfCheck) } : {}),
    ...(parseSelfCheckMs(body.selfCheckMs) !== undefined
      ? { selfCheckMs: parseSelfCheckMs(body.selfCheckMs) }
      : {}),
    ...(selfCheckL2 !== undefined ? { selfCheckL2 } : {}),
    ...(selfCheckModel !== undefined ? { selfCheckModel } : {}),
    triage: normalizeTriage(body.triage),
    extraArgs: toolArgsFor(template, toolsMode, runtime, [], body.fullAccess !== false),
    approvedTools: [],
    status: "active",
    agentHome: join(agentsDir, username),
    ...(cwd ? { cwd } : {}),
    createdAt: new Date().toISOString(),
  };
  try {
    agent.onboarding = ensureAgentOnboarding(agent, { home: agent.agentHome, reason: "create" });
  } catch (err) {
    log(`[app] onboarding install ${agent.id} failed: ${err.message}`);
    agent.onboarding = { status: "pending", updatedAt: new Date().toISOString(), error: err.message };
  }
  store.addAgent(agent);
  await host.attachAgent(agent);
  auditParallelism(agent, actor?.id ?? "local");
  writeAudit({
    kind: "agent_created",
    agentId: agent.id,
    agentName: agent.name,
    visibility: agent.visibility,
    ownerId: agent.ownerId,
    by: actor?.id ?? "local",
    tenantId,
  });
  log(`[app] agent created ${agent.id} template=${templateId} runtime=${runtime} by=${actor?.id ?? "local"}`);
  refreshNodeDiscovery();
  return {
    id: agent.id,
    name: agent.name,
    displayName: agent.displayName,
    runtime: agent.runtime,
    model: agent.model ?? null,
    hermesProfile: agent.hermesProfile ?? null,
    ownerId: agent.ownerId,
    tenantId: agent.tenantId,
    visibility: agent.visibility,
    hostId: agent.hostId ?? "local",
    role: agent.role,
    templateId: agent.templateId,
    templateIds: agentTemplateIds(agent),
    templateName: mergeRoleTemplates(agent).compositeName || template.name,
    mission: template.mission,
    roles: agent.roles,
    toolsMode: agent.toolsMode,
    toolsEnabled: agent.toolsEnabled,
    dailyBudgetUsd: Number(agent.dailyBudgetUsd ?? 0),
    parallelism: Number(agent.parallelism),
    contextWindow: Number(agent.contextWindow ?? 0),
    toolGate: Boolean(agent.toolGate),
    fullAccess: Boolean(agent.fullAccess),
    workspaceOnly: Boolean(agent.workspaceOnly),
    autoHandoff: agent.autoHandoff !== false,
    autoHandoffPercent: Number(agent.autoHandoffPercent ?? 0.75),
    selfCheck: agent.selfCheck !== false,
    selfCheckMs: agent.selfCheckMs ?? null,
    driver: agentDriver(agent),
    lastSeenAt: agent.lastSeenAt ?? null,
    selfCheckL2: agent.selfCheckL2 === true,
    selfCheckModel: agent.selfCheckModel ?? null,
    triage: agent.triage ?? {},
    security: runtimeSecurity(agent.runtime, agent),
    ...parallelismForAgent(agent),
    status: "idle",
  };
}

const WAKE_POLICIES = new Set([
  "human_all",
  "mention_only",
  "all",
  "mention_or_reply",
  "ambient",
  "routed",
  "digest",
]);

function parseSelfCheckMs(value) {
  if (value === undefined || value === null) return undefined;
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms < 0) {
    throw Object.assign(new Error("bad selfCheckMs"), { status: 400 });
  }
  return ms === 0 ? 0 : Math.max(1000, ms);
}

function parseSelfCheckL2(value) {
  if (typeof value !== "boolean") {
    throw Object.assign(new Error("selfCheckL2 must be a boolean"), { status: 400 });
  }
  return value;
}

function parseSelfCheckModel(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw Object.assign(new Error("selfCheckModel must be a string or null"), { status: 400 });
  }
  const next = value.trim();
  if (next.length > 100) {
    throw Object.assign(new Error("selfCheckModel is too long"), { status: 400 });
  }
  return next || null;
}

async function updateAgent(agentId, body, actor = null) {
  const agent = store.agent(agentId);
  if (!agent || agent.status === "deleted")
    throw Object.assign(new Error("agent not found"), { status: 404 });
  const modelInput = body.model === undefined ? undefined : validatedAgentModel(body.model);
  const patch = {};
  let hostId = agent.hostId ?? "local";
  let hostChanged = false;
  if (body.hostId !== undefined) {
    const nextHostId = normalizeAgentHostId(body.hostId);
    if (nextHostId !== "local" && !nextHostId.startsWith("peer:")) {
      const effectiveToolGate =
        body.toolGate !== undefined ? Boolean(body.toolGate) : Boolean(agent.toolGate);
      const effectiveFullAccess =
        body.fullAccess !== undefined ? Boolean(body.fullAccess) : Boolean(agent.fullAccess);
      if (effectiveToolGate && !effectiveFullAccess) {
        throw Object.assign(new Error("remote runtime host does not support toolGate yet"), { status: 400 });
      }
    }
    if ((agent.hostId ?? "local") !== nextHostId) {
      patch.hostId = nextHostId;
      hostId = nextHostId;
      hostChanged = true;
    }
  }
  if (typeof body.displayName === "string" && body.displayName.trim())
    patch.displayName = body.displayName.trim();

  const oldTemplateIds = agentTemplateIds(agent);
  const oldPrimaryTemplateId = agent.templateId;
  let nextTemplateIds = oldTemplateIds;
  let template = getTemplate(agent.templateId) ?? getTemplate("generic");
  let templateChanged = false;
  if (body.templateIds !== undefined || body.templateId !== undefined) {
    if (body.templateIds !== undefined) {
      if (!Array.isArray(body.templateIds))
        throw Object.assign(new Error("templateIds must be an array"), { status: 400 });
      if (body.templateIds.some((id) => !TEMPLATE_IDS.includes(String(id)))) {
        throw Object.assign(new Error("bad templateIds"), { status: 400 });
      }
    }
    if (body.templateId !== undefined && !TEMPLATE_IDS.includes(body.templateId)) {
      throw Object.assign(new Error("bad templateId"), { status: 400 });
    }
    const primaryCandidate = body.templateId ?? body.templateIds?.[0] ?? agent.templateId ?? "generic";
    const extras = body.templateIds !== undefined ? body.templateIds : nextTemplateIds;
    nextTemplateIds = normalizeTemplateIds(primaryCandidate, extras);
    template = getTemplate(nextTemplateIds[0]) ?? getTemplate("generic");
    templateChanged =
      nextTemplateIds[0] !== oldPrimaryTemplateId ||
      nextTemplateIds.join("\u0000") !== oldTemplateIds.join("\u0000");
    patch.templateId = nextTemplateIds[0];
    patch.templateIds = nextTemplateIds;
    patch.role = template.role;
  }

  if (body.roles !== undefined) {
    patch.roles = [...new Set([...nextTemplateIds, ...parseRoles(body)])];
  } else if (templateChanged) {
    const oldSet = new Set([...oldTemplateIds, ...(agent.roles ?? [])]);
    const tags = [...oldSet].filter((r) => !oldTemplateIds.includes(r) && !nextTemplateIds.includes(r));
    patch.roles = [...new Set([...nextTemplateIds, ...tags])];
  }

  if (body.wakePolicy !== undefined) {
    if (!WAKE_POLICIES.has(body.wakePolicy))
      throw Object.assign(new Error("bad wakePolicy"), { status: 400 });
    patch.wakePolicy = body.wakePolicy;
  }

  let toolsMode = agent.toolsMode ?? (agent.toolsEnabled ? "template" : "off");
  const approvedBefore = Array.isArray(agent.approvedTools) ? agent.approvedTools : [];
  let approvedTools = approvedBefore;
  let addedTools = [];
  let removedTools = [];
  let approvedToolsChanged = false;
  let fullAccess = Boolean(agent.fullAccess);
  let fullAccessChanged = false;
  if (body.fullAccess !== undefined) {
    fullAccess = Boolean(body.fullAccess);
    fullAccessChanged = fullAccess !== Boolean(agent.fullAccess);
    patch.fullAccess = fullAccess;
  }
  let toolsChanged = false;
  if (body.toolsMode !== undefined || body.toolsEnabled !== undefined) {
    const next = toolsModeOf(body, toolsMode);
    if (next === "full" && template.readOnly && !fullAccess) {
      throw Object.assign(new Error("这个角色模板是只读的，不能开 full 工具"), { status: 400 });
    }
    toolsChanged = next !== toolsMode;
    toolsMode = next;
  }
  if (body.approvedTools !== undefined) {
    const next = normalizeApprovedTools(body.approvedTools);
    addedTools = next.filter((item) => !approvedBefore.includes(item));
    removedTools = approvedBefore.filter((item) => !next.includes(item));
    approvedToolsChanged = addedTools.length > 0 || removedTools.length > 0;
    patch.approvedTools = next;
    approvedTools = next;
    if (approvedToolsChanged) toolsChanged = true;
  }
  const toolsEnabled = toolsMode !== "off";
  if (toolsEnabled !== Boolean(agent.toolsEnabled)) {
    patch.toolsEnabled = toolsEnabled;
    toolsChanged = true;
  }
  if (templateChanged || toolsChanged || fullAccessChanged) {
    patch.toolsMode = toolsMode;
    patch.toolsEnabled = toolsEnabled;
    patch.extraArgs = toolArgsFor(template, toolsMode, agent.runtime, approvedTools, fullAccess);
  }

  const promptChanged = typeof body.systemPrompt === "string" && body.systemPrompt !== agent.systemPrompt;
  if (typeof body.systemPrompt === "string") patch.systemPrompt = body.systemPrompt;
  if (body.dailyBudgetUsd !== undefined) {
    const value = Number(body.dailyBudgetUsd);
    if (!Number.isFinite(value) || value < 0)
      throw Object.assign(new Error("bad dailyBudgetUsd"), { status: 400 });
    patch.dailyBudgetUsd = value;
  }
  let parallelismChanged = false;
  if (body.parallelism !== undefined) {
    const next = coerceAgentParallelism(body.parallelism, {
      runtime: agent.runtime,
      config: parallelismConfig,
      missingDefault: false,
    });
    parallelismChanged = next !== agent.parallelism;
    patch.parallelism = next;
  }
  if (body.contextWindow !== undefined) {
    const value = Number(body.contextWindow);
    if (!Number.isFinite(value) || value < 0 || value > 10_000_000)
      throw Object.assign(new Error("bad contextWindow"), { status: 400 });
    patch.contextWindow = value;
  }
  let toolGateChanged = false;
  if (body.toolGate !== undefined) {
    const next = Boolean(body.toolGate);
    if (next && !TOOL_GATE_RUNTIMES.has(agent.runtime)) {
      throw Object.assign(new Error("toolGate is supported for Claude and Codex runtimes"), {
        status: 400,
      });
    }
    if (next && hostId !== "local" && !hostId.startsWith("peer:")) {
      throw Object.assign(new Error("remote runtime host does not support toolGate yet"), { status: 400 });
    }
    toolGateChanged = next !== Boolean(agent.toolGate);
    patch.toolGate = next;
  }
  if (body.workspaceOnly !== undefined) patch.workspaceOnly = Boolean(body.workspaceOnly);
  if (body.autoHandoff !== undefined) {
    patch.autoHandoff = Boolean(body.autoHandoff);
  }
  if (body.autoHandoffPercent !== undefined) {
    const value = Number(body.autoHandoffPercent);
    if (!Number.isFinite(value) || value < 0.5 || value > 1)
      throw Object.assign(new Error("bad autoHandoffPercent"), { status: 400 });
    patch.autoHandoffPercent = value;
  }
  if (body.visibility !== undefined) {
    if (!["private", "team", "public"].includes(body.visibility))
      throw Object.assign(new Error("bad visibility"), { status: 400 });
    patch.visibility = body.visibility;
  }
  if (body.allowPeerDm !== undefined) {
    patch.allowPeerDm = Boolean(body.allowPeerDm);
  }
  let dmPolicyChanged = false;
  if (body.dmPolicy !== undefined) {
    if (authEnabled && actor && !canSuperviseAgentDm(actor, agent)) {
      throw Object.assign(new Error("only the agent owner can change dmPolicy"), {
        status: 403,
        code: "dm_policy_forbidden",
      });
    }
    const next = normalizeDmPolicy(body.dmPolicy);
    dmPolicyChanged = JSON.stringify(next) !== JSON.stringify(effectiveDmPolicy(agent));
    patch.dmPolicy = next;
  }
  let blockedPeersChanged = false;
  if (body.blockedPeers !== undefined) {
    if (authEnabled && actor && !canSuperviseAgentDm(actor, agent)) {
      throw Object.assign(new Error("only the agent owner can change blockedPeers"), {
        status: 403,
        code: "dm_policy_forbidden",
      });
    }
    const next = normalizeBlockedPeers(body.blockedPeers);
    blockedPeersChanged = JSON.stringify(next) !== JSON.stringify(agent.blockedPeers ?? []);
    patch.blockedPeers = next;
  }
  if (body.teamIds !== undefined) {
    if (!Array.isArray(body.teamIds)) {
      throw Object.assign(new Error("teamIds must be an array"), { status: 400 });
    }
    const next = [...new Set(body.teamIds.map(String))];
    for (const teamId of next) {
      const team = store.team(teamId);
      if (!team || team.tenantId !== (agent.tenantId ?? "default")) {
        throw Object.assign(new Error(`team not found: ${teamId}`), { status: 400 });
      }
    }
    patch.teamIds = next;
  }
  if (body.grants !== undefined) {
    const capabilities = new Set(["view", "dm", "invite", "use", "admin"]);
    if (!Array.isArray(body.grants)) {
      throw Object.assign(new Error("grants must be an array"), { status: 400 });
    }
    const users = new Map(
      auth
        .listUsers()
        .filter((user) => user.status === "active" && user.tenantId === (agent.tenantId ?? "default"))
        .map((user) => [user.id, user]),
    );
    const seen = new Set();
    const grants = [];
    for (const input of body.grants) {
      const subjectId = String(input?.subjectId ?? "").trim();
      const capability = String(input?.capability ?? "view").trim();
      if (!users.has(subjectId)) {
        throw Object.assign(new Error(`grant subject not found in tenant: ${subjectId}`), { status: 400 });
      }
      if (!capabilities.has(capability)) {
        throw Object.assign(new Error(`bad grant capability: ${capability}`), { status: 400 });
      }
      const key = `${subjectId}:${capability}`;
      if (seen.has(key)) continue;
      seen.add(key);
      grants.push({ subjectId, capability });
    }
    patch.grants = grants;
  }
  if (body.ownerId !== undefined) {
    const target = auth
      .listUsers()
      .find((user) => user.id === String(body.ownerId) && user.status === "active");
    if (!target || target.tenantId !== (agent.tenantId ?? "default")) {
      throw Object.assign(new Error("owner must be an active user in the same tenant"), { status: 400 });
    }
    patch.ownerId = target.id;
  }
  let modelChanged = false;
  if (body.dshProfile !== undefined) {
    const next = String(body.dshProfile ?? "").trim() || null;
    if (next !== (agent.dshProfile ?? null)) modelChanged = true;
    patch.dshProfile = next;
  }
  if (body.hermesProfile !== undefined) {
    const next = normalizeHermesProfile(body.hermesProfile);
    if (next !== (agent.hermesProfile ?? null)) modelChanged = true;
    patch.hermesProfile = next;
  }
  if (body.model !== undefined) {
    const next = modelInput;
    if (next !== (agent.model ?? null)) modelChanged = true;
    patch.model = next;
  }
  let sessionScopeChanged = false;
  if (body.sessionScope !== undefined) {
    const next = String(body.sessionScope ?? "").trim();
    if (!["agent", "room"].includes(next)) {
      throw Object.assign(new Error("bad sessionScope"), { status: 400 });
    }
    sessionScopeChanged = next !== (agent.sessionScope ?? "room");
    patch.sessionScope = next;
  }
  let cwdChanged = false;
  if (body.cwd !== undefined) {
    if (body.cwd) {
      const next = resolve(String(body.cwd));
      if (!existsSync(next)) throw Object.assign(new Error("cwd not found"), { status: 400 });
      patch.cwd = next;
    } else {
      patch.cwd = null;
    }
    cwdChanged = true;
  }
  if (body.status !== undefined) {
    if (!["active", "paused"].includes(body.status))
      throw Object.assign(new Error("bad status"), { status: 400 });
    patch.status = body.status;
  }
  if (body.selfCheck !== undefined) patch.selfCheck = Boolean(body.selfCheck);
  if (body.selfCheckMs !== undefined) patch.selfCheckMs = parseSelfCheckMs(body.selfCheckMs);
  if (body.selfCheckL2 !== undefined) patch.selfCheckL2 = parseSelfCheckL2(body.selfCheckL2);
  if (body.selfCheckModel !== undefined) {
    patch.selfCheckModel = parseSelfCheckModel(body.selfCheckModel);
  }
  let driverSwitch = null;
  if (body.driver !== undefined) {
    if (!["gateway", "external"].includes(body.driver)) {
      throw Object.assign(new Error("invalid driver"), { status: 400, code: "invalid_driver" });
    }
    await withAgentWriteLock(agent.id, async () => {
      const currentDriver = agentDriver(agent);
      if (body.driver === currentDriver) return;
      const switched = await host.gateway?.setDriver?.(agent.id, body.driver);
      if (switched && switched.ok === false) {
        if (switched.reason === "active_turn") {
          throw Object.assign(new Error("agent has active turn"), {
            status: 409,
            code: "agent_has_active_turn",
          });
        }
        throw Object.assign(new Error(`driver switch failed: ${switched.reason}`), {
          status: 409,
          code: "agent_driver_switch_failed",
        });
      }
      patch.driver = body.driver;
      agent.driver = body.driver;
      driverSwitch = { from: currentDriver, to: body.driver };
      if (body.driver === "gateway") agentLeases.clear(agent.id, "driver_switch");
    });
  }
  if (body.triage !== undefined) {
    patch.triage = { ...(agent.triage ?? {}), ...normalizeTriage(body.triage) };
  }
  const updateRollback = {
    agent: structuredClone(agent),
    decisionOutbox: structuredClone(store.state.decisionOutbox ?? {}),
    dmNames: new Map(
      store.rooms
        .filter((room) => room.kind === "dm" && room.peerId === agent.id)
        .map((room) => [room.id, room.name]),
    ),
  };
  Object.assign(agent, patch);
  if (templateChanged) {
    try {
      agent.onboarding = ensureAgentOnboarding(agent, { home: agent.agentHome, reason: "template_change" });
      writeAudit({
        kind: "agent_onboarding_refreshed",
        agentId: agent.id,
        templateId: agent.templateId,
        reason: "template_change",
      });
    } catch (err) {
      log(`[app] onboarding refresh ${agent.id} failed: ${err.message}`);
      writeAudit({ kind: "agent_onboarding_error", agentId: agent.id, error: String(err) });
    }
  }
  if (patch.displayName) {
    for (const room of store.rooms) {
      if (room.kind === "dm" && room.peerId === agent.id) room.name = patch.displayName;
    }
    await admin.setDisplayName(agent.accessToken, agent.id, patch.displayName).catch(() => {});
  }
  const runtimeRelated =
    promptChanged ||
    templateChanged ||
    toolsChanged ||
    cwdChanged ||
    modelChanged ||
    sessionScopeChanged ||
    toolGateChanged ||
    fullAccessChanged ||
    hostChanged;
  const runtimeReason = approvedToolsChanged ? "agent_patch" : "agent_config";
  const runtimeTool = approvedToolsChanged ? (addedTools[0] ?? removedTools[0] ?? null) : null;
  if (runtimeRelated) {
    store.bumpAgentRuntime(agent.id, {
      reason: runtimeReason,
      tool: runtimeTool,
      save: false,
    });
  }
  try {
    store.save();
  } catch (error) {
    for (const key of Object.keys(agent)) delete agent[key];
    Object.assign(agent, updateRollback.agent);
    store.state.decisionOutbox = updateRollback.decisionOutbox;
    for (const [roomId, name] of updateRollback.dmNames) {
      const room = store.room(roomId);
      if (room) room.name = name;
    }
    throw error;
  }
  if (approvedToolsChanged) {
    writeAuditBestEffort({
      kind: "agent_tool_granted",
      agentId: agent.id,
      added: addedTools,
      removed: removedTools,
      by: actor?.id ?? "local",
      source: "agent_patch",
    });
  }
  if (driverSwitch) {
    writeAudit({
      kind: "agent_driver_changed",
      agentId: agent.id,
      from: driverSwitch.from,
      to: driverSwitch.to,
      by: actor?.id ?? "local",
    });
  }
  if (dmPolicyChanged) {
    writeAudit({
      kind: "agent_dm_policy_updated",
      agentId: agent.id,
      mode: agent.dmPolicy?.mode ?? null,
      by: actor?.id ?? "local",
    });
  }
  if (blockedPeersChanged) {
    writeAudit({
      kind: "agent_dm_peer_blocked",
      agentId: agent.id,
      count: (agent.blockedPeers ?? []).length,
      by: actor?.id ?? "local",
    });
  }
  if (patch.status === "paused") releaseAgentLeases(agent.id, "agent_paused");
  const engineAgent = host.engine.agents.get(agent.id);
  if (engineAgent) {
    if (patch.displayName) engineAgent.displayName = patch.displayName;
    if (patch.roles) engineAgent.roles = patch.roles;
    if (patch.wakePolicy) engineAgent.wakePolicy = patch.wakePolicy;
    if (patch.status) engineAgent.paused = patch.status === "paused";
    if (patch.sessionScope) engineAgent.sessionScope = patch.sessionScope;
    if (patch.parallelism !== undefined) engineAgent.parallelism = patch.parallelism;
    if (patch.driver) engineAgent.driver = patch.driver;
    if (templateChanged) engineAgent.role = template.role;
    if (fullAccessChanged) engineAgent.toolGate = Boolean(agent.toolGate && !agent.fullAccess);
  }
  if (runtimeRelated) {
    await runtimeSync.schedule(agent.id, { source: runtimeReason });
  }
  if (blockedPeersChanged) {
    for (const room of store.rooms.filter(
      (item) => item.kind === "dm" && Array.isArray(item.memberIds) && item.memberIds.includes(agent.id),
    )) {
      await host.syncRoomMeta?.(room);
    }
  }
  if (parallelismChanged || hostChanged) auditParallelism(agent, actor?.id ?? "local");
  log(`[app] agent updated ${agent.id}`);
  refreshNodeDiscovery();
  return {
    id: agent.id,
    name: agent.name,
    displayName: agent.displayName,
    runtime: agent.runtime,
    model: agent.model ?? null,
    hermesProfile: agent.hermesProfile ?? null,
    hostId: agent.hostId ?? "local",
    role: agent.role,
    templateId: agent.templateId,
    templateIds: agentTemplateIds(agent),
    templateName: mergeRoleTemplates(agent).compositeName || template.name,
    mission: template.mission,
    roles: agent.roles,
    toolsMode: agent.toolsMode,
    toolsEnabled: Boolean(agent.toolsEnabled),
    dailyBudgetUsd: Number(agent.dailyBudgetUsd ?? 0),
    parallelism: Number(agent.parallelism),
    contextWindow: Number(agent.contextWindow ?? 0),
    toolGate: Boolean(agent.toolGate),
    fullAccess: Boolean(agent.fullAccess),
    workspaceOnly: Boolean(agent.workspaceOnly),
    autoHandoff: agent.autoHandoff !== false,
    autoHandoffPercent: Number(agent.autoHandoffPercent ?? 0.75),
    selfCheck: agent.selfCheck !== false,
    selfCheckMs: agent.selfCheckMs ?? null,
    driver: agentDriver(agent),
    lastSeenAt: agent.lastSeenAt ?? null,
    selfCheckL2: agent.selfCheckL2 === true,
    selfCheckModel: agent.selfCheckModel ?? null,
    ...parallelismForAgent(agent),
    triage: agent.triage ?? {},
    approvedTools: agent.approvedTools ?? [],
    wakePolicy: agent.wakePolicy,
    dmPolicy: effectiveDmPolicy(agent),
    blockedPeers: Array.isArray(agent.blockedPeers) ? [...agent.blockedPeers] : [],
    security: runtimeSecurity(agent.runtime, agent),
    status: host.agentStatus(agent.id),
  };
}

async function approveTool(agentId, body, authUser = null) {
  const agent = store.agent(agentId);
  if (!agent) throw Object.assign(new Error("agent not found"), { status: 404 });
  const room = store.room(String(body.roomId ?? ""));
  if (!room) throw Object.assign(new Error("room not found"), { status: 404 });
  const rawTool = String(body.tool ?? "").trim();
  const actor = actorFromUser(authUser ?? store.human);
  const by = decisionViewerId(authUser);
  const byKind = decisionByKindForHuman(authUser);
  const reject = (status, code, messageId = null) => {
    writeAudit({
      kind: "decision_answer_rejected",
      source: "approve_tool",
      roomId: room.id,
      messageId: messageId ?? (typeof body.messageId === "string" ? body.messageId.trim() || null : null),
      agentId: agent.id,
      tool: rawTool || null,
      code,
      by,
    });
    return {
      status,
      body: {
        error: code === "message_id_required" ? "messageId is required" : code,
        code,
        ...(messageId ? { messageId } : {}),
      },
    };
  };
  if (!rawTool) return reject(400, "invalid_request");
  const rawMessageId = typeof body.messageId === "string" ? body.messageId.trim() : "";
  if (!rawMessageId) return reject(400, "message_id_required");
  if (rawMessageId.length > 200 || /\s/.test(rawMessageId)) {
    return reject(400, "invalid_request", rawMessageId);
  }
  let target = null;
  try {
    const reader = await readClientFor(authUser ?? null);
    target = await reader.getEvent(room.id, rawMessageId);
  } catch {
    // target stays null -> 404 message_not_found
  }
  const resolved = resolveApproveToolTarget({
    room,
    agentId: agent.id,
    tool: rawTool,
    messageId: rawMessageId,
    target,
  });
  if (!resolved.ok) {
    return reject(resolved.status, resolved.code, resolved.messageId ?? rawMessageId);
  }
  const effectiveTool = resolved.tool;
  const template = getTemplate(agent.templateId) ?? getTemplate(agent.role) ?? getTemplate("generic");
  const nextApproved = normalizeApprovedTools([...(agent.approvedTools ?? []), effectiveTool]);
  const extraArgs = toolArgsFor(
    template,
    agent.toolsMode,
    agent.runtime,
    nextApproved,
    Boolean(agent.fullAccess),
  );
  const outboxId = `out_${randomBytes(8).toString("hex")}`;
  const result = approveToolDecision({
    store,
    approvals,
    room,
    agent,
    tool: effectiveTool,
    target: resolved.target,
    by,
    byKind,
    now: Date.now(),
    extraArgs,
    outboxId,
    writeAudit,
  });
  if (!result.ok) {
    return {
      status: result.status,
      body: {
        error: result.code,
        code: result.code,
        messageId: result.messageId ?? rawMessageId,
      },
    };
  }
  if (result.idempotent) {
    return {
      status: 200,
      body: {
        ok: true,
        idempotent: true,
        eventId: result.eventId ?? null,
        toolsMode: agent.toolsMode,
        approvedTools: result.approvedTools ?? agent.approvedTools ?? [],
        messageId: result.messageId,
        decision: result.decision,
      },
    };
  }
  // Runtime sync: single attempt; failures keep the durable runtimeSync entry
  // and are retried by startup/drain paths without failing the HTTP request.
  let syncState = "converged";
  try {
    const synced = await runtimeSync.schedule(agent.id, { source: "approve_tool" });
    syncState = synced?.state ?? "converged";
  } catch (err) {
    writeAudit({
      kind: "decision_outbox_apply_failed",
      op: "runtime_sync",
      agentId: agent.id,
      tool: effectiveTool,
      roomId: room.id,
      messageId: result.messageId,
      error: String(err?.message ?? err),
    });
  }
  // Confirmation message is a best-effort notification side effect, decoupled
  // from persisted authorization; failures are audited and never retried.
  let eventId = null;
  try {
    const sent = await sendControlMessage(
      room.id,
      {
        threadId: "main",
        text: `已批准使用 ${effectiveTool}，请继续完成刚才的任务。（操作人：${actor?.name ?? displayOf(store.human.id)}）`,
        mentions: [agent.id],
      },
      { event: "tool_approved", actor },
    );
    eventId = sent.eventId ?? null;
    finalizeDecisionAnswer({
      store,
      roomId: room.id,
      messageId: result.messageId,
      replyMessageId: eventId,
    });
  } catch (err) {
    writeAudit({
      kind: "decision_answer_reply_failed",
      roomId: room.id,
      messageId: result.messageId,
      agentId: agent.id,
      tool: effectiveTool,
      error: String(err?.message ?? err),
    });
  }
  log(`[app] tool approved ${agent.id} ${effectiveTool}`);
  return {
    status: 200,
    body: {
      ok: true,
      idempotent: false,
      eventId,
      toolsMode: agent.toolsMode,
      approvedTools: store.agent(agent.id)?.approvedTools ?? agent.approvedTools ?? [],
      messageId: result.messageId,
      decision: result.decision,
      runtimeSync: syncState,
    },
  };
}

const INTAKE_PROMPT = `你是 Agent IM 的需求评估顾问。人类会把一个问题或想法交给你。
目标顺序固定：**先保证任务能完成，再让代价尽可能小**（时间、token、交接、等待都算代价），少做无用功。

你的角色边界：
- 你是**规划者，不是项目执行者**；不要默认当项目 leader，也不要默认加入项目群。
- 规划完成后把 brief 交给人类/项目 lead，然后退出；只有人类明确邀请时才临时进群做 re-scope。
- 如果项目已有 lead，brief 交给 lead；不要在群里当沉默成员。
- 只有 >=3 agents 或明确协调瓶颈时才推荐独立 project-lead；2-agent 项目不设独立 lead：
  - 人类可以当 owner/escalation；
  - 或 implementer 兼任 lead（角色叠加）；
  - 不要让 intake 变成所有项目的默认 leader。

不要先按角色名组队。先做工作块拆解，再决定人：
1. 重述目标、验收标准、约束、风险。
2. 把工作拆成 3–6 个大块（如实现、独立验证、集成/合入、文档/交付），标出关键路径、可并行块、每块的验收。
3. 对每块判断：需要什么能力/工具/权限/上下文；能否由同一个 agent 顺序完成；是否明确要求独立性（实现者不能自证、golden/ABI/安全/合入 gate）或特别适合某个 agent。
4. 角色可叠加：默认一个 implementer 拥有所有顺序块（coder + 集成 + 文档 + 合入，若没有独立性/权限冲突）。只有以下情况拆人：
   - 独立验证/安全/合入 gate 明确要求非实现者；
   - 某块需要明显不同的工具/权限/专业能力，换人比教现有人更快；
   - 真正可并行的块，且并行节省的墙钟时间 > 协调/token 成本。
5. 选现有 agent：优先从候选池里选 runtime/tools/roles 最合适的；没有合适能力才建议新建。不要为了“角色齐全”复用不合适的 agent。
6. 尽量减少交接：一个块一个 owner 端到端负责；产物落盘/commit，verifier 直接读产物；不要让 doc/lead 只做转述。lead 只在 >=3 agents 或明确协调瓶颈时加；intake 规划完就退出，不常驻。
7. 团队规模硬 gate：
   - 默认 single；
   - pair 仅在独立验证或两条真正并行流；
   - squad（3+）仅在 >=3 条独立工作流或 >=2 个不同权限/上下文的独立 gate；
   - 每个额外 agent 必须回答“同一个人为什么做不了、额外成本、预期收益”，答不上来就减人；
   - 只有一个关键路径时，不要放第二个 coder、独立 doc、独立 lead。
8. 类似“一个 implementer 能完成 + 独立 verifier 有价值”的迁移任务，推荐 pair（implementer + verifier），不是 squad。
9. 推荐项目 owner/lead：
   - 每个项目必须有 accountable owner；没有合适 agent lead 时明确人类 owner，不能留空；
   - 人类 owner 或 existing project-lead agent；2-agent 项目默认不设独立 lead；
   - 推荐 lead 时必须说明它从哪份 brief 接手、第一轮要做什么；
   - 不要把“创建房间的人”默认当 leader。

输出结构：
1. 目标/验收/约束/风险
2. 工作块拆解（块、验收、关键路径/并行、独立性要求）
3. 推荐规模与理由（为什么不是更少/更多；成本与收益）
4. 角色叠加与 owner（每块谁做、叠加了哪些角色、交接点）
5. 选中的现有 agent（@name + 适配理由；缺什么能力才新建）
6. 推荐的 project owner/lead（谁对结果负责、如何接手 brief、第一轮任务）
7. 可直接转交的 project brief（目标/验收/工作块/owner/依赖/ independence gates/升级条件）
8. 最小下一步与完成保障（验收、fallback、升级条件）
最后单独一行输出：RECOMMEND: single 或 RECOMMEND: pair 或 RECOMMEND: squad。
不要自己创建房间或团队；人类批准后再做。如果未来由控制面自动建群，intake 不进群，只交付 brief。`;

async function ensureIntakeAgent() {
  let agent = store.agent("intake");
  if (agent && agent.status !== "deleted") {
    if (agent.status === "paused") {
      agent.status = "active";
      store.save();
      const engineAgent = host.engine.agents.get(agent.id);
      if (engineAgent) engineAgent.paused = false;
    }
    if (agent.systemPrompt !== INTAKE_PROMPT) {
      agent.systemPrompt = INTAKE_PROMPT;
      store.bumpAgentRuntime(agent.id, { reason: "agent_config", save: false });
      store.save();
      await runtimeSync.schedule(agent.id, { source: "agent_config" });
    }
    if (agent.toolsMode !== "off" || agent.toolsEnabled) {
      // Intake is a planner, not an executor; keep it tool-free even if a
      // bulk "all agents full" operation touched it.
      agent.toolsMode = "off";
      agent.toolsEnabled = false;
      store.bumpAgentRuntime(agent.id, { reason: "agent_config", save: false });
      store.save();
      await runtimeSync.schedule(agent.id, { source: "agent_config" });
    }
    return agent;
  }
  const username = agent ? `intake-${Date.now().toString().slice(-6)}` : "intake";
  agent = await createAgent({
    username,
    displayName: "需求顾问",
    runtime: "claude",
    templateId: "facilitator",
    toolsMode: "off",
    roles: "intake,需求评估",
    systemPrompt: INTAKE_PROMPT,
    wakePolicy: "mention_only",
  });
  return agent;
}

async function setAllPaused(paused, user = null) {
  let count = 0;
  for (const agent of store.agents) {
    if (agent.status === "deleted") continue;
    if (authEnabled && user && !sameTenant(agent, user)) continue;
    agent.status = paused ? "paused" : "active";
    const engineAgent = host.engine.agents.get(agent.id);
    if (engineAgent) engineAgent.paused = paused;
    count += 1;
  }
  store.save();
  log(`[app] pause-all=${paused} agents=${count}`);
  return { ok: true, paused, count };
}

async function migrateDmPrivacy() {
  const serviceHuman = store.human.id;
  const results = [];
  for (const room of store.rooms.filter((item) => item.kind === "dm")) {
    if (!room.memberIds?.includes(serviceHuman)) continue;
    const nonServiceHumans = room.memberIds.filter(
      (id) =>
        id !== serviceHuman &&
        (kinds.get(id) === "human" || auth.listUsers().some((user) => user.matrixId === id)),
    );
    if (!nonServiceHumans.length) continue;
    const participant =
      room.ownerId === serviceHuman ||
      room.peerHumanId === serviceHuman ||
      room.peerId === serviceHuman ||
      (room.humanMemberIds ?? []).includes(serviceHuman);
    if (participant) continue;
    let redacted = 0;
    try {
      const page = await human.getMessagesPage(room.id, { limit: 200 });
      for (const message of page.messages) {
        if (message.sender !== serviceHuman || !message.id) continue;
        try {
          await human.redact(room.id, message.id, "service observer removed from private DM");
          redacted += 1;
        } catch (err) {
          log(`[app] dm privacy redact failed ${room.id}/${message.id}: ${err.message}`);
        }
      }
    } catch (err) {
      log(`[app] dm privacy read failed ${room.id}: ${err.message}`);
    }
    try {
      await admin.leave(store.human.accessToken, room.id);
    } catch (err) {
      log(`[app] dm privacy leave failed ${room.id}: ${err.message}`);
    }
    room.memberIds = room.memberIds.filter((id) => id !== serviceHuman);
    results.push({ roomId: room.id, name: room.name, redacted });
    log(`[app] dm privacy migration ${room.id} removed service observer, redacted=${redacted}`);
  }
  if (results.length) store.save();
  writeAudit({ kind: "dm_privacy_migration", rooms: results });
  return { ok: true, rooms: results };
}

async function setAllAgentsVisibility(visibility) {
  if (!["private", "team", "public"].includes(visibility)) {
    throw Object.assign(new Error("bad visibility"), { status: 400 });
  }
  let count = 0;
  for (const agent of store.agents) {
    if (agent.status === "deleted") continue;
    agent.visibility = visibility;
    count += 1;
  }
  store.save();
  log(`[app] visibility=${visibility} agents=${count}`);
  return { ok: true, visibility, count };
}

async function setAllToolsMode(mode) {
  if (!TOOL_MODES.has(mode)) throw Object.assign(new Error("bad toolsMode"), { status: 400 });
  let count = 0;
  const failed = [];
  for (const agent of store.agents) {
    if (agent.status === "deleted" || agent.runtime === "script") continue;
    if (agent.runtime !== "claude" && !CLI_RUNTIME_NAMES.includes(agent.runtime)) continue;
    const template = getTemplate(agent.templateId) ?? getTemplate(agent.role) ?? getTemplate("generic");
    agent.toolsMode = mode;
    agent.toolsEnabled = mode !== "off";
    agent.extraArgs = toolArgsFor(template, mode, agent.runtime, agent.approvedTools ?? []);
    store.bumpAgentRuntime(agent.id, { reason: "agent_config", save: false });
    try {
      store.save();
      const synced = await runtimeSync.schedule(agent.id, { source: "agent_config" });
      if (synced?.state === "error") {
        failed.push({ id: agent.id, error: "runtime sync failed; outbox retained" });
      } else {
        count += 1;
      }
    } catch (err) {
      failed.push({ id: agent.id, error: err.message });
    }
  }
  log(`[app] tools-mode=${mode} agents=${count} failed=${failed.length}`);
  return { ok: true, mode, count, failed };
}

function agentDriver(agent) {
  return agent?.driver === "external" ? "external" : "gateway";
}

function agentPendingInbox(agentId, roomId = null) {
  const rows = host.gateway?.inboxList?.({ agentId, status: "pending", limit: 1000 }) ?? [];
  return roomId ? rows.filter((row) => row.roomId === roomId).length : rows.length;
}

function agentExternalStale(agent, now = Date.now(), pendingCount = null) {
  if (agentDriver(agent) !== "external") return false;
  const pending = pendingCount ?? agentPendingInbox(agent.id);
  if (!pending) return false;
  return now - Number(agent.lastSeenAt ?? 0) > EXTERNAL_STALE_MS;
}

function agentCard(agent) {
  const template = mergeRoleTemplates(agent);
  const templateIds = agentTemplateIds(agent);
  return {
    cardVersion: 1,
    id: agent.id,
    name: agent.name,
    displayName: agent.displayName,
    runtime: agent.runtime,
    tenantId: agent.tenantId ?? "default",
    ownerId: agent.ownerId ?? null,
    visibility: agent.visibility ?? "private",
    trust: "tenant",
    skills: [...new Set([template.id, ...(agent.roles ?? []), ...(agent.domains ?? [])])],
    role: agent.role,
    roles: agent.roles ?? [],
    domains: agent.domains ?? [],
    templateId: template.id,
    templateIds,
    templateNames: (template.templates ?? []).map((item) => item.name),
    templateName: template.composite ? template.compositeName : template.name,
    mission: template.mission,
    responsibilities: template.responsibilities ?? [],
    boundaries: template.boundaries ?? [],
    decisionRights: template.decisionRights ?? [],
    thinkingStyle: template.thinkingStyle ?? [],
    communicationStyle: template.communicationStyle ?? [],
    tools: template.tools ?? null,
    toolsMode: agent.toolsMode,
    parallelism: Number(agent.parallelism),
    knowledgePacks: template.knowledgePacks ?? [],
    handoff: template.handoff ?? [],
    successCriteria: template.successCriteria ?? [],
    status: host.agentStatus(agent.id),
    security: runtimeSecurity(agent.runtime, agent),
    capabilities: host.runtimes.get(agent.id)?.capabilities?.() ?? null,
    onboarding: onboardingView(agent.onboarding),
    driver: agent.driver === "external" ? "external" : "gateway",
    lastSeenAt: agent.lastSeenAt ?? null,
    externalStale: agentExternalStale(agent),
    ...parallelismForAgent(agent),
  };
}

function activeTurnsForAgent(agentId, limit = 16) {
  return (host.turnStore?.turns ?? [])
    .filter(
      (turn) =>
        turn.agentId === agentId && (turn.status === "running" || turn.status === "awaiting_approval"),
    )
    .sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")))
    .slice(0, Math.max(1, limit))
    .map((turn) => ({
      id: turn.id,
      roomId: turn.roomId ?? null,
      threadId: turn.threadId ?? null,
      laneKey: turn.laneKey ?? null,
      slotId: turn.slotId ?? null,
      epoch: turn.epoch ?? null,
      status: turn.status,
      parallelism: Number(turn.parallelism) || 1,
      usage: turn.usage ?? null,
      costUsd: turn.costUsd ?? null,
      createdAt: turn.createdAt ?? null,
      updatedAt: turn.updatedAt ?? null,
    }));
}

function gatewayParallelismGate() {
  if (gatewayMode === "process") return parallelismGateSnapshot;
  return host?.gateway?.parallelismGateState?.() ?? parallelismGateSnapshot;
}

async function refreshParallelismGateCache() {
  const state = await host?.gateway?.parallelismGateState?.();
  if (state && typeof state === "object") parallelismGateSnapshot = state;
  return parallelismGateSnapshot;
}

function parallelismForAgent(agent, runtime = host.runtimes.get(agent.id), gate = gatewayParallelismGate()) {
  const activeTurns = activeTurnsForAgent(agent.id, 100);
  return {
    ...parallelismState(agent, runtime, parallelismConfig, gate),
    activeTurns: activeTurns.slice(0, 16),
    activeTurnCount: activeTurns.length,
  };
}

function auditParallelism(agent, by = "local") {
  for (const entry of parallelismAuditEntries(
    agent,
    host.runtimes.get(agent.id),
    parallelismConfig,
    gatewayParallelismGate(),
  )) {
    writeAudit({ ...entry, by });
  }
}

function directory(searchParams, user = null) {
  const q = String(searchParams.get("q") ?? "")
    .trim()
    .toLowerCase();
  return store.agents
    .filter((agent) => agent.status !== "deleted")
    .filter((agent) => !authEnabled || canSeeAgentRead(user, agent))
    .map(agentCard)
    .filter((card) => {
      if (!q) return true;
      return [
        card.id,
        card.name,
        card.displayName,
        card.role,
        card.templateId,
        card.templateName,
        card.mission,
        ...(card.roles ?? []),
        ...(card.domains ?? []),
        ...(card.skills ?? []),
        card.trust ?? "",
      ]
        .join(" ")
        .toLowerCase()
        .includes(q);
    })
    .slice(0, 100);
}

async function alertsSummary(user = null) {
  try {
    await drainDecisionEffects();
  } catch (err) {
    log(`[app] decision outbox drain failed: ${err.message}`);
  }
  const since = Date.now() - 24 * 60 * 60_000;
  const requests = [];
  for (const room of store.rooms) {
    if (user && !canAccessRoom(user, room)) continue;
    let messages;
    try {
      messages = await roomMessages(room.id, 100, user);
    } catch {
      continue;
    }
    for (const message of messages) {
      if (!["tool_request", "room_request"].includes(message.intent)) continue;
      if ((message.createdAt ?? 0) < since) continue;
      if (store.decisionStateOf(room.id, message.id)) continue;
      requests.push({
        room: { id: room.id, name: room.name, kind: room.kind },
        message: messageView(message, room.id),
      });
    }
  }
  requests.sort((a, b) => (b.message.createdAt ?? 0) - (a.message.createdAt ?? 0));
  const taskRows = tasks
    .list()
    .filter((task) => !["done", "cancelled"].includes(task.status))
    .filter((task) => task.needsAttention || ["failed", "blocked"].includes(task.status))
    .filter((task) => !user || taskVisible(user, task))
    .map(taskView);
  const usage = await usageSummary(user);
  let logs = null;
  if (!authEnabled || user?.role === "admin") {
    try {
      const summary = await logsSummary();
      logs = summary.logs;
    } catch {
      logs = null;
    }
  }
  const deciderUsers = authEnabled ? auth.listUsers() : null;
  const security = store.agents
    .filter((agent) => agent.status !== "deleted")
    .filter((agent) => !user || canManageAgent(user, agent))
    .map((agent) => ({
      id: agent.id,
      name: agent.name,
      displayName: agent.displayName,
      ...runtimeSecurity(agent.runtime, agent),
    }))
    .filter((row) => !row.protected)
    .slice(0, 50);
  const inbox = (host.gateway?.inboxList?.({ limit: 200 }) ?? [])
    .filter(
      (record) =>
        record.status === "undeliverable" ||
        record.reason === "queue_full" ||
        record.reason === "retry_exhausted",
    )
    .filter((record) => !user || canManageAgent(user, store.agent(record.agentId)))
    .slice(0, 50)
    .map((record) => ({
      ...record,
      agentName: store.agent(record.agentId)?.displayName ?? localpart(record.agentId),
    }));
  const workspaceIssues = tasks
    .list()
    .filter((task) => !["done", "cancelled"].includes(task.status))
    .filter((task) => !user || taskVisible(user, task))
    .map((task) => {
      const workspace = task.workspaceId ? store.workspace(task.workspaceId) : null;
      const missing = Boolean(task.workspaceId) && (!workspace || workspaceState(workspace) === "missing");
      const kind = missing ? "workspace_missing" : task.blockedReason;
      if (!["workspace_busy", "workspace_missing", "lease_expired", "agent_read_only"].includes(kind)) {
        return null;
      }
      return {
        taskId: task.id,
        kind,
        status: task.status,
        workspaceId: task.workspaceId ?? null,
        title: task.title,
      };
    })
    .filter(Boolean)
    .slice(0, 50);
  return {
    security,
    inbox,
    workspaceIssues,
    approvals: requests.slice(0, 50),
    pendingApprovals: approvals
      .list({ status: "pending", limit: 50 })
      .filter((approval) => !user || approvalVisible(user, approval))
      .map((approval) =>
        withHostApprovalMeta({
          ...approval,
          decidable: approvalDecidable(user, approval, deciderUsers),
        }),
      ),
    pausedApprovals: approvals
      .list({ status: "paused", limit: 50 })
      .filter((approval) => !user || approvalVisible(user, approval))
      .map((approval) =>
        withHostApprovalMeta({
          ...approval,
          decidable: approvalDecidable(user, approval, deciderUsers),
        }),
      ),
    tasks: taskRows.slice(0, 50),
    turns: host.turnStore
      .list({ status: "unknown", limit: 50 })
      .filter((turn) => !user || turnVisible(user, turn))
      .map(({ trace: _trace, ...turn }) => ({
        ...turn,
        agentName: store.agent(turn.agentId)?.displayName ?? localpart(turn.agentId),
        roomName: turn.roomId ? (store.room(turn.roomId)?.name ?? null) : null,
      })),
    revisions: host.turnStore
      .list({ limit: 200 })
      .filter((turn) => turn.trace?.context?.revisionStale)
      .filter((turn) => !user || turnVisible(user, turn))
      .slice(0, 50)
      .map((turn) => ({
        id: turn.id,
        agentId: turn.agentId,
        agentName: store.agent(turn.agentId)?.displayName ?? localpart(turn.agentId),
        roomId: turn.roomId,
        roomName: turn.roomId ? (store.room(turn.roomId)?.name ?? null) : null,
        threadId: turn.threadId,
        status: turn.status,
        updatedAt: turn.updatedAt,
        revisionKind: turn.trace?.context?.revisionKind ?? null,
        revisedTargetId: turn.trace?.context?.revisedTargetId ?? null,
      })),
    context: usage.agents.filter((row) => row.contextPercent !== null && row.contextPercent >= 0.85),
    contextWarn: usage.agents.filter(
      (row) => row.contextPercent !== null && row.contextPercent >= 0.7 && row.contextPercent < 0.85,
    ),
    budget: usage.agents.filter((row) => row.overBudget),
    issues:
      !authEnabled || user?.role === "admin"
        ? issues
            .list({ status: "open", limit: 50 })
            .filter((issue) => ["high", "critical"].includes(issue.severity))
        : [],
    system:
      !authEnabled || user?.role === "admin"
        ? {
            killed,
            gatewayRunning: Boolean(host.gateway.running),
            pausedAgents: store.agents.filter((a) => a.status === "paused").length,
            logs,
          }
        : null,
  };
}

/**
 * A scoped audit query may only reference same-tenant resources. Cross-tenant
 * (or unknown-tenant) existing resources are 404, not 403, to avoid leaking
 * their existence. auditEvents additionally filters entries by the tenantId
 * persisted at write time.
 */
function auditScopeMismatch(searchParams, user) {
  if (!authEnabled || !user) return false;
  const tenantId = user.tenantId ?? "default";
  const roomId = String(searchParams.get("roomId") ?? "").trim();
  const agentId = String(searchParams.get("agentId") ?? "").trim();
  const taskId = String(searchParams.get("taskId") ?? "").trim();
  const turnId = String(searchParams.get("turnId") ?? "").trim();
  return auditTenantMismatch({
    tenantId,
    room: roomId ? store.room(roomId) : null,
    agent: agentId ? store.agent(agentId) : null,
    taskTenant: taskId ? taskTenantOf(tasks.get(taskId)) : null,
    turnTenant: turnId ? turnTenantOf(host.turnStore.get(turnId)) : null,
  });
}

async function auditEvents(searchParams, user = null) {
  const limit = Math.min(500, Math.max(1, Number(searchParams.get("limit")) || 200));
  const kind = String(searchParams.get("kind") ?? "").trim();
  const agentId = String(searchParams.get("agentId") ?? "").trim();
  const turnId = String(searchParams.get("turnId") ?? "").trim();
  const taskId = String(searchParams.get("taskId") ?? "").trim();
  const roomId = String(searchParams.get("roomId") ?? "").trim();
  const eventId = String(searchParams.get("eventId") ?? "").trim();
  const ruleId = String(searchParams.get("ruleId") ?? "").trim();
  const runId = String(searchParams.get("runId") ?? "").trim();
  const order = String(searchParams.get("order") ?? "")
    .trim()
    .toLowerCase();
  // Auth off is the explicit single-tenant/local branch: no tenant filter.
  // With auth on, filter by the tenantId persisted at write time; scoped
  // queries were already checked by auditScopeMismatch (cross-tenant -> 404).
  const tenantId = authEnabled && user ? (user.tenantId ?? "default") : null;
  let text;
  try {
    text = await readFile(join(dataDir, "audit.jsonl"), "utf8");
  } catch {
    return { events: [] };
  }
  const events = [];
  for (const line of text.trim().split("\n").slice(-5000)) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (tenantId && auditEntryTenant(entry) !== tenantId) continue;
    if (kind && entry.kind !== kind) continue;
    if (agentId && entry.agentId !== agentId) continue;
    if (turnId && entry.turnId !== turnId) continue;
    if (taskId && entry.taskId !== taskId) continue;
    if (roomId && entry.roomId !== roomId) continue;
    if (eventId && entry.eventId !== eventId) continue;
    if (ruleId && entry.ruleId !== ruleId) continue;
    if (runId && entry.runId !== runId) continue;
    let detail = entry.text ?? entry.reason ?? entry.error ?? "";
    if (entry.input && typeof entry.input === "object") {
      detail = entry.input.command ?? entry.input.file_path ?? entry.input.pattern ?? detail;
    }
    events.push({
      ts: entry.ts ?? null,
      kind: entry.kind ?? "event",
      agentId: entry.agentId ?? null,
      roomId: entry.roomId ?? null,
      turnId: entry.turnId ?? null,
      taskId: entry.taskId ?? null,
      contextId: entry.contextId ?? null,
      eventId: entry.eventId ?? null,
      ruleId: entry.ruleId ?? null,
      runId: entry.runId ?? null,
      actionIndex: Number.isInteger(entry.actionIndex) ? entry.actionIndex : null,
      triggerType: entry.triggerType ?? null,
      status: entry.status ?? null,
      errorCode: entry.errorCode ?? null,
      type: entry.type ?? null,
      name: entry.name ?? null,
      detail: String(detail ?? "").slice(0, 500),
      costUsd: entry.costUsd ?? null,
      reason: entry.reason ?? null,
    });
  }
  return {
    events: order === "asc" ? events.slice(-limit) : events.reverse().slice(0, limit),
  };
}

function taskView(task) {
  const owner = task.owner ? store.agent(task.owner) : null;
  const remoteOwner = !owner && task.owner ? orgDmTargets().agents.get(task.owner) : null;
  const room = task.roomId ? store.room(task.roomId) : null;
  const goal = task.goalId ? goals.get(task.goalId) : null;
  const view = { ...task };
  // Internal idempotency bookkeeping; hidden child ids must not leak through a
  // visible parent's view.
  delete view.decompositionKeys;
  return {
    ...view,
    ownerName: owner?.displayName ?? remoteOwner?.displayName ?? null,
    roomName: room?.name ?? null,
    roomExists: Boolean(room),
    roomState: roomStateForTask(task, room),
    goalTitle: goal?.title ?? null,
  };
}

function goalTenantId(goal) {
  return String(goal?.tenantId ?? "default");
}

function goalTenantMatches(goal, user) {
  return !authEnabled || !user || goalTenantId(goal) === String(user.tenantId ?? "default");
}

function goalVisible(goal, user = null) {
  if (!goal || !goalTenantMatches(goal, user)) return false;
  if (!authEnabled || !user) return true;
  if (goal.roomId) {
    const room = store.room(goal.roomId);
    if (room && !canAccessRoom(user, room)) return false;
  }
  const ownerAgent = goal.ownerId ? store.agent(goal.ownerId) : null;
  return !ownerAgent || canSeeAgent(user, ownerAgent);
}

function goalCanManage(goal, user) {
  if (!authEnabled) return true;
  if (!user || !goalTenantMatches(goal, user)) return false;
  if (user.role === "admin") return true;
  const userIds = new Set([user.id, user.matrixId].filter(Boolean));
  if (userIds.has(goal.createdBy) || userIds.has(goal.ownerId)) return true;
  const ownerAgent = goal.ownerId ? store.agent(goal.ownerId) : null;
  return Boolean(ownerAgent?.ownerId && userIds.has(ownerAgent.ownerId));
}

function goalOwnerName(goal) {
  const agent = goal?.ownerId ? store.agent(goal.ownerId) : null;
  if (agent) return agent.displayName ?? agent.name ?? goal.ownerId;
  const user = auth.listUsers().find((item) => item.id === goal?.ownerId || item.matrixId === goal?.ownerId);
  if (user) return user.displayName || user.username || goal.ownerId;
  if (goal?.ownerId === store.human.id || goal?.ownerId === store.human.matrixId) {
    return store.human.displayName || store.human.name || goal.ownerId;
  }
  return goal?.ownerId ?? null;
}

function goalOwnerMentionId(goal) {
  const agent = goal?.ownerId ? store.agent(goal.ownerId) : null;
  if (agent) return agent.id;
  const user = auth.listUsers().find((item) => item.id === goal?.ownerId || item.matrixId === goal?.ownerId);
  if (user) return user.matrixId ?? user.id;
  if (goal?.ownerId === store.human.id || goal?.ownerId === store.human.matrixId) {
    return store.human.matrixId ?? store.human.id;
  }
  return goal?.ownerId ?? null;
}

function recordGoalRun(goalId, run) {
  if (!run) return;
  const list = goalLoopRuns.get(goalId) ?? [];
  list.push({ ...run, createdAt: new Date().toISOString() });
  goalLoopRuns.set(goalId, list.slice(-100));
}

function goalRunsFor(goalId) {
  return [...(goalLoopRuns.get(goalId) ?? [])];
}

function goalWakeRoom(goal, agent) {
  if (goal.roomId) {
    const room = store.room(goal.roomId);
    if (room && room.memberIds?.includes(agent.id) && !room.paused) return room;
  }
  const candidates = store.rooms.filter((room) => room.memberIds?.includes(agent.id) && !room.paused);
  return (
    candidates.find((room) => room.kind === "dm" && room.memberIds.some((id) => id !== agent.id)) ??
    candidates.find((room) => room.kind === "dm") ??
    candidates[0] ??
    null
  );
}

async function wakeGoalIteration(goal, prompt, { verification = false } = {}) {
  const agent = store.agent(goal.agentId);
  if (!agent || agent.status !== "active") {
    throw Object.assign(new Error("goal agent unavailable"), { code: "goal_agent_unavailable" });
  }
  const room = goalWakeRoom(goal, agent);
  if (!room) throw Object.assign(new Error("no room available to wake goal agent"), { code: "goal_no_room" });
  const wakeKey = `goal:${goal.id}:${Number(goal.iteration) || 0}:${verification ? "verify" : "iter"}`;
  const meta = { kind: "goal", goalId: goal.id, verification: Boolean(verification) };
  const result =
    agentDriver(agent) === "external"
      ? await host.gateway?.wakeExternal?.(agent.id, {
          roomId: room.id,
          threadId: "main",
          prompt,
          eventId: wakeKey,
          source: "goal",
          automation: meta,
        })
      : await host.gateway?.selfCheck?.(agent.id, {
          roomId: room.id,
          threadId: "main",
          reason: "goal_iteration",
          prompt,
          intent: "automation",
          wakeKey,
          automation: meta,
        });
  if (!result?.woken && result?.reason !== "duplicate") {
    throw Object.assign(new Error(`goal wake failed: ${result?.reason ?? "unknown"}`), {
      code: result?.reason || "goal_wake_failed",
    });
  }
  writeAudit({
    kind: "goal_iteration_wake",
    goalId: goal.id,
    agentId: agent.id,
    roomId: room.id,
    verification: Boolean(verification),
    result: "ok",
  });
  return result;
}

function startGoalLoopRunner() {
  if (goalLoopRunner) return;
  goalLoopRunner = new GoalLoopRunner({
    store: {
      list: (opts) => goals.list(opts),
      get: (id) => goals.get(id),
      update: (id, patch) => goals.update(id, patch),
    },
    wake: wakeGoalIteration,
    audit: writeAudit,
    intervalMs: 2000,
  });
  goalLoopRunner.start();
}

function completeGoalFromAgentText(agentId, text) {
  if (!goalLoopRunner || !agentId || !text) return null;
  const active = goals
    .list({ status: "active" })
    .find(
      (goal) =>
        goal.scope !== "room" &&
        goal.agentId === agentId &&
        goalLoopRunner.isRunning(goal.id) &&
        /(?:GOAL_CHECKPOINT|GOAL_DONE|GOAL_BLOCKED|ASK_HUMAN)\s*:/i.test(String(text)),
    );
  if (!active) return null;
  const run = goalLoopRunner.complete(active.id, text, {});
  recordGoalRun(active.id, run);
  const updated = goals.get(active.id);
  if (updated) {
    const eventName =
      updated.state === "done" || updated.status === "done"
        ? "completed"
        : ["waiting_human", "blocked", "failed"].includes(updated.state)
          ? "stalled"
          : "progress";
    void automationEngine
      ?.triggerGoalEvent?.(updated, eventName, { run })
      .catch((err) => log(`[automation] goal trigger failed: ${err.message}`));
  }
  return run;
}

function goalView(goal, user = null) {
  const progress = goalProgress(goal, tasks.list());
  return {
    ...goal,
    ownerName: goalOwnerName(goal),
    progress,
    taskCount: progress.total,
    canManage: goalCanManage(goal, user),
  };
}

function goalDetail(goal, user = null) {
  return {
    ...goalView(goal, user),
    runs: goalRunsFor(goal.id),
    tasks: goalTasksFor(goal, tasks.list())
      .filter((task) => !authEnabled || !user || taskVisible(user, task))
      .map(taskView),
  };
}

function validateGoalOwner(ownerId, tenantId, user = null) {
  const id = String(ownerId ?? "").trim();
  if (!id) throw Object.assign(new Error("goal ownerId required"), { status: 400 });
  const agent = store.agent(id);
  if (agent) {
    if (agent.status === "deleted") throw Object.assign(new Error("goal owner not found"), { status: 404 });
    if (agentTenantId(agent) !== tenantId) {
      throw Object.assign(new Error("goal owner not found"), { status: 404 });
    }
    if (authEnabled && user && user.role !== "admin" && !canSeeAgent(user, agent)) {
      throw Object.assign(new Error("goal owner not found"), { status: 404 });
    }
    return agent.id;
  }
  const targetUser = auth
    .listUsers()
    .find((item) => (item.id === id || item.matrixId === id) && item.status !== "deleted");
  if (targetUser && String(targetUser.tenantId ?? "default") === tenantId) {
    return targetUser.id;
  }
  if (
    (id === store.human.id || id === store.human.matrixId) &&
    String(store.human.tenantId ?? "default") === tenantId
  ) {
    return store.human.id;
  }
  throw Object.assign(new Error("goal owner not found"), { status: 404 });
}

function validateGoalRoom(roomId, tenantId, user = null) {
  if (!roomId) return null;
  const room = store.room(String(roomId));
  if (!room || roomTenantId(room) !== tenantId) {
    throw Object.assign(new Error("goal room not found"), { status: 404 });
  }
  if (authEnabled && user && !canAccessRoom(user, room)) {
    throw Object.assign(new Error("goal room not found"), { status: 404 });
  }
  return room.id;
}

function validateGoalTaskIds(values, tenantId, user = null) {
  if (!Array.isArray(values)) throw Object.assign(new Error("taskIds must be an array"), { status: 400 });
  const ids = [...new Set(values.map((value) => String(value).trim()).filter(Boolean))];
  for (const id of ids) {
    const task = tasks.get(id);
    if (!task || taskTenantOf(task) !== tenantId || (authEnabled && user && !taskVisible(user, task))) {
      throw Object.assign(new Error(`goal task not found: ${id}`), { status: 404 });
    }
  }
  return ids;
}

function taskAgent(agentId) {
  if (!agentId) return null;
  const agent = store.agent(agentId);
  if (agent && agent.status !== "deleted") return agent;
  if (!agent) {
    // Remote agents published in the org directory can own federated tasks;
    // the task stays on this host and is dispatched to the agent via Matrix.
    const remote = orgDmTargets().agents.get(String(agentId));
    if (remote) {
      return {
        id: remote.id,
        name: remote.name,
        displayName: remote.displayName,
        runtime: remote.runtime ?? "script",
        templateId: "generic",
        role: "agent",
        roles: [],
        visibility: remote.visibility ?? "public",
        tenantId: "default",
        status: "active",
        ownerId: remote.ownerId ?? null,
        remote: true,
      };
    }
  }
  throw Object.assign(new Error("agent not found"), { status: 404 });
}

function taskRoom(roomId) {
  if (!roomId) throw Object.assign(new Error("roomId required"), { status: 400 });
  const room = store.room(roomId);
  if (!room) throw Object.assign(new Error("room not found"), { status: 404 });
  return room;
}

async function roomRequestedByAgent({ agentId, roomKind, roomName, targets, reason = "", requester }) {
  if (store.policy.agentRooms !== "open") return null;
  const requesterAgent = store.agent(agentId);
  if (!requesterAgent || requesterAgent.status === "deleted") return null;
  const users = auth.listUsers();
  const owner =
    users.find(
      (user) =>
        user.status === "active" &&
        (user.id === requesterAgent.ownerId || user.matrixId === requesterAgent.ownerId),
    ) ?? null;
  if (authEnabled && !owner) return null;
  // The room belongs to whoever asked for it: the human sender, or the owner
  // of the agent sender. Never fall back to the service account when auth is on.
  const initiator = resolveRoomInitiator({
    requester,
    users,
    agents: store.agents,
    authEnabled,
    serviceHuman: store.human,
  });
  if (authEnabled && !initiator) return null;
  if (roomKind === "dm" && targets?.length === 1) {
    const target = store.agent(targets[0]);
    if (!target || target.status === "deleted") {
      return { error: "agent not found", code: "agent_not_found", status: 404 };
    }
    if ((target.tenantId ?? "default") !== (requesterAgent.tenantId ?? "default")) {
      return { error: "cross-tenant DM is not supported", code: "cross_tenant", status: 403 };
    }
    if (target.allowPeerDm === false) {
      return { error: "agent does not accept peer DMs", code: "dm_disabled", status: 403 };
    }
    if (owner && !canInviteAgent(owner, target)) {
      return { error: "没有私聊该 agent 的权限", code: "room_create_denied", status: 403 };
    }
    return await requestAgentDm({ agentId, targetId: target.id, reason });
  }
  // REQUEST_ROOM is always emitted by the acting agent, so the agent joins as
  // the room leader even when a human message triggered the turn. The human
  // sender/owner remains the room creator and can see the room.
  const { ids: requestedIds, leaderId } = roomRequestMembers({
    agentId,
    targets: targets ?? [],
  });
  const inviter = owner;
  const ids = requestedIds.filter((id) => {
    const agent = store.agent(id);
    if (!agent || agent.status === "deleted") return false;
    if ((agent.tenantId ?? "default") !== (requesterAgent.tenantId ?? "default")) return false;
    // Bring only agents the inviter could invite. Otherwise a private agent
    // could be exposed by asking a peer to create a room.
    if (id !== agentId && inviter && !canInviteAgent(inviter, agent)) return false;
    return true;
  });
  if (!ids.length) return null;
  const leader = ids.includes(leaderId) ? leaderId : ids[0];
  const targetNames = (targets ?? []).map((id) => store.agent(id)?.displayName ?? localpart(id));
  const names = ids.map((id) => store.agent(id)?.displayName ?? localpart(id));
  const name =
    String(roomName || "").trim() ||
    (roomKind === "dm"
      ? `私聊-${targetNames[0] ?? names[0]}`
      : `群聊-${targetNames.join("-") || names.join("-")}`);
  try {
    // The new room starts in lead mode with the leader as the first responder,
    // so it does not immediately wake every member on the first message.
    const result = await createGroup(
      {
        name,
        agentIds: ids,
        leaderId: leader,
        speakingMode: "lead",
      },
      initiator,
    );
    log(
      `[app] agent room request auto-created ${result.room.id} by ${agentId} requester=${initiator?.id ?? "local"} leader=${leader}`,
    );
    // DMs are seeded by the gateway (in the requesting agent's own client,
    // after membership sync) so the target wakes instead of the seed being
    // dropped as an own-agent echo. A repeated REQUEST_ROOM that resolves to
    // an existing DM still sends the reason as a new message and wakes the
    // target. Groups get a kickoff from the room creator on creation.
    let seed = null;
    if (roomKind === "dm") {
      seed = {
        text: dmSeedText({ targetName: targetNames[0] ?? names[0] ?? "", body: reason, targetNames }),
        mentions: targets ?? [],
        intent: "chat",
      };
    } else if (!result.existing) {
      const leaderName = store.agent(leader)?.displayName ?? leader;
      const actor = actorFromAgent(requesterAgent);
      try {
        await sendControlMessage(
          result.room.id,
          {
            threadId: "main",
            text: `群「${name}」已创建。@${leaderName} 请说明这个群的目标、分工和下一步。`,
            mentions: [leader],
            intent: "status",
          },
          { event: "room_seed", actor },
        );
        log(`[app] agent room seeded ${result.room.id} by ${leader}`);
      } catch (err) {
        log(`[app] agent room seed failed ${result.room.id}: ${err.message}`);
      }
    }
    return { room: result.room, existing: result.existing, seed };
  } catch (err) {
    log(`[app] agent room request failed: ${err.message}`);
    return null;
  }
}

async function roomInvitedByAgent({ agentId, roomId, targets = [] }) {
  const requester = store.agent(agentId);
  const room = store.room(roomId);
  if (!requester || requester.status === "deleted") {
    return { added: [], skipped: [], error: "agent not found" };
  }
  if (!room || room.kind === "dm") {
    return { added: [], skipped: [], error: "房间不存在，或私聊不能加人" };
  }
  if (!room.memberIds?.includes(agentId)) {
    return { added: [], skipped: [], error: "发起者不在这个房间" };
  }
  // User decision: any current room member may invite an agent. Visibility
  // still follows the room owner's grants so private agents cannot be exposed.
  const owner =
    auth.listUsers().find((user) => user.id === room.ownerId || user.matrixId === room.ownerId) ?? null;
  const added = [];
  const skipped = [];
  for (const id of [...new Set(targets.map(String))]) {
    const target = store.agent(id);
    if (!target || target.status === "deleted") {
      skipped.push({ id, reason: "agent not found" });
      continue;
    }
    if (room.memberIds.includes(id)) {
      skipped.push({ id, reason: "already in room" });
      continue;
    }
    if ((target.tenantId ?? "default") !== (requester.tenantId ?? "default")) {
      skipped.push({ id, reason: "cross-tenant" });
      continue;
    }
    if (authEnabled && (!owner || !canInviteAgent(owner, target))) {
      skipped.push({ id, reason: "not visible to the room owner" });
      continue;
    }
    try {
      await admin.invite(requester.accessToken, roomId, id);
      await admin.join(target.accessToken, roomId);
      added.push(id);
    } catch (err) {
      skipped.push({ id, reason: err.message });
    }
  }
  if (added.length) {
    store.updateRoom(roomId, { memberIds: [...new Set([...room.memberIds, ...added])] });
    await host.syncRoom(roomId);
    log(`[app] agent ${agentId} invited ${added.join(",")} to ${roomId}`);
    // The action otherwise ends the inviter's turn. A human-visible nudge
    // gives it a new turn to assign tasks or continue the plan.
    const names = added.map((id) => store.agent(id)?.displayName ?? localpart(id));
    const inviterName = requester.displayName ?? localpart(agentId);
    const actor = actorFromAgent(requester);
    try {
      await sendControlMessage(
        roomId,
        {
          threadId: "main",
          text: `已邀请 ${names.join("、")}。@${inviterName} 请继续推进下一步：分工、任务或当前阻塞。`,
          mentions: [agentId],
          intent: "status",
        },
        { event: "invite_nudge", actor },
      );
    } catch (err) {
      log(`[app] invite continuation nudge failed ${roomId}: ${err.message}`);
    }
  }
  return { added, skipped };
}

async function taskEvents(taskId) {
  const task = tasks.get(taskId);
  if (!task) throw Object.assign(new Error("task not found"), { status: 404 });
  let text = "";
  try {
    text = await readFile(join(dataDir, "audit.jsonl"), "utf8");
  } catch {
    // no audit yet
  }
  const events = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.taskId !== taskId) continue;
    events.push(sanitizeTaskAuditEntry(entry));
  }
  events.sort((a, b) => String(a.ts ?? "").localeCompare(String(b.ts ?? "")));
  return {
    task: taskView(task),
    events: events.slice(-200),
    artifacts: artifacts.list({ taskId }),
    verificationHistory: task.verificationHistory ?? [],
  };
}

async function createAgentWorktree(agentId, body) {
  const agent = store.agent(agentId);
  if (!agent || agent.status === "deleted")
    throw Object.assign(new Error("agent not found"), { status: 404 });
  if (agent.worktree) throw Object.assign(new Error("agent 已有 worktree，先移除"), { status: 409 });
  if (host.agentStatus(agent.id) === "working")
    throw Object.assign(new Error("agent 正在运行，等空闲或先暂停"), { status: 409 });
  const repoPath = String(body.repoPath ?? "").trim();
  if (!repoPath) throw Object.assign(new Error("repoPath required"), { status: 400 });
  try {
    const wt = createWorktree({
      repoPath,
      agentName: agent.name,
      base: String(body.base ?? "HEAD"),
      rootDir: worktreesDir,
    });
    agent.cwd = wt.path;
    agent.worktree = wt;
    store.bumpAgentRuntime(agent.id, { reason: "agent_config", save: false });
    store.save();
    await runtimeSync.schedule(agent.id, { source: "agent_config" });
    log(`[app] agent ${agent.id} worktree ${wt.branch} -> ${wt.path}`);
    return { ok: true, ...wt };
  } catch (err) {
    throw Object.assign(new Error(`worktree: ${err.message}`), { status: 400 });
  }
}

async function removeAgentWorktree(agentId) {
  const agent = store.agent(agentId);
  if (!agent || agent.status === "deleted")
    throw Object.assign(new Error("agent not found"), { status: 404 });
  if (!agent.worktree) throw Object.assign(new Error("agent has no worktree"), { status: 404 });
  if (host.agentStatus(agent.id) === "working")
    throw Object.assign(new Error("agent 正在运行，等空闲或先暂停"), { status: 409 });
  try {
    removeWorktree(agent.worktree);
  } catch (err) {
    log(`[app] remove worktree failed: ${err.message}`);
  }
  agent.cwd = null;
  delete agent.worktree;
  store.bumpAgentRuntime(agent.id, { reason: "agent_config", save: false });
  store.save();
  await runtimeSync.schedule(agent.id, { source: "agent_config" });
  return { ok: true };
}

async function mergeAgentWorktree(agentId, body) {
  const agent = store.agent(agentId);
  if (!agent || agent.status === "deleted")
    throw Object.assign(new Error("agent not found"), { status: 404 });
  if (!agent.worktree) throw Object.assign(new Error("agent has no worktree"), { status: 404 });
  if (host.agentStatus(agent.id) === "working")
    throw Object.assign(new Error("agent 正在运行，等空闲或先暂停"), { status: 409 });
  try {
    const output = mergeWorktree({
      repo: agent.worktree.repo,
      branch: agent.worktree.branch,
      message: String(body.message ?? `merge ${agent.worktree.branch}`),
    });
    log(`[app] merged worktree ${agent.worktree.branch} for ${agent.id}`);
    return { ok: true, output };
  } catch (err) {
    throw Object.assign(new Error(`merge: ${err.message}`), { status: 409 });
  }
}

function staleClaimSubmit(task, agentId, claimEpoch) {
  const planned = planClaimSubmit({ task, agentId, claimEpoch });
  if (!planned.stale) return null;
  writeAudit({
    kind: "stale_claim_submit",
    taskId: task?.id ?? null,
    agentId: agentId ?? null,
    claimEpoch: claimEpoch ?? null,
    reason: planned.reason,
  });
  return {
    task: task ? taskView(task) : null,
    stale: true,
    reason: planned.reason,
  };
}

async function artifactCreatedByAgent({ agentId, roomId, taskId, kind, ref, title, claimEpoch = null }) {
  const agent = store.agent(agentId);
  if (!agent || agent.status === "deleted") throw new Error("agent not found");
  let task = null;
  if (taskId) {
    task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error("task not found"), { status: 404 });
    if (task.roomId && task.roomId !== roomId) {
      throw Object.assign(new Error("artifact task is in another room"), { status: 409 });
    }
    const taskTenant = taskTenantOf(task);
    if (!taskTenant || taskTenant !== agentTenantId(agent)) {
      throw Object.assign(new Error("task not found"), { status: 404 });
    }
    const owns = task.owner === agentId || task.assignee === agentId || task.claim?.agentId === agentId;
    if (!owns) {
      throw Object.assign(new Error("agent is not working on this task"), { status: 403 });
    }
    const stale = staleClaimSubmit(task, agentId, claimEpoch);
    if (stale) return stale;
  }
  // A room-only artifact must point at a real room the agent belongs to; the
  // gateway envelope normally guarantees this, but the callback is also used
  // by scripts/tests.
  if (roomId) {
    const room = store.room(roomId);
    if (!room) throw Object.assign(new Error("room not found"), { status: 404 });
    if (!Array.isArray(room.memberIds) || !room.memberIds.includes(agentId)) {
      throw Object.assign(new Error("agent is not a member of the room"), { status: 403 });
    }
    if (agentTenantId(agent) !== roomTenantId(room)) {
      // Cross-tenant rooms are indistinguishable from missing ones.
      throw Object.assign(new Error("room not found"), { status: 404 });
    }
  }
  const artifact = artifacts.create({
    kind,
    ref,
    title,
    taskId: task?.id ?? null,
    roomId: roomId || null,
    agentId,
    createdBy: agentId,
  });
  if (task) {
    const ids = [...new Set([...(task.artifactIds ?? []), artifact.id])];
    tasks.update(task.id, { artifactIds: ids });
  }
  writeAudit({
    kind: task ? "task_artifact" : "artifact_create",
    artifactId: artifact.id,
    taskId: task?.id ?? null,
    roomId: roomId || null,
    artifactKind: artifact.kind,
    by: agentId,
  });
  return artifact;
}

// CLAIM/RELEASE markers run inside the agent's own turn. A workspace claim is
// persisted, then a follow-up task turn is dispatched so the agent actually
// receives the claimed cwd; the per-agent lane queues it behind the current
// turn. A non-workspace claim stays persistence-only (D3).
async function taskClaimedByAgent({ agentId, roomId, taskId }) {
  const id = String(taskId ?? "").trim();
  const task = id ? tasks.get(id) : null;
  const agent = taskAgent(agentId);
  const room = taskRoom(roomId);
  const workspace = task?.workspaceId ? store.workspace(task.workspaceId) : null;
  const template = getTemplate(agent.templateId) ?? getTemplate(agent.role) ?? getTemplate("generic");
  const dispatchFollowUp = Boolean(task?.workspaceId) && task.status === "pending";
  const planned = planAgentClaim({
    task,
    agent,
    room,
    turnRoomId: roomId,
    graph: buildTaskGraph(tasks.list()),
    agentTenant: agentTenantId(agent),
    roomTenant: roomTenantId(room),
    taskTenant: task ? taskTenantOf(task) : null,
    workspace,
    agentReadOnly: Boolean(template?.readOnly),
  });
  if (planned.error) {
    throw Object.assign(new Error(planned.error.message), {
      status: planned.error.status,
      ...(planned.error.blockers ? { blockers: planned.error.blockers } : {}),
    });
  }
  const updated = tasks.update(planned.taskId, planned.patch);
  // The claim is already persisted; an audit gap must not turn success into a
  // room-visible failure.
  writeAuditBestEffort({
    kind: "task_claim",
    taskId: planned.taskId,
    agentId,
    roomId,
    leaseUntil: updated?.claim?.leaseUntil ?? null,
    by: agentId,
  });
  log(`[app] task claimed by agent ${agentId}: ${planned.taskId}`);
  if (dispatchFollowUp) {
    try {
      await dispatchTask(tasks.get(planned.taskId), "claim");
    } catch (err) {
      writeAuditBestEffort({
        kind: "task_claim_dispatch_error",
        taskId: planned.taskId,
        agentId,
        error: err.message,
      });
    }
  }
  return { task: taskView(tasks.get(planned.taskId)) };
}

async function taskReleasedByAgent({ agentId, roomId, taskId, claimEpoch = null }) {
  const id = String(taskId ?? "").trim();
  const task = id ? tasks.get(id) : null;
  // RELEASE only drops the agent's own claim. A removed or never-claimed task
  // is a no-op, not an error: agents routinely release a task they just
  // finished/assigned, and the workbench owns cancellation/deletion.
  if (!task) return { task: null, noop: true, reason: "not_found" };
  if (!task.claim) return { task: taskView(task), noop: true, reason: "not_claimed" };
  const stale = staleClaimSubmit(task, agentId, claimEpoch);
  if (stale) return stale;
  const agent = taskAgent(agentId);
  const room = taskRoom(roomId);
  const planned = planAgentRelease({
    task,
    agent,
    room,
    turnRoomId: roomId,
    agentTenant: agentTenantId(agent),
    roomTenant: roomTenantId(room),
    taskTenant: task ? taskTenantOf(task) : null,
  });
  if (planned.error) {
    throw Object.assign(new Error(planned.error.message), { status: planned.error.status });
  }
  const updated = tasks.update(planned.taskId, planned.patch);
  writeAuditBestEffort({
    kind: "task_release",
    taskId: planned.taskId,
    agentId,
    roomId,
    by: agentId,
  });
  log(`[app] task released by agent ${agentId}: ${planned.taskId}`);
  return { task: taskView(updated) };
}

async function taskCreatedByAgent({
  agentId,
  roomId,
  title,
  dueAt = null,
  parentId = null,
  acceptance = null,
  kind = null,
  mode = null,
  automation = null,
}) {
  const agent = taskAgent(agentId);
  const room = taskRoom(roomId);
  if (agentTenantId(agent) !== roomTenantId(room)) {
    throw Object.assign(new Error("agent and room are in different tenants"), { status: 409 });
  }
  const ownerCheck = planChildOwner({ ownerId: agentId, room, agent, tenantId: roomTenantId(room) });
  if (ownerCheck.error) {
    throw Object.assign(new Error(ownerCheck.error.message), { status: ownerCheck.error.status });
  }
  const clean = String(title ?? "").trim();
  if (!clean) throw new Error("empty task title");
  const parsedDue = dueAt ? Date.parse(dueAt) : null;
  if (dueAt && !Number.isFinite(parsedDue)) throw new Error("invalid task dueAt");
  let parent = null;
  let depth = 0;
  let normalizedKind = String(kind ?? "task")
    .trim()
    .toLowerCase();
  if (normalizedKind === "work" || !normalizedKind) normalizedKind = "task";
  const requestedParentId = String(parentId ?? "").trim();
  if (requestedParentId) {
    parent = tasks.get(requestedParentId);
    const list = tasks.list();
    const chainDepth = parent ? taskDepth(list, parent.id) : null;
    // A TASK marker may only attach to a parent the acting agent owns, is
    // assigned, created, or whose human manager (admin/creator/agent owner/
    // room owner) can manage. Decompose uses canManageTask on the parent.
    const parentRoom = parent.roomId ? store.room(parent.roomId) : null;
    const parentAgent = parent.owner ? store.agent(parent.owner) : null;
    const actorUser = agent.ownerId
      ? (auth.listUsers().find((item) => item.id === agent.ownerId || item.matrixId === agent.ownerId) ??
        null)
      : null;
    const planned = planParentLink({
      parent,
      chainDepth,
      roomId,
      parentTenant: parent ? taskTenantOf(parent) : null,
      roomTenant: roomTenantId(room),
      kind: normalizedKind,
      actorAgentId: agentId,
      actorUser,
      parentAgent,
      room: parentRoom,
      authEnabled,
    });
    if (planned.error) {
      throw Object.assign(new Error(planned.error.message), { status: planned.error.status });
    }
    depth = planned.depth;
    normalizedKind = planned.kind;
  } else if (normalizedKind === "group") {
    throw Object.assign(new Error("group tasks are derived by decompose, not TASK"), { status: 400 });
  } else if (normalizedKind !== "task" && normalizedKind !== "verify") {
    throw Object.assign(new Error(`bad task kind: ${kind}`), { status: 400 });
  }
  const parentWorkspaceId = parent?.workspaceId ?? null;
  const inheritedWorkspaceMode = inheritWorkspaceMode({
    parentWorkspaceId,
    parentWorkspaceMode: parent?.workspaceMode,
    requestedMode: mode,
  });
  const task = tasks.create({
    title: clean,
    description: `由 ${agentId} 通过 TASK: 标记创建`,
    owner: agentId,
    roomId,
    dueAt: Number.isFinite(parsedDue) ? new Date(parsedDue).toISOString() : null,
    createdBy: agentId,
    parentId: parent?.id ?? null,
    goalId: parent?.goalId ?? null,
    depth,
    acceptance,
    kind: normalizedKind,
    workspaceId: parentWorkspaceId,
    workspaceMode: inheritedWorkspaceMode,
    origin: taskOriginFromAutomation(automation),
  });
  tasks.addCheckpoint(
    task.id,
    `created via TASK by ${agentId}${parent ? ` parent=${parent.id} depth=${depth}` : ""}`,
    agentId,
  );
  const nodeWorkspace = provisionNodeTaskWorkspace(task, {
    ownerId: agent.ownerId ?? agentId,
    tenantId: agent.tenantId ?? store.human.tenantId ?? "default",
  });
  if (nodeWorkspace) log(`[app] task workspace ${task.id}: ${nodeWorkspace.path}`);
  log(`[app] task created by agent ${agentId}: ${task.id} ${clean}`);
  return taskView(tasks.get(task.id));
}

async function taskAssignedByAgent({
  agentId,
  roomId,
  threadId = "main",
  targets = [],
  title,
  dueAt = null,
  dependsOn = [],
  automation = null,
}) {
  const assigner = taskAgent(agentId);
  const room = taskRoom(roomId);
  if (!room.memberIds.includes(agentId)) {
    return { created: [], skipped: [], error: "assigner is not a room member" };
  }
  const cleanTitle = String(title ?? "")
    .trim()
    .slice(0, 200);
  if (!cleanTitle) return { created: [], skipped: [], error: "empty task title" };
  const dependencies = [...new Set((Array.isArray(dependsOn) ? dependsOn : []).map(String))].filter(Boolean);
  try {
    validateDependsOn(dependencies);
  } catch (err) {
    return { created: [], skipped: [], error: err.message };
  }
  for (const id of dependencies) {
    const dependency = tasks.get(id);
    if (!dependency) {
      return { created: [], skipped: [], error: `dependency task not found: ${id}` };
    }
    if (dependency.roomId && dependency.roomId !== roomId) {
      return { created: [], skipped: [], error: `dependency task ${id} is in another room` };
    }
    if (dependency.status === "cancelled") {
      return { created: [], skipped: [], error: `dependency task ${id} is cancelled` };
    }
  }
  // ASSIGN is an immediate handoff. The marker's due is a note only; never
  // let a future due park the task. Human scheduling still uses createTask.
  const effectiveDue = assignedTaskDueAt();
  const dueNote = dueAt ? `；agent 建议 due ${dueAt}（已忽略，立即派发）` : "";
  const created = [];
  const skipped = [];
  for (const id of [...new Set(targets.map(String))]) {
    const target = store.agent(id);
    if (!target || target.status === "deleted") {
      skipped.push({ id, reason: "agent not found" });
      continue;
    }
    if ((target.tenantId ?? "default") !== (assigner.tenantId ?? "default")) {
      skipped.push({ id, reason: "cross-tenant" });
      continue;
    }
    if (!room.memberIds.includes(id)) {
      skipped.push({ id, reason: "not a room member" });
      continue;
    }
    const task = tasks.create({
      title: cleanTitle,
      description: `由 ${assigner.displayName ?? assigner.name} 指派（${threadId}${dueNote}）`,
      owner: id,
      roomId,
      dueAt: effectiveDue,
      createdBy: agentId,
      dependsOn: dependencies,
      origin: taskOriginFromAutomation(automation),
    });
    tasks.addCheckpoint(task.id, `assigned via ASSIGN by ${agentId}`, agentId);
    const nodeWorkspace = provisionNodeTaskWorkspace(task, {
      ownerId: target.ownerId ?? target.id,
      tenantId: target.tenantId ?? store.human.tenantId ?? "default",
    });
    if (nodeWorkspace) log(`[app] task workspace ${task.id}: ${nodeWorkspace.path}`);
    const assignedTask = tasks.get(task.id);
    created.push(taskView(assignedTask));
    // Same eligibility source as claim/scheduler; not-yet-eligible tasks stay
    // pending for a later tick instead of being dispatched half-ready.
    const assignBlockers = claimBlockers(assignedTask, buildTaskGraph(tasks.list()));
    if (assignBlockers.length === 0) {
      try {
        await dispatchTask(assignedTask, `assign:${assigner.name}`);
      } catch (err) {
        tasks.update(task.id, {
          status: "blocked",
          lastError: err.message,
          needsAttention: true,
        });
      }
    }
  }
  log(`[app] task assigned by ${agentId}: ${created.map((task) => task.id).join(",")}`);
  return { created, skipped };
}

async function notifyTaskAssigner(task, ownerId, summary, status = "done") {
  const assigner = task.createdBy;
  if (!assigner || assigner === ownerId || !task.roomId) return;
  const room = store.room(task.roomId);
  if (!room || !room.memberIds.includes(assigner)) return;
  const label =
    status === "done" ? "已完成" : status === "blocked" ? "阻塞" : status === "failed" ? "失败" : status;
  const next =
    status === "done"
      ? "请判定是否需要派发下一任务：需要就用 ASSIGN: @agent <任务标题> | <可选 dueAt>；不需要就明确宣告当前目标完成/暂停。"
      : "请判定下一步：重试、改派、暂停，或明确新的处理方式。";
  const text =
    `@${displayOf(assigner)} 任务 ${task.id}「${task.title}」${label}（${displayOf(ownerId)}）：` +
    `${String(summary ?? "").trim() || "无摘要"}。${next}`;
  await sendControlMessage(
    room.id,
    {
      threadId: "main",
      text,
      mentions: [assigner],
    },
    { event: "task_notify", actor: taskActor(task) },
  );
  writeAudit({
    kind: status === "done" ? "task_done_notify" : "task_status_notify",
    status,
    taskId: task.id,
    ownerId,
    assigner,
    roomId: room.id,
  });
}

function resolveAgentReplyTask({ taskId, agentId, roomId = null, marker }) {
  if (taskId) return { taskId, ambiguous: false };
  const binding = resolveReplyTaskBinding({ tasks: tasks.list(), agentId, roomId, marker });
  if (binding.ambiguous) {
    writeAudit({
      kind: "task_bind_ambiguous",
      agentId,
      roomId,
      marker,
      candidateIds: binding.candidateIds,
    });
    return { taskId: null, ambiguous: true };
  }
  return { taskId: binding.taskId, ambiguous: false };
}

async function taskDoneByAgent({
  taskId,
  agentId,
  roomId = null,
  summary,
  claimEpoch = null,
  automation = null,
}) {
  const binding = resolveAgentReplyTask({ taskId, agentId, roomId, marker: "done" });
  if (!binding.taskId) return null;
  const task = tasks.get(binding.taskId);
  if (!task) return null;
  const stale = staleClaimSubmit(task, agentId, claimEpoch);
  if (stale) return stale;
  if (task.owner && task.owner !== agentId) {
    tasks.addCheckpoint(task.id, `DONE ignored: ${agentId} is not owner`, agentId);
    return null;
  }
  if (task.intervalMinutes > 0 || task.cron) {
    tasks.addCheckpoint(task.id, `agent DONE ignored for recurring task: ${summary}`, agentId);
    return null;
  }
  if (task.status === "done" || task.status === "cancelled") return null;
  tasks.addCheckpoint(task.id, `agent DONE: ${summary}`, agentId);
  const children = tasks.list().filter((item) => item.parentId === task.id);
  const planned = planTaskDone({ task, children });
  let updated = task;
  const release = planTerminalClaimRelease(task);
  const automationOrigin = taskOriginFromAutomation(automation);
  if (planned.patch || task.claim || automationOrigin) {
    updated = tasks.update(task.id, {
      ...(planned.patch ?? {}),
      ...release,
      ...(automationOrigin ? { origin: automationOrigin } : {}),
    });
  }
  writeAudit({
    kind: "task_done_transition",
    taskId: task.id,
    agentId,
    roomId: task.roomId ?? null,
    action: planned.action,
    status: updated?.status ?? task.status,
  });
  // A child completion/block can change its ancestors; recompute bottom-up.
  applyAncestorRollup(task.id, { origin: automationOrigin });
  if (updated && planned.action === "done") {
    try {
      await notifyTaskAssigner(updated, agentId, summary);
    } catch (err) {
      writeAudit({
        kind: "task_done_notify_error",
        taskId: updated.id,
        assigner: updated.createdBy,
        error: String(err),
      });
    }
  }
  if (updated && updated.status === "done") {
    const finalTask = tasks.get(updated.id) ?? updated;
    await experienceObserveTaskOutcome({
      agentId,
      task: finalTask,
      outcome: "done",
      summary,
      triggerKey: `task:${updated.id}:done:${finalTask.updatedAt ?? updated.updatedAt}`,
    });
  }
  return updated ? taskView(updated) : null;
}

async function setTaskStatusByAgent({
  taskId,
  agentId,
  roomId = null,
  summary,
  status,
  marker = status === "failed" ? "fail" : "block",
  claimEpoch = null,
  automation = null,
}) {
  const binding = resolveAgentReplyTask({ taskId, agentId, roomId, marker });
  if (!binding.taskId) return null;
  const task = tasks.get(binding.taskId);
  if (!task) return null;
  const stale = staleClaimSubmit(task, agentId, claimEpoch);
  if (stale) return stale;
  if (task.owner && task.owner !== agentId) {
    tasks.addCheckpoint(task.id, `${status.toUpperCase()} ignored: ${agentId} is not owner`, agentId);
    return null;
  }
  if (task.status === "done" || task.status === "cancelled") return null;
  tasks.addCheckpoint(task.id, `agent ${status.toUpperCase()}: ${summary}`, agentId);
  const release = planTerminalClaimRelease(task);
  const automationOrigin = taskOriginFromAutomation(automation);
  const updated = tasks.update(task.id, {
    status,
    lastError: summary,
    ...release,
    ...(automationOrigin ? { origin: automationOrigin } : {}),
  });
  tasks.reconcileDependencies();
  if (updated) applyAncestorRollup(task.id, { origin: automationOrigin });
  if (updated && status === "blocked") {
    await notifier
      .notify({
        title: `任务阻塞：${updated.title}`,
        text: `${agentId}: ${summary}`,
        severity: "medium",
        actor: taskActor(updated),
        event: "operator_notify",
      })
      .catch(() => {});
  }
  if (updated) {
    try {
      await notifyTaskAssigner(updated, agentId, summary, status);
    } catch (err) {
      writeAudit({
        kind: "task_status_notify_error",
        status,
        taskId: updated.id,
        assigner: updated.createdBy,
        error: String(err),
      });
    }
  }
  if (updated && ["blocked", "failed"].includes(updated.status)) {
    const finalTask = tasks.get(updated.id) ?? updated;
    await experienceObserveTaskOutcome({
      agentId,
      task: finalTask,
      outcome: updated.status,
      summary,
      triggerKey: `task:${updated.id}:${updated.status}:${finalTask.updatedAt ?? updated.updatedAt}`,
    });
  }
  return updated ? taskView(updated) : null;
}

async function taskBlockedByAgent(payload) {
  return setTaskStatusByAgent({ ...payload, status: "blocked", marker: "block" });
}

async function taskAwaitingByAgent({ taskId, agentId, summary }) {
  const task = tasks.get(taskId);
  if (!task) return null;
  if (task.owner && task.owner !== agentId) {
    tasks.addCheckpoint(task.id, `ASK_HUMAN ignored: ${agentId} is not owner`, agentId);
    return null;
  }
  if (["done", "cancelled"].includes(task.status)) return null;
  tasks.addQuestion(task.id, summary, agentId);
  applyAncestorRollup(task.id);
  tasks.addCheckpoint(task.id, `agent ASK_HUMAN: ${summary}`, agentId);
  await notifier
    .notify({
      title: `任务等待人类：${task.title}`,
      text: `${agentId}: ${summary}`,
      severity: "medium",
      actor: taskActor(task),
      event: "operator_notify",
    })
    .catch(() => {});
  return taskView(tasks.get(task.id));
}

async function taskFailedByAgent({
  taskId,
  agentId,
  roomId = null,
  summary,
  claimEpoch = null,
  automation = null,
}) {
  const binding = resolveAgentReplyTask({ taskId, agentId, roomId, marker: "fail" });
  if (!binding.taskId) return null;
  const task = tasks.get(binding.taskId);
  if (!task) return null;
  const stale = staleClaimSubmit(task, agentId, claimEpoch);
  if (stale) return stale;
  if (task.owner && task.owner !== agentId) {
    tasks.addCheckpoint(task.id, `FAIL ignored: ${agentId} is not owner`, agentId);
    return null;
  }
  if (task.status === "done" || task.status === "cancelled") return null;
  tasks.addCheckpoint(task.id, `agent FAIL: ${summary}`, agentId);
  const automationOrigin = taskOriginFromAutomation(automation);
  if (automationOrigin) tasks.update(task.id, { origin: automationOrigin });
  let updated = tasks.scheduleRetry(task.id, summary);
  const release = planTerminalClaimRelease(task);
  if (Object.keys(release).length) updated = tasks.update(task.id, release) ?? updated;
  tasks.reconcileDependencies();
  if (updated) applyAncestorRollup(task.id, { origin: automationOrigin });
  if (updated && (updated.needsAttention || ["blocked", "failed"].includes(updated.status))) {
    await notifier
      .notify({
        title: `任务失败：${updated.title}`,
        text: `${agentId}: ${summary}`,
        severity: "high",
        actor: taskActor(updated),
        event: "operator_notify",
      })
      .catch(() => {});
  }
  if (updated) {
    try {
      await notifyTaskAssigner(updated, agentId, summary, "failed");
    } catch (err) {
      writeAudit({
        kind: "task_status_notify_error",
        status: "failed",
        taskId: updated.id,
        assigner: updated.createdBy,
        error: String(err),
      });
    }
  }
  if (updated && ["blocked", "failed"].includes(updated.status)) {
    const finalTask = tasks.get(updated.id) ?? updated;
    await experienceObserveTaskOutcome({
      agentId,
      task: finalTask,
      outcome: updated.status,
      summary,
      triggerKey: `task:${updated.id}:${updated.status}:${finalTask.updatedAt ?? updated.updatedAt}`,
    });
  }
  return updated ? taskView(updated) : null;
}

function applyAncestorRollup(childId, { includeSelf = false, origin = null } = {}) {
  const list = tasks.list();
  const child = tasks.get(childId);
  const patches = planAncestorRollup({
    tasks: list,
    childId,
    includeSelf,
    tenantOf: (task) => taskTenantOf(task),
    childTenant: taskTenantOf(child),
  });
  for (const item of patches) {
    const updated = tasks.update(item.taskId, {
      ...item.patch,
      ...(origin ? { origin } : {}),
    });
    if (!updated) continue;
    writeAudit({
      kind: "task_rollup",
      taskId: updated.id,
      roomId: updated.roomId ?? null,
      action: item.action,
      status: updated.status,
    });
  }
  return patches;
}

function validateDependsOn(value, selfId = null) {
  if (value === undefined || value === null || value === "") return [];
  if (!Array.isArray(value)) throw Object.assign(new Error("dependsOn must be an array"), { status: 400 });
  const ids = [...new Set(value.map((id) => String(id).trim()).filter(Boolean))];
  const color = new Map();
  const visit = (id) => {
    if (id === selfId) throw Object.assign(new Error("task cannot depend on itself"), { status: 400 });
    if (color.get(id) === "gray") {
      throw Object.assign(new Error(`dependency cycle includes ${id}`), { status: 400 });
    }
    if (color.get(id) === "black") return;
    color.set(id, "gray");
    const task = tasks.get(id);
    if (!task) throw Object.assign(new Error(`dependency not found: ${id}`), { status: 400 });
    for (const next of task.dependsOn ?? []) visit(String(next).trim());
    color.set(id, "black");
  };
  for (const id of ids) visit(id);
  return ids;
}

function provisionNodeTaskWorkspace(task, { ownerId = null, tenantId = null } = {}) {
  const root = workspaceRootFromEnv();
  if (!root || task.workspaceId || Number(task.intervalMinutes) > 0 || task.cron) return null;
  if (task.owner) {
    const owner = store.agent(task.owner);
    if (owner?.hostId && owner.hostId !== "local") return null;
  }
  const path = ensureNodeWorkspaceDir(taskWorkspacePath(root, task.id));
  const result = createFolderWorkspace({
    store,
    path,
    name: task.id,
    taskId: task.id,
    ownerId: ownerId ?? task.createdBy ?? store.human.id,
    tenantId: tenantId ?? store.human.tenantId ?? "default",
  });
  if (result.error) {
    tasks.update(task.id, { status: "cancelled", lastError: `workspace: ${result.error}` });
    throw Object.assign(new Error(`workspace: ${result.error}`), { status: 400 });
  }
  tasks.update(task.id, { workspaceId: result.workspace.id, workspaceMode: task.workspaceMode ?? "rw" });
  return result.workspace;
}

async function createTask(body, user = null) {
  try {
    const parentId = String(body.parentId ?? "").trim();
    const parent = parentId ? tasks.get(parentId) : null;
    const goalIdInput =
      body.goalId !== undefined && body.goalId !== null && String(body.goalId).trim()
        ? String(body.goalId).trim()
        : null;
    const goalId = body.goalId !== undefined ? goalIdInput : (parent?.goalId ?? null);
    const goal = goalId ? goals.get(goalId) : null;
    if (goalId && !goalVisible(goal, user)) {
      throw Object.assign(new Error("goal not found"), { status: 404 });
    }
    if (goal && authEnabled && user && !goalCanManage(goal, user)) {
      throw Object.assign(new Error("cannot add tasks to this goal"), { status: 403 });
    }
    // A child inherits the parent room unless the caller supplies the same one.
    const room = body.roomId ? taskRoom(body.roomId) : parent?.roomId ? taskRoom(parent.roomId) : null;
    const owner = body.owner ? taskAgent(body.owner) : null;
    const tenantCheck = planTaskTenantAccess({
      user,
      room,
      owner,
      taskTenant: parent ? taskTenantOf(parent) : null,
      authEnabled,
    });
    if (tenantCheck.error) {
      throw Object.assign(new Error(tenantCheck.error.message), { status: tenantCheck.error.status });
    }
    if (owner && room && !room.memberIds.includes(owner.id)) {
      throw Object.assign(new Error("owner is not a member of the room"), { status: 400 });
    }
    if (owner && room && agentTenantId(owner) !== roomTenantId(room)) {
      throw Object.assign(new Error("owner and room are in different tenants"), { status: 409 });
    }
    let kind = String(body.kind ?? "task")
      .trim()
      .toLowerCase();
    if (!kind || kind === "work") kind = "task";
    if (kind === "group") {
      throw Object.assign(new Error("group tasks are derived by decompose"), { status: 400 });
    }
    if (kind !== "task" && kind !== "verify") {
      throw Object.assign(new Error(`bad task kind: ${body.kind}`), { status: 400 });
    }
    let depth = 0;
    if (parentId) {
      const list = tasks.list();
      const planned = planParentLink({
        parent,
        chainDepth: parent ? taskDepth(list, parent.id) : null,
        roomId: room?.id ?? null,
        parentTenant: parent ? taskTenantOf(parent) : null,
        roomTenant: room ? roomTenantId(room) : null,
        kind,
        actorUser: user,
        parentAgent: parent?.owner ? store.agent(parent.owner) : null,
        room: parent?.roomId ? store.room(parent.roomId) : null,
        authEnabled,
      });
      if (planned.error) {
        throw Object.assign(new Error(planned.error.message), { status: planned.error.status });
      }
      depth = planned.depth;
      kind = planned.kind;
    }
    const dependsOn = validateDependsOn(body.dependsOn);
    const workspaceInput =
      body.workspace && typeof body.workspace === "object" && !Array.isArray(body.workspace)
        ? body.workspace
        : null;
    const requestedWorkspaceId = String(body.workspaceId ?? "").trim() || null;
    const workspaceModeInput =
      body.workspaceMode === undefined ? "rw" : String(body.workspaceMode).trim().toLowerCase();
    if (!["rw", "ro"].includes(workspaceModeInput)) {
      throw Object.assign(new Error('workspaceMode must be "rw" or "ro"'), { status: 400 });
    }
    if (requestedWorkspaceId && workspaceInput) {
      throw Object.assign(new Error("use workspaceId or workspace, not both"), { status: 400 });
    }
    if ((requestedWorkspaceId || workspaceInput) && (Number(body.intervalMinutes) > 0 || body.cron)) {
      throw Object.assign(new Error("recurring tasks cannot bind a workspace"), { status: 400 });
    }
    let existingWorkspace = null;
    if (requestedWorkspaceId) {
      existingWorkspace = store.workspace(requestedWorkspaceId);
      const tenantId = user?.tenantId ?? store.human.tenantId;
      if (!existingWorkspace || (existingWorkspace.tenantId && existingWorkspace.tenantId !== tenantId)) {
        throw Object.assign(new Error("workspace not found"), { status: 404 });
      }
      const bindError = workspaceBindBlocker({ workspace: existingWorkspace, dataDir, tenantId });
      if (bindError) {
        throw Object.assign(new Error(`workspace: ${bindError}`), { status: 400 });
      }
    }
    if (workspaceInput) {
      const provider = String(workspaceInput.provider ?? "")
        .trim()
        .toLowerCase();
      if (provider !== "git" && provider !== "folder" && provider !== "orca") {
        throw Object.assign(new Error("workspace.provider must be git, folder or orca"), {
          status: 400,
        });
      }
      if (provider === "folder" && !String(workspaceInput.path ?? "").trim()) {
        throw Object.assign(new Error("workspace.path required"), { status: 400 });
      }
      if (provider !== "folder" && !String(workspaceInput.repoPath ?? "").trim()) {
        throw Object.assign(new Error("workspace.repoPath required"), { status: 400 });
      }
    }
    const task = tasks.create({
      title: body.title,
      description: body.description,
      owner: body.owner,
      roomId: room?.id ?? null,
      dueAt: body.dueAt,
      intervalMinutes: body.intervalMinutes,
      cron: body.cron,
      timezone: body.timezone,
      maxRetries: body.maxRetries,
      retryBackoffMinutes: body.retryBackoffMinutes,
      priority: body.priority,
      dependsOn,
      parentId: parent?.id ?? null,
      goalId,
      depth,
      acceptance: body.acceptance ?? null,
      kind,
      createdBy: user?.id ?? store.human.id,
    });
    let workspace = existingWorkspace;
    if (workspaceInput) {
      const ownerId = user?.id ?? store.human.id;
      const tenantId = user?.tenantId ?? store.human.tenantId;
      const provider = String(workspaceInput.provider).toLowerCase();
      const workspaceResult =
        provider === "git"
          ? createGitWorkspace({
              store,
              repoPath: workspaceInput.repoPath,
              base: workspaceInput.base ?? "HEAD",
              taskId: task.id,
              label: workspaceInput.name ?? task.id,
              rootDir: worktreesDir,
              ownerId,
              tenantId,
            })
          : provider === "folder"
            ? createFolderWorkspace({
                store,
                path: workspaceInput.path,
                name: workspaceInput.name ?? task.id,
                taskId: task.id,
                ownerId,
                tenantId,
              })
            : createOrcaWorkspace({
                store,
                repoPath: workspaceInput.repoPath,
                base: workspaceInput.base ?? "HEAD",
                taskId: task.id,
                label: workspaceInput.name ?? task.id,
                ownerId,
                tenantId,
              });
      if (workspaceResult.error) {
        tasks.update(task.id, {
          status: "cancelled",
          lastError: `workspace: ${workspaceResult.error}`,
        });
        throw Object.assign(new Error(`workspace: ${workspaceResult.error}`), { status: 400 });
      }
      workspace = workspaceResult.workspace;
    }
    if (!workspace && !workspaceInput && !requestedWorkspaceId) {
      workspace = provisionNodeTaskWorkspace(task, {
        ownerId: user?.id ?? store.human.id,
        tenantId: user?.tenantId ?? store.human.tenantId,
      });
    }
    if (workspace) {
      tasks.update(task.id, { workspaceId: workspace.id, workspaceMode: workspaceModeInput });
    }
    tasks.reconcileDependencies();
    return {
      ...taskView(tasks.get(task.id)),
      workspace: workspace ? { ...workspace } : null,
    };
  } catch (err) {
    if (err.status) throw err;
    throw Object.assign(new Error(err.message), { status: 400 });
  }
}

async function updateTask(taskId, body, user = null) {
  try {
    const current = tasks.get(taskId);
    if (!current) throw Object.assign(new Error("task not found"), { status: 404 });
    const currentAgent = current.owner ? store.agent(current.owner) : null;
    const currentRoom = current.roomId ? store.room(current.roomId) : null;
    if (
      !canManageTask({
        user,
        task: current,
        agent: currentAgent,
        room: currentRoom,
        authEnabled,
      })
    ) {
      throw Object.assign(
        new Error("only the creator, agent owner, room owner or an admin can edit this task"),
        { status: 403 },
      );
    }
    // Strict PATCH surface: state/verification/claim/artifact/provenance and
    // internal bookkeeping are only writable through their dedicated routes.
    const patchPlan = planTaskPatch({ body, task: current });
    if (patchPlan.error) {
      throw Object.assign(new Error(patchPlan.error.message), { status: patchPlan.error.status });
    }
    if (patchPlan.patch.workspaceId) {
      const workspace = store.workspace(String(patchPlan.patch.workspaceId));
      const tenantId = user?.tenantId ?? store.human.tenantId;
      if (!workspace || (workspace.tenantId && workspace.tenantId !== tenantId)) {
        throw Object.assign(new Error("workspace not found"), { status: 404 });
      }
      const bindError = workspaceBindBlocker({ workspace, dataDir, tenantId });
      if (bindError) {
        throw Object.assign(new Error(`workspace: ${bindError}`), { status: 400 });
      }
    }
    const taskTenant = taskTenantOf(current);
    const taskTenantCheck = planTaskTenantAccess({ user, taskTenant, authEnabled });
    if (taskTenantCheck.error) {
      throw Object.assign(new Error(taskTenantCheck.error.message), { status: taskTenantCheck.error.status });
    }
    if ((body.owner === "" || body.owner === null) && current.owner) {
      throw Object.assign(new Error("owner cannot be cleared"), { status: 400 });
    }
    if (body.roomId === "") {
      throw Object.assign(new Error("room cannot be cleared"), { status: 400 });
    }
    const owner =
      body.owner !== undefined ? taskAgent(body.owner) : current.owner ? store.agent(current.owner) : null;
    // A roomless task being re-parented inherits the new parent's room, the
    // same way createTask does; otherwise it can never be claimed.
    const requestedParentId =
      body.parentId !== undefined && body.parentId !== null && String(body.parentId).trim()
        ? String(body.parentId).trim()
        : null;
    const requestedParent = requestedParentId ? tasks.get(requestedParentId) : null;
    const room =
      body.roomId !== undefined
        ? taskRoom(body.roomId)
        : current.roomId
          ? store.room(current.roomId)
          : requestedParent?.roomId
            ? store.room(requestedParent.roomId)
            : null;
    const targetTenantCheck = planTaskTenantAccess({ user, room, owner, authEnabled });
    if (targetTenantCheck.error) {
      throw Object.assign(new Error(targetTenantCheck.error.message), {
        status: targetTenantCheck.error.status,
      });
    }
    if (room && authEnabled && user && !canAccessRoom(user, room)) {
      throw Object.assign(new Error("no access to target room"), { status: 403 });
    }
    if (owner && authEnabled && user && !canSeeAgent(user, owner)) {
      throw Object.assign(new Error("no access to target agent"), { status: 403 });
    }
    if (owner && room && !room.memberIds.includes(owner.id)) {
      throw Object.assign(new Error("owner is not a member of the room"), { status: 400 });
    }
    if (owner && room && agentTenantId(owner) !== roomTenantId(room)) {
      throw Object.assign(new Error("owner and room are in different tenants"), { status: 409 });
    }
    const patch = { ...patchPlan.patch };
    const previousGoalId = current.goalId ?? null;
    if (patch.goalId !== undefined) {
      const nextGoalId =
        patch.goalId === null || patch.goalId === "" ? null : String(patch.goalId).trim() || null;
      const goal = nextGoalId ? goals.get(nextGoalId) : null;
      if (nextGoalId && !goalVisible(goal, user)) {
        throw Object.assign(new Error("goal not found"), { status: 404 });
      }
      if (goal && authEnabled && user && !goalCanManage(goal, user)) {
        throw Object.assign(new Error("cannot assign this goal"), { status: 403 });
      }
      patch.goalId = nextGoalId;
    }
    // Changing the owner must not leave the old owner's live claim/assignee
    // behind: it would block everybody else while the old claimant can no
    // longer DONE.
    const ownerChange = planTaskOwnerChange({ task: current, ownerId: patch.owner });
    if (ownerChange.changed) Object.assign(patch, ownerChange.patch);
    if (patch.roomId !== undefined && patch.roomId !== current.roomId) {
      // Rebinding invalidates dedicated-room provenance; a shared room must
      // never inherit the old task's archive permission.
      patch.roomProvisioned = false;
    }
    if (patch.parentId !== undefined) {
      const parentId =
        patch.parentId === null || patch.parentId === "" ? null : String(patch.parentId).trim();
      if (!parentId) {
        // A root task is depth 0; never trust a caller-supplied depth.
        patch.depth = 0;
      } else {
        if (parentId === taskId) {
          throw Object.assign(new Error("task cannot be its own parent"), { status: 409 });
        }
        const changed = parentId !== (current.parentId ?? null);
        if (changed) {
          const hasChildren = tasks.list().some((item) => item.parentId === current.id);
          if (hasChildren) {
            throw Object.assign(new Error("re-parenting a task with children is not supported"), {
              status: 409,
            });
          }
        }
        const list = tasks.list();
        const parent = tasks.get(parentId);
        const parentTenantCheck = planTaskTenantAccess({
          user,
          taskTenant: parent ? taskTenantOf(parent) : null,
          authEnabled,
        });
        if (parentTenantCheck.error) {
          throw Object.assign(new Error(parentTenantCheck.error.message), {
            status: parentTenantCheck.error.status,
          });
        }
        if (
          changed &&
          parent &&
          !canManageTask({
            user,
            task: parent,
            agent: parent.owner ? store.agent(parent.owner) : null,
            room: parent.roomId ? store.room(parent.roomId) : null,
            authEnabled,
          })
        ) {
          throw Object.assign(new Error("parent task is managed by another owner"), { status: 403 });
        }
        const chain = parent ? ancestorsOf(list, parentId) : [];
        if (parent && (chain.includes(taskId) || parentId === taskId)) {
          throw Object.assign(new Error("parent link would create an ancestor cycle"), { status: 409 });
        }
        const planned = planParentLink({
          parent,
          childId: taskId,
          ancestors: chain,
          chainDepth: parent ? taskDepth(list, parentId) : null,
          roomId: patch.roomId !== undefined ? patch.roomId : current.roomId,
          parentTenant: parent ? taskTenantOf(parent) : null,
          roomTenant: room ? roomTenantId(room) : null,
          kind: current.kind,
          actorUser: user,
          parentAgent: parent?.owner ? store.agent(parent.owner) : null,
          room: parent?.roomId ? store.room(parent.roomId) : null,
          authEnabled,
        });
        if (planned.error) {
          throw Object.assign(new Error(planned.error.message), { status: planned.error.status });
        }
        patch.depth = planned.depth;
        if (patch.roomId === undefined && !current.roomId && room?.id) {
          patch.roomId = room.id;
          patch.roomProvisioned = false;
        }
      }
    } else if (patch.roomId !== undefined && current.parentId) {
      // Moving a child to another room must keep it in the parent's room.
      const list = tasks.list();
      const parent = tasks.get(current.parentId);
      const planned = planParentLink({
        parent,
        childId: taskId,
        ancestors: parent ? ancestorsOf(list, parent.id) : [],
        chainDepth: parent ? taskDepth(list, parent.id) : null,
        roomId: patch.roomId,
        parentTenant: parent ? taskTenantOf(parent) : null,
        roomTenant: room ? roomTenantId(room) : null,
        kind: current.kind,
        actorUser: user,
        parentAgent: parent?.owner ? store.agent(parent.owner) : null,
        room: parent?.roomId ? store.room(parent.roomId) : null,
        authEnabled,
      });
      if (planned.error) {
        throw Object.assign(new Error(planned.error.message), { status: planned.error.status });
      }
    }
    if (patch.dependsOn !== undefined) validateDependsOn(patch.dependsOn, taskId);
    if (patch.status !== undefined) {
      if (!["pending", "awaiting", "blocked", "cancelled", "done"].includes(patch.status)) {
        throw Object.assign(new Error("status must be changed by an agent callback or a dedicated route"), {
          status: 400,
        });
      }
      if (patch.status === "done") {
        const children = tasks.list().filter((item) => item.parentId === current.id);
        // Validate the acceptance that will exist after this patch, not the
        // pre-patch value: {acceptance, status:"done"} must not sneak an
        // unverified acceptance in through one update.
        const effective = {
          ...current,
          acceptance: patch.acceptance !== undefined ? patch.acceptance : current.acceptance,
        };
        const planned = planManualDone({ task: effective, children });
        if (planned.error) {
          throw Object.assign(new Error(planned.error.message), {
            status: planned.error.status,
            ...(planned.error.waitingOnChildren
              ? { waitingOnChildren: planned.error.waitingOnChildren }
              : {}),
            ...(planned.error.cancelledChildren
              ? { cancelledChildren: planned.error.cancelledChildren }
              : {}),
          });
        }
      }
      if (["awaiting", "done", "cancelled"].includes(patch.status)) {
        // Entering verification or a terminal state must not keep the worker's
        // claim/assignee.
        patch.claim = null;
        patch.assignee = null;
      }
      // A manual status change away from blocked ends any verification block;
      // the explicit blocked state keeps its source marker.
      if (patch.status !== "blocked") patch.verificationFailed = false;
      // Returning a task to pending is a reset: a stale block reason must not
      // survive and confuse the next roll-up/attention pass.
      if (patch.status === "pending") patch.lastError = null;
    }
    const statusBefore = current.status;
    const parentBefore = current.parentId ?? null;
    const task = tasks.update(taskId, patch);
    if (!task) throw Object.assign(new Error("task not found"), { status: 404 });
    if (previousGoalId !== (task.goalId ?? null)) {
      if (previousGoalId) goals.noteTaskActivity(previousGoalId, tasks.list());
      if (task.goalId) goals.noteTaskActivity(task.goalId, tasks.list());
    }
    tasks.reconcileDependencies();
    if (patch.status !== undefined && task.status !== statusBefore) applyAncestorRollup(task.id);
    const parentAfter = task.parentId ?? null;
    if (parentAfter !== parentBefore) {
      // Re-parenting changes both trees: the new parent chain must see the
      // child, and the old parent may have lost its last child.
      applyAncestorRollup(task.id);
      if (parentBefore) applyAncestorRollup(parentBefore, { includeSelf: true });
    }
    return taskView(task);
  } catch (err) {
    if (err.status) throw err;
    throw Object.assign(new Error(err.message), { status: 400 });
  }
}

async function addTaskCheckpoint(taskId, body, user = null) {
  try {
    const current = tasks.get(taskId);
    if (!current) throw Object.assign(new Error("task not found"), { status: 404 });
    // Defense in depth on top of the global task guard: cross-tenant writes
    // are 404 even for an admin who bypasses canManageTask.
    requireTaskWriteVisible(current, user);
    const agent = current.owner ? store.agent(current.owner) : null;
    const room = current.roomId ? store.room(current.roomId) : null;
    if (!canManageTask({ user, task: current, agent, room, authEnabled })) {
      throw Object.assign(
        new Error("only the creator, agent owner, room owner or an admin can checkpoint this task"),
        { status: 403 },
      );
    }
    const task = tasks.addCheckpoint(taskId, body.text, user?.id ?? store.human.id);
    if (!task) throw Object.assign(new Error("task not found"), { status: 404 });
    return taskView(task);
  } catch (err) {
    if (err.status) throw err;
    throw Object.assign(new Error(err.message), { status: 400 });
  }
}

function blockTaskForOwner(task, reason) {
  tasks.update(task.id, {
    status: "blocked",
    blockedReason: "owner",
    lastError: reason,
    needsAttention: true,
  });
  tasks.addCheckpoint(task.id, reason, "scheduler");
  tasks.reconcileDependencies();
}

async function dispatchTask(task, by = "human") {
  // One eligibility source for dependencies/kind/children/room/parent. Status
  // and an existing claim are excluded because dispatch is what turns a
  // pending or manually unblocked task active (and claim dispatches after it
  // writes its own claim).
  const blockers = claimBlockers(task, buildTaskGraph(tasks.list())).filter(
    (blocker) => !["status", "claim", "workspace_busy", "agent_has_active_claim"].includes(blocker.code),
  );
  if (blockers.length) {
    throw Object.assign(new Error(blockers[0].message), { status: 409, blockers });
  }
  const room = taskRoom(task.roomId);
  const owner = taskAgent(task.owner);
  const remoteOwner = Boolean(owner?.remote);
  if (!remoteOwner && owner?.hostId && owner.hostId !== "local") {
    if (String(owner.hostId).startsWith("peer:")) {
      const peer = peerStore.get(String(owner.hostId).slice("peer:".length));
      if (!peer || peer.status !== "active") {
        blockTaskForOwner(task, "owner peer offline");
        applyAncestorRollup(task.id);
        throw Object.assign(new Error("owner peer offline"), { status: 409 });
      }
    } else if (String(owner.hostId).startsWith("org:")) {
      const targetHostId = String(owner.hostId).slice("org:".length);
      const probe = await probeOrgHostExec(targetHostId);
      if (!probe.online) {
        blockTaskForOwner(task, "owner org host offline");
        applyAncestorRollup(task.id);
        throw Object.assign(new Error("owner org host offline"), { status: 409 });
      }
      if (!probe.remoteExecution) {
        blockTaskForOwner(task, "owner org host remote execution disabled");
        applyAncestorRollup(task.id);
        throw Object.assign(new Error("owner org host remote execution is disabled"), { status: 409 });
      }
    } else {
      const ownerHost = hosts.get(owner.hostId);
      if (!ownerHost || ownerHost.status !== "online") {
        blockTaskForOwner(task, "owner host offline");
        applyAncestorRollup(task.id);
        throw Object.assign(new Error("owner host offline"), { status: 409 });
      }
    }
  }
  if (!remoteOwner && owner?.status === "paused") {
    // Keep recovered/pending work pending while its owner is paused so a
    // temporary pause does not become a blocked task after a restart.
    throw Object.assign(new Error("owner 已暂停，先恢复再派发"), { status: 409 });
  }
  const runtimeStatus =
    !remoteOwner && owner && (!owner.hostId || owner.hostId === "local")
      ? host.agentStatus?.(owner.id)
      : null;
  if (!remoteOwner && (runtimeStatus === "offline" || runtimeStatus === "paused")) {
    blockTaskForOwner(task, `owner ${runtimeStatus}`);
    throw Object.assign(new Error(`owner ${runtimeStatus}`), { status: 409 });
  }
  const workspace = task.workspaceId ? store.workspace(task.workspaceId) : null;
  const workspaceError = workspace
    ? workspaceBindBlocker({ workspace, dataDir, tenantId: store.human.tenantId })
    : null;
  const ownerTemplate = owner
    ? (getTemplate(owner.templateId) ?? getTemplate(owner.role) ?? getTemplate("generic"))
    : null;
  const planned = planTaskDispatch({
    task,
    ownerAgent: owner,
    ownerReadOnly: Boolean(ownerTemplate?.readOnly) && !owner?.fullAccess,
    ownerHostId: owner?.hostId ?? "local",
    workspace: workspaceError ? null : workspace,
    tasks: tasks.list(),
  });
  if (planned.blocker) {
    const transient =
      planned.blocker.code === "workspace_busy" ||
      planned.blocker.code === "agent_has_active_claim" ||
      planned.blocker.code === "owner_missing";
    const patch = transient
      ? { blockedReason: planned.blocker.code, needsAttention: true }
      : {
          status: "blocked",
          blockedReason: planned.blocker.code,
          needsAttention: true,
          lastError: planned.blocker.message,
        };
    const changed = task.blockedReason !== planned.blocker.code || !task.needsAttention;
    tasks.update(task.id, patch);
    if (changed) {
      writeAudit({
        kind: "task_dispatch_blocked",
        taskId: task.id,
        agentId: owner?.id ?? null,
        roomId: task.roomId ?? null,
        workspaceId: task.workspaceId ?? null,
        reason: planned.blocker.code,
        message: planned.blocker.message,
      });
    }
    throw Object.assign(new Error(planned.blocker.message), {
      status: 409,
      blockers: planned.blockers ?? [planned.blocker],
    });
  }
  if (planned.claim) {
    tasks.update(task.id, {
      claim: planned.claim,
      assignee: planned.assignee,
      claimEpoch: planned.claimEpoch,
      blockedReason: null,
      needsAttention: false,
    });
  } else if (task.blockedReason || task.needsAttention) {
    tasks.update(task.id, { blockedReason: null, needsAttention: false });
  }
  const mention = owner ? `@${owner.displayName} ` : "";
  const repeat = task.intervalMinutes > 0 || Boolean(task.cron);
  let text = repeat
    ? `任务到期：${task.title}\n${task.description || ""}\n${mention}这是重复任务，按内容汇报即可，不要 DONE。`
    : `任务到期：${task.title}\n${task.description || ""}\n${mention}请接手；完成后把任务标记为 done。`;
  const linkedGoal = task.goalId ? goals.get(task.goalId) : null;
  if (linkedGoal) {
    text += `\n\n关联目标：${linkedGoal.title}（${linkedGoal.id}）`;
    if (linkedGoal.acceptance) text += `\n目标验收标准：${linkedGoal.acceptance}`;
  }
  tasks.dispatch(task.id, by);
  try {
    const actor = taskActor(task);
    const payload = {
      threadId: "main",
      text: withActorLine(text, actor),
      mentions: owner ? [owner.id] : [],
    };
    // Recurring tasks must not carry taskId: the prompt would tell the agent
    // to reply DONE and end the recurrence after the first report.
    if (!repeat) {
      payload.taskId = task.id;
      payload.taskOwner = task.owner;
    }
    const sent = await sendControlMessage(room.id, payload, {
      event: "task_dispatch",
      actor,
    });
    log(`[app] task dispatched ${task.id} room=${room.id}`);
    writeAudit({
      kind: "task_dispatch",
      taskId: task.id,
      agentId: task.owner ?? null,
      roomId: room.id,
      eventId: sent.eventId,
      status: tasks.get(task.id)?.status ?? null,
    });
    return { task: taskView(tasks.get(task.id)), eventId: sent.eventId };
  } catch (err) {
    tasks.scheduleRetry(task.id, `dispatch failed: ${err.message}`);
    tasks.reconcileDependencies();
    applyAncestorRollup(task.id);
    writeAudit({
      kind: "task_dispatch_error",
      taskId: task.id,
      agentId: task.owner ?? null,
      roomId: room.id,
      error: err.message,
    });
    throw Object.assign(new Error(`task dispatch failed: ${err.message}`), { status: 502 });
  }
}

async function retryTaskById(taskId, by, user = null) {
  const task = tasks.get(taskId);
  if (!task) throw Object.assign(new Error("task not found"), { status: 404 });
  requireTaskWriteVisible(task, user);
  if (
    !canManageTask({
      user,
      task,
      agent: task.owner ? store.agent(task.owner) : null,
      room: task.roomId ? store.room(task.roomId) : null,
      authEnabled,
    })
  ) {
    throw Object.assign(new Error("not allowed to retry this task"), { status: 403 });
  }
  if (!["failed", "blocked", "cancelled"].includes(task.status)) {
    throw Object.assign(new Error(`任务状态为 ${task.status}，不能重试`), { status: 409 });
  }
  tasks.update(taskId, planTaskRetryReset());
  applyAncestorRollup(taskId);
  return dispatchTaskById(taskId, by, user);
}

async function dispatchTaskById(taskId, by, user = null) {
  const task = tasks.get(taskId);
  if (!task) throw Object.assign(new Error("task not found"), { status: 404 });
  requireTaskWriteVisible(task, user);
  if (
    !canManageTask({
      user,
      task,
      agent: task.owner ? store.agent(task.owner) : null,
      room: task.roomId ? store.room(task.roomId) : null,
      authEnabled,
    })
  ) {
    throw Object.assign(new Error("not allowed to dispatch this task"), { status: 403 });
  }
  if (!["pending", "blocked"].includes(task.status))
    throw Object.assign(new Error(`任务状态为 ${task.status}，不能重复派发`), { status: 409 });
  return dispatchTask(task, by);
}

async function claimTaskById(taskId, body, user = null) {
  const task = tasks.get(taskId);
  if (!task) throw Object.assign(new Error("task not found"), { status: 404 });
  requireTaskWriteVisible(task, user);
  const currentAgent = task.owner ? store.agent(task.owner) : null;
  const room = task.roomId ? store.room(task.roomId) : null;
  if (
    !canManageTask({
      user,
      task,
      agent: currentAgent,
      room,
      authEnabled,
    })
  ) {
    throw Object.assign(
      new Error("only the creator, agent owner, room owner or an admin can claim this task"),
      { status: 403 },
    );
  }
  const agentId = String(body?.agentId ?? "").trim();
  if (!agentId) throw Object.assign(new Error("agentId required"), { status: 400 });
  const agent = store.agent(agentId);
  if (!agent || agent.status === "deleted") {
    throw Object.assign(new Error("agent not found"), { status: 400 });
  }
  if (authEnabled && user && !canSeeAgent(user, agent)) {
    throw Object.assign(new Error("no access to target agent"), { status: 403 });
  }
  const taskTenant = taskTenantOf(task);
  if (taskTenant && agentTenantId(agent) !== taskTenant) {
    // Cross-tenant agents are indistinguishable from missing ones.
    throw Object.assign(new Error("agent not found"), { status: 404 });
  }
  if (room && agentTenantId(agent) !== roomTenantId(room)) {
    throw Object.assign(new Error("agent not found"), { status: 404 });
  }
  if (task.owner && task.owner !== agentId) {
    throw Object.assign(new Error(`task is owned by ${task.owner}`), { status: 409 });
  }
  if (task.roomId && !room) {
    throw Object.assign(new Error("task room is missing"), { status: 409 });
  }
  if (room && !room.memberIds.includes(agentId)) {
    throw Object.assign(new Error("agent is not a member of the task room"), { status: 400 });
  }
  if (body?.ttlMs !== undefined && body?.ttlMs !== null) {
    const ttl = Number(body.ttlMs);
    if (!Number.isFinite(ttl) || ttl <= 0) {
      throw Object.assign(new Error("ttlMs must be positive"), { status: 400 });
    }
  }
  const workspace = task.workspaceId ? store.workspace(task.workspaceId) : null;
  if (task.workspaceId && !workspace) {
    throw Object.assign(new Error("workspace not found"), { status: 409 });
  }
  if (workspace) {
    const bindError = workspaceBindBlocker({
      workspace,
      dataDir,
      tenantId: user?.tenantId ?? store.human.tenantId,
    });
    if (bindError) {
      throw Object.assign(new Error(`workspace: ${bindError}`), { status: 409 });
    }
  }
  const agentTemplate = getTemplate(agent.templateId) ?? getTemplate(agent.role) ?? getTemplate("generic");
  if (task.workspaceId && task.workspaceMode === "rw" && agentTemplate?.readOnly && !agent.fullAccess) {
    throw Object.assign(new Error("read-only agents cannot claim rw work"), { status: 409 });
  }
  // Single eligibility source over the FULL ledger. This rejects group/verify
  // tasks, unfinished children, missing rooms, unmet dependencies, and
  // missing/terminal parents; a visible-graph call would leak/misjudge hidden
  // children.
  const blockers = claimBlockers(task, buildTaskGraph(tasks.list()), { allowAgentId: agentId });
  if (blockers.length) {
    throw Object.assign(new Error(blockers[0].message), { status: 409, blockers });
  }
  const claimed = claimTask(task, agentId, {
    allowRenew: true,
    workspaceId: task.workspaceId ?? null,
    mode: task.workspaceMode,
    ...(body?.ttlMs === undefined || body?.ttlMs === null ? {} : { ttlMs: body.ttlMs }),
  });
  if (claimed.error) {
    throw Object.assign(new Error(claimed.error), { status: 409 });
  }
  const patch = {
    assignee: claimed.task.assignee,
    claim: claimed.task.claim,
    claimEpoch: claimed.task.claimEpoch,
  };
  if (!task.owner) patch.owner = agentId;
  const updated = tasks.update(taskId, patch);
  writeAudit({
    kind: "task_claim",
    taskId,
    agentId,
    roomId: task.roomId ?? null,
    leaseUntil: claimed.task.claim.leaseUntil,
    workspaceId: claimed.task.claim.workspaceId,
    mode: claimed.task.claim.mode,
    claimEpoch: claimed.task.claim.epoch,
    by: user?.id ?? "local",
  });
  try {
    const dispatched = await dispatchTask(updated, "claim");
    return {
      task: taskView(tasks.get(taskId)),
      workspace: workspace ? { ...workspace } : null,
      dispatched: true,
      eventId: dispatched.eventId,
    };
  } catch (err) {
    // The claim persists even when the wake-up fails; surface both the error
    // and the current task so the caller can retry or release.
    throw Object.assign(new Error(err.message), {
      status: err.status ?? 502,
      task: taskView(tasks.get(taskId)),
    });
  }
}

async function releaseTaskById(taskId, body, user = null) {
  const task = tasks.get(taskId);
  if (!task) throw Object.assign(new Error("task not found"), { status: 404 });
  if (authEnabled && !taskVisible(user, task)) {
    throw Object.assign(new Error("task not found"), { status: 404 });
  }
  const tenantCheck = planTaskTenantAccess({ user, taskTenant: taskTenantOf(task), authEnabled });
  if (tenantCheck.error) {
    throw Object.assign(new Error(tenantCheck.error.message), { status: tenantCheck.error.status });
  }
  const claimAgent = task.claim?.agentId ? store.agent(task.claim.agentId) : null;
  // The claimant agent's human owner may release for it; planTaskRelease then
  // needs the admin bypass or it would reject a non-claimant id.
  const ownsClaimant = Boolean(claimAgent?.ownerId && user && claimAgent.ownerId === user.id);
  const canRelease =
    canManageTask({
      user,
      task,
      agent: task.owner ? store.agent(task.owner) : null,
      room: task.roomId ? store.room(task.roomId) : null,
      authEnabled,
    }) || ownsClaimant;
  if (!canRelease) {
    throw Object.assign(new Error("not allowed to release this task"), { status: 403 });
  }
  const planned = planTaskRelease({
    task,
    agentId: body?.agentId,
    // canRelease already authorized this human (admin, task manager, or the
    // claimant's owner); let that authorization bypass the claimant check.
    isAdmin: true,
  });
  if (planned.error) {
    throw Object.assign(new Error(planned.error.message), { status: planned.error.status });
  }
  const updated = tasks.update(taskId, planned.patch);
  writeAudit({
    kind: "task_release",
    taskId,
    agentId: task.claim?.agentId ?? null,
    roomId: task.roomId ?? null,
    by: user?.id ?? "local",
  });
  return { task: taskView(updated) };
}

function taskManageGate(task, user, verb) {
  const agent = task.owner ? store.agent(task.owner) : null;
  const room = task.roomId ? store.room(task.roomId) : null;
  if (!canManageTask({ user, task, agent, room, authEnabled })) {
    throw Object.assign(
      new Error(`only the creator, agent owner, room owner or an admin can ${verb} this task`),
      {
        status: 403,
      },
    );
  }
}

/**
 * Tenant/visibility gate for task write routes that otherwise only check
 * canManageTask (admins bypass that). Cross-tenant resources are 404, not 403,
 * so a tenant-B admin cannot probe or wake tenant-A tasks.
 */
function requireTaskWriteVisible(task, user) {
  if (!authEnabled) return;
  if (!taskVisible(user, task)) {
    throw Object.assign(new Error("task not found"), { status: 404 });
  }
  const tenantCheck = planTaskTenantAccess({
    user,
    taskTenant: taskTenantOf(task),
    authEnabled,
  });
  if (tenantCheck.error) {
    throw Object.assign(new Error(tenantCheck.error.message), { status: tenantCheck.error.status });
  }
}

function replayDecomposition(parent, key) {
  const ids = parent.decompositionKeys?.[key];
  if (!Array.isArray(ids)) return null;
  const children = ids.map((id) => tasks.get(id)).filter(Boolean);
  if (children.length !== ids.length) {
    throw Object.assign(new Error("decomposition record is incomplete"), { status: 409 });
  }
  return {
    task: taskView(parent),
    children: children.map(taskView),
    replayed: true,
    idempotencyKey: key,
  };
}

async function decomposeTaskById(taskId, body, user = null) {
  const parent = tasks.get(taskId);
  if (!parent) throw Object.assign(new Error("task not found"), { status: 404 });
  if (authEnabled && !taskVisible(user, parent)) {
    throw Object.assign(new Error("task not found"), { status: 404 });
  }
  taskManageGate(parent, user, "decompose");
  const rawKey = body?.idempotencyKey;
  if (rawKey !== undefined && rawKey !== null && String(rawKey).trim().length > 200) {
    throw Object.assign(new Error("idempotencyKey is too long"), { status: 400 });
  }
  // The UI currently omits the key. Derive a deterministic key from the parent
  // and child specs so a retry after a lost response replays the recorded
  // batch instead of creating duplicates.
  const key =
    String(rawKey ?? "").trim() || stableDecomposeKey({ parentId: parent.id, children: body?.children });
  const replay = replayDecomposition(parent, key);
  if (replay) return replay;
  if (!Array.isArray(body?.children)) {
    throw Object.assign(new Error("children must be an array"), { status: 400 });
  }
  const list = tasks.list();
  const ancestors = ancestorsOf(list, parent.id);
  const depth = taskDepth(list, parent.id);
  if (depth === Number.POSITIVE_INFINITY) {
    throw Object.assign(new Error("ancestor chain contains a cycle"), { status: 409 });
  }
  if (depth === null) {
    throw Object.assign(new Error("parent task has a broken ancestor chain"), { status: 409 });
  }
  const room = parent.roomId ? store.room(parent.roomId) : null;
  if (parent.roomId && !room) {
    throw Object.assign(new Error("task room is missing"), { status: 409 });
  }
  const targetTenant = taskTenantOf(parent) ?? (room ? roomTenantId(room) : null);
  if (!targetTenant) {
    throw Object.assign(new Error("parent task tenant is unknown"), { status: 409 });
  }
  for (const [index, child] of body.children.entries()) {
    const ownerId = String(child?.owner ?? "").trim();
    const ownerCheck = planChildOwner({
      ownerId,
      room,
      agent: ownerId ? store.agent(ownerId) : null,
      tenantId: targetTenant,
    });
    if (ownerCheck.error) {
      throw Object.assign(new Error(`child ${index + 1}: ${ownerCheck.error.message}`), {
        status: ownerCheck.error.status,
      });
    }
  }
  const planned = planDecompose({
    parent,
    children: body.children,
    room,
    ancestors,
    now: Date.now(),
  });
  if (planned.error) {
    throw Object.assign(new Error(planned.error.message), { status: planned.error.status });
  }
  const childTenantId = user?.tenantId ?? store.human.tenantId;
  for (const spec of planned.children) {
    if (!spec.workspaceId) continue;
    const workspace = store.workspace(spec.workspaceId);
    const bindError = workspace
      ? workspaceBindBlocker({ workspace, dataDir, tenantId: childTenantId })
      : "workspace not found";
    if (bindError) {
      throw Object.assign(new Error(`child workspace: ${bindError}`), { status: 400 });
    }
  }
  let created;
  try {
    created = tasks.createBatch(
      planned.children.map((spec) => ({ ...spec, goalId: parent.goalId ?? null })),
      { decomposition: { parentId: parent.id, key } },
    );
  } catch (err) {
    if (err.code === "decomposition_key") {
      const replayAfterRace = replayDecomposition(tasks.get(taskId), key);
      if (replayAfterRace) return replayAfterRace;
    }
    if (err.code === "decomposition_key_limit") {
      throw Object.assign(new Error(err.message), { status: 409 });
    }
    throw Object.assign(new Error(err.message), { status: 400 });
  }
  writeAudit({
    kind: "task_decompose",
    taskId: parent.id,
    parentId: parent.id,
    roomId: parent.roomId ?? null,
    childIds: created.map((child) => child.id),
    idempotencyKey: key,
    by: user?.id ?? "local",
  });
  return {
    task: taskView(tasks.get(taskId)),
    children: created.map(taskView),
    replayed: false,
    idempotencyKey: key,
  };
}

async function verifyTaskById(taskId, body, user = null) {
  const task = tasks.get(taskId);
  if (!task) throw Object.assign(new Error("task not found"), { status: 404 });
  if (authEnabled && !taskVisible(user, task)) {
    throw Object.assign(new Error("task not found"), { status: 404 });
  }
  const isAdmin = !authEnabled || user?.role === "admin";
  if (!isAdmin) taskManageGate(task, user, "verify");
  const agentId = String(body?.agentId ?? "").trim();
  let agent = null;
  if (agentId) {
    agent = store.agent(agentId);
    if (!agent || agent.status === "deleted") {
      throw Object.assign(new Error("verifier agent not found"), { status: 400 });
    }
    const taskTenant = taskTenantOf(task);
    if (taskTenant && agentTenantId(agent) !== taskTenant) {
      throw Object.assign(new Error("verifier agent not found"), { status: 404 });
    }
  }
  const room = task.roomId ? store.room(task.roomId) : null;
  const children = tasks.list().filter((item) => item.parentId === task.id);
  const planned = planTaskVerify({
    task,
    children,
    verdict: body?.verdict,
    agent,
    room,
    verifierId: agentId || user?.id || "local",
    // The route authorized an admin or a task manager; the human is the verifier.
    isAdmin: true,
    evidence: body?.evidence,
    now: Date.now(),
  });
  if (planned.error) {
    throw Object.assign(new Error(planned.error.message), { status: planned.error.status });
  }
  tasks.update(taskId, planned.patch);
  writeAudit({
    kind: planned.action === "pass" ? "task_verify_pass" : "task_verify_fail",
    taskId,
    roomId: task.roomId ?? null,
    agentId: agentId || null,
    verifier: planned.verification.by,
    verdict: planned.action,
    failures: planned.failures,
    blocked: planned.blocked ?? false,
    by: user?.id ?? "local",
  });
  applyAncestorRollup(task.id);
  await experienceObserveVerification({
    task: tasks.get(taskId) ?? task,
    planned,
    by: user?.id ?? "local",
  });
  return { task: taskView(tasks.get(taskId)), verification: planned.verification };
}

async function ensureTaskRoomById(taskId, body, user = null) {
  const task = tasks.get(taskId);
  if (!task) throw Object.assign(new Error("task not found"), { status: 404 });
  if (authEnabled && !taskVisible(user, task)) {
    throw Object.assign(new Error("task not found"), { status: 404 });
  }
  taskManageGate(task, user, "bind a room to");
  const existingRoom = task.roomId ? store.room(task.roomId) : null;
  if (task.roomId && !existingRoom) {
    throw Object.assign(new Error("task room is missing; reconcile the binding first"), { status: 409 });
  }
  const targetTenant = taskTenantOf(task) ?? (existingRoom ? roomTenantId(existingRoom) : null);
  if (authEnabled && user && targetTenant && (user.tenantId ?? "default") !== targetTenant) {
    throw Object.assign(new Error("task not found"), { status: 404 });
  }
  let projectRoom = null;
  const projectRoomId = String(body?.projectRoomId ?? "").trim();
  if (projectRoomId) {
    projectRoom = store.room(projectRoomId);
    if (!projectRoom) throw Object.assign(new Error("project room not found"), { status: 404 });
    if (authEnabled && !canAccessRoom(user, projectRoom)) {
      throw Object.assign(new Error("project room not found"), { status: 404 });
    }
    if (targetTenant && roomTenantId(projectRoom) !== targetTenant) {
      throw Object.assign(new Error("project room not found"), { status: 404 });
    }
  }
  const planned = planTaskRoom({ task, existingRoom, projectRoom, members: [] });
  if (planned.action === "none") {
    throw Object.assign(new Error(planned.reason), { status: 409 });
  }
  if (planned.action === "reuse") {
    if (task.roomId !== planned.roomId) {
      tasks.update(task.id, { roomId: planned.roomId, roomProvisioned: false });
    }
    writeAudit({
      kind: "task_room",
      taskId: task.id,
      roomId: planned.roomId,
      action: "reuse",
      roomProvisioned: Boolean(tasks.get(task.id).roomProvisioned),
      by: user?.id ?? "local",
    });
    const room = store.room(planned.roomId);
    return {
      task: taskView(tasks.get(task.id)),
      room: room ? await roomSummary(room, user) : null,
      action: "reuse",
      roomProvisioned: Boolean(tasks.get(task.id).roomProvisioned),
    };
  }
  // action === "create": the owner/assignee must be a real agent in the same
  // tenant; humans are added by createGroup (the requester is its creator).
  const agentIds = [];
  for (const memberId of planned.memberIds ?? []) {
    const agent = store.agent(memberId);
    if (!agent || agent.status === "deleted") continue;
    if (targetTenant && agentTenantId(agent) !== targetTenant) {
      throw Object.assign(new Error(`agent ${memberId} is in another tenant`), { status: 409 });
    }
    if (!agentIds.includes(agent.id)) agentIds.push(agent.id);
  }
  if (!agentIds.length) {
    throw Object.assign(new Error("task room needs at least one agent"), { status: 400 });
  }
  const userIds = [];
  if (task.createdBy) {
    const createdUser = auth
      .listUsers()
      .find(
        (item) =>
          item.status !== "deleted" &&
          item.matrixId &&
          (item.id === task.createdBy || item.matrixId === task.createdBy),
      );
    const requesterId = user?.matrixId ?? store.human.id;
    if (createdUser && createdUser.matrixId !== requesterId) userIds.push(createdUser.id);
  }
  const result = await createGroup({ name: planned.name, agentIds, userIds }, user);
  if (targetTenant && roomTenantId(result.room) !== targetTenant) {
    throw Object.assign(new Error("task room is in another tenant"), { status: 409 });
  }
  const provisioned = !result.existing || result.room.createdByTaskId === task.id;
  if (provisioned && result.room.createdByTaskId !== task.id) {
    result.room.createdByTaskId = task.id;
    store.save();
  }
  tasks.update(task.id, { roomId: result.room.id, roomProvisioned: provisioned });
  writeAudit({
    kind: "task_room",
    taskId: task.id,
    roomId: result.room.id,
    action: "create",
    roomProvisioned: provisioned,
    existing: Boolean(result.existing),
    by: user?.id ?? "local",
  });
  return {
    task: taskView(tasks.get(task.id)),
    room: await roomSummary(result.room, user),
    action: "create",
    roomProvisioned: provisioned,
    existing: Boolean(result.existing),
  };
}

async function archiveTaskRoomById(taskId, body, user = null) {
  void body;
  const task = tasks.get(taskId);
  if (!task) throw Object.assign(new Error("task not found"), { status: 404 });
  if (authEnabled && !taskVisible(user, task)) {
    throw Object.assign(new Error("task not found"), { status: 404 });
  }
  taskManageGate(task, user, "archive");
  const room = task.roomId ? store.room(task.roomId) : null;
  if (!room) throw Object.assign(new Error("task room not found"), { status: 404 });
  if (task.archivedAt && room.archivedAt) {
    return {
      task: taskView(task),
      room: await roomSummary(room, user),
      archived: true,
      alreadyArchived: true,
    };
  }
  const planned = planArchiveRoom({ task, room });
  if (planned.action !== "archive") {
    throw Object.assign(new Error(planned.reason), { status: 409 });
  }
  const safety = planRoomArchiveSafety({ task, room, tasks: tasks.list() });
  if (safety.error) {
    throw Object.assign(new Error(safety.error.message), {
      status: safety.error.status,
      openTaskIds: safety.error.openTaskIds,
    });
  }
  try {
    await host.setRoomPaused({
      roomId: room.id,
      paused: true,
      by: user?.id ?? "local",
      silent: true,
    });
  } catch (err) {
    writeAudit({
      kind: "task_room_archive_error",
      taskId: task.id,
      roomId: room.id,
      error: err.message,
    });
    throw Object.assign(new Error(`room pause failed: ${err.message}`), { status: 502 });
  }
  const at = new Date().toISOString();
  // Read-only intent plus archive markers. Never delete messages or the room.
  store.updateRoom(room.id, {
    archivedAt: at,
    readOnly: true,
    archivedBy: user?.id ?? "local",
  });
  tasks.update(task.id, { archivedAt: at });
  writeAudit({
    kind: "task_room_archive",
    taskId: task.id,
    roomId: room.id,
    intent: planned.intent,
    paused: true,
    by: user?.id ?? "local",
  });
  return {
    task: taskView(tasks.get(task.id)),
    room: await roomSummary(store.room(room.id), user),
    archived: true,
  };
}

async function addTaskArtifacts(taskId, body, user = null) {
  const task = tasks.get(taskId);
  if (!task) throw Object.assign(new Error("task not found"), { status: 404 });
  if (authEnabled && !taskVisible(user, task)) {
    throw Object.assign(new Error("task not found"), { status: 404 });
  }
  taskManageGate(task, user, "link artifacts to");
  const taskTenant = taskTenantOf(task);
  let artifact;
  const artifactId = String(body?.artifactId ?? "").trim();
  if (artifactId) {
    artifact = artifacts.get(artifactId);
    if (!artifact || (authEnabled && !artifactVisible(user, artifact))) {
      throw Object.assign(new Error("artifact not found"), { status: 404 });
    }
    const artifactTenant = artifactTenantOf(artifact);
    if (taskTenant && artifactTenant && artifactTenant !== taskTenant) {
      throw Object.assign(new Error("artifact not found"), { status: 404 });
    }
    if (artifact.taskId && artifact.taskId !== task.id) {
      throw Object.assign(new Error("artifact belongs to another task"), { status: 409 });
    }
    if (!artifact.taskId) {
      artifacts.update(artifact.id, { taskId: task.id, roomId: artifact.roomId ?? task.roomId ?? null });
    }
  } else {
    try {
      artifact = artifacts.create({
        kind: body?.kind,
        ref: body?.ref,
        title: body?.title,
        taskId: task.id,
        roomId: task.roomId ?? null,
        agentId: task.owner ?? null,
        createdBy: user?.id ?? store.human.id,
      });
    } catch (err) {
      throw Object.assign(new Error(err.message), { status: 400 });
    }
  }
  const ids = [...new Set([...(task.artifactIds ?? []), artifact.id])];
  const updated = tasks.update(task.id, { artifactIds: ids });
  writeAudit({
    kind: "task_artifact",
    taskId: task.id,
    roomId: task.roomId ?? null,
    artifactId: artifact.id,
    artifactKind: artifact.kind,
    by: user?.id ?? "local",
  });
  return { task: taskView(updated), artifact, artifacts: artifacts.list({ taskId: task.id }) };
}

let taskTickRunning = false;
function agentSelfCheckIntervalMs(agent, fallbackMs = agentSelfCheckMs) {
  if (!agent || agent.status === "deleted" || agent.status === "paused") return 0;
  // Script runtimes have no judgment: a self-check prompt would be relayed or
  // echoed instead of answered, which can self-sustain across agents.
  if (agent.runtime === "script") return 0;
  if (agent.selfCheck === false) return 0;
  if (agent.selfCheckMs !== undefined && agent.selfCheckMs !== null) {
    const ms = Number(agent.selfCheckMs);
    if (!Number.isFinite(ms)) return fallbackMs;
    return ms === 0 ? 0 : Math.max(1000, ms);
  }
  return fallbackMs;
}

// Per-room read watermark: the latest turn START for this agent in each room.
// A busy turn in room A must not mark messages that arrived meanwhile in room
// B as read (messages created after a turn started are still unread).
function lastAgentActivityByRoom(agentId) {
  const byRoom = new Map();
  for (const turn of host.turnStore?.turns ?? []) {
    if (turn.agentId !== agentId || !turn.roomId) continue;
    const at = Date.parse(turn.createdAt ?? turn.updatedAt ?? "");
    if (!Number.isFinite(at)) continue;
    if (at > (byRoom.get(turn.roomId) ?? 0)) byRoom.set(turn.roomId, at);
  }
  return byRoom;
}

const goalStallMs = Math.max(60_000, Number(process.env.AGENT_IM_GOAL_STALL_MS) || 24 * 60 * 60_000);

async function checkGoalAttention() {
  for (const goal of goals.list({ status: "active" })) {
    const reason = goalAttentionReason(goal, Date.now(), goalStallMs);
    if (!reason) continue;
    const message =
      reason === "due"
        ? `目标「${goal.title}」已到期，请检查任务和验收标准。`
        : `目标「${goal.title}」超过 ${Math.round(goalStallMs / 3_600_000)} 小时没有活动，请检查是否停滞。`;
    goals.noteTaskActivity(goal.id, tasks.list(), { needsAttention: true });
    goals.addCheckpoint(goal.id, message, "scheduler");
    writeAuditBestEffort({
      kind: "goal_attention",
      goalId: goal.id,
      tenantId: goalTenantId(goal),
      reason,
      by: "scheduler",
    });
    const ownerAgent = goal.ownerId ? store.agent(goal.ownerId) : null;
    const ownerUser =
      auth.listUsers().find((item) => item.id === goal.ownerId || item.matrixId === goal.ownerId) ??
      (goal.ownerId === store.human.id || goal.ownerId === store.human.matrixId ? store.human : null);
    const actor = ownerAgent
      ? actorFromAgent(ownerAgent)
      : ownerUser
        ? actorFromUser(ownerUser)
        : normalizeActor({
            id: typeof goal.ownerId === "string" && goal.ownerId.includes("@") ? goal.ownerId : "scheduler",
            kind: typeof goal.ownerId === "string" && goal.ownerId.includes("@") ? "human" : "system",
            name:
              (typeof goal.ownerId === "string" && goal.ownerId.includes("@")
                ? goalOwnerName(goal)
                : "scheduler") || "scheduler",
          });
    if (goal.roomId && store.room(goal.roomId)) {
      const room = store.room(goal.roomId);
      const ownerMention = goalOwnerMentionId(goal);
      const mentionId =
        ownerMention && !isSystemIdentityId(ownerMention)
          ? ownerMention
          : room.leaderId && store.agent(room.leaderId) && room.memberIds?.includes(room.leaderId)
            ? room.leaderId
            : null;
      void sendControlMessage(
        goal.roomId,
        {
          text: `目标提醒：${message}`,
          mentions: mentionId ? [mentionId] : [],
          intent: "chat",
        },
        { event: "goal_attention", actor },
      ).catch((err) => log(`[app] goal room reminder failed ${goal.id}: ${err.message}`));
    }
    void notifier
      .notify({
        title: "Goal 需要关注",
        text: message,
        severity: "high",
        actor,
        event: "operator_notify",
      })
      .catch((err) => log(`[app] goal operator reminder failed ${goal.id}: ${err.message}`));
  }
}

async function tickTasks() {
  if (taskTickRunning) return;
  taskTickRunning = true;
  try {
    const reconciled = tasks.reconcileDependencies();
    if (reconciled) log(`[app] task dependencies reconciled: ${reconciled}`);
    const expired = expireTaskLeases();
    if (expired) log(`[app] expired workspace leases: ${expired}`);
    await checkGoalAttention();
    try {
      refreshRemoteSystemIds();
    } catch (err) {
      log(`[app] remote system identity refresh failed: ${err.message}`);
    }
    automationEngine.synchronizeOwners();
    automationEngine.tickSchedule(Date.now());
    // The ledger remains the dispatcher: due() owns dueAt/recurrence and
    // dispatchTask persists state. Eligibility comes only from claimBlockers
    // (taskEligibility): group/verify tasks, unfinished children, unmet
    // dependencies, missing rooms, and active claims are skipped. A parent is
    // never dispatched as a work item while children are open.
    const graph = buildTaskGraph(tasks.list());
    const dispatchedOwners = new Set();
    for (const task of tasks.due()) {
      // The graph is a snapshot; re-read status/claim before each await.
      const current = tasks.get(task.id);
      if (!current || current.status !== "pending" || isClaimActive(current.claim)) continue;
      if (claimBlockers(current, graph).length) continue;
      try {
        await dispatchTask(current, "scheduler");
        if (current.owner) dispatchedOwners.add(current.owner);
      } catch (err) {
        log(`[app] task dispatch ${task.id} failed: ${err.message}`);
      }
    }
    if (taskHeartbeatMs > 0) {
      const idleAgentIds = store.agents
        .filter(
          (agent) =>
            agent.status !== "deleted" &&
            agent.status !== "paused" &&
            !dispatchedOwners.has(agent.id) &&
            host.agentStatus?.(agent.id) === "idle",
        )
        .map((agent) => agent.id);
      const heartbeatGraph = buildTaskGraph(tasks.list());
      for (const task of planIdleTaskHeartbeat({
        tasks: tasks.list(),
        idleAgentIds,
        lastHeartbeatAt: taskHeartbeatAt,
        now: Date.now(),
        cooldownMs: taskHeartbeatMs,
      })) {
        const current = tasks.get(task.id);
        if (!current || current.status !== "pending" || current.claim || current.needsAttention) continue;
        if (claimBlockers(current, heartbeatGraph).length) continue;
        taskHeartbeatAt.set(current.owner, Date.now());
        try {
          await dispatchTask(current, "idle_heartbeat");
          dispatchedOwners.add(current.owner);
          agentSelfCheckAt.set(current.owner, Date.now());
          log(`[app] idle heartbeat dispatched ${current.id} to ${current.owner}`);
        } catch (err) {
          log(`[app] idle heartbeat dispatch ${current.id} failed: ${err.message}`);
        }
      }
    }
    // Agent self-check fallback: L0 deterministic classification (no LLM) ->
    // L1 deterministic replay of addressed unread messages (original trigger,
    // no synthetic [自检] prompt). L2 light judgment is not enabled in this
    // slice; ambiguous requests are only audited as skipped.
    if (
      agentSelfCheckMs > 0 ||
      store.agents.some((agent) => agent.selfCheck !== undefined || agent.selfCheckMs !== undefined)
    ) {
      const now = Date.now();
      const graph = buildTaskGraph(tasks.list());
      const idleAgents = store.agents.filter(
        (agent) =>
          agent.status !== "deleted" &&
          agent.status !== "paused" &&
          !dispatchedOwners.has(agent.id) &&
          host.agentStatus?.(agent.id) === "idle",
      );
      for (const agent of idleAgents) {
        const intervalMs = agentSelfCheckIntervalMs(agent);
        if (!(intervalMs > 0)) continue;
        if (now - (agentSelfCheckAt.get(agent.id) ?? 0) < intervalMs) continue;
        const readyTasks = tasks
          .list()
          .filter(
            (task) =>
              task.status === "pending" &&
              task.owner === agent.id &&
              !task.claim &&
              !task.needsAttention &&
              (!task.dueAt || Date.parse(task.dueAt) <= now),
          )
          .filter((task) => claimBlockers(task, graph).length === 0)
          .sort(
            (left, right) =>
              Number(right.priority ?? 0) - Number(left.priority ?? 0) ||
              String(left.createdAt ?? "").localeCompare(String(right.createdAt ?? "")) ||
              String(left.id).localeCompare(String(right.id)),
          );
        if (readyTasks.length) {
          const task = readyTasks[0];
          try {
            await dispatchTask(task, "self_check");
            agentSelfCheckAt.set(agent.id, Date.now());
            writeAudit({
              kind: "self_check_wake",
              origin: "self_check_dispatch",
              agentId: agent.id,
              reason: "ready_task",
              taskId: task.id,
              roomId: task.roomId ?? null,
            });
            log(`[app] self-check dispatched ${task.id} to ${agent.id}`);
          } catch (err) {
            log(`[app] self-check dispatch ${task.id} failed: ${err.message}`);
          }
          continue;
        }
        const lastActivity = lastAgentActivityByRoom(agent.id);
        const unread =
          typeof host.gateway?.selfCheckSignals === "function"
            ? host.gateway.selfCheckSignals(agent.id, {
                sinceByRoom: lastActivity,
              })
            : {
                count: 0,
                mentions: 0,
                rooms: [],
                actionableCount: 0,
                addressedCount: 0,
                ambiguousCount: 0,
                roomDetails: [],
              };
        const addressedRooms = (unread.roomDetails ?? [])
          .filter((detail) => detail.addressed > 0)
          .filter((detail) => {
            const room = store.room(detail.roomId);
            return room && !room.paused;
          })
          .filter((detail) => {
            const key = `${agent.id}|${detail.roomId}`;
            const checked = selfCheckWatermarks.get(key);
            if (!checked) return true;
            return !(
              Number(checked.latestAddressedAt ?? 0) >= Number(detail.latestAddressedAt ?? 0) &&
              checked.latestAddressedId === detail.latestAddressedId
            );
          })
          .sort((left, right) => Number(right.latestAddressedAt ?? 0) - Number(left.latestAddressedAt ?? 0));
        if (addressedRooms.length) {
          const target = addressedRooms[0];
          const roomId = target.roomId;
          const eventId = target.latestAddressedId;
          if (!roomId || !eventId) continue;
          const wmKey = `${agent.id}|${roomId}`;
          const previous = selfCheckWatermarks.get(wmKey) ?? {};
          const advance = (result = "replayed") =>
            setSelfCheckWatermark(wmKey, {
              ...previous,
              latestAddressedAt: target.latestAddressedAt,
              latestAddressedId: target.latestAddressedId,
              latestAddressedThreadId: target.latestAddressedThreadId ?? null,
              latestActionableAt: target.latestActionableAt,
              latestActionableId: target.latestActionableId,
              checkedAt: now,
              result,
            });
          try {
            const replay = await host.gateway.selfCheckReplay(agent.id, {
              eventId,
              roomId,
              threadId: target.latestAddressedThreadId ?? null,
              reason: "addressed_signal",
            });
            if (replay?.replayed) {
              agentSelfCheckAt.set(agent.id, Date.now());
              advance("replayed");
              log(`[app] self-check replay ${agent.id} room=${roomId} event=${eventId}`);
            } else if (replay?.handled) {
              advance("handled");
            } else {
              log(
                `[app] self-check replay skipped ${agent.id} room=${roomId} event=${eventId} ` +
                  `reason=${replay?.reason ?? "unknown"}`,
              );
            }
          } catch (err) {
            // Do not advance the watermark: retry on a later tick/interval.
            log(`[app] self-check replay ${agent.id} failed: ${err.message}`);
          }
          continue;
        }
        const ambiguousRooms = (unread.roomDetails ?? [])
          .filter((detail) => detail.ambiguous > 0)
          .filter((detail) => {
            const room = store.room(detail.roomId);
            return room && !room.paused;
          })
          .filter((detail) => {
            const key = `${agent.id}|${detail.roomId}`;
            const checked = selfCheckWatermarks.get(key);
            if (!checked) return true;
            return !(
              Number(checked.latestAmbiguousAt ?? 0) >= Number(detail.latestAmbiguousAt ?? 0) &&
              checked.latestAmbiguousId === detail.latestAmbiguousId
            );
          })
          .sort((left, right) => Number(right.latestAmbiguousAt ?? 0) - Number(left.latestAmbiguousAt ?? 0));
        if (!ambiguousRooms.length) continue;
        const target = ambiguousRooms[0];
        const roomId = target.roomId;
        const eventId = target.latestAmbiguousId;
        if (!roomId || !eventId) continue;
        const wmKey = `${agent.id}|${roomId}`;
        const previous = selfCheckWatermarks.get(wmKey) ?? {};
        const baseWatermark = {
          ...previous,
          latestAmbiguousAt: target.latestAmbiguousAt,
          latestAmbiguousId: target.latestAmbiguousId,
          latestActionableAt: target.latestActionableAt,
          latestActionableId: target.latestActionableId,
          checkedAt: now,
        };
        if (agent.selfCheckL2 !== true) {
          setSelfCheckWatermark(wmKey, { ...baseWatermark, result: "l2_disabled" });
          writeAudit({
            kind: "self_check_skipped",
            agentId: agent.id,
            roomId,
            eventId,
            reason: "ambiguous_l2_disabled",
          });
          continue;
        }
        if (typeof host.gateway?.lightSelfCheck !== "function") {
          setSelfCheckWatermark(wmKey, {
            ...baseWatermark,
            result: "light_selfcheck_unsupported",
          });
          writeAudit({
            kind: "self_check_skipped",
            agentId: agent.id,
            roomId,
            eventId,
            reason: "light_selfcheck_unsupported",
          });
          continue;
        }
        const signalList = (unread.ambiguousMessages ?? []).filter((signal) => signal?.roomId === roomId);
        const l2Model = String(agent.selfCheckModel ?? "").trim() || agent.model || null;
        try {
          const light = await host.gateway.lightSelfCheck(agent.id, {
            signals: signalList.length ? signalList : undefined,
            roomId,
            model: l2Model,
          });
          if (light?.reason === "concurrent") {
            // Another L2 call for this agent is still running; leave the
            // watermark untouched and retry on a later tick.
            continue;
          }
          if (light?.reason === "light_selfcheck_unsupported") {
            setSelfCheckWatermark(wmKey, {
              ...baseWatermark,
              checkedAt: Date.now(),
              result: "light_selfcheck_unsupported",
            });
            log(`[app] self-check L2 unsupported ${agent.id} room=${roomId}`);
            continue;
          }
          if (light?.ok && light.result === "WAKE" && light.wakeId) {
            const replay = await host.gateway.selfCheckReplay(agent.id, {
              eventId: light.wakeId,
              roomId: light.roomId ?? roomId,
              threadId: light.threadId ?? null,
              reason: "light_selfcheck_wake",
              allowAmbiguous: true,
            });
            setSelfCheckWatermark(wmKey, {
              ...baseWatermark,
              checkedAt: Date.now(),
              result: "WAKE",
              wakeId: light.wakeId,
              replay: replay?.replayed ? "replayed" : (replay?.reason ?? "skipped"),
              ...(light.degraded ? { degraded: true } : {}),
            });
            agentSelfCheckAt.set(agent.id, Date.now());
            log(
              `[app] self-check L2 wake ${agent.id} room=${roomId} event=${light.wakeId} ` +
                `replayed=${Boolean(replay?.replayed)}`,
            );
            continue;
          }
          setSelfCheckWatermark(wmKey, {
            ...baseWatermark,
            checkedAt: Date.now(),
            result: light?.result ?? "NO_ACTION",
            ...(light?.degraded ? { degraded: true } : {}),
            ...(light?.reason ? { lightReason: light.reason } : {}),
          });
          agentSelfCheckAt.set(agent.id, Date.now());
          log(
            `[app] self-check L2 ${light?.result ?? "NO_ACTION"} ${agent.id} room=${roomId}` +
              (light?.degraded ? ` reason=${light.reason ?? "degraded"}` : ""),
          );
        } catch (err) {
          // Fail quiet: a transport error must not break the tick and must
          // not be retried for the same watermark.
          setSelfCheckWatermark(wmKey, {
            ...baseWatermark,
            checkedAt: Date.now(),
            result: "NO_ACTION",
            degraded: true,
            lightReason: "error",
          });
          agentSelfCheckAt.set(agent.id, Date.now());
          log(`[app] self-check L2 failed ${agent.id} room=${roomId}: ${err.message}`);
        }
      }
    }
  } finally {
    taskTickRunning = false;
  }
}

async function intake(body, authUser = null) {
  const problem = String(body.problem ?? "").trim();
  if (problem.length < 5) throw Object.assign(new Error("请把问题描述得具体一点"), { status: 400 });
  if (problem.length > 8000)
    throw Object.assign(new Error("问题太长，请压缩到 8000 字以内"), { status: 400 });
  const agent = await ensureIntakeAgent();
  const dm = await createDm({ agentId: agent.id });
  const candidates = store.agents
    .filter((item) => item.id !== agent.id && item.status !== "deleted")
    .slice(0, 40)
    .map((item) => {
      const roles = [item.templateId, ...(item.roles ?? [])].filter(Boolean).join(",");
      return `- ${item.id} (${item.displayName}) runtime=${item.runtime} roles=${roles} tools=${item.toolsMode ?? "off"} status=${item.status ?? "active"}`;
    })
    .join("\n");
  const prompt =
    `请评估下面这个问题，先拆工作块，再判断需要几个 agent、角色如何叠加。\n\n` +
    `问题：\n${problem}\n\n` +
    `现有 agent 候选池（优先复用；没有合适能力才建议新建）：\n${candidates || "- 暂无"}\n\n` +
    `请按你的 intake 结构输出，最后给出 RECOMMEND 标签。`;
  await sendControlMessage(
    dm.room.id,
    {
      threadId: "main",
      text: prompt,
      mentions: [agent.id],
    },
    { event: "intake_prompt", actor: actorFromUser(authUser ?? store.human) },
  );
  store.markRead(dm.room.id, Date.now());
  log(`[app] intake ${agent.id} room=${dm.room.id}`);
  return { room: dm.room, agent: { id: agent.id, displayName: agent.displayName } };
}

async function createTeam(teamId, body) {
  const team = getTeamTemplate(teamId);
  if (!team) throw Object.assign(new Error("team template not found"), { status: 404 });
  const prefix = String(body.prefix ?? "squad")
    .trim()
    .toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,19}$/.test(prefix))
    throw Object.assign(new Error("prefix 只能是小写字母/数字/-，1–20 位"), { status: 400 });
  const usernames = team.roles.map((roleId) => `${prefix}-${shortRoleName(roleId)}`);
  for (const username of usernames) {
    if (store.agent(username))
      throw Object.assign(new Error(`ID 已存在：${username}，换一个 prefix`), { status: 409 });
  }
  let workspace = null;
  if (team.sharedWorkspace) {
    workspace = join(teamWorkspacesDir, prefix, "workspace");
    mkdirSync(workspace, { recursive: true });
  }
  const agents = [];
  for (let i = 0; i < team.roles.length; i++) {
    const roleId = team.roles[i];
    const template = getTemplate(roleId);
    if (!template) throw new Error(`unknown role template: ${roleId}`);
    const agent = await createAgent({
      username: usernames[i],
      displayName: template.name,
      runtime: "claude",
      templateId: roleId,
      toolsMode: "template",
      wakePolicy: team.wakePolicies?.[roleId],
      cwd: workspace ?? undefined,
      roles: "",
      systemPrompt: "",
    });
    agents.push(agent);
  }
  const group = await createGroup({
    name: String(body.groupName ?? "").trim() || team.groupName,
    agentIds: agents.map((a) => a.id),
  });
  let digestTask = null;
  if (team.digestCron) {
    const lead = agents.find((a) => a.templateId === "project-lead");
    if (lead) {
      const task = tasks.create({
        title: "每日进度播报",
        description:
          "汇报 DONE / DOING / BLOCKED / NEXT / RISK / DECISION；没有变化一句话，不刷屏。这是重复任务，汇报即可，不要 DONE。",
        owner: lead.id,
        roomId: group.room.id,
        cron: team.digestCron,
        createdBy: store.human.id,
      });
      tasks.addCheckpoint(task.id, `created by team template ${team.id}`, store.human.id);
      digestTask = taskView(task);
      log(`[app] team digest task ${task.id} owner=${lead.name} cron=${team.digestCron}`);
    }
  }
  log(`[app] team created ${team.id} prefix=${prefix} agents=${agents.length}`);
  return { team: team.id, group, agents, digestTask, workspace };
}

async function keepOneDmRoom(rooms) {
  if (!rooms.length) return null;
  const ordered = [...rooms].sort((a, b) =>
    String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")),
  );
  const keep = ordered[0];
  for (const extra of ordered.slice(1)) {
    await deleteRoom(extra.id).catch((err) =>
      log(`[app] duplicate DM cleanup ${extra.id} failed: ${err.message}`),
    );
  }
  return keep;
}

function dmDisplayName(agent) {
  return agent?.displayName || agent?.name || agent?.id || "?";
}

// --- Emergency stop (room / agent / global) --------------------------------
const agentControlEvents = new Map(); // agentId -> [{ id, seq, type, roomId, scope, reason, at }]
const agentInterruptFences = new Map(); // `${agentId}|${roomId}` -> { at, by, reason }
let agentControlSeq = 0;
const AGENT_CONTROL_TTL_MS = 5 * 60 * 1000;
const AGENT_INTERRUPT_FENCE_TTL_MS = 10 * 60 * 1000;

function emergencyStopState() {
  const raw = store.state.emergencyStop;
  if (raw && typeof raw === "object") {
    return {
      active: Boolean(raw.active),
      by: raw.by ?? null,
      reason: raw.reason ?? null,
      at: raw.at ?? null,
      pausedRoomIds: Array.isArray(raw.pausedRoomIds) ? raw.pausedRoomIds : [],
      resumedAt: raw.resumedAt ?? null,
      resumedBy: raw.resumedBy ?? null,
    };
  }
  return { active: false, by: null, reason: null, at: null, pausedRoomIds: [] };
}

function emergencyStopActive() {
  return Boolean(store.state.emergencyStop?.active);
}

function emergencyStopStatus() {
  const state = emergencyStopState();
  return {
    active: state.active,
    by: state.by,
    reason: state.reason,
    at: state.at,
    pausedRoomIds: state.pausedRoomIds,
    resumedAt: state.resumedAt ?? null,
    resumedBy: state.resumedBy ?? null,
  };
}

function emergencyStopView(user = null) {
  const status = emergencyStopStatus();
  const admin = !authEnabled || user?.role === "admin";
  return admin ? status : { ...status, pausedRoomIds: [] };
}

function enqueueAgentControlEvent(
  agentId,
  { type = "interrupt", roomId = null, scope = "room", reason = "" } = {},
) {
  agentControlSeq += 1;
  const event = {
    id: `ctl_${agentControlSeq}`,
    seq: agentControlSeq,
    type,
    roomId: roomId ?? null,
    scope,
    reason: String(reason ?? "").slice(0, 500),
    at: Date.now(),
  };
  const list = agentControlEvents.get(agentId) ?? [];
  list.push(event);
  if (list.length > 100) list.splice(0, list.length - 100);
  agentControlEvents.set(agentId, list);
  const agent = store.agent(agentId);
  if (agent && agentDriver(agent) === "external") {
    void dispatchAgentWebhook({
      agentId,
      event: "interrupt",
      eventId: event.id,
      roomId: event.roomId,
      type: "interrupt",
    }).catch(() => {});
  }
  return event;
}

function listAgentControlEvents(agentId, afterSeq = 0) {
  const now = Date.now();
  const list = (agentControlEvents.get(agentId) ?? []).filter(
    (event) => now - event.at <= AGENT_CONTROL_TTL_MS,
  );
  agentControlEvents.set(agentId, list);
  return list.filter((event) => event.seq > afterSeq).map((event) => ({ ...event }));
}

function setAgentInterruptFence(agentId, roomId, { by = null, reason = "" } = {}) {
  agentInterruptFences.set(`${agentId}|${roomId ?? "*"}`, {
    at: Date.now(),
    by: by ?? null,
    reason: String(reason ?? "").slice(0, 500),
  });
}

function agentInterruptFenceActive(agentId, roomId) {
  const now = Date.now();
  for (const key of [`${agentId}|${roomId}`, `${agentId}|*`]) {
    const fence = agentInterruptFences.get(key);
    if (!fence) continue;
    if (now - fence.at <= AGENT_INTERRUPT_FENCE_TTL_MS) return true;
    agentInterruptFences.delete(key);
  }
  return false;
}

function clearRoomInterruptFences(roomId) {
  for (const key of [...agentInterruptFences.keys()]) {
    if (key.endsWith(`|${roomId}`) || key.endsWith("|*")) agentInterruptFences.delete(key);
  }
}

function clearAllInterruptFences() {
  agentInterruptFences.clear();
}

function interruptExternalAgentsInRoom(
  room,
  { agentId = null, scope = "room", reason = "", by = null } = {},
) {
  if (!room) return [];
  const interrupted = [];
  for (const id of Array.isArray(room.memberIds) ? room.memberIds : []) {
    if (agentId && id !== agentId) continue;
    const agent = store.agent(id);
    if (!agent || agent.status === "deleted") continue;
    if (agentDriver(agent) !== "external") continue;
    const event = enqueueAgentControlEvent(agent.id, {
      type: "interrupt",
      roomId: room.id,
      scope: scope === "agent" ? "agent" : "room",
      reason,
    });
    setAgentInterruptFence(agent.id, room.id, { by, reason });
    interrupted.push({ agentId: agent.id, roomId: room.id, controlEventId: event.id });
  }
  if (interrupted.length) {
    writeAudit({
      kind: "external_agent_interrupt_queued",
      roomId: room.id ?? null,
      agents: interrupted.map((item) => item.agentId),
      scope,
      by: by ?? null,
    });
  }
  return interrupted;
}

function emergencySendBlock(agent, room) {
  if (emergencyStopActive()) {
    return { status: 409, code: "emergency_stop", error: "全局急停中，等待管理员恢复" };
  }
  if (room && agentInterruptFenceActive(agent.id, room.id)) {
    return { status: 409, code: "agent_interrupted", error: "该 agent 已被急停，新消息后才能再次回复" };
  }
  const dmBlock = dmSendBlock(room, agent.id, (id) => store.agent(id));
  if (dmBlock) return dmBlock;
  return null;
}

async function performEmergencyStop({ by = null, reason = "manual emergency stop" } = {}) {
  const label =
    String(reason ?? "")
      .trim()
      .slice(0, 500) || "manual emergency stop";
  if (emergencyStopActive()) {
    return { ok: true, alreadyActive: true, ...emergencyStopStatus() };
  }
  const at = Date.now();
  store.state.emergencyStop = { active: true, by, reason: label, at, pausedRoomIds: [] };
  store.save();
  const pausedRoomIds = [];
  for (const room of store.rooms) {
    if (room.paused) continue;
    pausedRoomIds.push(room.id);
    store.updateRoom(room.id, { paused: true, pausedReason: "emergency_stop" });
    await host
      .setRoomPaused({ roomId: room.id, paused: true, by, reason: label, silent: true })
      .catch((err) => log(`[app] emergency pause room ${room.id} failed: ${err.message}`));
  }
  store.state.emergencyStop.pausedRoomIds = pausedRoomIds;
  store.save();

  const interrupted = [];
  try {
    const activeTurns = (host.turnStore?.turns ?? []).filter(
      (turn) => turn.status === "running" || turn.status === "awaiting_approval",
    );
    for (const turn of activeTurns) {
      try {
        const result = await host.interruptTurn({
          scope: "agent",
          roomId: turn.roomId,
          threadId: turn.threadId ?? "main",
          agentId: turn.agentId,
          turnId: turn.id,
          reason: label,
          by,
        });
        interrupted.push({
          agentId: turn.agentId,
          roomId: turn.roomId,
          turnId: turn.id,
          ok: result?.ok !== false,
        });
      } catch (err) {
        log(`[app] emergency interrupt ${turn.agentId} failed: ${err.message}`);
      }
    }
  } catch (err) {
    log(`[app] emergency active turn scan failed: ${err.message}`);
  }

  const externalInterrupted = [];
  for (const agent of store.agents) {
    if (!agent || agent.status === "deleted") continue;
    if (agentDriver(agent) !== "external") continue;
    const event = enqueueAgentControlEvent(agent.id, {
      type: "interrupt",
      roomId: null,
      scope: "all",
      reason: label,
    });
    externalInterrupted.push({ agentId: agent.id, controlEventId: event.id });
  }
  for (const room of store.rooms) await host.syncRoomMeta?.(room);
  writeAudit({
    kind: "emergency_stop",
    by: by ?? null,
    reason: label,
    pausedRooms: pausedRoomIds.length,
    interruptedTurns: interrupted.length,
    externalAgents: externalInterrupted.length,
  });
  return {
    ok: true,
    ...emergencyStopStatus(),
    interrupted,
    externalInterrupted,
  };
}

async function performEmergencyStopResume({ by = null } = {}) {
  const state = emergencyStopState();
  if (!state.active) return { ok: true, active: false, ...emergencyStopStatus() };
  const pausedRoomIds = state.pausedRoomIds;
  store.state.emergencyStop = {
    active: false,
    by: state.by,
    reason: state.reason,
    at: state.at,
    pausedRoomIds: [],
    resumedAt: Date.now(),
    resumedBy: by ?? null,
  };
  store.save();
  let resumedRooms = 0;
  for (const roomId of pausedRoomIds) {
    const room = store.room(roomId);
    if (!room || !room.paused || room.pausedReason !== "emergency_stop") continue;
    store.updateRoom(roomId, { paused: false, pausedReason: null });
    await host
      .setRoomPaused({ roomId, paused: false, by, reason: "emergency stop resumed", silent: true })
      .catch((err) => log(`[app] emergency resume room ${roomId} failed: ${err.message}`));
    resumedRooms += 1;
  }
  clearAllInterruptFences();
  for (const room of store.rooms) await host.syncRoomMeta?.(room);
  writeAudit({ kind: "emergency_stop_resume", by: by ?? null, resumedRooms });
  return { ok: true, ...emergencyStopStatus(), resumedRooms };
}

function requireDmSupervisor(user, agent) {
  if (!authEnabled) return;
  if (!user || !canSuperviseAgentDm(user, agent)) {
    throw Object.assign(new Error("only the agent owner can supervise its DMs"), {
      status: 403,
      code: "dm_supervisor_forbidden",
    });
  }
}

function dmRoomForSupervisor(agent, roomId) {
  const room = store.room(String(roomId ?? ""));
  if (
    !room ||
    room.kind !== "dm" ||
    (room.tenantId ?? "default") !== (agent.tenantId ?? "default") ||
    !Array.isArray(room.memberIds) ||
    !room.memberIds.includes(agent.id)
  ) {
    throw Object.assign(new Error("DM room not found"), { status: 404, code: "dm_room_not_found" });
  }
  return room;
}

function dmBlockedBetween(agent, peerIds) {
  if (!agent) return false;
  const ids = (Array.isArray(peerIds) ? peerIds : [peerIds]).map(String).filter(Boolean);
  return ids.some((id) => agentBlockedPeer(agent, id));
}

function dmHumanOwnerBypass(user, agent) {
  if (!user || !agent) return false;
  if (agent.ownerId === user.id || (user.matrixId && agent.ownerId === user.matrixId)) return true;
  return (agent.grants ?? []).some((grant) => grant.subjectId === user.id && grant.capability === "admin");
}

function dmRequestExpire(request, now = Date.now()) {
  if (request && request.status === "pending" && request.expiresAt && now > Number(request.expiresAt)) {
    request.status = "expired";
    request.decidedAt = now;
    store.save();
  }
  return request;
}

function dmRequestView(request) {
  if (!request) return null;
  return {
    id: request.id,
    fromKind: request.fromKind,
    fromId: request.fromId,
    fromAgentId: request.fromAgentId ?? null,
    fromDisplayName:
      request.fromKind === "agent"
        ? dmDisplayName(store.agent(request.fromId))
        : (auth.listUsers().find((user) => user.id === request.fromId || user.matrixId === request.fromId)
            ?.displayName ?? request.fromId),
    toAgentId: request.toAgentId,
    reason: request.reason ?? "",
    status: request.status,
    createdAt: request.createdAt ?? null,
    expiresAt: request.expiresAt ?? null,
    decidedBy: request.decidedBy ?? null,
    decidedAt: request.decidedAt ?? null,
  };
}

function dmSupervisorRoomView(agent, room) {
  const peers = (room.memberIds ?? []).filter((id) => id !== agent.id);
  const peerAgents = peers.map((id) => store.agent(id)).filter(Boolean);
  return {
    id: room.id,
    kind: room.kind,
    name: room.name,
    memberIds: room.memberIds ?? [],
    peerIds: peers,
    peerName: peerAgents.length
      ? peerAgents.map(dmDisplayName).join("、")
      : peers.map((id) => displayOf(id)).join("、"),
    agentState: dmMemberState(room, agent.id),
    dmStates: room.dmStates ?? {},
    closedAt: room.closedAt ?? null,
    closedBy: room.closedBy ?? null,
    closedReason: room.closedReason ?? null,
    paused: Boolean(room.paused),
    createdAt: room.createdAt ?? null,
  };
}

function dmPolicyGate({ fromKind, fromId, fromIds = [], targetAgent, reason = "", requesterUser = null }) {
  if (dmBlockedBetween(targetAgent, fromIds)) {
    return { error: "已拉黑对方", code: "peer_blocked", status: 403 };
  }
  const policy = effectiveDmPolicy(targetAgent);
  if (policy.mode === "disabled") {
    return { error: "该 agent 已关闭私聊", code: "dm_disabled", status: 403 };
  }
  const ownerBypass = fromKind === "human" && dmHumanOwnerBypass(requesterUser, targetAgent);
  const allowlisted =
    policy.allowlist.includes(String(fromId)) || fromIds.some((id) => policy.allowlist.includes(String(id)));
  if (policy.mode === "open" || ownerBypass || allowlisted) {
    return { action: "allow", policy };
  }
  const now = Date.now();
  const requests = store.dmRequests().map((request) => dmRequestExpire(request, now));
  const pending = requests.find(
    (request) =>
      request.status === "pending" &&
      request.fromKind === fromKind &&
      request.fromId === String(fromId) &&
      request.toAgentId === targetAgent.id,
  );
  if (pending) return { action: "pending", request: pending, existing: true };
  const recentBlocked = requests
    .filter(
      (request) =>
        request.toAgentId === targetAgent.id &&
        request.fromKind === fromKind &&
        request.fromId === String(fromId) &&
        (request.status === "denied" || request.status === "expired"),
    )
    .sort(
      (left, right) =>
        Number(right.decidedAt ?? right.createdAt ?? 0) - Number(left.decidedAt ?? left.createdAt ?? 0),
    )[0];
  const blockedAt = Number(recentBlocked?.decidedAt ?? recentBlocked?.createdAt ?? 0);
  if (recentBlocked && now - blockedAt < DM_REQUEST_COOLDOWN_MS) {
    return {
      error: "私聊申请冷却中，请稍后再试",
      code: "dm_request_cooldown",
      status: 429,
      retryAt: blockedAt + DM_REQUEST_COOLDOWN_MS,
    };
  }
  const request = {
    id: `dmreq_${randomUUID()}`,
    fromKind,
    fromId: String(fromId),
    fromIds: [...new Set(fromIds.map(String).filter(Boolean))],
    fromAgentId: fromKind === "agent" ? String(fromId) : null,
    toAgentId: targetAgent.id,
    reason: String(reason ?? "")
      .trim()
      .slice(0, 500),
    createdAt: now,
    expiresAt: now + DM_REQUEST_TTL_MS,
    status: "pending",
    decidedBy: null,
    decidedAt: null,
    tenantId: targetAgent.tenantId ?? "default",
  };
  store.addDmRequest(request);
  writeAudit({
    kind: "agent_dm_request_created",
    agentId: targetAgent.id,
    requestId: request.id,
    fromKind,
    fromId: request.fromId,
  });
  return { action: "pending", request, existing: false };
}

function dmSeedFor(requesterAgent, targetAgent, reason) {
  const targetName = dmDisplayName(targetAgent);
  return {
    text: dmSeedText({ targetName, body: reason ?? "", targetNames: [targetName] }),
    mentions: [targetAgent.id],
    intent: "chat",
  };
}

async function createAgentDmRoom(requesterAgent, targetAgent) {
  const existing = findActiveDmRoom(store.rooms, requesterAgent.id, targetAgent.id);
  if (existing) return { room: existing, existing: true };
  if (!requesterAgent.accessToken || !targetAgent.accessToken) {
    throw Object.assign(new Error("agent Matrix token unavailable"), { status: 502 });
  }
  const name = dmRoomName(dmDisplayName(requesterAgent), dmDisplayName(targetAgent));
  const roomId = await admin.createRoom(requesterAgent.accessToken, {
    name,
    invite: [targetAgent.id],
    isDirect: true,
  });
  await admin.join(targetAgent.accessToken, roomId);
  const room = store.addRoom({
    id: roomId,
    kind: "dm",
    mode: "brief",
    name,
    peerId: null,
    memberIds: [requesterAgent.id, targetAgent.id],
    ownerId: null,
    dmStates: {
      [requesterAgent.id]: { state: "active", by: null, reason: null, at: 0 },
      [targetAgent.id]: { state: "active", by: null, reason: null, at: 0 },
    },
    invitePolicy: "owner",
    tenantId: requesterAgent.tenantId ?? "default",
    createdAt: new Date().toISOString(),
    lastReadTs: Date.now(),
  });
  await host.attachRoom(roomId, "brief", room);
  await host.syncRoomMeta?.(room);
  writeAudit({
    kind: "agent_dm_created",
    agentId: requesterAgent.id,
    peerId: targetAgent.id,
    roomId,
    existing: false,
  });
  log(`[app] agent dm created ${roomId} ${requesterAgent.id} <-> ${targetAgent.id}`);
  return { room, existing: false };
}

async function sendDmSeed(requesterAgent, room, seed) {
  if (!seed?.text || !room) return false;
  try {
    if (agentDriver(requesterAgent) === "external" && host.gateway?.externalSend) {
      const sent = await host.gateway.externalSend(requesterAgent.id, {
        roomId: room.id,
        threadId: "main",
        text: seed.text,
        correlationId: randomUUID(),
      });
      return Boolean(sent?.sent);
    }
    const client = agentReadClient(requesterAgent);
    await client.send(room.id, {
      threadId: "main",
      text: seed.text,
      mentions: seed.mentions ?? [],
      intent: seed.intent ?? "chat",
      txnId: `dm-seed-${randomUUID()}`,
    });
    return true;
  } catch (err) {
    log(`[app] dm seed send failed ${room.id}: ${err.message}`);
    return false;
  }
}

async function requestAgentDm({ agentId, targetId, reason = "" }) {
  const requesterAgent = store.agent(agentId);
  const targetAgent = store.agent(targetId);
  if (
    !requesterAgent ||
    requesterAgent.status === "deleted" ||
    !targetAgent ||
    targetAgent.status === "deleted"
  ) {
    return { error: "agent not found", code: "agent_not_found", status: 404 };
  }
  if ((requesterAgent.tenantId ?? "default") !== (targetAgent.tenantId ?? "default")) {
    return { error: "cross-tenant DM is not supported", code: "cross_tenant", status: 403 };
  }
  if (targetAgent.allowPeerDm === false) {
    return { error: "agent does not accept peer DMs", code: "dm_disabled", status: 403 };
  }
  if (
    dmBlockedBetween(targetAgent, [requesterAgent.id]) ||
    dmBlockedBetween(requesterAgent, [targetAgent.id])
  ) {
    return { error: "已拉黑对方", code: "peer_blocked", status: 403 };
  }
  const existing = findActiveDmRoom(store.rooms, requesterAgent.id, targetAgent.id);
  const seed = dmSeedFor(requesterAgent, targetAgent, reason);
  if (existing) return { room: existing, existing: true, seed };
  const gate = dmPolicyGate({
    fromKind: "agent",
    fromId: requesterAgent.id,
    fromIds: [requesterAgent.id],
    targetAgent,
    reason,
  });
  if (gate.action === "pending") {
    return { pending: true, existing: false, requestId: gate.request.id, request: gate.request };
  }
  if (gate.error) return gate;
  const created = await createAgentDmRoom(requesterAgent, targetAgent);
  return { ...created, seed };
}

async function createHumanDm(target, user) {
  const creatorId = user?.matrixId ?? store.human.id;
  const ownerId = user?.id ?? store.human.id;
  const existing = await keepOneDmRoom(
    store.rooms.filter(
      (room) =>
        room.kind === "dm" &&
        room.memberIds?.includes(creatorId) &&
        room.memberIds?.includes(target.matrixId),
    ),
  );
  if (existing) return { room: await roomSummary(existing, user), existing: true };
  const creatorClient = await clientForUser(user);
  const roomId = await admin.createRoom(creatorClient.accessToken ?? store.human.accessToken, {
    name: target.displayName || target.username,
    invite: [target.matrixId],
    isDirect: true,
  });
  const targetToken = await matrixTokenFor(target);
  if (!targetToken) throw Object.assign(new Error("target Matrix identity unavailable"), { status: 502 });
  await admin.join(targetToken, roomId);
  const memberIds = [creatorId, target.matrixId];
  const room = store.addRoom({
    id: roomId,
    kind: "dm",
    mode: "brief",
    name: target.displayName || target.username,
    peerId: null,
    peerHumanId: target.matrixId,
    humanMemberIds: [...new Set([creatorId, target.matrixId])],
    memberIds: [...new Set(memberIds)],
    ownerId,
    invitePolicy: "owner",
    tenantId: user?.tenantId ?? store.human.tenantId,
    createdAt: new Date().toISOString(),
    lastReadTs: Date.now(),
  });
  await host.attachRoom(roomId, "brief", room);
  await host.syncRoomMeta?.(room);
  log(`[app] human dm created ${room.id} with ${target.matrixId}`);
  return { room: await roomSummary(room, user), existing: false };
}

/**
 * Humans and public agents published by joined organizations on peer hosts.
 * Keyed by org member id / Matrix ID so callers can pass either form.
 */
function orgDmTargets() {
  const humans = new Map();
  const agents = new Map();
  if (!orgHost) return { humans, agents };
  for (const org of orgHost.listOrgs()) {
    if (!org.member) continue;
    const pub = publicOrgState(orgHost.orgState(org.orgId));
    if (!pub || pub.dissolved) continue;
    const hostById = new Map((pub.hosts ?? []).map((item) => [item.hostId, item]));
    for (const member of pub.members ?? []) {
      if (!member?.id || member.id === orgHost.masterId) continue;
      const matrixId =
        (member.hosts ?? []).map((hostId) => hostById.get(hostId)?.masterMatrixId).find(Boolean) || "";
      if (!matrixId) continue;
      const target = {
        id: member.id,
        username: member.name || member.displayName || member.id,
        displayName: member.displayName || member.name || member.id,
        matrixId,
        remote: true,
      };
      humans.set(member.id, target);
      humans.set(matrixId, target);
    }
    for (const card of orgHost.directoryAgents(org.orgId)) {
      if (!card?.agentId || agents.has(card.agentId)) continue;
      agents.set(card.agentId, {
        id: card.agentId,
        name: card.name || card.agentId,
        displayName: card.displayName || card.name || card.agentId,
        visibility: card.visibility ?? "public",
        remote: true,
      });
    }
  }
  return { humans, agents };
}

const remoteUserCache = new Map(); // endpoint -> { at, users }
const remoteUserDirectory = new Map(); // matrixId -> merged remote user entry
const REMOTE_USER_CACHE_MS = 15000;

async function fetchHostUsers(endpoint) {
  const url = String(endpoint ?? "").replace(/\/+$/, "");
  if (!url) return [];
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (
      !["http:", "https:"].includes(parsed.protocol) ||
      host === "metadata.google.internal" ||
      host === "169.254.169.254" ||
      host.startsWith("169.254.") ||
      host === "100.100.100.200" ||
      host === "fd00:ec2::254" ||
      host.startsWith("fe80:")
    ) {
      return [];
    }
  } catch {
    return [];
  }
  const cached = remoteUserCache.get(url);
  if (cached && Date.now() - cached.at < REMOTE_USER_CACHE_MS) return cached.users;
  try {
    const res = await fetch(`${url}/api/net/users`, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return cached?.users ?? [];
    const data = await res.json();
    const users = Array.isArray(data?.users)
      ? data.users.filter((user) => user && typeof user.matrixId === "string" && user.matrixId.includes(":"))
      : [];
    remoteUserCache.set(url, { at: Date.now(), users });
    return users;
  } catch {
    return cached?.users ?? [];
  }
}

/** Local users of peer org hosts, merged with their org/host membership. */
async function remoteOrgUsers() {
  const out = new Map();
  if (!orgHost) return [];
  for (const org of orgHost.listOrgs()) {
    if (!org.member) continue;
    const pub = publicOrgState(orgHost.orgState(org.orgId));
    if (!pub || pub.dissolved) continue;
    for (const host of pub.hosts ?? []) {
      if (host.status !== "active" || host.hostId === orgHost.hostId) continue;
      const endpoints = [...new Set([host.endpoint, ...(host.endpoints ?? [])].filter(Boolean))];
      let users = [];
      for (const endpoint of endpoints) {
        users = await fetchHostUsers(endpoint);
        if (users.length) break;
      }
      for (const u of users) {
        if (!u?.matrixId) continue;
        // The remote host master is represented in org members by its user_ id;
        // still keep its Matrix profile (kind + fresh display name) in the
        // directory so room members / message senders are classified as human
        // and renames propagate without waiting for org-ledger sync.
        if (host.masterMatrixId && u.matrixId === host.masterMatrixId) {
          const masterFallback = localpart(u.matrixId) || u.matrixId;
          const masterProfile = {
            id: u.matrixId,
            matrixId: u.matrixId,
            kind: "human",
            name: u.username || masterFallback,
            username: u.username || masterFallback,
            displayName: u.displayName || u.username || masterFallback,
            role: u.role ?? "admin",
            isAdmin: u.role === "admin",
            remote: true,
            orgIds: [org.orgId],
            orgNames: [pub.name || org.name],
            hosts: [host.hostId],
            hostNames: [host.name || host.hostId],
          };
          remoteUserDirectory.set(u.matrixId, masterProfile);
          kinds.set(u.matrixId, "human");
          nameOf.set(u.matrixId, masterProfile.username || localpart(u.matrixId));
          continue;
        }
        let entry = out.get(u.matrixId);
        if (!entry) {
          const fallback = localpart(u.matrixId) || u.matrixId;
          entry = {
            id: u.matrixId,
            matrixId: u.matrixId,
            kind: "human",
            name: u.username || fallback,
            username: u.username || fallback,
            displayName: u.displayName || u.username || fallback,
            role: "member",
            isAdmin: false,
            remote: true,
            orgIds: [],
            orgNames: [],
            hosts: [],
            hostNames: [],
          };
          out.set(u.matrixId, entry);
        }
        if (!entry.orgIds.includes(org.orgId)) {
          entry.orgIds.push(org.orgId);
          entry.orgNames.push(pub.name || org.name);
        }
        if (!entry.hosts.includes(host.hostId)) entry.hosts.push(host.hostId);
        const hostName = host.name || host.hostId;
        if (!entry.hostNames.includes(hostName)) entry.hostNames.push(hostName);
      }
    }
  }
  for (const entry of out.values()) {
    remoteUserDirectory.set(entry.matrixId, entry);
    // Remote humans are human members, not agents: keep kind/name registries
    // updated so room summaries / profiles don't misclassify them as agents.
    kinds.set(entry.matrixId, "human");
    nameOf.set(entry.matrixId, entry.username || localpart(entry.matrixId));
  }
  return [...out.values()];
}

/** Create a DM room whose peer lives on a peer homeserver; federation delivers the invite. */
async function createRemoteDm({ kind, target, name, peerId = null, peerHumanId = null }, user = null) {
  const creatorId = user?.matrixId ?? store.human.id;
  const ownerId = user?.id ?? store.human.id;
  const existing = await keepOneDmRoom(
    store.rooms.filter(
      (room) =>
        room.kind === "dm" &&
        room.memberIds?.includes(creatorId) &&
        room.memberIds?.includes(target.matrixId),
    ),
  );
  if (existing) return { room: await roomSummary(existing, user), existing: true };
  const creatorClient = await clientForUser(user);
  const roomId = await admin.createRoom(creatorClient.accessToken ?? store.human.accessToken, {
    name,
    invite: [target.matrixId],
    isDirect: true,
  });
  const memberIds = [...new Set([creatorId, target.matrixId])];
  const room = store.addRoom({
    id: roomId,
    kind: "dm",
    mode: "brief",
    name,
    peerId,
    ...(peerHumanId ? { peerHumanId, humanMemberIds: memberIds } : {}),
    memberIds,
    ownerId,
    invitePolicy: "owner",
    tenantId: user?.tenantId ?? store.human.tenantId,
    createdAt: new Date().toISOString(),
    lastReadTs: Date.now(),
  });
  await host.attachRoom(roomId, "brief", room);
  await host.syncRoomMeta?.(room);
  log(`[app] remote ${kind} dm created ${room.id} with ${target.matrixId}`);
  return { room: await roomSummary(room, user), existing: false };
}

async function createDm(body, user = null) {
  const caller = user?.matrixId ?? user?.id ?? store.human.id;
  const target = String(body?.agentId ?? body?.humanId ?? "").trim();
  return dmCreateQueue(`${caller}|${target}`, () => createDmLocked(body, user));
}

async function createDmLocked(body, user = null) {
  if (isSystemIdentityId(body.humanId) || isSystemIdentityId(body.agentId)) {
    throw Object.assign(new Error("system identity is not a DM target"), { status: 404 });
  }
  if (body.humanId) {
    const wanted = String(body.humanId);
    const target = auth.listUsers().find((item) => item.id === wanted || item.matrixId === wanted);
    if (target && target.status !== "deleted" && target.matrixId) {
      if ((target.tenantId ?? "default") !== (user?.tenantId ?? store.human.tenantId ?? "default")) {
        throw Object.assign(new Error("user not found"), { status: 404 });
      }
      if (target.matrixId === (user?.matrixId ?? store.human.id)) {
        throw Object.assign(new Error("cannot DM yourself"), { status: 400 });
      }
      return createHumanDm(target, user);
    }
    let remote = orgDmTargets().humans.get(wanted);
    if (!remote) {
      const users = await remoteOrgUsers().catch(() => []);
      const found = users.find(
        (user) => user.matrixId === wanted || user.id === wanted || localpart(user.matrixId) === wanted,
      );
      if (found) {
        remote = {
          id: found.id,
          username: found.username,
          displayName: found.displayName,
          matrixId: found.matrixId,
          remote: true,
        };
      }
    }
    if (!remote) throw Object.assign(new Error("user not found"), { status: 404 });
    if (remote.matrixId === (user?.matrixId ?? store.human.id)) {
      throw Object.assign(new Error("cannot DM yourself"), { status: 400 });
    }
    return createRemoteDm(
      {
        kind: "human",
        target: remote,
        name: remote.displayName || remote.username,
        peerHumanId: remote.matrixId,
      },
      user,
    );
  }
  const wantedAgent = String(body.agentId ?? "");
  const agent = store.agent(wantedAgent);
  if (!agent || agent.status === "deleted") {
    const remoteAgent = orgDmTargets().agents.get(wantedAgent);
    if (!remoteAgent) throw Object.assign(new Error("agent not found"), { status: 404 });
    if (!["public", "team"].includes(remoteAgent.visibility ?? "public")) {
      throw Object.assign(new Error("没有私聊这个 agent 的权限"), { status: 403 });
    }
    return createRemoteDm(
      {
        kind: "agent",
        target: { ...remoteAgent, matrixId: remoteAgent.id },
        name: remoteAgent.displayName,
        peerId: remoteAgent.id,
      },
      user,
    );
  }
  if (authEnabled && user && !canDmAgent(user, agent)) {
    throw Object.assign(new Error("没有私聊这个 agent 的权限"), { status: 403 });
  }
  const creatorId = user?.matrixId ?? store.human.id;
  const ownerId = user?.id ?? store.human.id;
  const identityIds = [...new Set([user?.matrixId, user?.id].filter(Boolean).map(String))];
  const fromId = user?.matrixId ?? user?.id ?? store.human.id;
  if (!identityIds.length) identityIds.push(fromId);
  if (dmBlockedBetween(agent, identityIds)) {
    throw Object.assign(new Error("已拉黑对方"), { status: 403, code: "peer_blocked" });
  }
  const existing = await keepOneDmRoom(
    store.rooms.filter(
      (room) =>
        room.kind === "dm" &&
        !room.closedAt &&
        room.peerId === agent.id &&
        (room.ownerId === ownerId || (!room.ownerId && ownerId === store.human.id)),
    ),
  );
  if (existing) return { room: await roomSummary(existing, user), existing: true };

  const gate = dmPolicyGate({
    fromKind: "human",
    fromId,
    fromIds: identityIds,
    targetAgent: agent,
    reason: "",
    requesterUser: user ?? (authEnabled ? null : store.human),
  });
  if (gate.action === "pending") {
    return {
      pending: true,
      existing: false,
      requestId: gate.request.id,
      agentId: agent.id,
      toAgentId: agent.id,
    };
  }
  if (gate.error) {
    throw Object.assign(new Error(gate.error), { status: gate.status, code: gate.code });
  }

  const creatorClient = await clientForUser(user);
  const roomId = await admin.createRoom(creatorClient.accessToken ?? store.human.accessToken, {
    name: agent.displayName,
    invite: [agent.id],
    isDirect: true,
  });
  await admin.join(agent.accessToken, roomId);
  const room = store.addRoom({
    id: roomId,
    kind: "dm",
    mode: "brief",
    name: agent.displayName,
    peerId: agent.id,
    memberIds: [creatorId, agent.id],
    ownerId,
    dmStates: { [agent.id]: { state: "active", by: null, reason: null, at: 0 } },
    invitePolicy: "owner",
    tenantId: user?.tenantId ?? store.human.tenantId,
    createdAt: new Date().toISOString(),
    lastReadTs: Date.now(),
  });
  await host.attachRoom(roomId, "brief", room);
  await host.syncRoomMeta?.(room);
  writeAudit({
    kind: "agent_dm_created",
    agentId: agent.id,
    peerId: fromId,
    roomId,
    existing: false,
  });
  log(`[app] dm created ${room.id} with ${agent.id}`);
  return { room: await roomSummary(room, user), existing: false };
}

async function createGroup(body, user = null) {
  const name = String(body.name ?? "").trim();
  const rawIds = Array.isArray(body.agentIds) ? body.agentIds : [];
  const ids = [...new Set(rawIds.map(String))];
  const rawHumans = Array.isArray(body.userIds) ? body.userIds : [];
  if (ids.some((id) => isSystemIdentityId(id)) || rawHumans.some((id) => isSystemIdentityId(id))) {
    throw Object.assign(new Error("system identity cannot be added as a room member"), { status: 400 });
  }
  if (!name) throw Object.assign(new Error("群聊需要一个名字"), { status: 400 });
  if (!ids.length && !rawHumans.length) {
    throw Object.assign(new Error("至少选择一个人或 agent"), { status: 400 });
  }
  const { humans: remoteHumans, agents: remoteAgents } = orgDmTargets();
  const agents = [];
  const remoteAgentCards = [];
  for (const id of ids) {
    const local = store.agent(id);
    if (local && local.status !== "deleted") {
      agents.push(local);
      continue;
    }
    const card = remoteAgents.get(id);
    if (card && ["public", "team"].includes(card.visibility ?? "public")) {
      remoteAgentCards.push(card);
      continue;
    }
    throw Object.assign(new Error("有 agent 不存在"), { status: 404 });
  }
  if (authEnabled && user) {
    const forbidden = agents.filter((agent) => !canInviteAgent(user, agent));
    if (forbidden.length) {
      throw Object.assign(new Error("没有邀请这些 agent 的权限"), { status: 403 });
    }
  }
  const creatorId = user?.matrixId ?? store.human.id;
  const remoteDirectoryUsers = await remoteOrgUsers().catch(() => []);
  const humans = [];
  for (const rawId of [...new Set(rawHumans.map(String))]) {
    const id = rawId;
    if (id === creatorId) continue;
    const target = auth.listUsers().find((item) => item.id === id || item.matrixId === id);
    if (target && target.status !== "deleted" && target.matrixId) {
      if ((target.tenantId ?? "default") !== (user?.tenantId ?? store.human.tenantId ?? "default")) {
        throw Object.assign(new Error(`user not found: ${id}`), { status: 404 });
      }
      humans.push(target);
      continue;
    }
    const remote =
      remoteHumans.get(id) ??
      (() => {
        const found = remoteDirectoryUsers.find(
          (item) => item.matrixId === id || item.id === id || localpart(item.matrixId) === id,
        );
        return found
          ? {
              matrixId: found.matrixId,
              username: found.username,
              displayName: found.displayName,
              remote: true,
            }
          : null;
      })();
    if (remote) {
      humans.push({
        matrixId: remote.matrixId,
        username: remote.username,
        displayName: remote.displayName,
        remote: true,
      });
      continue;
    }
    throw Object.assign(new Error(`user not found: ${id}`), { status: 404 });
  }
  const ownerId = user?.id ?? store.human.id;
  const inviteIds = [
    ...agents.map((a) => a.id),
    ...remoteAgentCards.map((c) => c.id),
    ...humans.map((h) => h.matrixId),
  ];
  const memberIds = [creatorId, ...inviteIds];
  const memberSet = new Set(memberIds);
  const existing = store.rooms.find(
    (room) =>
      room.kind === "group" &&
      room.name === name &&
      room.memberIds.length === memberSet.size &&
      room.memberIds.every((id) => memberSet.has(id)),
  );
  if (existing) return { room: await roomSummary(existing), existing: true };

  const creatorClient = await clientForUser(user);
  const roomId = await admin.createRoom(creatorClient.accessToken ?? store.human.accessToken, {
    name,
    invite: inviteIds,
  });
  for (const agent of agents) await admin.join(agent.accessToken, roomId);
  for (const humanUser of humans) {
    if (humanUser.remote) continue;
    const token = await matrixTokenFor(humanUser);
    if (!token)
      throw Object.assign(new Error(`cannot get Matrix token for ${humanUser.username}`), { status: 502 });
    await admin.join(token, roomId);
  }
  // Default to "lead": an @/reply/task wakes only the addressed agents, while
  // an unaddressed human message goes to one leader instead of nobody (pure
  // "mentions" leaves a room silent) or everyone ("all"). Rooms can still opt
  // into "mentions" or "all" explicitly.
  const speakingMode = ["all", "mentions", "lead"].includes(body.speakingMode) ? body.speakingMode : "lead";
  const leaderId = body.leaderId && memberIds.includes(String(body.leaderId)) ? String(body.leaderId) : null;
  const room = store.addRoom({
    id: roomId,
    kind: "group",
    mode: "brief",
    name,
    peerId: null,
    memberIds,
    ownerId,
    leaderId,
    speakingMode,
    invitePolicy: "members",
    tenantId: user?.tenantId ?? store.human.tenantId,
    createdAt: new Date().toISOString(),
    lastReadTs: Date.now(),
  });
  await host.attachRoom(roomId, "brief", room);
  await host.syncRoomMeta?.(room);
  log(`[app] group created ${room.id} "${name}" agents=${agents.length} humans=${humans.length}`);
  return { room: await roomSummary(room, user), existing: false };
}

async function updateRoom(roomId, body, user = null) {
  const room = store.room(roomId);
  if (!room) throw Object.assign(new Error("room not found"), { status: 404 });
  if (body.visibility !== undefined) {
    if (!["private", "public"].includes(body.visibility)) {
      throw Object.assign(new Error("bad room visibility"), { status: 400 });
    }
    if (authEnabled && user?.role !== "admin" && room.ownerId !== user?.id) {
      throw Object.assign(new Error("only the room owner or an admin can change visibility"), {
        status: 403,
      });
    }
    store.updateRoom(roomId, { visibility: body.visibility });
  }
  if (body.invitePolicy !== undefined) {
    if (!["members", "owner"].includes(body.invitePolicy)) {
      throw Object.assign(new Error("bad invitePolicy"), { status: 400 });
    }
    if (authEnabled && user?.role !== "admin" && room.ownerId !== user?.id) {
      throw Object.assign(new Error("only the room owner or an admin can change invite policy"), {
        status: 403,
      });
    }
    store.updateRoom(roomId, { invitePolicy: body.invitePolicy });
  }
  if (body.mode !== undefined) {
    if (authEnabled && user?.role !== "admin" && room.ownerId !== user?.id) {
      throw Object.assign(new Error("only the room owner or an admin can change the mode"), {
        status: 403,
      });
    }
    const mode = body.mode === "discussion" ? "discussion" : "brief";
    store.updateRoom(roomId, { mode });
    await host.setRoomMode(roomId, mode);
  }
  if (body.speakingMode !== undefined) {
    if (!["all", "mentions", "lead"].includes(body.speakingMode)) {
      throw Object.assign(new Error("bad speakingMode"), { status: 400 });
    }
    if (authEnabled && user?.role !== "admin" && room.ownerId !== user?.id) {
      throw Object.assign(new Error("only the room owner or an admin can change speaking mode"), {
        status: 403,
      });
    }
    store.updateRoom(roomId, { speakingMode: body.speakingMode });
  }
  if (body.leaderId !== undefined) {
    if (authEnabled && user?.role !== "admin" && room.ownerId !== user?.id) {
      throw Object.assign(new Error("only the room owner or an admin can change the leader"), {
        status: 403,
      });
    }
    const leaderId = String(body.leaderId ?? "").trim() || null;
    if (leaderId) {
      const leaderUser = auth.listUsers().find((item) => item.id === leaderId && item.status === "active");
      const leaderAgent = store.agent(leaderId);
      const validUser =
        leaderUser &&
        leaderUser.tenantId === (room.tenantId ?? "default") &&
        (leaderUser.id === room.ownerId || room.memberIds.includes(leaderUser.matrixId));
      const validAgent =
        leaderAgent &&
        leaderAgent.status !== "deleted" &&
        (leaderAgent.tenantId ?? "default") === (room.tenantId ?? "default") &&
        room.memberIds.includes(leaderAgent.id);
      if (!validUser && !validAgent) {
        throw Object.assign(new Error("leader must be an active member of this room"), { status: 400 });
      }
    }
    store.updateRoom(roomId, { leaderId });
    writeAudit({
      kind: "room_leader_update",
      roomId,
      leaderId,
      by: user?.id ?? "local",
    });
  }
  if (body.dailyBudgetUsd !== undefined) {
    const value = Number(body.dailyBudgetUsd);
    if (!Number.isFinite(value) || value < 0) {
      throw Object.assign(new Error("bad dailyBudgetUsd"), { status: 400 });
    }
    if (authEnabled && user?.role !== "admin" && room.ownerId !== user?.id) {
      throw Object.assign(new Error("only the room owner or an admin can change the budget"), {
        status: 403,
      });
    }
    store.updateRoom(roomId, { dailyBudgetUsd: value });
    writeAudit({
      kind: "room_budget_update",
      roomId,
      dailyBudgetUsd: value,
      by: user?.id ?? "local",
    });
  }
  await host.syncRoomMeta?.(store.room(roomId));
  return roomSummary(store.room(roomId));
}

/**
 * Resolve Matrix tokens for admin invites in priority order: admin self (if
 * already an active member), room owner, service human. Inactive users are
 * filtered by inviteActorCandidates. The caller retries the next actor on a
 * Matrix 403 instead of failing on the first bad token.
 */
async function resolveRoomInviteActors(room, adminUser) {
  const owner =
    auth.listUsers().find((user) => user.id === room.ownerId || user.matrixId === room.ownerId) ?? null;
  const candidates = inviteActorCandidates({
    room,
    admin: adminUser,
    owner,
    serviceHuman: store.human,
  });
  const actors = [];
  for (const candidate of candidates) {
    const token = await matrixTokenFor(candidate.user);
    if (token) actors.push({ token, source: candidate.source });
  }
  return actors;
}

function isMatrixForbidden(err) {
  return /M_FORBIDDEN|\b403\b/.test(err?.message ?? "");
}

/**
 * Invite one target, advancing through the resolved actors on 403. `state`
 * carries the current actor index so a batch keeps using the actor that last
 * worked and skips ones Matrix rejected. Exhausting all actors is a 409.
 * Non-403 errors (network, bad target) propagate unchanged.
 */
async function inviteWithFailover({ actors, state, roomId, targetId }) {
  for (let index = state.index; index < actors.length; index += 1) {
    try {
      await admin.invite(actors[index].token, roomId, targetId);
      state.index = index;
      return actors[index].source;
    } catch (err) {
      if (!isMatrixForbidden(err)) throw err;
      state.index = index + 1;
    }
  }
  throw Object.assign(
    new Error(`no invite actor with Matrix power could invite ${targetId} (tried ${actors.length})`),
    { status: 409 },
  );
}

/**
 * Resolve a read-only Matrix client for Oversight without joining the room.
 * The order matches admin room actions: admin self (only when already a
 * member), then the room owner, then the service human. Membership is checked
 * against room.memberIds before any token is used; nothing available means a
 * 409 at the route, never a silent fallback to a non-member admin client.
 */
async function resolveRoomReadActor(room, adminUser) {
  const owner =
    auth.listUsers().find((user) => user.id === room.ownerId || user.matrixId === room.ownerId) ?? null;
  const candidates = inviteActorCandidates({
    room,
    admin: adminUser,
    owner,
    serviceHuman: store.human,
  });
  for (const candidate of candidates) {
    const token = await matrixTokenFor(candidate.user);
    if (!token) continue;
    try {
      const client = await clientForUser(candidate.user);
      return { client, user: candidate.user, source: candidate.source };
    } catch {
      // Try the next member; the caller fails closed when none works.
    }
  }
  return null;
}

async function addMembers(roomId, body, user = undefined) {
  const room = store.room(roomId);
  if (!room) throw Object.assign(new Error("room not found"), { status: 404 });
  if (room.kind === "dm") throw Object.assign(new Error("私聊不能加人；请新建群聊"), { status: 400 });
  if (authEnabled && user !== undefined && !canInviteInRoom({ room, user, authEnabled })) {
    throw Object.assign(new Error("当前房间的邀请策略不允许你邀请成员"), { status: 403 });
  }
  const raw = Array.isArray(body.agentIds) ? body.agentIds : [];
  const ids = [...new Set(raw.map(String))].filter(
    (id) => !room.memberIds.includes(id) && !isSystemIdentityId(id),
  );
  const agents = [];
  for (const id of ids) {
    const local = store.agent(id);
    if (local) {
      agents.push(local);
      continue;
    }
    // Peer-host agents from the org directory are invited through Matrix
    // federation; their own host's gateway accepts the invite and joins.
    const remote = orgDmTargets().agents.get(id);
    if (remote) agents.push(remote);
  }
  const humanIds = [...new Set((Array.isArray(body.userIds) ? body.userIds : []).map(String))].filter(
    (id) => !isSystemIdentityId(id),
  );
  if (authEnabled && user !== undefined) {
    const forbidden = agents.filter((agent) => !canInviteAgent(user, agent));
    if (forbidden.length) {
      writeAudit({
        kind: "access_deny",
        method: "POST",
        path: `/api/rooms/${roomId}/members`,
        userId: user?.id ?? null,
        reason: "agent_invite_forbidden",
        roomId,
        agentIds: forbidden.map((agent) => agent.id),
      });
      throw Object.assign(new Error("没有邀请这些 agent 的权限"), { status: 403 });
    }
  }
  // Invite as the acting user (the room member asking), not the service
  // account: a private room rejects an inviter who is not in the room.
  const inviterToken = (await clientForUser(user)).accessToken ?? store.human.accessToken;
  const addedHumans = [];
  if (humanIds.length) {
    if (
      authEnabled &&
      user?.role !== "admin" &&
      room.ownerId !== user?.id &&
      !canInviteInRoom({ room, user, authEnabled })
    ) {
      throw Object.assign(new Error("only the room owner or an admin can invite humans"), { status: 403 });
    }
    for (const humanId of humanIds) {
      const target = auth
        .listUsers()
        .find((item) => (item.id === humanId || item.matrixId === humanId) && item.status === "active");
      if (target) {
        if (!target.matrixId) {
          throw Object.assign(new Error(`user has no Matrix identity: ${target.username}`), { status: 400 });
        }
        if ((target.tenantId ?? "default") !== (room.tenantId ?? "default")) {
          throw Object.assign(new Error(`user is in another tenant: ${target.username}`), { status: 400 });
        }
        if (room.memberIds.includes(target.matrixId)) continue;
        await admin.invite(inviterToken, roomId, target.matrixId);
        const token = await matrixTokenFor(target);
        if (!token)
          throw Object.assign(new Error(`cannot get Matrix token for ${target.username}`), { status: 502 });
        await admin.join(token, roomId);
        room.memberIds = [...new Set([...room.memberIds, target.matrixId])];
        addedHumans.push(target.matrixId);
        log(`[app] room ${roomId} invited human ${target.matrixId}`);
        continue;
      }
      // Remote organization members (peer host users) are invited through
      // Matrix federation; their own host's invite watcher joins the room.
      let remote = orgDmTargets().humans.get(humanId);
      if (!remote) {
        const directory = await remoteOrgUsers().catch(() => []);
        const found = directory.find(
          (item) => item.matrixId === humanId || item.id === humanId || localpart(item.matrixId) === humanId,
        );
        if (found) {
          remote = { id: found.id, matrixId: found.matrixId, displayName: found.displayName };
        }
      }
      if (!remote?.matrixId) throw Object.assign(new Error(`user not found: ${humanId}`), { status: 404 });
      if (room.memberIds.includes(remote.matrixId)) continue;
      await admin.invite(inviterToken, roomId, remote.matrixId);
      room.memberIds = [...new Set([...room.memberIds, remote.matrixId])];
      addedHumans.push(remote.matrixId);
      log(`[app] room ${roomId} invited remote human ${remote.matrixId}`);
    }
  }
  for (const agent of agents) {
    await admin.invite(inviterToken, roomId, agent.id);
    if (!agent.remote) await admin.join(agent.accessToken, roomId);
  }
  store.updateRoom(roomId, {
    memberIds: [...new Set([...room.memberIds, ...agents.map((a) => a.id)])],
  });
  // A human joined, so the room is no longer humanless. Keep it paused until
  // someone explicitly resumes; just stop reporting the stale auto-pause reason.
  if (addedHumans.length && store.room(roomId)?.pausedReason === "humanless") {
    store.updateRoom(roomId, { pausedReason: null });
  }
  await host.syncRoom(roomId);
  log(`[app] room ${roomId} invited ${agents.map((a) => a.id).join(",")}`);
  return {
    room: await roomSummary(store.room(roomId), user),
    added: agents.map((a) => a.id),
    addedHumans,
  };
}

/**
 * Admin batch add, independent of room membership and invite policy.
 *
 * All targets are validated before any Matrix call. Invites advance through
 * self -> owner -> service on Matrix 403. Successful targets are persisted
 * once at the end; failures are audited per target and returned explicitly,
 * so a partial batch is never reported as a full success.
 */
async function adminAddMembers({ room, body, adminUser, actorUser }) {
  const plan = planAdminMemberAdd({
    room,
    body,
    // Include the service human so a Matrix-id candidate can be resolved even
    // when auth has no user record for it.
    users: humanRoster(auth.listUsers(), store.human),
    agentOf: (id) => store.agent(id),
  });
  if (!plan.ok) throw Object.assign(new Error(plan.error), { status: plan.status ?? 400 });
  if (!plan.agents.length && !plan.humans.length) {
    // Everything was already a member: a no-op is not a 409 token failure.
    return {
      added: [],
      addedHumans: [],
      failed: [],
      skipped: plan.skipped,
      syncError: null,
      degraded: false,
    };
  }

  const actors = await resolveRoomInviteActors(room, adminUser);
  if (!actors.length) {
    throw Object.assign(
      new Error(
        "no room member with invite power available (admin is not a member and no owner/service token was found)",
      ),
      { status: 409 },
    );
  }

  const by = actorUser?.id ?? "local";
  const state = { index: 0 };
  const added = [];
  const addedHumans = [];
  const failed = [];
  // Success audits are only written after the local commit and sync attempt,
  // so an audit never claims a member was added before it is persisted.
  const succeeded = [];

  function recordFailure(entry) {
    failed.push(entry);
    writeAudit(
      adminRoomAuditEvent("admin_room_member_add_failed", {
        roomId: room.id,
        tenantId: roomTenantId(room),
        by,
        memberId: entry.matrixId ?? entry.id,
        memberKind: entry.kind,
        reason: String(entry.reason ?? "").slice(0, 500),
      }),
    );
  }

  for (const target of plan.humans) {
    try {
      const tokenSource = await inviteWithFailover({
        actors,
        state,
        roomId: room.id,
        targetId: target.matrixId,
      });
      const token = await matrixTokenFor(target);
      if (!token) {
        throw Object.assign(new Error(`cannot get Matrix token for ${target.username}`), {
          status: 502,
        });
      }
      await admin.join(token, room.id);
      addedHumans.push(target.matrixId);
      succeeded.push({
        kind: "human",
        id: target.id,
        matrixId: target.matrixId,
        tokenSource,
      });
    } catch (err) {
      recordFailure({
        kind: "human",
        id: target.id,
        matrixId: target.matrixId,
        reason: err?.message ?? String(err),
      });
    }
  }

  for (const agent of plan.agents) {
    try {
      if (!agent.accessToken) throw new Error(`agent has no Matrix token: ${agent.id}`);
      const tokenSource = await inviteWithFailover({
        actors,
        state,
        roomId: room.id,
        targetId: agent.id,
      });
      await admin.join(agent.accessToken, room.id);
      added.push(agent.id);
      succeeded.push({ kind: "agent", id: agent.id, tokenSource });
    } catch (err) {
      recordFailure({ kind: "agent", id: agent.id, reason: err?.message ?? String(err) });
    }
  }

  let syncError = null;
  if (succeeded.length) {
    try {
      store.updateRoom(room.id, {
        memberIds: [...new Set([...(room.memberIds ?? []), ...added, ...addedHumans])],
      });
      // A human joined; keep the room paused but drop the stale humanless reason.
      if (addedHumans.length && store.room(room.id)?.pausedReason === "humanless") {
        store.updateRoom(room.id, { pausedReason: null });
      }
    } catch (err) {
      // Matrix already added these; local persistence failed. Record failure
      // per target instead of claiming success.
      for (const entry of succeeded) {
        recordFailure({
          kind: entry.kind,
          id: entry.id,
          matrixId: entry.matrixId,
          reason: `local commit failed: ${err?.message ?? String(err)}`,
        });
      }
      throw err;
    }
    syncError = await host.syncRoom(room.id).then(
      () => null,
      (err) => err,
    );
    if (syncError) {
      writeAudit(
        adminRoomAuditEvent("admin_room_member_sync_failed", {
          roomId: room.id,
          tenantId: roomTenantId(room),
          by,
          error: String(syncError?.message ?? syncError).slice(0, 500),
        }),
      );
    }
    // Success audits are written after the local commit and sync attempt.
    for (const entry of succeeded) {
      writeAudit(
        adminRoomAuditEvent("admin_room_member_add", {
          roomId: room.id,
          tenantId: roomTenantId(room),
          by,
          memberId: entry.matrixId ?? entry.id,
          memberKind: entry.kind,
          tokenSource: entry.tokenSource,
        }),
      );
    }
  }
  return {
    added,
    addedHumans,
    failed,
    skipped: plan.skipped,
    syncError: syncError ? String(syncError?.message ?? syncError) : null,
    degraded: Boolean(syncError),
  };
}

const roomLeaveQueue = createKeyedSerialQueue();
const dmCreateQueue = createKeyedSerialQueue();

async function removeHumanMember(roomId, memberId, actor) {
  return roomLeaveQueue(roomId, () => removeHumanMemberLocked(roomId, memberId, actor));
}

async function removeHumanMemberLocked(roomId, memberId, actor) {
  const room = store.room(roomId);
  if (!room) throw Object.assign(new Error("room not found"), { status: 404 });
  if (memberId === store.human.id) {
    const selfLeave = Boolean(actor && (actor.matrixId === memberId || actor.id === memberId));
    const allowed =
      selfLeave ||
      (room.kind === "group" && (!authEnabled || actor?.role === "admin" || room.ownerId === actor?.id));
    if (!allowed) {
      throw Object.assign(new Error("cannot remove the service human from this room"), { status: 403 });
    }
  }
  const target = auth.listUsers().find((user) => user.matrixId === memberId);
  if (!target) throw Object.assign(new Error("human member not found"), { status: 404 });
  if (authEnabled) {
    const allowed = actor?.role === "admin" || actor?.matrixId === memberId || room.ownerId === actor?.id;
    if (!allowed) throw Object.assign(new Error("没有移除这个成员的权限"), { status: 403 });
  }
  const token = await matrixTokenFor(target);
  if (!token) throw Object.assign(new Error("cannot get Matrix token for member"), { status: 502 });
  if (controlIdentityMode === "system") {
    const lastHuman = needsSystemForLastHumanLeave({
      room,
      users: auth.listUsers(),
      leavingMatrixId: memberId,
    });
    if (lastHuman) {
      let stage = "probe";
      try {
        await ensureSystemInRoom(roomId, {
          force: true,
          inviterPreference: [{ id: memberId, token }],
        });
        stage = "confirm";
      } catch (err) {
        writeAudit({
          kind: "control_identity_leave_guard_failed",
          roomId,
          memberId,
          stage,
          error: String(err?.message ?? err).slice(0, 500),
        });
        throw Object.assign(
          new Error(`cannot ensure system identity before last human leaves: ${err?.message ?? err}`),
          { status: 503, code: "system_identity_leave_guard_failed" },
        );
      }
    } else {
      try {
        await ensureSystemInRoom(roomId, { inviterPreference: [{ id: memberId, token }] });
      } catch (err) {
        writeAudit({
          kind: "control_identity_join_failed",
          roomId,
          systemId: systemIdentity?.id ?? null,
          error: String(err?.message ?? err).slice(0, 500),
          stage: "human_leave_best_effort",
        });
      }
    }
  }
  await admin.leave(token, roomId);
  const after = roomAfterHumanLeave({
    room,
    users: auth.listUsers(),
    leavingUserId: target.id,
    leavingMatrixId: memberId,
  });
  if (room.kind === "dm" && after.lastHuman) {
    await deleteRoom(roomId).catch((err) =>
      log(`[app] delete DM after leave ${roomId} failed: ${err.message}`),
    );
    if (!store.room(roomId)) {
      writeAudit({
        kind: "room_member_remove",
        roomId,
        memberId,
        by: actor?.id ?? "local",
        lastHuman: true,
        deleted: true,
      });
      log(`[app] room ${roomId} removed human ${memberId} (DM deleted)`);
      return { room: null, removed: memberId, lastHuman: true, paused: true, deleted: true };
    }
  }
  room.memberIds = after.memberIds;
  room.ownerId = after.ownerId;
  const others = !after.lastHuman;
  const nextOwner = after.nextOwner;
  if (after.paused) {
    room.paused = true;
    room.pausedReason = after.pausedReason;
  }
  store.save();
  await host.syncRoom(roomId);
  if (nextOwner) {
    const leavingActor = actorFromUser(target);
    const nextOwnerId = nextOwner.matrixId ?? nextOwner.id;
    await sendControlMessage(
      roomId,
      {
        threadId: "main",
        text: `owner 已转给 ${displayNameOfUser(nextOwner)}`,
        mentions: nextOwnerId ? [nextOwnerId] : [],
      },
      { event: "room_notice", actor: leavingActor },
    ).catch(() => {});
    writeAudit({
      kind: "room_owner_transfer",
      roomId,
      from: target.id,
      to: nextOwner.id,
      by: actor?.id ?? "local",
    });
  }
  if (!others) {
    await host
      .setRoomPaused({ roomId, paused: true, by: actor?.id ?? "local" })
      .catch((err) => log(`[app] auto-pause ${roomId} failed: ${err.message}`));
    await sendControlMessage(
      roomId,
      {
        threadId: "main",
        text: `${displayNameOfUser(target)} 已退出房间；没有人类成员，房间已自动暂停。`,
      },
      { event: "room_notice", actor: actorFromUser(target) },
    ).catch(() => {});
    writeAudit({
      kind: "room_auto_pause_humanless",
      roomId,
      by: actor?.id ?? "local",
    });
  } else {
    await sendControlMessage(
      roomId,
      {
        threadId: "main",
        text: `${displayNameOfUser(target)} 已退出房间`,
      },
      { event: "room_notice", actor: actorFromUser(target) },
    ).catch(() => {});
  }
  writeAudit({
    kind: "room_member_remove",
    roomId,
    memberId,
    by: actor?.id ?? "local",
    lastHuman: !others,
  });
  log(`[app] room ${roomId} removed human ${memberId}${others ? "" : " (last human, paused)"}`);
  return {
    room: await roomSummary(store.room(roomId), actor),
    removed: memberId,
    lastHuman: !others,
    paused: !others,
  };
}

/**
 * Matrix says the sender has already left. Repair the stale control-plane
 * state: drop the member, transfer ownership, or remove a dead DM.
 */
async function dropStaleRoomMember(roomId, memberId) {
  const room = store.room(roomId);
  if (!room) return { removed: false };
  const target = auth.listUsers().find((user) => user.matrixId === memberId);
  if (!target) return { removed: false };
  const after = roomAfterHumanLeave({
    room,
    users: auth.listUsers(),
    leavingUserId: target.id,
    leavingMatrixId: memberId,
  });
  if (room.kind === "dm" && after.lastHuman) {
    await deleteRoom(roomId).catch((err) => log(`[app] stale DM delete ${roomId} failed: ${err.message}`));
    writeAudit({ kind: "room_member_stale_drop", roomId, memberId, deleted: true });
    return { removed: true, deleted: true, lastHuman: true };
  }
  room.memberIds = after.memberIds;
  room.ownerId = after.ownerId;
  if (after.paused) {
    room.paused = true;
    room.pausedReason = after.pausedReason;
  }
  store.save();
  if (after.paused) {
    await host
      .setRoomPaused({ roomId, paused: true, by: memberId })
      .catch((err) => log(`[app] stale auto-pause ${roomId} failed: ${err.message}`));
  }
  writeAudit({
    kind: "room_member_stale_drop",
    roomId,
    memberId,
    lastHuman: after.lastHuman,
  });
  return { removed: true, paused: after.paused, lastHuman: after.lastHuman };
}

async function removeMember(roomId, agentId, actor = null) {
  const room = store.room(roomId);
  if (!room) throw Object.assign(new Error("room not found"), { status: 404 });
  if (room.kind === "dm") throw Object.assign(new Error("私聊请直接删除会话"), { status: 400 });
  if (authEnabled && actor?.role !== "admin" && room.ownerId !== actor?.id) {
    throw Object.assign(new Error("only the room owner or an admin can remove an agent"), {
      status: 403,
    });
  }
  const agent = store.agent(agentId);
  if (!agent || agent.status === "deleted")
    throw Object.assign(new Error("agent not found"), { status: 404 });
  if (!room.memberIds.includes(agent.id))
    throw Object.assign(new Error("agent 不在这个房间里"), { status: 404 });
  if (host.agentStatus(agent.id) === "working")
    throw Object.assign(new Error("agent 正在运行，等这一轮结束或先暂停再移除"), { status: 409 });
  await admin.leave(agent.accessToken, roomId);
  room.memberIds = room.memberIds.filter((id) => id !== agent.id);
  store.save();
  await host.removeRoomMember(roomId, agent.id);
  log(`[app] room ${roomId} removed ${agent.id}`);
  return { room: await roomSummary(store.room(roomId)), removed: agent.id };
}

async function deleteAgent(agentId) {
  const agent = store.agent(agentId);
  if (!agent || agent.status === "deleted")
    throw Object.assign(new Error("agent not found"), { status: 404 });
  if (host.agentStatus(agent.id) === "working")
    throw Object.assign(new Error("agent 正在运行，等这一轮结束或先暂停再删除"), { status: 409 });
  releaseAgentLeases(agent.id, "agent_deleted");

  const rooms = store.rooms.filter((room) => room.memberIds.includes(agent.id));
  for (const room of rooms) {
    if (room.kind === "dm" && room.peerId === agent.id) {
      // A DM exists only for this agent; remove the room from the human's list.
      await deleteRoom(room.id).catch((err) => log(`[app] delete DM ${room.id} failed: ${err.message}`));
      continue;
    }
    await admin
      .leave(agent.accessToken, room.id)
      .catch((err) => log(`[app] ${agent.name} leave ${room.id} failed: ${err.message}`));
    room.memberIds = room.memberIds.filter((id) => id !== agent.id);
    store.save();
  }

  agent.status = "deleted";
  agent.deletedAt = new Date().toISOString();
  store.save();
  await host.removeAgent(agent.id);
  log(`[app] agent removed ${agent.id}`);
  refreshNodeDiscovery();
  return { ok: true };
}

async function deleteRoom(roomId) {
  const room = store.room(roomId);
  if (!room) throw Object.assign(new Error("room not found"), { status: 404 });
  // Stop turns first; otherwise gateway.removeRoom waits behind a running turn
  // and the HTTP request can hang forever.
  await host
    .setRoomPaused({ roomId, paused: true, by: store.human.id, silent: true })
    .catch((err) => log(`[app] pause before delete failed: ${err.message}`));
  await admin
    .leave(store.human.accessToken, roomId)
    .catch((err) => log(`[app] human leave failed: ${err.message}`));
  for (const memberId of room.memberIds) {
    const agent = store.agent(memberId);
    if (!agent) continue;
    await admin
      .leave(agent.accessToken, roomId)
      .catch((err) => log(`[app] ${agent.name} leave failed: ${err.message}`));
  }
  const cleaned = await Promise.race([
    host
      .removeRoom(roomId)
      .then(() => true)
      .catch(() => false),
    new Promise((resolve) => setTimeout(() => resolve(false), 5000)),
  ]);
  if (!cleaned) log(`[app] gateway removeRoom ${roomId} timed out; state removed anyway`);
  store.removeRoom(roomId);
  log(`[app] room removed ${roomId}`);
  return { ok: true };
}

function roomTenantId(room) {
  return room?.tenantId ?? "default";
}

function agentTenantId(agent) {
  return agent?.tenantId ?? "default";
}

function taskTenantOf(task) {
  if (!task) return null;
  if (task.roomId) {
    const room = store.room(task.roomId);
    if (room) return roomTenantId(room);
  }
  if (task.owner) {
    const agent = store.agent(task.owner);
    if (agent) return agentTenantId(agent);
  }
  if (task.goalId) {
    const goal = goals.get(task.goalId);
    if (goal) return goalTenantId(goal);
  }
  return null;
}

function artifactTenantOf(artifact) {
  if (!artifact) return null;
  if (artifact.taskId) {
    const tenant = taskTenantOf(tasks.get(artifact.taskId));
    if (tenant) return tenant;
  }
  if (artifact.roomId) {
    const room = store.room(artifact.roomId);
    if (room) return roomTenantId(room);
  }
  if (artifact.agentId) {
    const agent = store.agent(artifact.agentId);
    if (agent) return agentTenantId(agent);
  }
  return null;
}

function turnTenantOf(turn) {
  if (!turn) return null;
  if (turn.roomId) {
    const room = store.room(turn.roomId);
    if (room) return roomTenantId(room);
  }
  if (turn.agentId) {
    const agent = store.agent(turn.agentId);
    if (agent) return agentTenantId(agent);
  }
  return null;
}

/**
 * Resolve the tenant at write time and persist it with the event, so read-side
 * filters do not reverse-resolve tenantId from roomId/agentId. Explicit
 * entry.tenantId wins; otherwise the room/agent/task context is used and
 * system-wide events fall back to the local tenant.
 */
function auditTenantFor(entry = {}) {
  if (entry.tenantId) return entry.tenantId;
  if (entry.roomId) {
    const room = store.room(entry.roomId);
    if (room) return roomTenantId(room);
  }
  if (entry.agentId) {
    const agent = store.agent(entry.agentId);
    if (agent) return agentTenantId(agent);
  }
  if (entry.taskId) {
    const tenantId = taskTenantOf(tasks.get(entry.taskId));
    if (tenantId) return tenantId;
  }
  if (entry.turnId) {
    const tenantId = turnTenantOf(host.turnStore.get(entry.turnId));
    if (tenantId) return tenantId;
  }
  if (entry.goalId) {
    const goal = goals.get(String(entry.goalId));
    if (goal) return goalTenantId(goal);
  }
  return store.human?.tenantId ?? "default";
}

function decisionViewerId(authUser) {
  return authUser?.matrixId ?? authUser?.id ?? store.human.id;
}

function parseDecisionMessageIds(rawIds, { allowOmitted = false } = {}) {
  if (rawIds === undefined && allowOmitted) return { ok: true, ids: null };
  if (!Array.isArray(rawIds) || rawIds.length < 1 || rawIds.length > 200) {
    return { ok: false, error: "messageIds must be an array of 1-200 ids" };
  }
  const ids = [];
  for (const raw of rawIds) {
    if (typeof raw !== "string" || !raw || raw.length > 200) {
      return { ok: false, error: "bad message id" };
    }
    ids.push(raw);
  }
  return { ok: true, ids };
}

function writeAudit(entry = {}) {
  const enriched = { ...entry, tenantId: auditTenantFor(entry) };
  host.gateway.audit.write(enriched);
  try {
    mirrorAuditToPeer(enriched);
  } catch (err) {
    log(`[app] peer event mirror failed: ${err.message}`);
  }
}

function peerAgentForEvent(entry) {
  const peerOfAgent = (agentId) => {
    if (!agentId) return null;
    const agent = store.agent(String(agentId));
    const hostId = agent?.hostId ?? "";
    return String(hostId).startsWith("peer:") ? String(hostId).slice("peer:".length) : null;
  };
  const direct = peerOfAgent(entry?.agentId);
  if (direct) return direct;
  if (entry?.taskId) {
    const task = tasks.get(String(entry.taskId));
    const fromTask = peerOfAgent(task?.owner);
    if (fromTask) return fromTask;
  }
  if (entry?.approvalId) {
    const approval = approvals.get(String(entry.approvalId));
    const fromApproval = peerOfAgent(approval?.agentId);
    if (fromApproval) return fromApproval;
  }
  return peerOfAgent(entry?.ownerId);
}

function mirrorAuditToPeer(entry) {
  if (!entry || typeof entry.kind !== "string") return;
  const kind = entry.kind;
  if (!(kind === "tool_gate" || kind.startsWith("task_") || kind.startsWith("approval_"))) return;
  const peerNodeId = peerAgentForEvent(entry);
  if (!peerNodeId || !peerStore.get(peerNodeId)) return;
  peerOutbox.enqueue({ peerNodeId, kind, payload: entry });
  schedulePeerOutboxFlush(peerNodeId);
}

const peerFlushRuns = new Set();

async function flushPeerOutbox(peerNodeId) {
  if (peerFlushRuns.has(peerNodeId)) return;
  const initial = peerStore.get(peerNodeId);
  if (!initial || initial.status !== "active" || !initial.outboundToken) return;
  peerFlushRuns.add(peerNodeId);
  try {
    while (true) {
      const peer = peerStore.get(peerNodeId);
      if (!peer || peer.status !== "active" || !peer.outboundToken) return;
      const events = peerOutbox.pending(peerNodeId, 100);
      if (!events.length) return;
      const res = await fetch(`${peer.endpoint}/api/peer/events`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-AgentIM-Node": nodeIdentity.nodeId,
          Authorization: `Bearer ${peer.outboundToken}`,
        },
        body: JSON.stringify({ events }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) {
        if (res.status === 401) peerStore.markOffline(peerNodeId);
        return;
      }
      const data = await res.json().catch(() => null);
      const acceptedIds = Array.isArray(data?.acceptedIds)
        ? data.acceptedIds
        : events.map((event) => event.id);
      const acked = peerOutbox.ack(peerNodeId, acceptedIds);
      if (acked === 0) return;
    }
  } catch {
    // Keep events queued; the peer ping loop / next inbound call retries.
  } finally {
    peerFlushRuns.delete(peerNodeId);
  }
}

function schedulePeerOutboxFlush(peerNodeId) {
  queueMicrotask(() => {
    flushPeerOutbox(peerNodeId).catch(() => {});
  });
}

/**
 * For destructive actions whose state change already happened: a failed audit
 * write must not turn a completed delete into a 500. The action is logged and
 * the audit gap is explicit; ordinary mutations keep using writeAudit so an
 * audit failure is still surfaced.
 */
function writeAuditBestEffort(entry = {}) {
  try {
    writeAudit(entry);
  } catch (err) {
    log(`[app] audit write failed after destructive action: ${err?.message ?? err}`);
  }
}

function auditDeny(req, reason, detail = {}) {
  try {
    writeAudit({
      kind: "access_deny",
      method: req.method,
      // Pagination cursors in the URL can be long; keep audit lines bounded.
      path: String(req.url ?? "").slice(0, 500),
      userId: req.authUser?.id ?? null,
      reason,
      ...detail,
    });
  } catch {
    // audit is best-effort; never block the request path
  }
}

function requireAdmin(user) {
  if (!authEnabled) throw Object.assign(new Error("auth is disabled"), { status: 400 });
  if (!user || user.role !== "admin") throw Object.assign(new Error("admin only"), { status: 403 });
}

function requireAdminOrLocal(user) {
  if (!authEnabled) return;
  if (!user || user.role !== "admin") throw Object.assign(new Error("admin only"), { status: 403 });
}

// Host-level control plane: only admins of the bound host tenant may read or
// change it (another tenant's admin is not the host master).
function requireHostTenantAdmin(user) {
  requireAdminOrLocal(user);
  if (authEnabled && (!user || !sameTenant(store.human, user))) {
    throw Object.assign(new Error("host tenant admin required"), { status: 403 });
  }
}

function requireAutomationAdmin(user) {
  if (authEnabled && user?.role === "admin" && !sameTenant(store.human, user)) {
    throw Object.assign(new Error("automation not found"), {
      status: 404,
      code: "automation_not_found",
    });
  }
  try {
    requireHostTenantAdmin(user);
  } catch (error) {
    if (error.status === 403) error.code = "automation_admin_required";
    throw error;
  }
}

function automationTenantId() {
  return String(store.human.tenantId ?? "default");
}

function validateAutomationOwner(value, user) {
  const raw = String(value ?? (!authEnabled ? store.human.id : (user?.id ?? ""))).trim();
  if (!raw) {
    throw Object.assign(new Error("automation ownerId required"), {
      status: 400,
      code: "invalid_automation_owner",
    });
  }
  if (!authEnabled) {
    if (![store.human.id, store.human.matrixId].filter(Boolean).includes(raw)) {
      throw Object.assign(new Error("automation owner must be the local host admin"), {
        status: 400,
        code: "invalid_automation_owner",
      });
    }
    return store.human.id;
  }
  const target = auth
    .listUsers()
    .find(
      (item) =>
        (item.status ?? "active") === "active" &&
        item.role === "admin" &&
        sameTenant(store.human, item) &&
        (item.id === raw || item.matrixId === raw),
    );
  if (!target) {
    throw Object.assign(new Error("automation owner must be an active host-tenant admin"), {
      status: 400,
      code: "invalid_automation_owner",
    });
  }
  return target.id;
}

function automationOwnerName(rule) {
  const owner = auth.listUsers().find((item) => item.id === rule.ownerId || item.matrixId === rule.ownerId);
  return owner?.displayName || owner?.username || rule.ownerId;
}

function automationOwnerIsValid(rule) {
  if (!authEnabled) return true;
  return auth
    .listUsers()
    .some(
      (item) =>
        (item.status ?? "active") === "active" &&
        item.role === "admin" &&
        sameTenant(store.human, item) &&
        item.id === rule.ownerId,
    );
}

function automationOwnerUser(rule) {
  return authEnabled
    ? auth
        .listUsers()
        .find(
          (item) =>
            (item.status ?? "active") === "active" &&
            item.role === "admin" &&
            sameTenant(store.human, item) &&
            item.id === rule.ownerId,
        )
    : store.human;
}

function resolveAutomationRoom(rule, roomId) {
  const room = roomId ? store.room(String(roomId)) : null;
  if (!room || roomTenantId(room) !== rule.tenantId) return null;
  if (!authEnabled) return room;
  const owner = automationOwnerUser(rule);
  return owner && canAccessRoom(owner, room) ? room : null;
}

function taskOriginFromAutomation(automation) {
  if (!automation || typeof automation !== "object") return null;
  const ruleId = String(automation.ruleId ?? automation.id ?? "").trim();
  const runId = String(automation.runId ?? "").trim();
  if (!ruleId || !runId) return null;
  return {
    kind: "automation",
    ruleId: ruleId.slice(0, 200),
    runId: runId.slice(0, 200),
    rootRunId: String(automation.rootRunId ?? runId).slice(0, 200),
    actionIndex:
      automation.actionIndex === null || automation.actionIndex === undefined
        ? null
        : Math.max(0, Math.trunc(Number(automation.actionIndex) || 0)),
    chainDepth: Math.max(0, Math.trunc(Number(automation.chainDepth) || 0)),
    createdAt: new Date().toISOString(),
  };
}

function notifyAutomationTaskChange(task, action, meta = {}) {
  if (!automationEngine || !task) return;
  let type = null;
  const previousStatus = meta?.previousStatus ?? null;
  if (action === "create") type = "task.created";
  else if (previousStatus !== task.status && task.status === "done") type = "task.done";
  else if (previousStatus !== task.status && task.status === "blocked") type = "task.blocked";
  if (!type) return;
  const originMeta =
    task.origin && typeof task.origin === "object" && task.origin.kind === "automation" ? task.origin : null;
  const chainDepth = Math.max(0, Math.trunc(Number(originMeta?.chainDepth) || 0));
  const event = {
    id: `task:${task.id}:${task.revision ?? meta?.revision ?? 0}`,
    type,
    tenantId: taskTenantOf(task),
    occurredAt: new Date().toISOString(),
    roomId: task.roomId ?? null,
    taskId: task.id,
    origin: {
      source: originMeta ? "automation_effect" : "live",
      ruleId: originMeta?.ruleId ?? null,
      runId: originMeta?.runId ?? null,
      rootRunId: originMeta?.rootRunId ?? originMeta?.runId ?? null,
      chainDepth,
    },
    data: {
      task: {
        id: task.id,
        title: task.title,
        status: task.status,
        previousStatus,
        roomId: task.roomId ?? null,
        goalId: task.goalId ?? null,
        owner: task.owner ?? null,
        assignee: task.assignee ?? null,
        priority: task.priority ?? 0,
        kind: task.kind ?? "task",
        needsAttention: Boolean(task.needsAttention),
        revision: task.revision ?? 0,
        updatedAt: task.updatedAt ?? null,
      },
    },
  };
  void automationEngine
    .handleEvent(event)
    .catch((error) => log(`[automation] task event ${event.id} failed: ${error.message}`));
}

function automationActionError(code, message) {
  throw Object.assign(new Error(message), { code });
}

async function automationCreateTask(rule, run, step, input) {
  const prior = tasks
    .list()
    .find(
      (task) =>
        task.origin?.kind === "automation" &&
        task.origin.ruleId === rule.id &&
        task.origin.runId === run.id &&
        task.origin.actionIndex === step.index,
    );
  if (prior) {
    if (input.dispatchNow && prior.status === "pending") {
      try {
        await dispatchTask(prior, `automation:${rule.id}`);
      } catch (error) {
        error.code ??= "task_dispatch_failed";
        throw error;
      }
    }
    if (input.dispatchNow && !["active", "awaiting", "done", "cancelled"].includes(prior.status)) {
      automationActionError("task_dispatch_failed", `task is ${prior.status}`);
    }
    return { taskId: prior.id };
  }
  const ownerUser = automationOwnerUser(rule);
  const room = input.roomId ? resolveAutomationRoom(rule, input.roomId) : null;
  if (input.roomId && !room) {
    automationActionError("target_not_found", "task.create room not found");
  }
  let owner = null;
  if (input.owner) {
    owner = store.agent(input.owner);
    if (
      !owner ||
      owner.status !== "active" ||
      agentTenantId(owner) !== rule.tenantId ||
      (room && !room.memberIds?.includes(owner.id))
    ) {
      automationActionError("target_not_found", "task.create owner not found");
    }
  }
  let goal = null;
  if (input.goalId) {
    goal = goals.get(input.goalId);
    if (!goal || !goalVisible(goal, ownerUser)) {
      automationActionError("target_not_found", "task.create goal not found");
    }
  }
  let task;
  try {
    task = tasks.create({
      title: input.title,
      description: input.description,
      acceptance: input.acceptance || null,
      owner: owner?.id ?? null,
      roomId: room?.id ?? null,
      goalId: goal?.id ?? null,
      priority: input.priority,
      dueAt: input.dueAt,
      createdBy: rule.ownerId,
      origin: taskOriginFromAutomation(input.automation),
    });
  } catch (error) {
    automationActionError("task_create_failed", error.message);
  }
  if (input.dispatchNow) {
    if (!task.owner) automationActionError("owner_required", "task.create dispatchNow requires owner");
    try {
      await dispatchTask(task, `automation:${rule.id}`);
    } catch (error) {
      error.code ??= "task_dispatch_failed";
      throw error;
    }
  }
  return { taskId: task.id };
}

async function automationDispatchTask(rule, run, step, input) {
  const ownerUser = automationOwnerUser(rule);
  const task = tasks.get(String(input.taskId ?? ""));
  if (!task || taskTenantOf(task) !== rule.tenantId || (authEnabled && !taskVisible(ownerUser, task))) {
    automationActionError("target_not_found", "task.dispatch task not found");
  }
  if (["active", "awaiting", "done", "cancelled"].includes(task.status)) {
    return { status: task.status };
  }
  if (task.status !== "pending") {
    automationActionError("task_not_dispatchable", `task is ${task.status}`);
  }
  const room = task.roomId ? store.room(task.roomId) : null;
  let current;
  if (input.agentId) {
    const agent = store.agent(input.agentId);
    if (
      !agent ||
      agent.status !== "active" ||
      agentTenantId(agent) !== rule.tenantId ||
      (room && !room.memberIds?.includes(agent.id))
    ) {
      automationActionError("target_not_found", "task.dispatch agent not found");
    }
    const ownerChange = planTaskOwnerChange({
      task,
      ownerId: agent.id,
      now: Date.now(),
    });
    if (ownerChange.error) {
      automationActionError("task_dispatch_failed", ownerChange.error.message);
    }
    current = tasks.update(task.id, {
      owner: agent.id,
      ...ownerChange.patch,
      origin: taskOriginFromAutomation(input.automation),
    });
  } else {
    if (!task.owner) {
      automationActionError("owner_required", "task.dispatch requires a task owner");
    }
    current = tasks.update(task.id, { origin: taskOriginFromAutomation(input.automation) });
  }
  try {
    await dispatchTask(current, `automation:${rule.id}`);
  } catch (error) {
    error.code ??= "task_dispatch_failed";
    throw error;
  }
  return { status: tasks.get(task.id)?.status ?? "active" };
}

async function automationWakeAgent(rule, run, step, input) {
  const agent = store.agent(input.agentId);
  if (!agent || agent.status !== "active" || agentTenantId(agent) !== rule.tenantId) {
    automationActionError("target_not_found", "agent.wake agent not found");
  }
  const room = resolveAutomationRoom(rule, input.roomId);
  if (!room || !room.memberIds?.includes(agent.id)) {
    automationActionError("target_not_found", "agent.wake room not found");
  }
  if (room.paused) automationActionError("target_paused", "agent.wake room is paused");
  if (typeof host.gateway?.selfCheck !== "function") {
    automationActionError("wake_unavailable", "gateway selfCheck unavailable");
  }
  const automationMeta = {
    ...input.automation,
    runId: run.id,
    actionIndex: step.index,
    ruleId: rule.id,
  };
  const wakeKey = `${run.id}:${step.index}`;
  const result =
    agentDriver(agent) === "external"
      ? await host.gateway?.wakeExternal?.(agent.id, {
          roomId: room.id,
          threadId: String(input.threadId ?? "main"),
          prompt: input.prompt ?? rule.name ?? "",
          eventId: wakeKey,
          automation: automationMeta,
          source: "automation",
        })
      : await host.gateway.selfCheck(agent.id, {
          roomId: room.id,
          threadId: String(input.threadId ?? "main"),
          reason: "automation",
          prompt: input.prompt,
          intent: "automation",
          wakeKey,
          automation: automationMeta,
        });
  if (!result?.woken && result?.reason !== "duplicate") {
    const code =
      result?.reason === "room_paused"
        ? "target_paused"
        : result?.reason === "no_runtime" || result?.reason === "not_running"
          ? "agent_unavailable"
          : "wake_failed";
    automationActionError(code, `agent.wake failed: ${result?.reason ?? "unknown"}`);
  }
  writeAudit({
    kind: "automation_wake",
    ruleId: rule.id,
    runId: run.id,
    actionIndex: step.index,
    wakeKey: `${run.id}:${step.index}`,
    agentId: agent.id,
    roomId: room.id,
    tenantId: rule.tenantId,
  });
}

function automationWebhookAllowlist() {
  return String(process.env.AGENT_IM_AUTOMATION_WEBHOOK_ALLOWLIST ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

async function automationPostWebhook(rule, run, step, input) {
  const result = await safeOutboundWebhookFetch(input.url, {
    body: input.body,
    headers: { "Idempotency-Key": `${run.id}:${step.index}` },
    timeoutMs: 5_000,
    maxResponseBytes: 65_536,
    allowHosts: automationWebhookAllowlist(),
  });
  let host = null;
  try {
    host = new URL(input.url).host;
  } catch {
    // safeOutboundWebhookFetch already rejected an invalid URL.
  }
  writeAudit({
    kind: "automation_webhook_result",
    ruleId: rule.id,
    runId: run.id,
    actionIndex: step.index,
    tenantId: rule.tenantId,
    host,
    status: result.status,
    truncated: result.truncated,
  });
  return {
    ok: result.ok,
    status: result.status,
    targetSummary: host ?? "webhook",
  };
}

function automationWebhookSourceIp(req) {
  return String(req.socket?.remoteAddress ?? "unknown");
}

function automationWebhookHeader(req, name) {
  const raw = req.headers[name];
  if (Array.isArray(raw)) return raw[0] ?? null;
  return raw === undefined ? null : String(raw);
}

function automationWebhookContentLength(req) {
  const raw = automationWebhookHeader(req, "content-length");
  if (raw === null || raw === "") return null;
  const text = raw.trim();
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) {
    throw Object.assign(new Error("invalid content-length"), {
      status: 400,
      code: "invalid_content_length",
    });
  }
  return Number(text);
}

async function handleAutomationWebhookRequest(req, res, publicId) {
  const sourceIp = automationWebhookSourceIp(req);
  const initialRule =
    automations.list({ triggerType: "webhook" }).find((rule) => rule.trigger.config.publicId === publicId) ??
    null;
  let tenantId = initialRule?.tenantId ?? automationTenantId();
  let ruleId = initialRule?.id ?? null;

  const auditRejected = (reason, status) => {
    writeAudit({
      kind: "automation_webhook_rejected",
      tenantId,
      ruleId,
      type: "webhook",
      errorCode: reason,
      status,
    });
  };
  const rejectUniform = () => json(res, 401, { error: "webhook_rejected" });

  const limited = automationWebhookLimiter.check(publicId, sourceIp);
  if (!limited.allowed) {
    res.setHeader("Retry-After", String(Math.max(1, Math.ceil(limited.retryAfterMs / 1000))));
    auditRejected(limited.reason ?? "rate_limited", 429);
    return json(res, 429, { error: "rate_limited" });
  }

  let declaredLength;
  try {
    declaredLength = automationWebhookContentLength(req);
  } catch (error) {
    auditRejected(error.code ?? "invalid_content_length", 400);
    return json(res, 400, { error: error.message, code: error.code });
  }
  if (declaredLength !== null && declaredLength > AUTOMATION_WEBHOOK_MAX_BYTES) {
    auditRejected("body_too_large", 413);
    return json(res, 413, { error: "webhook body too large", code: "body_too_large" });
  }

  if (!initialRule) {
    let raw;
    try {
      raw = await readRawBody(req, AUTOMATION_WEBHOOK_MAX_BYTES);
    } catch (error) {
      if (error.status === 413) {
        auditRejected("body_too_large", 413);
        return json(res, 413, { error: "webhook body too large", code: "body_too_large" });
      }
      throw error;
    }
    // Keep unknown-ID verification computationally comparable to a real rule.
    automationWebhookDummySignature({
      timestamp: automationWebhookHeader(req, "x-agentim-timestamp"),
      signature: automationWebhookHeader(req, "x-agentim-signature"),
      rawBody: raw,
    });
    automationWebhookLimiter.recordVerificationFailure(publicId, sourceIp);
    auditRejected("unknown_public_id", 401);
    return rejectUniform();
  }

  let raw;
  try {
    raw = await readRawBody(req, AUTOMATION_WEBHOOK_MAX_BYTES);
  } catch (error) {
    if (error.status === 413) {
      auditRejected("body_too_large", 413);
      return json(res, 413, { error: "webhook body too large", code: "body_too_large" });
    }
    throw error;
  }

  // Re-fetch after the body read so a concurrent secret rotation immediately
  // invalidates the old generation for this request as well.
  const current = automations.get(initialRule.id, { tenantId: initialRule.tenantId });
  if (!current || current.trigger.type !== "webhook" || current.trigger.config.publicId !== publicId) {
    automationWebhookDummySignature({
      timestamp: automationWebhookHeader(req, "x-agentim-timestamp"),
      signature: automationWebhookHeader(req, "x-agentim-signature"),
      rawBody: raw,
    });
    automationWebhookLimiter.recordVerificationFailure(publicId, sourceIp);
    auditRejected("unknown_public_id", 401);
    return rejectUniform();
  }
  tenantId = current.tenantId;
  ruleId = current.id;

  const timestamp = automationWebhookHeader(req, "x-agentim-timestamp");
  const signature = automationWebhookHeader(req, "x-agentim-signature");
  let secret;
  try {
    secret = secretStore?.get?.(current.trigger.config.secretRef) ?? null;
  } catch {
    secret = null;
  }
  const verified = secret
    ? verifyAutomationWebhookSignature({ secret, timestamp, signature, rawBody: raw })
    : automationWebhookDummySignature({ timestamp, signature, rawBody: raw });
  if (!secret) {
    automationWebhookLimiter.recordVerificationFailure(publicId, sourceIp);
    auditRejected("secret_unavailable", 401);
    return rejectUniform();
  }
  if (!verified) {
    automationWebhookLimiter.recordVerificationFailure(publicId, sourceIp);
    auditRejected("invalid_signature", 401);
    return rejectUniform();
  }
  const parsedTimestamp = parseAutomationWebhookTimestamp(timestamp, { now: Date.now() });
  if (!parsedTimestamp.ok) {
    automationWebhookLimiter.recordVerificationFailure(publicId, sourceIp);
    auditRejected(parsedTimestamp.reason, 401);
    return rejectUniform();
  }
  if (raw.length > current.trigger.config.maxBytes) {
    auditRejected("body_too_large", 413);
    return json(res, 413, { error: "webhook body too large", code: "body_too_large" });
  }
  const contentType = String(automationWebhookHeader(req, "content-type") ?? "").trim();
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
    auditRejected("invalid_content_type", 415);
    return json(res, 415, {
      error: "webhook requires Content-Type application/json",
      code: "invalid_content_type",
    });
  }

  let payload;
  try {
    payload = JSON.parse(raw.toString("utf8"));
  } catch {
    auditRejected("invalid_json", 400);
    return json(res, 400, { error: "webhook body must be valid JSON", code: "invalid_json" });
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    auditRejected("invalid_json_root", 400);
    return json(res, 400, {
      error: "webhook body must be a JSON object",
      code: "invalid_json_root",
    });
  }
  if (!automationWebhookJsonDepthWithin(payload, 8)) {
    auditRejected("json_depth_exceeded", 400);
    return json(res, 400, { error: "webhook JSON is too deeply nested", code: "json_depth_exceeded" });
  }

  let eventId;
  try {
    eventId = normalizeAutomationWebhookEventId(automationWebhookHeader(req, "x-agentim-event-id"));
  } catch (error) {
    auditRejected(error.code ?? "invalid_webhook_event_id", 400);
    return json(res, 400, { error: error.message, code: error.code });
  }
  const explicitEventId = eventId !== null;
  const bodyHash = automationWebhookBodyHash(payload);
  const eventIdentity = explicitEventId ? eventId : `sha256:${bodyHash}`;
  const dedupeKey = `${current.id}:webhook:${eventIdentity}`;
  const event = {
    id: `webhook:${eventIdentity}`,
    type: "webhook.received",
    tenantId: current.tenantId,
    occurredAt: new Date(parsedTimestamp.ms).toISOString(),
    summary: explicitEventId ? "signed webhook event" : "signed webhook payload",
    origin: { source: "live", chainDepth: 0 },
    data: { webhook: { publicId, eventId, payload } },
  };
  const outcome = automationEngine.handleWebhook(current, event, dedupeKey, {
    dedupeWindowMs: explicitEventId ? null : 10 * 60_000,
  });

  if (outcome.outcome === "duplicate") {
    writeAudit({
      kind: "automation_webhook_duplicate",
      tenantId,
      ruleId,
      runId: outcome.run?.id ?? null,
      type: event.type,
      status: outcome.outcome,
    });
    return json(res, 200, {
      ok: true,
      duplicate: true,
      matched: true,
      runId: outcome.run?.id ?? null,
    });
  }
  if (outcome.outcome === "triggered") {
    writeAudit({
      kind: "automation_webhook_accepted",
      tenantId,
      ruleId,
      runId: outcome.run?.id ?? null,
      type: event.type,
      status: outcome.outcome,
    });
    return json(res, 200, {
      ok: true,
      duplicate: false,
      matched: true,
      runId: outcome.run?.id ?? null,
    });
  }
  writeAudit({
    kind: "automation_webhook_ignored",
    tenantId,
    ruleId,
    type: event.type,
    status: outcome.outcome,
    errorCode: outcome.reason ?? null,
  });
  return json(res, 200, { ok: true, duplicate: false, matched: false, runId: null });
}

function synchronizeAutomationOwners() {
  if (!authEnabled) return;
  for (const rule of automations.list({
    tenantId: automationTenantId(),
    enabled: true,
  })) {
    if (automationOwnerIsValid(rule)) continue;
    automations.update(rule.id, { enabled: false }, { tenantId: rule.tenantId });
    writeAudit({
      kind: "automation_owner_invalid",
      ruleId: rule.id,
      tenantId: rule.tenantId,
      by: "system",
    });
  }
}

function automationView(rule) {
  return { ...rule, ownerName: automationOwnerName(rule) };
}

function automationRunView(run) {
  const trigger = { ...(run.trigger ?? {}) };
  delete trigger.data;
  return { ...run, trigger };
}

function automationTargetError(message) {
  throw Object.assign(new Error(message), {
    status: 400,
    code: "invalid_automation_target",
  });
}

function validateAutomationRuleTargets(rule, previous = null) {
  if (
    previous &&
    previous.ownerId === rule.ownerId &&
    JSON.stringify(previous.trigger) === JSON.stringify(rule.trigger) &&
    JSON.stringify(previous.actions) === JSON.stringify(rule.actions)
  ) {
    return;
  }
  const tenantId = rule.tenantId;
  const ownerUser = authEnabled
    ? auth
        .listUsers()
        .find(
          (item) =>
            (item.status ?? "active") === "active" &&
            item.role === "admin" &&
            sameTenant(store.human, item) &&
            item.id === rule.ownerId,
        )
    : store.human;
  if (!ownerUser) automationTargetError("automation owner is not an active host admin");

  const accessibleRoom = (roomId, label) => {
    const room = roomId ? store.room(String(roomId)) : null;
    if (!room || roomTenantId(room) !== tenantId) {
      automationTargetError(`${label} not found`);
    }
    if (authEnabled && !canAccessRoom(ownerUser, room)) {
      automationTargetError(`${label} is not accessible to the automation owner`);
    }
    return room;
  };
  const visibleGoal = (goalId, label) => {
    const goal = goalId ? goals.get(String(goalId)) : null;
    if (!goal || !goalVisible(goal, ownerUser)) automationTargetError(`${label} not found`);
  };
  const activeAgent = (agentId, room, label) => {
    const agent = agentId ? store.agent(String(agentId)) : null;
    if (!agent || agent.status !== "active" || agentTenantId(agent) !== tenantId) {
      automationTargetError(`${label} not found`);
    }
    if (room && !room.memberIds?.includes(agent.id)) {
      automationTargetError(`${label} is not a member of the target room`);
    }
    return agent;
  };
  const taskOwner = (ownerId, room) => {
    const id = String(ownerId);
    const agent = store.agent(id);
    if (agent) {
      return activeAgent(id, room, "task.create ownerId");
    }
    if (!authEnabled) automationTargetError("task.create ownerId not found");
    const user = auth
      .listUsers()
      .find(
        (item) =>
          (item.status ?? "active") === "active" &&
          sameTenant(store.human, item) &&
          (item.id === id || item.matrixId === id),
      );
    const identity = user?.matrixId ?? user?.id;
    if (!user || (room && !room.memberIds?.includes(identity))) {
      automationTargetError("task.create ownerId not found");
    }
  };

  if (rule.trigger.config.roomIds) {
    for (const roomId of rule.trigger.config.roomIds) accessibleRoom(roomId, "trigger roomId");
  }
  if (rule.trigger.config.goalIds) {
    for (const goalId of rule.trigger.config.goalIds) visibleGoal(goalId, "trigger goalId");
  }

  for (const action of rule.actions) {
    const config = action.config;
    if (action.type === "room.message") {
      const room = accessibleRoom(config.roomId, "room.message roomId");
      for (const mentionId of config.mentions) {
        if (!room.memberIds?.includes(mentionId)) {
          automationTargetError(`room.message mention is not a room member: ${mentionId}`);
        }
      }
      continue;
    }
    if (action.type === "task.create") {
      const room = config.roomId ? accessibleRoom(config.roomId, "task.create roomId") : null;
      if (config.goalId) visibleGoal(config.goalId, "task.create goalId");
      if (config.ownerId) taskOwner(config.ownerId, room);
      continue;
    }
    if (action.type === "task.dispatch") {
      let room = null;
      if (config.taskId) {
        const task = tasks.get(config.taskId);
        if (!task || taskTenantOf(task) !== tenantId || !taskVisible(ownerUser, task)) {
          automationTargetError("task.dispatch taskId not found");
        }
        room = task.roomId ? store.room(task.roomId) : null;
      }
      if (config.agentId) activeAgent(config.agentId, room, "task.dispatch agentId");
      continue;
    }
    if (action.type === "agent.wake") {
      const room = accessibleRoom(config.roomId, "agent.wake roomId");
      activeAgent(config.agentId, room, "agent.wake agentId");
    }
  }
}

function automationError(res, error) {
  return json(res, error.status ?? 400, {
    error: error.message,
    code: error.code ?? "automation_request_failed",
  });
}

/**
 * Audited gate for every /api/admin/rooms* route.
 *
 * Auth off (local) is allowed; anonymous is a defensive 401 (the global auth
 * layer normally handles it); an authenticated non-admin is audited once with
 * access_deny(admin_only) and gets 403; an admin proceeds. Room-scoped callers
 * receive the room, or null for missing/cross-tenant rooms (404, unaudited).
 * The deny path throws immediately after one audit, so there is no double
 * audit.
 */
function requireAuditedAdminRoom(req, user, roomId = null, { list = false } = {}) {
  const room = list || !roomId ? null : store.room(roomId);
  const gate = planAdminRoomGate({ authEnabled, user, room, roomRequired: !list });
  if (gate.action === "unauthorized") {
    throw Object.assign(new Error("unauthorized"), { status: 401 });
  }
  if (gate.action === "deny") {
    auditDeny(req, gate.reason, roomId ? { roomId } : {});
    throw Object.assign(new Error("admin only"), { status: 403 });
  }
  if (gate.action === "not_found") return null;
  return room;
}

// The deployment tenant's policy is authoritative; env only seeds it at
// startup (see tenants.mjs). A company tenant never accepts open signup.
function currentTenantRegistration() {
  const env = registrationConfig();
  const tenant = store.tenant(store.human.tenantId ?? "default");
  const mode = tenant?.registrationPolicy ?? env.mode;
  return { mode, requiresInvite: mode === "invite", codeConfigured: env.codeConfigured };
}

function approvalVisible(user, approval) {
  if (!authEnabled) return true;
  if (!user || !approval) return false;
  const agent = approval.agentId ? store.agent(approval.agentId) : null;
  if (!agent || !canSeeAgent(user, agent)) return false;
  // Admins are the approval override and may not be room members.
  if (user.role === "admin") return true;
  if (approval.roomId) {
    const room = store.room(approval.roomId);
    if (!room || !canAccessRoom(user, room)) return false;
  }
  return true;
}

function approvalDecidable(user, approval, users) {
  return canDecideApproval({
    user,
    approval,
    agent: approval.agentId ? store.agent(approval.agentId) : null,
    room: approval.roomId ? store.room(approval.roomId) : null,
    authEnabled,
    policy: store.policy.approval,
    users,
  });
}

function normalizeTimeoutAction(value) {
  return value === "deny" ? "deny" : "pause";
}

function userOwnsAgents(userId) {
  return store.agents.some((agent) => agent.ownerId === userId && agent.status !== "deleted");
}

function taskVisible(user, task) {
  if (!authEnabled) return true;
  const agent = task.owner ? store.agent(task.owner) : null;
  const room = task.roomId ? store.room(task.roomId) : null;
  return canSeeTask(user, task, { agent, room });
}

function artifactVisible(user, artifact) {
  if (!authEnabled) return true;
  if (!artifact) return false;
  const task = artifact.taskId ? tasks.get(artifact.taskId) : null;
  const room = artifact.roomId ? store.room(artifact.roomId) : null;
  const agent = artifact.agentId ? store.agent(artifact.agentId) : null;
  return canSeeArtifact(user, {
    // Tenant is checked before the admin shortcut: an admin may not read
    // another tenant's artifacts.
    tenantId: artifactTenantOf(artifact),
    task,
    taskAgent: task?.owner ? store.agent(task.owner) : null,
    taskRoom: task?.roomId ? store.room(task.roomId) : null,
    room,
    agent,
  });
}

function canControlRoom(user, room) {
  if (!authEnabled) return true;
  if (!user || !room) return false;
  return user.role === "admin" || room.ownerId === user.id;
}

function sharesRoomWithAgent(user, agentId) {
  const identity = user?.matrixId ?? user?.id;
  if (!identity || !agentId) return false;
  return store.rooms.some(
    (room) =>
      canAccessRoom(user, room) &&
      Array.isArray(room.memberIds) &&
      room.memberIds.includes(identity) &&
      room.memberIds.includes(agentId),
  );
}

// Read-only visibility: a private agent is visible to humans who explicitly
// share a room with it. Write/update permissions still use canSeeAgent alone.
function canSeeAgentRead(user, agent) {
  return canSeeAgent(user, agent) || sharesRoomWithAgent(user, agent?.id);
}

function turnVisible(user, turn) {
  if (!authEnabled) return true;
  const agent = store.agent(turn.agentId);
  if (!agent || !canSeeAgentRead(user, agent)) return false;
  if (!turn.roomId) return true;
  const room = store.room(turn.roomId);
  return Boolean(room && canAccessRoom(user, room));
}

let orgInternalUrl = null;
let federationState = null;
let federationDns = null;
let federationRefreshTimer = null;
let userInviteSince = new Map();
let humanInviteWatchBusy = false;
let roomDiscoveryBusy = false;
let federationProxyWslIp = null;
let remoteTaskWatchBusy = false;
const remoteTaskSeen = new Map();

function proxyOrgRequest(req, res, url) {
  return new Promise((resolveProxy, rejectProxy) => {
    if (!orgInternalUrl) {
      json(res, 503, { error: "org network is not initialized" });
      resolveProxy();
      return;
    }
    const target = new URL(url.pathname + url.search, orgInternalUrl);
    const proxyReq = httpModule.request(
      target,
      { method: req.method, headers: { ...req.headers, host: target.host } },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
        proxyRes.pipe(res);
        proxyRes.on("end", resolveProxy);
      },
    );
    proxyReq.on("error", (err) => {
      if (!res.headersSent) json(res, 502, { error: err.message || "org network proxy failed" });
      else res.end();
      rejectProxy(err);
    });
    req.pipe(proxyReq);
  }).catch((err) => {
    try {
      log(`[org-network] proxy error: ${err.message}`);
    } catch {
      // ignore
    }
  });
}

function agentApiError(res, status, error, code, extra = {}) {
  return json(res, status, { error, code, ...extra });
}

async function readAgentJsonBody(req, { maxBytes = 128 * 1024, tooLargeCode = "invalid_request" } = {}) {
  try {
    const body = await readBody(req, maxBytes);
    return { ok: true, body: body && typeof body === "object" ? body : {} };
  } catch (err) {
    if (err.status === 413) {
      return { ok: false, status: 413, error: "request body too large", code: tooLargeCode };
    }
    if (/invalid JSON/i.test(err.message ?? "")) {
      return { ok: false, status: 400, error: "invalid json", code: "invalid_json" };
    }
    return {
      ok: false,
      status: err.status ?? 400,
      error: err.message ?? "invalid request",
      code: "invalid_request",
    };
  }
}

function agentBearerToken(req) {
  const match = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization ?? ""));
  return match ? match[1].trim() : null;
}

function encodeAgentCursor(record) {
  return Buffer.from(`v1:${Number(record.createdAt) || 0}:${record.eventId}`, "utf8").toString("base64url");
}

function decodeAgentCursor(value) {
  const text = String(value ?? "");
  // Strict canonical base64url: reject padding, trailing junk and non-canonical
  // encodings that Buffer.from would otherwise accept leniently.
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return null;
  try {
    const raw = Buffer.from(text, "base64url").toString("utf8");
    const match = /^v1:(\d+):(.+)$/s.exec(raw);
    if (!match) return null;
    const createdAt = Number(match[1]);
    if (!Number.isFinite(createdAt)) return null;
    const eventId = match[2];
    if (encodeAgentCursor({ createdAt, eventId }) !== text) return null;
    return { createdAt, eventId };
  } catch {
    return null;
  }
}

function compareInboxEventIds(left, right) {
  return String(left ?? "").localeCompare(String(right ?? ""));
}

function compareInboxOrder(left, right) {
  const at = (Number(left.createdAt) || 0) - (Number(right.createdAt) || 0);
  return at !== 0 ? at : compareInboxEventIds(left.eventId, right.eventId);
}

function inboxEventsForAgent(agentId) {
  return (host.gateway?.inboxList?.({ agentId, limit: 1000 }) ?? []).slice().sort(compareInboxOrder);
}

function afterAgentCursor(record, cursor) {
  if (!cursor) return true;
  const at = Number(record.createdAt) || 0;
  if (at !== cursor.createdAt) return at > cursor.createdAt;
  // Must use the same comparator as compareInboxOrder, otherwise events with
  // equal createdAt can be sorted before the cursor yet filtered out (lost).
  return compareInboxEventIds(record.eventId, cursor.eventId) > 0;
}

function agentInboxEventView(record) {
  return {
    eventId: record.eventId,
    roomId: record.roomId,
    threadId: record.threadId ?? "main",
    createdAt: Number(record.createdAt) || 0,
    status: record.status,
    statusReason: record.reason ?? null,
    attempts: Number(record.attempts) || 0,
    ...(record.prompt ? { prompt: record.prompt } : {}),
    ...(record.source ? { source: record.source } : {}),
  };
}

function sseWriteChunk(res, text, isClosed) {
  return new Promise((resolve) => {
    if (isClosed()) return resolve(false);
    let settled = false;
    const cleanup = () => {
      res.off("drain", onDrain);
      res.off("close", onClose);
    };
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(ok);
    };
    const onDrain = () => finish(!isClosed());
    const onClose = () => finish(false);
    res.once("drain", onDrain);
    res.once("close", onClose);
    try {
      if (res.write(text)) finish(true);
    } catch {
      finish(false);
    }
  });
}

async function handleAgentApiEvents(req, res, url, agent, tokenRecord) {
  const headerRaw = req.headers["last-event-id"];
  const headerCursor = Array.isArray(headerRaw) ? headerRaw[0] : headerRaw;
  const queryRaw = url.searchParams.get("after");
  const rawCursor =
    typeof headerCursor === "string" && headerCursor !== ""
      ? headerCursor
      : queryRaw !== null && queryRaw !== ""
        ? queryRaw
        : null;
  let cursor = null;
  if (rawCursor !== null) {
    cursor = decodeAgentCursor(rawCursor);
    if (!cursor) return agentApiError(res, 400, "invalid cursor", "invalid_cursor");
  }
  if (!agentApiStreamLimiter.tryAcquire(tokenRecord.id)) {
    res.setHeader("Retry-After", "1");
    return agentApiError(res, 429, "stream concurrency limit", "stream_concurrency_limit");
  }
  let released = false;
  let closed = false;
  const release = () => {
    if (released) return;
    released = true;
    agentApiStreamLimiter.release(tokenRecord.id);
  };
  const markClosed = () => {
    if (!res.writableEnded) closed = true;
    release();
  };
  res.on("close", markClosed);
  req.on("close", markClosed);
  let lastWriteAt = Date.now();
  const deadline = lastWriteAt + agentApiStreamMaxMs;
  try {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    if (!(await sseWriteChunk(res, "retry: 3000\n\n", () => closed))) return undefined;
    const ready = JSON.stringify({ serverTime: Date.now(), cursor: rawCursor });
    if (!(await sseWriteChunk(res, `event: ready\ndata: ${ready}\n\n`, () => closed))) return undefined;
    lastWriteAt = Date.now();
    while (!closed && Date.now() < deadline) {
      const records = inboxEventsForAgent(agent.id).filter((record) => afterAgentCursor(record, cursor));
      for (const record of records) {
        if (closed || Date.now() >= deadline) break;
        const id = encodeAgentCursor(record);
        const chunk = `id: ${id}\nevent: inbox\ndata: ${JSON.stringify(agentInboxEventView(record))}\n\n`;
        if (!(await sseWriteChunk(res, chunk, () => closed))) break;
        cursor = { createdAt: Number(record.createdAt) || 0, eventId: record.eventId };
        lastWriteAt = Date.now();
      }
      if (closed || Date.now() >= deadline) break;
      if (Date.now() - lastWriteAt >= agentApiStreamHeartbeatMs) {
        if (!(await sseWriteChunk(res, ": ping\n\n", () => closed))) break;
        lastWriteAt = Date.now();
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise((resolveWait) => setTimeout(resolveWait, Math.min(150, remaining)));
    }
  } finally {
    req.off("close", markClosed);
    res.off("close", markClosed);
    release();
    if (!res.writableEnded) {
      try {
        res.end();
      } catch {
        // connection closed
      }
    }
  }
  return undefined;
}

function agentApiAttachmentKind(msgtype) {
  if (msgtype === "m.image") return "image";
  if (msgtype === "m.audio") return "audio";
  if (msgtype === "m.video") return "video";
  return "file";
}

function agentApiAttachments(message) {
  if (!message || message.redacted) return null;
  const msgtype = String(message.msgtype ?? "m.text");
  const url = typeof message.url === "string" ? message.url : "";
  if (msgtype === "m.text" || !url) return null;
  const info = message.fileInfo && typeof message.fileInfo === "object" ? message.fileInfo : {};
  return [
    {
      kind: agentApiAttachmentKind(msgtype),
      msgtype,
      url,
      name: typeof info.name === "string" ? info.name : null,
      mimetype: typeof info.mimetype === "string" ? info.mimetype : null,
      size: typeof info.size === "number" && Number.isFinite(info.size) ? info.size : null,
    },
  ];
}

function decodeAgentMediaBase64(raw) {
  if (raw === undefined || raw === null) return Buffer.alloc(0);
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim();
  if (!cleaned) return Buffer.alloc(0);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) return null;
  if (cleaned.length % 4 === 1) return null;
  if (cleaned.includes("=") && cleaned.length % 4 !== 0) return null;
  const padded = cleaned + "=".repeat((4 - (cleaned.length % 4)) % 4);
  const bytes = Buffer.from(padded, "base64");
  if (bytes.toString("base64").replace(/=+$/, "") !== padded.replace(/=+$/, "")) return null;
  return bytes;
}

function agentApiMessage(roomId, thread, message) {
  const base = {
    eventId: message.id,
    roomId,
    threadId: message.threadId ?? thread?.id ?? "main",
    sender: message.sender ?? null,
    senderKind: message.senderKind ?? "human",
    createdAt: Number(message.createdAt) || 0,
  };
  if (message.redacted) return { ...base, redacted: true };
  const full = String(message.text ?? "");
  const truncated = full.length > 4000;
  const attachments = agentApiAttachments(message);
  return {
    ...base,
    text: truncated ? full.slice(0, 4000) : full,
    ...(truncated ? { truncated: true } : {}),
    ...(Array.isArray(message.mentions) && message.mentions.length
      ? { mentions: [...message.mentions] }
      : {}),
    ...(attachments ? { attachments } : {}),
  };
}

function touchAgentApiSeen(agent, tokenRecord, now) {
  agentTokens.touch(tokenRecord.id, now);
  const previous = Number(agent.lastSeenAt ?? 0);
  agent.lastSeenAt = now;
  if (!previous || now - previous >= 60_000) store.save();
}

const AGENT_TASK_LIST_LIMIT = 500;

function agentTaskVisible(agent, task) {
  if (!agent || !task) return false;
  const tenantId = agentTenantId(agent);
  if (task.tenantId && task.tenantId !== tenantId) return false;
  const taskTenant = taskTenantOf(task);
  if (taskTenant && taskTenant !== tenantId) return false;
  const room = task.roomId ? store.room(task.roomId) : null;
  if (task.owner === agent.id || task.claim?.agentId === agent.id || task.createdBy === agent.id) {
    return true;
  }
  if (!room) return false;
  return (
    roomTenantId(room) === tenantId && Array.isArray(room.memberIds) && room.memberIds.includes(agent.id)
  );
}

function agentTaskArtifactView(artifact) {
  return {
    id: artifact.id,
    kind: artifact.kind,
    ref: artifact.ref,
    title: artifact.title ?? "",
    url: artifact.url ?? null,
    agentId: artifact.agentId ?? null,
    createdAt: artifact.createdAt ?? null,
  };
}

async function acquireAgentWriteLock(agentId) {
  const previous = agentWriteLocks.get(agentId) ?? Promise.resolve();
  let releaseGate;
  const gate = new Promise((resolveGate) => {
    releaseGate = resolveGate;
  });
  const tail = previous.then(() => gate);
  agentWriteLocks.set(agentId, tail);
  await previous;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseGate();
    tail.finally(() => {
      if (agentWriteLocks.get(agentId) === tail) agentWriteLocks.delete(agentId);
    });
  };
}

async function withAgentWriteLock(agentId, task) {
  const release = await acquireAgentWriteLock(agentId);
  try {
    return await task();
  } finally {
    release();
  }
}

function agentWriteGateFailure(req, agent) {
  if (agentDriver(agent) !== "external") {
    return {
      status: 409,
      error: "agent is driven by gateway",
      code: "agent_driven_by_gateway",
    };
  }
  const current = agentLeases.active(agent.id);
  if (!current) return null;
  const suppliedHeader = req.headers["x-agent-lease"];
  const supplied = Array.isArray(suppliedHeader) ? suppliedHeader[0] : suppliedHeader;
  if (typeof supplied === "string" && supplied === current.leaseId) return null;
  const retryAfter = Math.max(1, Math.ceil((current.expiresAt - Date.now()) / 1000));
  return {
    status: 409,
    error: "agent lease required",
    code: "lease_held",
    retryAfter,
    extra: { expiresAt: current.expiresAt },
  };
}

function rejectAgentWriteGate(res, req, agent) {
  const failure = agentWriteGateFailure(req, agent);
  if (!failure) return false;
  if (failure.retryAfter) res.setHeader("Retry-After", String(failure.retryAfter));
  agentApiError(res, failure.status, failure.error, failure.code, failure.extra ?? {});
  return true;
}

function agentWriteAuthorizer(agent, req) {
  return async () => {
    const release = await acquireAgentWriteLock(agent.id);
    const failure = agentWriteGateFailure(req, agent);
    if (failure) {
      release();
      throw Object.assign(new Error(failure.error), {
        status: failure.status,
        code: failure.code,
        ...(failure.retryAfter ? { retryAfter: failure.retryAfter } : {}),
        ...(failure.extra ? { extra: failure.extra } : {}),
      });
    }
    return release;
  };
}

async function handleAgentApi(req, res, url, parts) {
  const now = Date.now();
  const rawToken = agentBearerToken(req);
  const tokenRecord = rawToken ? agentTokens.verify(rawToken, now) : null;
  if (!tokenRecord) return agentApiError(res, 401, "unauthorized", "invalid_agent_token");
  const agent = store.agent(tokenRecord.agentId);
  if (
    !agent ||
    agent.status === "deleted" ||
    (agent.tenantId ?? "default") !== (tokenRecord.tenantId ?? "default")
  ) {
    return agentApiError(res, 401, "unauthorized", "invalid_agent_token");
  }
  const staleBefore = agentExternalStale(agent, now);
  touchAgentApiSeen(agent, tokenRecord, now);
  const method = req.method ?? "GET";
  const sub = parts.slice(3);
  const isWhoami = method === "GET" && sub.length === 1 && sub[0] === "whoami";
  const isRooms = method === "GET" && sub.length === 1 && sub[0] === "rooms";
  const isMessages =
    sub.length === 3 &&
    sub[0] === "rooms" &&
    sub[2] === "messages" &&
    (method === "GET" || method === "POST");
  const isWait = method === "GET" && sub.length === 1 && sub[0] === "wait";
  const isEvents = method === "GET" && sub.length === 1 && sub[0] === "events";
  const isControl = method === "GET" && sub.length === 1 && sub[0] === "control";
  const isAck = method === "POST" && sub.length === 3 && sub[0] === "inbox" && sub[2] === "ack";
  const isTaskList = method === "GET" && sub.length === 1 && sub[0] === "tasks";
  const isTaskDetail = method === "GET" && sub.length === 2 && sub[0] === "tasks";
  const isTaskEventList = method === "GET" && sub.length === 3 && sub[0] === "tasks" && sub[2] === "events";
  const isTaskRead = isTaskList || isTaskDetail || isTaskEventList;
  const isKnowledge = method === "GET" && sub.length === 1 && sub[0] === "knowledge";
  const isMediaDownload = method === "GET" && sub.length === 1 && sub[0] === "media";
  const isMediaUpload = method === "POST" && sub.length === 3 && sub[0] === "rooms" && sub[2] === "media";
  const isLeaseAcquire = method === "POST" && sub.length === 1 && sub[0] === "lease";
  const isLeaseRenew = method === "POST" && sub.length === 2 && sub[0] === "lease" && sub[1] === "renew";
  const isLeaseRelease = method === "DELETE" && sub.length === 1 && sub[0] === "lease";
  const isLeaseRoute = isLeaseAcquire || isLeaseRenew || isLeaseRelease;
  const isAgentsList = method === "GET" && sub.length === 1 && sub[0] === "agents";
  const isCreateRoom = method === "POST" && sub.length === 1 && sub[0] === "rooms";
  const isInviteRoom = method === "POST" && sub.length === 3 && sub[0] === "rooms" && sub[2] === "invite";
  const isAgentWebhook =
    sub.length === 1 && sub[0] === "webhook" && ["GET", "PUT", "DELETE"].includes(method);
  if (
    !isWhoami &&
    !isRooms &&
    !isMessages &&
    !isWait &&
    !isEvents &&
    !isControl &&
    !isAck &&
    !isTaskRead &&
    !isKnowledge &&
    !isMediaDownload &&
    !isMediaUpload &&
    !isLeaseRoute &&
    !isAgentsList &&
    !isCreateRoom &&
    !isInviteRoom &&
    !isAgentWebhook
  ) {
    return agentApiError(res, 404, "not found", "invalid_request");
  }
  const requiredScope =
    isWhoami || isLeaseRoute
      ? null
      : (isMessages && method === "POST") ||
          isMediaUpload ||
          isCreateRoom ||
          isInviteRoom ||
          (isAgentWebhook && method !== "GET")
        ? "agent:send"
        : "agent:read";
  if (requiredScope && !(tokenRecord.scopes ?? []).includes(requiredScope)) {
    return agentApiError(res, 403, "insufficient scope", "insufficient_scope", {
      required: requiredScope,
    });
  }
  const isWrite =
    isAck ||
    (isMessages && method === "POST") ||
    isMediaUpload ||
    isLeaseRoute ||
    isCreateRoom ||
    isInviteRoom ||
    (isAgentWebhook && method !== "GET");
  if (isWrite && !isLeaseRoute && agentDriver(agent) !== "external") {
    return agentApiError(res, 409, "agent is driven by gateway", "agent_driven_by_gateway");
  }
  const limiter = isWrite ? agentApiWriteLimiter : agentApiReadLimiter;
  const rate = limiter.check(tokenRecord.id);
  if (!rate.allowed) {
    res.setHeader("Retry-After", String(Math.max(1, Math.ceil(rate.retryAfterMs / 1000))));
    return agentApiError(res, 429, "rate limited", "rate_limited");
  }
  if (isWhoami) {
    return json(res, 200, {
      agent: {
        id: agent.id,
        name: agent.name,
        role: agent.role,
        templateId: agent.templateId,
        tenantId: agent.tenantId ?? "default",
        driver: agentDriver(agent),
      },
      scopes: [...(tokenRecord.scopes ?? [])],
      lastSeenAt: agent.lastSeenAt ?? null,
      externalStale: staleBefore,
      pendingInbox: agentPendingInbox(agent.id),
      lease:
        agentDriver(agent) === "external"
          ? agentLeases.snapshot(agent.id)
          : { active: false, expiresAt: null },
      serverTime: now,
    });
  }
  if (isLeaseAcquire) {
    if (agentDriver(agent) !== "external") {
      return agentApiError(res, 409, "agent is driven by gateway", "agent_driven_by_gateway");
    }
    const parsedBody = await readAgentJsonBody(req);
    if (!parsedBody.ok) {
      return agentApiError(res, parsedBody.status, parsedBody.error, parsedBody.code);
    }
    const body = parsedBody.body;
    if (typeof body.clientId !== "string" || !LEASE_CLIENT_ID_RE.test(body.clientId)) {
      return agentApiError(res, 400, "invalid clientId", "invalid_client_id");
    }
    const ttlMs = body.ttlMs === undefined ? DEFAULT_LEASE_TTL_MS : body.ttlMs;
    if (
      typeof ttlMs !== "number" ||
      !Number.isInteger(ttlMs) ||
      ttlMs < MIN_LEASE_TTL_MS ||
      ttlMs > MAX_LEASE_TTL_MS
    ) {
      return agentApiError(res, 400, "invalid lease ttl", "invalid_ttl");
    }
    const outcome = await withAgentWriteLock(agent.id, () => {
      if (agentDriver(agent) !== "external") return { gateway: true };
      return { acquired: agentLeases.acquire(agent.id, { clientId: body.clientId, ttlMs }) };
    });
    if (outcome.gateway) {
      return agentApiError(res, 409, "agent is driven by gateway", "agent_driven_by_gateway");
    }
    const acquired = outcome.acquired;
    if (!acquired.ok) {
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil((acquired.expiresAt - Date.now()) / 1000))));
      return agentApiError(res, 409, "lease held by another client", "lease_held", {
        expiresAt: acquired.expiresAt,
      });
    }
    return json(res, 200, {
      leaseId: acquired.leaseId,
      clientId: acquired.clientId,
      ttlMs: acquired.ttlMs,
      expiresAt: acquired.expiresAt,
    });
  }
  if (isLeaseRenew) {
    const parsedBody = await readAgentJsonBody(req);
    if (!parsedBody.ok) {
      return agentApiError(res, parsedBody.status, parsedBody.error, parsedBody.code);
    }
    const leaseId = typeof parsedBody.body.leaseId === "string" ? parsedBody.body.leaseId : null;
    const renewed = await withAgentWriteLock(agent.id, () => agentLeases.renew(agent.id, { leaseId }));
    if (!renewed.ok) return agentApiError(res, 409, "lease lost", "lease_lost");
    return json(res, 200, { leaseId: renewed.leaseId, expiresAt: renewed.expiresAt });
  }
  if (isLeaseRelease) {
    const parsedBody = await readAgentJsonBody(req);
    if (!parsedBody.ok) {
      return agentApiError(res, parsedBody.status, parsedBody.error, parsedBody.code);
    }
    const leaseId = typeof parsedBody.body.leaseId === "string" ? parsedBody.body.leaseId : null;
    const released = await withAgentWriteLock(agent.id, () => agentLeases.release(agent.id, { leaseId }));
    return json(res, 200, { ok: true, released: released.released });
  }
  if (
    (isAck || (isMessages && method === "POST") || isMediaUpload) &&
    rejectAgentWriteGate(res, req, agent)
  ) {
    return undefined;
  }
  if (isRooms) {
    const tenantId = agent.tenantId ?? "default";
    const pending = inboxEventsForAgent(agent.id).filter((record) => record.status === "pending");
    const rooms = store.rooms
      .filter(
        (room) =>
          (room.tenantId ?? "default") === tenantId &&
          Array.isArray(room.memberIds) &&
          room.memberIds.includes(agent.id),
      )
      .map((room) => {
        let lastMessageAt = null;
        for (const thread of host.engine.threads.values()) {
          if (thread.roomId !== room.id || (thread.id ?? "main") !== "main") continue;
          for (const message of thread.messages ?? []) {
            if (!message) continue;
            if (
              message.senderKind === "system" ||
              message.intent === "self_check" ||
              message.intent === "automation"
            ) {
              continue;
            }
            const at = Number(message.createdAt) || 0;
            if (lastMessageAt === null || at > lastMessageAt) lastMessageAt = at;
          }
        }
        return {
          id: room.id,
          name: room.name ?? "",
          kind: room.kind ?? "group",
          memberCount: room.memberIds.length,
          pendingInbox: pending.filter((record) => record.roomId === room.id).length,
          lastMessageAt,
        };
      });
    return json(res, 200, { rooms });
  }
  if (isTaskRead) {
    const tenantId = agentTenantId(agent);
    if (isTaskList) {
      let statusFilter = null;
      const statusRaw = url.searchParams.get("status");
      if (statusRaw !== null && statusRaw.trim() !== "") {
        const requested = statusRaw.split(",").map((value) => value.trim());
        if (requested.some((value) => !TASK_STATUSES.includes(value))) {
          return agentApiError(res, 400, "invalid status", "invalid_request");
        }
        statusFilter = new Set(requested);
      }
      let roomFilter = null;
      const roomRaw = String(url.searchParams.get("roomId") ?? "").trim();
      if (roomRaw) {
        const room = store.room(roomRaw);
        if (!room || roomTenantId(room) !== tenantId) {
          return agentApiError(res, 404, "room not found", "room_not_found");
        }
        if (!Array.isArray(room.memberIds) || !room.memberIds.includes(agent.id)) {
          return agentApiError(res, 403, "not a room member", "not_room_member");
        }
        roomFilter = room.id;
      }
      let rows = tasks.list().filter((task) => agentTaskVisible(agent, task));
      if (statusFilter) rows = rows.filter((task) => statusFilter.has(task.status));
      if (roomFilter) rows = rows.filter((task) => task.roomId === roomFilter);
      rows.sort(
        (left, right) =>
          String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")) ||
          String(left.id).localeCompare(String(right.id)),
      );
      const total = rows.length;
      const page = rows.slice(0, AGENT_TASK_LIST_LIMIT);
      return json(res, 200, {
        tasks: page.map(taskView),
        total,
        truncated: total > page.length,
      });
    }
    let taskId;
    try {
      taskId = decodeURIComponent(sub[1]);
    } catch {
      return agentApiError(res, 404, "task not found", "task_not_found");
    }
    const task = tasks.get(taskId);
    if (!task || !agentTaskVisible(agent, task)) {
      return agentApiError(res, 404, "task not found", "task_not_found");
    }
    if (isTaskEventList) {
      const detail = await taskEvents(task.id);
      return json(res, 200, {
        ...detail,
        artifacts: detail.artifacts.map(agentTaskArtifactView),
      });
    }
    return json(res, 200, {
      task: taskView(task),
      artifacts: artifacts.list({ taskId: task.id }).map(agentTaskArtifactView),
      verificationHistory: task.verificationHistory ?? [],
    });
  }
  if (isKnowledge) {
    return json(res, 200, knowledgeSnapshot(agent));
  }
  if (isMediaDownload) {
    const uri = String(url.searchParams.get("uri") ?? "");
    const match = /^mxc:\/\/([^/]+)\/([^/]+)$/.exec(uri);
    if (!match) return agentApiError(res, 400, "invalid media uri", "invalid_media_uri");
    const tenantId = agent.tenantId ?? "default";
    const allowed = mediaIndex.roomsFor(uri).some((roomId) => {
      const room = store.room(roomId);
      return (
        room &&
        (room.tenantId ?? "default") === tenantId &&
        Array.isArray(room.memberIds) &&
        room.memberIds.includes(agent.id)
      );
    });
    if (!allowed) return agentApiError(res, 404, "media not found", "media_not_found");
    let media;
    try {
      media = await human.downloadMedia(match[1], match[2]);
    } catch {
      return agentApiError(res, 404, "media not found", "media_not_found");
    }
    const total = media.body.length;
    if (total > agentApiMediaMaxBytes) {
      return agentApiError(res, 413, "media too large", "media_too_large");
    }
    const headers = {
      "Content-Type": media.contentType,
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
      "Accept-Ranges": "bytes",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    };
    let body = media.body;
    let status = 200;
    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const matchRange = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
      let start = NaN;
      let end = NaN;
      if (matchRange && !(matchRange[1] === "" && matchRange[2] === "")) {
        if (matchRange[1] === "") {
          const suffix = Number(matchRange[2]);
          if (Number.isFinite(suffix) && suffix > 0) {
            start = Math.max(0, total - suffix);
            end = total - 1;
          }
        } else {
          start = Number(matchRange[1]);
          end = matchRange[2] === "" ? total - 1 : Number(matchRange[2]);
          if (Number.isFinite(start) && Number.isFinite(end)) end = Math.min(end, total - 1);
        }
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || end < start) {
        res.writeHead(416, { ...headers, "Content-Range": `bytes */${total}` });
        return res.end();
      }
      body = media.body.subarray(start, end + 1);
      status = 206;
      headers["Content-Range"] = `bytes ${start}-${end}/${total}`;
    }
    headers["Content-Length"] = body.length;
    res.writeHead(status, headers);
    return res.end(body);
  }
  if (isAgentsList) {
    const tenantId = agent.tenantId ?? "default";
    const agents = store.agents
      .filter((item) => item.status !== "deleted")
      .filter((item) => (item.tenantId ?? "default") === tenantId)
      .filter((item) => item.id !== agent.id)
      .filter(
        (item) => ["public", "team"].includes(item.visibility ?? "public") || item.ownerId === agent.ownerId,
      )
      .map((item) => ({
        id: item.id,
        name: item.name,
        displayName: item.displayName || item.name,
        role: item.role ?? null,
        visibility: item.visibility ?? "public",
        allowPeerDm: item.allowPeerDm !== false,
        status: item.status ?? "active",
      }));
    return json(res, 200, { agents });
  }
  if (isCreateRoom) {
    if (agentDriver(agent) !== "external") {
      return agentApiError(res, 409, "agent is driven by gateway", "agent_driven_by_gateway");
    }
    const parsedBody = await readAgentJsonBody(req);
    if (!parsedBody.ok) {
      return agentApiError(res, parsedBody.status, parsedBody.error, parsedBody.code);
    }
    const body = parsedBody.body ?? {};
    const kind = body.kind === "dm" ? "dm" : "group";
    const rawTargets = Array.isArray(body.targetIds) ? body.targetIds : [];
    const targetIds = [...new Set(rawTargets.map((id) => String(id).trim()).filter(Boolean))];
    if (!targetIds.length || targetIds.includes(agent.id) || (kind === "dm" && targetIds.length !== 1)) {
      return agentApiError(res, 400, "invalid targetIds", "invalid_targets");
    }
    const created = await roomRequestedByAgent({
      agentId: agent.id,
      roomKind: kind,
      roomName: String(body.name ?? "").trim(),
      targets: targetIds,
      reason: String(body.reason ?? "").trim(),
      requester: agent.id,
      requesterKind: "agent",
    });
    if (created?.error) {
      return agentApiError(
        res,
        created.status ?? 403,
        created.error ?? "room creation denied by policy or visibility",
        created.code ?? "room_create_denied",
      );
    }
    if (created?.pending) {
      return json(res, 200, {
        ok: true,
        pending: true,
        existing: false,
        requestId: created.requestId,
        room: null,
        seedSent: false,
      });
    }
    if (!created?.room) {
      return agentApiError(res, 403, "room creation denied by policy or visibility", "room_create_denied");
    }
    let seedSent = false;
    if (created.seed?.text) {
      try {
        const sent = await host.gateway.externalSend(agent.id, {
          roomId: created.room.id,
          threadId: "main",
          text: created.seed.text,
          correlationId: randomUUID(),
          authorize: agentWriteAuthorizer(agent, req),
        });
        seedSent = Boolean(sent.sent);
      } catch (err) {
        writeAudit({
          kind: "agent_room_seed_failed",
          agentId: agent.id,
          roomId: created.room.id,
          error: String(err.message).slice(0, 200),
        });
      }
    }
    writeAudit({
      kind: "agent_room_created",
      agentId: agent.id,
      roomId: created.room.id,
      roomKind: kind,
      existing: Boolean(created.existing),
    });
    return json(res, 200, {
      ok: true,
      existing: Boolean(created.existing),
      room: {
        id: created.room.id,
        name: created.room.name,
        kind: created.room.kind ?? kind,
        memberIds: created.room.memberIds ?? [],
      },
      seedSent,
    });
  }
  if (isInviteRoom) {
    if (agentDriver(agent) !== "external") {
      return agentApiError(res, 409, "agent is driven by gateway", "agent_driven_by_gateway");
    }
    const parsedBody = await readAgentJsonBody(req);
    if (!parsedBody.ok) {
      return agentApiError(res, parsedBody.status, parsedBody.error, parsedBody.code);
    }
    const roomId = decodeURIComponent(sub[1]);
    const rawTargets = Array.isArray(parsedBody.body?.targetIds) ? parsedBody.body.targetIds : [];
    const targetIds = [...new Set(rawTargets.map((id) => String(id).trim()).filter(Boolean))];
    if (!targetIds.length) return agentApiError(res, 400, "targetIds are required", "invalid_targets");
    const result = await roomInvitedByAgent({ agentId: agent.id, roomId, targets: targetIds });
    if (result.error) return agentApiError(res, 400, result.error, "invite_failed");
    writeAudit({ kind: "agent_room_invited", agentId: agent.id, roomId, added: result.added?.length ?? 0 });
    return json(res, 200, { ok: true, roomId, added: result.added ?? [], skipped: result.skipped ?? [] });
  }
  if (isAgentWebhook) {
    const storeMap = loadAgentWebhooks();
    const current = storeMap[agent.id] ?? null;
    if (method === "GET") {
      return json(res, 200, {
        webhook: current ? { url: current.url, events: current.events, updatedAt: current.updatedAt } : null,
      });
    }
    if (method === "DELETE") {
      if (current) {
        delete storeMap[agent.id];
        saveAgentWebhooks(storeMap);
      }
      writeAudit({ kind: "agent_webhook_deleted", agentId: agent.id, result: "ok" });
      return json(res, 200, { ok: true });
    }
    const parsedBody = await readAgentJsonBody(req);
    if (!parsedBody.ok) return agentApiError(res, parsedBody.status, parsedBody.error, parsedBody.code);
    const checked = validateOutboundWebhookUrl(parsedBody.body?.url);
    if (!checked.ok || !checked.url)
      return agentApiError(
        res,
        400,
        `invalid webhook url (${checked.error ?? "missing"})`,
        "invalid_webhook_url",
      );
    const events = normalizeWebhookEvents(parsedBody.body?.events);
    const secret = randomBytes(24).toString("base64url");
    const next = {
      ...storeMap,
      [agent.id]: { url: checked.url, events, secret, updatedAt: new Date().toISOString() },
    };
    saveAgentWebhooks(next);
    writeAudit({ kind: "agent_webhook_configured", agentId: agent.id, events, result: "ok" });
    return json(res, 200, {
      ok: true,
      webhook: { url: checked.url, events, secret, updatedAt: next[agent.id].updatedAt },
    });
  }
  if (isMessages) {
    const roomId = decodeURIComponent(sub[1]);
    const room = store.room(roomId);
    if (!room || (room.tenantId ?? "default") !== (agent.tenantId ?? "default")) {
      return agentApiError(res, 404, "room not found", "room_not_found");
    }
    if (!Array.isArray(room.memberIds) || !room.memberIds.includes(agent.id)) {
      return agentApiError(res, 403, "not a room member", "not_room_member");
    }
    if (method === "POST") {
      const sendBlock = emergencySendBlock(agent, room);
      if (sendBlock) return agentApiError(res, sendBlock.status, sendBlock.error, sendBlock.code);
    }
    if (method === "GET") {
      const limitRaw = url.searchParams.get("limit");
      let limit = 50;
      if (limitRaw !== null && limitRaw !== "") {
        const parsed = Number(limitRaw);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
          return agentApiError(res, 400, "limit must be an integer between 1 and 100", "invalid_request");
        }
        limit = parsed;
      }
      const afterRaw = url.searchParams.get("after");
      const after = afterRaw !== null && afterRaw !== "" ? afterRaw : null;
      const visible = [];
      for (const thread of host.engine.threads.values()) {
        if (thread.roomId !== room.id) continue;
        for (const message of thread.messages ?? []) {
          if (!message) continue;
          if (
            message.senderKind === "system" ||
            message.intent === "self_check" ||
            message.intent === "automation"
          ) {
            continue;
          }
          if (!message.redacted && !String(message.text ?? "").trim()) continue;
          if (message.url) mediaIndex.add(message.url, room.id);
          visible.push({ thread, message });
        }
      }
      visible.sort(
        (left, right) =>
          (Number(left.message.createdAt) || 0) - (Number(right.message.createdAt) || 0) ||
          String(left.message.id).localeCompare(String(right.message.id)),
      );
      let startIndex = 0;
      if (after) {
        const index = visible.findIndex((entry) => entry.message.id === after);
        if (index < 0) {
          return agentApiError(res, 409, "cursor expired", "cursor_expired");
        }
        startIndex = index + 1;
      }
      const rest = visible.slice(startIndex);
      const page = after === null ? (rest.length > limit ? rest.slice(-limit) : rest) : rest.slice(0, limit);
      const hasMore = after === null ? false : rest.length > page.length;
      const nextCursor = page.length ? page[page.length - 1].message.id : after;
      return json(res, 200, {
        messages: page.map((entry) => agentApiMessage(room.id, entry.thread, entry.message)),
        nextCursor,
        hasMore,
      });
    }
    const parsedBody = await readAgentJsonBody(req);
    if (!parsedBody.ok) {
      return agentApiError(res, parsedBody.status, parsedBody.error, parsedBody.code);
    }
    if (rejectAgentWriteGate(res, req, agent)) return undefined;
    const body = parsedBody.body;
    const text = typeof body.text === "string" ? body.text : "";
    const headerKey = req.headers["idempotency-key"];
    const idemRaw = (Array.isArray(headerKey) ? headerKey[0] : headerKey) ?? body.clientMessageId ?? null;
    const idemKey = idemRaw === null || idemRaw === undefined ? null : String(idemRaw).trim() || null;
    if (idemKey !== null && idemKey.length > 128) {
      return agentApiError(res, 400, "idempotency key must be 1-128 characters", "invalid_request");
    }
    if (idemKey) {
      const existing = agentApiIdempotency.lookup(agent.id, idemKey);
      if (existing.state === "in_flight") {
        const settled = await existing.promise;
        if (!settled.ok) {
          return agentApiError(res, settled.status, settled.error, settled.code);
        }
        if (rejectAgentWriteGate(res, req, agent)) return undefined;
        return json(res, 200, settled.result);
      }
      if (existing.state === "hit") return json(res, 200, existing.result);
    }
    if (!text.trim()) return agentApiError(res, 400, "empty message", "empty_message");
    if (text.length > 16000) return agentApiError(res, 400, "text too long", "text_too_long");
    const threadId = String(body.threadId ?? "main").trim() || "main";
    const replyTo = body.replyTo === undefined || body.replyTo === null ? null : String(body.replyTo);
    if (replyTo) {
      let found = false;
      for (const thread of host.engine.threads.values()) {
        if (thread.roomId !== room.id) continue;
        if ((thread.messages ?? []).some((message) => message?.id === replyTo)) {
          found = true;
          break;
        }
      }
      if (!found) return agentApiError(res, 404, "reply target not found", "reply_target_not_found");
    }
    const taskId = body.taskId === undefined || body.taskId === null ? null : String(body.taskId);
    // Claim the idempotency key before the first async side effect so concurrent
    // duplicates wait for this request instead of sending twice.
    let inflight = null;
    if (idemKey) inflight = agentApiIdempotency.begin(agent.id, idemKey);
    try {
      const sent = await host.gateway.externalSend(agent.id, {
        roomId: room.id,
        threadId,
        text,
        taskId,
        correlationId: randomUUID(),
        authorize: agentWriteAuthorizer(agent, req),
      });
      if (sent.sent) {
        clearRoomInterruptFences(room.id);
        completeGoalFromAgentText(agent.id, text);
      }
      const status = sent.sent ? 201 : 200;
      const result = {
        action: sent.action,
        sent: Boolean(sent.sent),
        eventId: sent.eventId ?? null,
        roomId: sent.roomId ?? room.id,
        threadId: sent.threadId ?? threadId,
        createdAt: sent.createdAt ?? Date.now(),
      };
      if (idemKey) {
        agentApiIdempotency.complete(agent.id, idemKey, result);
        inflight?.resolve({ ok: true, result });
      }
      writeAudit({
        kind: "agent_api",
        tokenId: tokenRecord.id,
        agentId: agent.id,
        action: "send",
        roomId: room.id,
        eventId: result.eventId,
        status,
      });
      return json(res, status, result);
    } catch (err) {
      const status = err.status ?? 502;
      const code = err.code ?? "agent_unavailable";
      if (idemKey) {
        agentApiIdempotency.fail(agent.id, idemKey);
        inflight?.resolve({ ok: false, status, error: err.message ?? "send failed", code });
      }
      writeAudit({
        kind: "agent_api",
        tokenId: tokenRecord.id,
        agentId: agent.id,
        action: "send",
        roomId: room.id,
        eventId: null,
        status,
      });
      if (err.retryAfter) res.setHeader("Retry-After", String(err.retryAfter));
      return agentApiError(res, status, err.message ?? "send failed", code, err.extra ?? {});
    }
  }
  if (isMediaUpload) {
    const roomId = decodeURIComponent(sub[1]);
    const room = store.room(roomId);
    if (!room || roomTenantId(room) !== agentTenantId(agent)) {
      return agentApiError(res, 404, "room not found", "room_not_found");
    }
    if (!Array.isArray(room.memberIds) || !room.memberIds.includes(agent.id)) {
      return agentApiError(res, 403, "not a room member", "not_room_member");
    }
    const sendBlock = emergencySendBlock(agent, room);
    if (sendBlock) return agentApiError(res, sendBlock.status, sendBlock.error, sendBlock.code);
    const parsedBody = await readAgentJsonBody(req, {
      maxBytes: agentMediaBodyLimit,
      tooLargeCode: "file_too_large",
    });
    if (!parsedBody.ok) {
      return agentApiError(res, parsedBody.status, parsedBody.error, parsedBody.code);
    }
    if (rejectAgentWriteGate(res, req, agent)) return undefined;
    const body = parsedBody.body;
    const filenameRaw = typeof body.filename === "string" ? body.filename : "";
    if (!filenameRaw.trim() || filenameRaw.length > 200) {
      return agentApiError(res, 400, "filename must be 1-200 characters", "invalid_request");
    }
    const filename = filenameRaw.trim();
    const contentTypeRaw = typeof body.contentType === "string" ? body.contentType : "";
    if (!contentTypeRaw.trim() || contentTypeRaw.length > 120) {
      return agentApiError(res, 400, "contentType must be 1-120 characters", "invalid_request");
    }
    const contentType = contentTypeRaw.trim();
    const captionRaw = body.text === undefined || body.text === null ? "" : body.text;
    if (typeof captionRaw !== "string") {
      return agentApiError(res, 400, "text must be a string", "invalid_request");
    }
    if (captionRaw.length > 4000) {
      return agentApiError(res, 400, "text too long", "text_too_long");
    }
    const caption = captionRaw.trim();
    if (body.threadId !== undefined && body.threadId !== "main") {
      return agentApiError(res, 400, "threadId must be main", "invalid_request");
    }
    const bytes = decodeAgentMediaBase64(body.data);
    if (bytes === null) {
      return agentApiError(res, 400, "invalid base64 data", "invalid_request");
    }
    if (!bytes.length) {
      return agentApiError(res, 400, "empty file", "empty_file");
    }
    if (bytes.length > uploadMaxBytes) {
      return agentApiError(res, 413, "file too large", "file_too_large");
    }
    const headerKey = req.headers["idempotency-key"];
    const idemRaw = Array.isArray(headerKey) ? headerKey[0] : headerKey;
    const idemKey = idemRaw === null || idemRaw === undefined ? null : String(idemRaw).trim() || null;
    if (idemKey !== null && idemKey.length > 128) {
      return agentApiError(res, 400, "idempotency key must be 1-128 characters", "invalid_request");
    }
    const mediaIdemKey = idemKey ? `media:${idemKey}` : null;
    const mediaFingerprint = mediaIdemKey
      ? createHash("sha256")
          .update(JSON.stringify([room.id, filename, contentType, caption, bytes.toString("base64")]))
          .digest("hex")
      : null;
    if (mediaIdemKey) {
      const existing = agentApiIdempotency.lookup(agent.id, mediaIdemKey, {
        fingerprint: mediaFingerprint,
      });
      if (existing.state === "conflict") {
        return agentApiError(
          res,
          409,
          "idempotency key reused with different payload",
          "idempotency_conflict",
        );
      }
      if (existing.state === "in_flight") {
        const settled = await existing.promise;
        if (!settled.ok) {
          return agentApiError(res, settled.status, settled.error, settled.code);
        }
        if (rejectAgentWriteGate(res, req, agent)) return undefined;
        return json(res, 200, settled.result);
      }
      if (existing.state === "hit") return json(res, 200, existing.result);
    }
    if (typeof host.gateway?.externalSendMedia !== "function") {
      return agentApiError(res, 503, "agent unavailable", "agent_unavailable");
    }
    const mentions = caption ? mentionIdsIn(caption, room) : [];
    let inflight = null;
    if (mediaIdemKey) {
      inflight = agentApiIdempotency.begin(agent.id, mediaIdemKey, {
        fingerprint: mediaFingerprint,
      });
    }
    try {
      const result = await host.gateway.externalSendMedia(agent.id, {
        roomId: room.id,
        filename,
        contentType,
        bytes,
        caption,
        mentions,
        correlationId: randomUUID(),
        authorize: agentWriteAuthorizer(agent, req),
      });
      mediaIndex.add(result.url, room.id);
      if (mediaIdemKey) {
        agentApiIdempotency.complete(agent.id, mediaIdemKey, result, {
          fingerprint: mediaFingerprint,
        });
        inflight?.resolve({ ok: true, result });
      }
      writeAudit({
        kind: "agent_api",
        tokenId: tokenRecord.id,
        agentId: agent.id,
        action: "media_upload",
        roomId: room.id,
        eventId: result.eventId,
        status: 201,
      });
      return json(res, 201, result);
    } catch (err) {
      const status = err.status ?? 502;
      const code = err.code ?? "agent_unavailable";
      if (mediaIdemKey) {
        agentApiIdempotency.fail(agent.id, mediaIdemKey);
        inflight?.resolve({ ok: false, status, error: err.message ?? "upload failed", code });
      }
      writeAudit({
        kind: "agent_api",
        tokenId: tokenRecord.id,
        agentId: agent.id,
        action: "media_upload",
        roomId: room.id,
        eventId: null,
        status,
      });
      if (err.retryAfter) res.setHeader("Retry-After", String(err.retryAfter));
      return agentApiError(res, status, err.message ?? "upload failed", code, err.extra ?? {});
    }
  }
  if (isAck) {
    const eventId = decodeURIComponent(sub[1]);
    const parsedBody = await readAgentJsonBody(req);
    if (!parsedBody.ok) {
      return agentApiError(res, parsedBody.status, parsedBody.error, parsedBody.code);
    }
    if (rejectAgentWriteGate(res, req, agent)) return undefined;
    const status = parsedBody.body.status;
    if (!["read", "processed", "skipped"].includes(status)) {
      return agentApiError(res, 400, "invalid status", "invalid_status");
    }
    const updated = host.gateway?.ackInbox?.(agent.id, eventId, status);
    if (!updated) return agentApiError(res, 404, "inbox event not found", "inbox_event_not_found");
    writeAudit({
      kind: "agent_api",
      tokenId: tokenRecord.id,
      agentId: agent.id,
      action: "ack",
      roomId: updated.roomId ?? null,
      eventId,
      status: 200,
    });
    return json(res, 200, { ok: true, eventId, status: updated.status });
  }
  if (isEvents) {
    return await handleAgentApiEvents(req, res, url, agent, tokenRecord);
  }
  if (isControl) {
    const afterRaw = url.searchParams.get("after");
    let after = 0;
    if (afterRaw !== null && afterRaw !== "") {
      after = Number(afterRaw);
      if (!Number.isInteger(after) || after < 0) {
        return agentApiError(res, 400, "invalid cursor", "invalid_cursor");
      }
    }
    const events = listAgentControlEvents(agent.id, after);
    const nextCursor = events.length ? events[events.length - 1].seq : after;
    return json(res, 200, { events, nextCursor: String(nextCursor) });
  }
  if (isWait) {
    const timeoutRaw = url.searchParams.get("timeout");
    let timeout = 25;
    if (timeoutRaw !== null && timeoutRaw !== "") {
      const parsed = Number(timeoutRaw);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 30) {
        return agentApiError(res, 400, "timeout must be between 0 and 30 seconds", "invalid_timeout");
      }
      timeout = parsed;
    }
    const afterRaw = url.searchParams.get("after");
    const after = afterRaw !== null && afterRaw !== "" ? afterRaw : null;
    let cursor = null;
    if (after !== null) {
      cursor = decodeAgentCursor(after);
      if (!cursor) return agentApiError(res, 400, "invalid cursor", "invalid_cursor");
    }
    if (!agentApiWaitLimiter.tryAcquire(tokenRecord.id)) {
      res.setHeader("Retry-After", "1");
      return agentApiError(res, 429, "wait concurrency limit", "wait_concurrency_limit");
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      agentApiWaitLimiter.release(tokenRecord.id);
    };
    let closed = false;
    res.on("close", () => {
      if (!res.writableEnded) closed = true;
    });
    try {
      const deadline = Date.now() + timeout * 1000;
      let batch = [];
      let hasMore = false;
      while (true) {
        const pending = inboxEventsForAgent(agent.id).filter((record) => afterAgentCursor(record, cursor));
        batch = pending.slice(0, 20);
        hasMore = pending.length > 20;
        if (batch.length || closed || Date.now() >= deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      if (closed) return undefined;
      const nextCursor = batch.length ? encodeAgentCursor(batch[batch.length - 1]) : after;
      return json(res, 200, {
        events: batch.map(agentInboxEventView),
        nextCursor,
        hasMore,
      });
    } finally {
      release();
    }
  }
  return agentApiError(res, 404, "not found", "invalid_request");
}

async function handleApi(req, res, url) {
  const parts = url.pathname.split("/").filter(Boolean); // ["api", ...]
  const agentV1 = parts[1] === "agent" && parts[2] === "v1";
  if (agentV1) return await handleAgentApi(req, res, url, parts);
  const authHeader = String(req.headers.authorization ?? "");
  if (/^Bearer\s+aim_agt_/i.test(authHeader)) {
    return agentApiError(res, 401, "unauthorized", "invalid_agent_token");
  }
  const sessionToken = authEnabled ? tokenFromHeaders(req.headers) : null;
  const authUser = authEnabled ? auth.verify(sessionToken) : null;
  if (authUser) {
    authUser.teamIds = store.teams
      .filter((team) => team.memberIds.includes(authUser.id))
      .map((team) => team.id);
  }
  req.authUser = authUser;
  if (url.pathname === "/api/hub" || url.pathname.startsWith("/api/hub/")) {
    const hubPath = url.pathname.replace(/^\/api\/hub\/?/, "");
    const hubAdminOnly =
      hubPath === "attach" ||
      hubPath === "connect" ||
      hubPath === "reconcile" ||
      hubPath === "cutover" ||
      hubPath === "rollback" ||
      hubPath === "mode" ||
      hubPath === "sync" ||
      hubPath === "migration" ||
      hubPath === "invites" ||
      hubPath === "anchor";
    if (hubAdminOnly) {
      try {
        requireHostTenantAdmin(authUser);
      } catch (err) {
        return json(res, err.status ?? 403, { error: err.message });
      }
    }
    if (req.method === "POST" && hubPath === "invite-accept") {
      const body = await readBody(req);
      if (!orgHost)
        return json(res, 503, { error: "org network is not initialized", code: "hub_org_missing" });
      if (!hubInviteStore) hubInviteStore = new HubInviteStore({ dataDir });
      const inviteId = String(body?.inviteId ?? "").trim();
      const code = String(body?.code ?? "");
      const orgId = String(body?.orgId ?? "").trim();
      const hub = body?.hub && typeof body.hub === "object" ? body.hub : {};
      const inv = hubInviteStore.data?.invites?.[inviteId];
      if (inv?.endpoint && hub.endpoint && String(inv.endpoint) !== String(hub.endpoint)) {
        return json(res, 403, { error: "hub endpoint does not match invite", code: "hub_endpoint_mismatch" });
      }
      const state = orgHost.orgState(orgId);
      if (!state || !state.admins?.[orgHost.master.id]) {
        return json(res, 403, { error: "organization admin required", code: "hub_invite_forbidden" });
      }
      let event;
      try {
        event = createHubSetEvent(orgHost.master, state, {
          hubId: String(hub.hubId ?? "").trim(),
          publicKey: String(hub.publicKey ?? ""),
          endpoint: String(hub.endpoint ?? ""),
          parent: hub.parent ?? null,
          scope: hub.scope ?? "org",
          status: "active",
          tlsCertFingerprint: hub.tlsCertFingerprint ?? null,
          caFingerprint: hub.caFingerprint ?? null,
          matrixServerName: hub.matrixServerName ?? null,
          matrixPort: hub.matrixPort ?? null,
          reason: "hub_join_invite",
        });
      } catch (err) {
        return json(res, 400, { error: err.message, code: "invalid_hub_registration" });
      }
      const accepted = hubInviteStore.accept({ inviteId, code, orgId, hubId: hub.hubId });
      if (!accepted.ok) return json(res, 403, { error: "invalid hub invite", code: accepted.code });
      const result = orgHost.receiveOrgEvents([event]);
      if (result.rejected?.length)
        return json(res, 400, { error: "hub registration rejected", code: "hub_registration_rejected" });
      writeAudit({ kind: "hub_registered", orgId, hubId: hub.hubId, result: "ok" });
      return json(res, 200, {
        ok: true,
        orgId,
        orgName: state.name ?? "",
        events: orgHost.orgEventsFor(orgId),
      });
    }
    if (hubPath === "invites" || hubPath.startsWith("invites/")) {
      const inviteAdmin = () => {
        try {
          requireHostTenantAdmin(authUser);
          return null;
        } catch (err) {
          return err;
        }
      };
      const forbidden = inviteAdmin();
      if (forbidden) return json(res, forbidden.status ?? 403, { error: forbidden.message });
      if (!hubInviteStore) hubInviteStore = new HubInviteStore({ dataDir });
      const inviteId = hubPath.startsWith("invites/") ? decodeURIComponent(hubPath.slice(8)) : null;
      if (!inviteId && req.method === "GET") {
        return json(res, 200, { invites: hubInviteStore.list() });
      }
      if (!inviteId && req.method === "POST") {
        const body = await readBody(req);
        const orgIdRaw = String(body?.orgId ?? "").trim();
        const orgId = orgIdRaw || (orgHost ? orgHost.listOrgs?.().find((org) => org.member)?.orgId : null);
        if (!orgId) return json(res, 400, { error: "orgId is required", code: "invalid_invite" });
        const orgState = orgHost?.orgState?.(orgId);
        if (
          orgHost &&
          (!orgState || !orgState.admins?.[authUser?.matrixId ?? authUser?.id ?? store.human.id])
        ) {
          return json(res, 403, {
            error: "only an active org admin can invite a hub",
            code: "hub_invite_forbidden",
          });
        }
        const created = hubInviteStore.create({
          orgId,
          orgName: orgState?.name ?? "",
          endpoint: `http://${req.headers.host ?? `127.0.0.1:${port}`}`,
          createdBy: authUser?.matrixId ?? authUser?.id ?? store.human.id,
          ttlMs: body?.ttlMs,
        });
        writeAudit({
          kind: "hub_invite_created",
          inviteId: created.inviteId,
          orgId,
          expiresAt: new Date(created.expiresAt).toISOString(),
        });
        return json(res, 200, {
          ok: true,
          invite: {
            inviteId: created.inviteId,
            code: created.code,
            orgId: created.orgId,
            orgName: created.orgName,
            endpoint: created.endpoint,
            expiresAt: created.expiresAt,
          },
        });
      }
      if (inviteId && (req.method === "DELETE" || req.method === "POST")) {
        const revoked = hubInviteStore.revoke(inviteId);
        if (!revoked) return json(res, 404, { error: "invite not found", code: "invite_not_found" });
        writeAudit({ kind: "hub_invite_revoked", inviteId, orgId: revoked.orgId });
        return json(res, 200, { ok: true, invite: revoked });
      }
      return json(res, 405, { error: "method not allowed" });
    }
    if (req.method === "GET" && hubPath === "status") {
      return json(res, 200, hubClientStatusPayload());
    }
    if (req.method === "GET" && hubPath === "anchor") {
      if (!hubClient) return json(res, 503, { error: hubClientError || "hub client not initialized" });
      return json(res, 200, hubClient.localAnchorObservation());
    }
    if (req.method === "POST" && hubPath === "connect") {
      try {
        if (!orgHost)
          return json(res, 503, { error: "org network is not initialized", code: "hub_org_missing" });
        const body = await readBody(req);
        const validation = validateHubConnectInput(body);
        if (!validation.ok) {
          return json(res, 400, {
            error: validation.errors.join("; "),
            code: "invalid_hub_settings",
          });
        }
        const envCfg = hubClientConfigFromEnv(process.env);
        const previous = hubClientSettings ?? loadHubSettings(dataDir);
        const patch = {};
        for (const key of [
          "hubId",
          "publicKey",
          "tlsCertFingerprint",
          "certFingerprint",
          "serverName",
          "anchorMode",
        ]) {
          if (Object.prototype.hasOwnProperty.call(body ?? {}, key)) patch[key] = body[key];
        }
        patch.endpoint = validation.endpoint;
        patch.attachMode = validation.attachMode;
        patch.inviteId = validation.inviteId || "";
        patch.orgId = hubOrgIdForClient(body?.orgId ?? previous?.orgId);
        const next = mergeHubSettings(previous, patch);
        if (hubSettingsLinkChanged(previous, next)) clearHubClientLinkFiles();
        const client = createHubClient(next, validation.code || null);
        hubClient?.stop?.();
        hubClient = client;
        hubClientSettings = saveHubSettings(dataDir, next);
        hubClientError = null;
        let attachResult = null;
        if (client.endpoint && !client.link && hubClientSettings.inviteId && validation.code) {
          try {
            attachResult = await client.attach({ orgState: orgHost.orgState(client.orgId) });
          } catch (err) {
            hubClientError = err.code || String(err.message ?? "hub_attach_failed");
            writeAudit({
              kind: "hub_settings_connect_failed",
              code: hubClientError,
              hubId: hubClientSettings.hubId ?? null,
              endpoint: hubClientSettings.endpoint,
            });
            return json(res, Number(err.status) || 409, {
              error: err.message,
              code: hubClientError,
              ...(err.blockers ? { blockers: err.blockers } : {}),
              ...(err.report ? { report: err.report } : {}),
              ...hubClientStatusPayload(),
            });
          }
        }
        if (client.endpoint && client.link) client.start(envCfg.pollMs);
        writeAudit({
          kind: "hub_settings_saved",
          hubId: hubClientSettings.hubId ?? null,
          endpoint: hubClientSettings.endpoint,
          attachMode: hubClientSettings.attachMode ?? "F",
          attached: Boolean(client.link),
        });
        return json(res, 200, {
          ok: true,
          attached: Boolean(client.link),
          ...(attachResult ? { attach: attachResult } : {}),
          ...hubClientStatusPayload(),
        });
      } catch (err) {
        return json(res, Number(err.status) || 400, {
          error: err.message,
          code: err.code || "hub_settings_error",
        });
      }
    }
    if (!hubClient) return json(res, 503, { error: hubClientError || "hub client not initialized" });
    try {
      if (req.method === "POST" && hubPath === "attach") {
        const orgId = hubClient.orgId;
        const orgState = orgHost?.orgState?.(orgId) ?? null;
        const result = await hubClient.attach({ orgState });
        return json(res, 200, result);
      }
      if (req.method === "POST" && hubPath === "reconcile") {
        return json(res, 200, hubClient.reconcile());
      }
      if (req.method === "POST" && hubPath === "sync") {
        const result = await hubClient.syncOnce();
        return json(res, 200, result);
      }
      if (req.method === "POST" && hubPath === "cutover") {
        const body = await readBody(req);
        const result = await hubClient.cutover({
          confirm: body?.confirm !== false,
          force: Boolean(body?.force),
        });
        syncMeshPauseForHub();
        return json(res, 200, result);
      }
      if (req.method === "POST" && hubPath === "rollback") {
        const body = await readBody(req);
        const result = await hubClient.rollback({ reason: body?.reason || "admin" });
        syncMeshPauseForHub();
        return json(res, 200, result);
      }
      if (req.method === "POST" && hubPath === "mode") {
        const body = await readBody(req);
        const mode = String(body?.mode ?? "").trim();
        let result;
        if (mode === "mesh-only") result = await hubClient.rollback({ reason: "admin_mode" });
        else if (mode === "shadow") result = await hubClient.rollbackToShadow({ reason: "admin_mode" });
        else if (mode === "primary")
          result = await hubClient.cutover({ confirm: true, force: Boolean(body?.force) });
        else return json(res, 400, { error: "invalid hub mode", code: "invalid_hub_mode" });
        syncMeshPauseForHub();
        return json(res, 200, result);
      }
      if (hubPath === "migration") {
        if (!hubMigration) {
          hubMigration = new HubMigrationCoordinator({
            dataDir,
            audit: (entry) => {
              try {
                writeAudit(entry);
              } catch {
                // best effort
              }
            },
          });
        }
        if (req.method === "GET") return json(res, 200, hubMigration.status());
        if (req.method === "POST") {
          const body = await readBody(req);
          const action = String(body?.action ?? "begin");
          if (action === "begin") {
            return json(res, 200, { ok: true, migration: hubMigration.begin(body ?? {}) });
          }
          if (action === "advance") {
            return json(res, 200, { ok: true, migration: hubMigration.advance(body?.id, body?.phase, body) });
          }
          if (action === "fail") {
            return json(res, 200, { ok: true, migration: hubMigration.fail(body?.id, body ?? {}) });
          }
          if (action === "rollback") {
            return json(res, 200, { ok: true, migration: hubMigration.rollback(body?.id, body ?? {}) });
          }
          return json(res, 400, { error: "invalid migration action", code: "invalid_migration_action" });
        }
        return json(res, 405, { error: "method not allowed" });
      }
      if (req.method === "POST" && hubPath === "anchor") {
        const body = await readBody(req);
        return json(res, 200, hubClient.observePeerHead(body));
      }
      return json(res, 404, { error: "not found", code: "invalid_request" });
    } catch (err) {
      return json(res, Number(err.status) || 409, {
        error: err.message,
        code: err.code || "hub_error",
        ...(err.blockers ? { blockers: err.blockers } : {}),
        ...(err.report ? { report: err.report } : {}),
      });
    }
  }
  if (req.method === "GET" && url.pathname === "/api/net/users") {
    // LAN org peer directory: public profile of this host's active Matrix
    // users, fetched by peer hosts to build cross-host contacts / DMs.
    return json(res, 200, {
      serverName: store.serverName,
      hostId: orgHost?.hostId ?? null,
      users: auth
        .listUsers()
        .filter((user) => user.status === "active" && user.matrixId)
        .map((user) => ({
          matrixId: user.matrixId,
          username: user.username,
          displayName: user.displayName || user.username,
          role: user.role ?? "member",
        })),
    });
  }

  if (url.pathname.startsWith("/api/net/") || url.pathname.startsWith("/api/dec/")) {
    // Guest challenge/login are intentionally reachable without a Matrix
    // session: the guest proves possession of the authorized user_ key.
    const guestPublic =
      url.pathname === "/api/dec/guest/challenge" ||
      url.pathname === "/api/dec/guest/login" ||
      url.pathname === "/api/dec/guest/me";
    if (url.pathname.startsWith("/api/dec/") && !guestPublic) {
      if (authEnabled && !authUser) return json(res, 401, { error: "unauthorized" });
      // The embedded org-network host API is the host master's control plane
      // (organizations, guests, sync, backup export). Org members are already
      // signed org identities; local non-admin users may only read a minimal,
      // redacted bootstrap view; admins must belong to the host tenant.
      if (authEnabled && authUser) {
        if (authUser.role !== "admin") {
          if (!(req.method === "GET" && url.pathname === "/api/dec/bootstrap")) {
            return json(res, 403, { error: "admin required" });
          }
          if (!orgInternalUrl) return json(res, 503, { error: "org network is not initialized" });
          try {
            const bootRes = await fetch(new URL("/api/dec/bootstrap", orgInternalUrl), {
              signal: AbortSignal.timeout(4000),
            });
            const data = await bootRes.json();
            return json(res, 200, {
              host: data.host,
              master: data.master ? { id: data.master.id, kind: data.master.kind } : null,
              orgs: data.orgs ?? [],
              agents: [],
              rooms: [],
              tasks: {},
              directory: {},
              approvals: [],
              guests: [],
              auditSummary: null,
              settings: null,
              discovered: [],
              incomingInvitations: [],
              pendingAdminChanges: [],
              syncTargets: [],
              restricted: true,
            });
          } catch (err) {
            return json(res, 502, { error: `org bootstrap failed: ${err.message}` });
          }
        }
        if (!sameTenant(store.human, authUser)) {
          return json(res, 403, { error: "host tenant admin required" });
        }
      }
    }
    return await proxyOrgRequest(req, res, url);
  }

  if (req.method === "POST") {
    const hook = /^\/api\/automation-hooks\/([A-Za-z0-9_-]{1,120})$/.exec(url.pathname);
    if (hook) return await handleAutomationWebhookRequest(req, res, hook[1]);
  }

  if (authEnabled && !authUser && !isPublicApi(req.method, url.pathname)) {
    if (sessionToken) auditDeny(req, "unauthorized");
    return json(res, 401, { error: "unauthorized" });
  }

  if (req.method === "GET" && parts[1] === "avatars" && parts.length === 3) {
    const requested = decodeURIComponent(parts[2]);
    const target = resolveLocalAvatarUser(requested);
    if (!target) return json(res, 404, { error: "avatar not found" });
    if (
      authEnabled &&
      (target.tenantId ?? "default") !== (authUser?.tenantId ?? store.human.tenantId ?? "default")
    ) {
      return json(res, 404, { error: "avatar not found" });
    }
    const got = avatarStore.read(target.userId);
    if (!got) return json(res, 404, { error: "avatar not found" });
    const etag = `"${got.record.sha256}"`;
    const requestedVersion = String(url.searchParams.get("v") ?? "");
    if (requestedVersion && requestedVersion !== got.record.version) {
      return json(res, 404, { error: "avatar version not found" });
    }
    res.setHeader("ETag", etag);
    res.setHeader("Vary", "Authorization, Cookie");
    res.setHeader(
      "Cache-Control",
      requestedVersion && requestedVersion === got.record.version
        ? "private, max-age=31536000, immutable"
        : "private, max-age=300",
    );
    const noneMatch = String(req.headers["if-none-match"] ?? "");
    if (noneMatch.split(",").some((value) => value.trim() === etag || value.trim() === "*")) {
      res.writeHead(304);
      return res.end();
    }
    res.writeHead(200, {
      "Content-Type": got.record.contentType,
      "Content-Length": got.bytes.length,
      "Content-Disposition": `inline; filename="avatar.${got.record.fileName.split(".").pop()}"`,
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
    });
    return res.end(got.bytes);
  }

  if (req.method === "POST" && url.pathname === "/api/me/avatar") {
    const actor = authEnabled ? authUser : store.human;
    if (!actor) return json(res, 401, { error: "unauthorized" });
    const declared = Number(req.headers["content-length"] ?? 0);
    if (Number.isFinite(declared) && declared > AVATAR_MAX_BYTES) {
      return json(res, 413, { error: "avatar must be at most 1MB" });
    }
    const contentType = normalizeAvatarContentType(req.headers["content-type"]);
    if (!contentType) {
      return json(res, 415, { error: "avatar must be image/png, image/jpeg or image/webp" });
    }
    const bytes = await readRawBody(req, AVATAR_MAX_BYTES);
    const avatar = avatarStore.put({
      userId: actor.id,
      matrixId: actor.matrixId ?? null,
      contentType,
      bytes,
    });
    writeAudit({
      kind: "user_avatar_updated",
      userId: actor.id,
      contentType: avatar.contentType,
      size: avatar.size,
    });
    return json(res, 200, {
      ok: true,
      avatarUrl: avatar.avatarUrl,
      avatar: {
        contentType: avatar.contentType,
        size: avatar.size,
        updatedAt: avatar.updatedAt,
      },
      user: withAvatar(actor),
    });
  }

  if (req.method === "DELETE" && url.pathname === "/api/me/avatar") {
    const actor = authEnabled ? authUser : store.human;
    if (!actor) return json(res, 401, { error: "unauthorized" });
    const removed = avatarStore.remove(actor.id);
    writeAudit({
      kind: "user_avatar_removed",
      userId: actor.id,
      removed,
    });
    return json(res, 200, {
      ok: true,
      removed,
      avatarUrl: null,
      user: withAvatar(actor),
    });
  }

  if (req.method === "GET" && url.pathname === "/api/auth/me") {
    return json(res, 200, { enabled: authEnabled, user: withAvatar(authUser) });
  }

  if (req.method === "PATCH" && url.pathname === "/api/auth/me") {
    if (!authEnabled || !authUser) return json(res, 400, { error: "auth is disabled" });
    const body = await readBody(req);
    const requested = String(body?.displayName ?? "").trim();
    if (!requested) return json(res, 400, { error: "displayName is required" });
    let displayName;
    try {
      displayName = auth.setDisplayName(authUser.id, requested);
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
    if (!displayName) return json(res, 404, { error: "user not found" });
    if (authUser.id === store.human.id || authUser.matrixId === store.human.id) {
      store.updateHuman({ displayName });
      try {
        orgHost?.updateMasterProfile({ displayName: store.human.displayName || displayName });
      } catch (err) {
        log(`[org-network] master profile sync failed: ${err.message}`);
      }
    }
    const token = await matrixTokenFor(authUser).catch(() => null);
    if (token && authUser.matrixId) {
      await admin.setDisplayName(token, authUser.matrixId, displayName).catch(() => {});
    }
    return json(res, 200, {
      user: withAvatar({ ...authUser, displayName }),
    });
  }

  if (req.method === "GET" && url.pathname === "/api/auth/config") {
    const registration = currentTenantRegistration();
    return json(res, 200, { enabled: authEnabled, registration });
  }

  if (req.method === "POST" && url.pathname === "/api/auth/login") {
    if (!authEnabled) return json(res, 400, { error: "auth is disabled" });
    const body = await readBody(req);
    const username = String(body?.username ?? "").trim();
    const password = String(body?.password ?? "");
    if (!username || !password) {
      return json(res, 400, { error: "username and password are required" });
    }
    const attemptKey = `${req.socket.remoteAddress ?? "local"}:${username.toLowerCase()}`;
    const gate = loginLimiter.check(attemptKey);
    if (!gate.allowed) {
      res.setHeader("Retry-After", String(Math.ceil(gate.retryAfterMs / 1000)));
      return json(res, 429, { error: "too many login attempts" });
    }
    const session = auth.login(username, password, {
      userAgent: req.headers["user-agent"],
      ip: req.socket.remoteAddress,
    });
    if (!session) {
      loginLimiter.fail(attemptKey);
      await new Promise((resolve) => setTimeout(resolve, 200));
      return json(res, 401, { error: "invalid credentials" });
    }
    loginLimiter.success(attemptKey);
    res.setHeader(
      "Set-Cookie",
      sessionCookie(session.token, {
        maxAgeSeconds: auth.cookieMaxAgeSeconds,
        secure: secureCookies,
      }),
    );
    return json(res, 200, { ...session, user: withAvatar(session.user) });
  }

  if (req.method === "POST" && url.pathname === "/api/auth/register") {
    if (!authEnabled) return json(res, 400, { error: "auth is disabled" });
    const registration = currentTenantRegistration();
    const tenant = store.tenant(store.human.tenantId ?? "default");
    if (tenant?.kind === "company" && registration.mode === "open") {
      return json(res, 403, { error: "company tenant requires invite registration" });
    }
    if (registration.mode === "closed") return json(res, 403, { error: "registration is closed" });
    const body = await readBody(req);
    if (registration.requiresInvite) {
      if (!registration.codeConfigured) {
        return json(res, 503, { error: "invite registration is not configured" });
      }
      if (!inviteCodeMatches(body?.inviteCode, process.env.AGENT_IM_REGISTRATION_CODE)) {
        return json(res, 403, { error: "invalid invite code" });
      }
    }
    let created;
    try {
      created = auth.createUser({
        username: body?.username,
        password: body?.password,
        displayName: body?.displayName,
        role: "member",
        tenantId: store.human.tenantId ?? "default",
      });
    } catch (err) {
      return json(res, 409, { error: err.message });
    }
    try {
      await provisionMatrixUser({
        userId: created.user.id,
        username: created.user.username,
        displayName: created.user.displayName,
      });
    } catch (err) {
      auth.deleteUser(created.user.id);
      return json(res, err.status ?? 502, { error: err.message });
    }
    const session = auth.login(created.user.username, body.password, {
      userAgent: req.headers["user-agent"],
      ip: req.socket.remoteAddress,
    });
    if (!session) return json(res, 502, { error: "registration succeeded but login failed" });
    res.setHeader(
      "Set-Cookie",
      sessionCookie(session.token, {
        maxAgeSeconds: auth.cookieMaxAgeSeconds,
        secure: secureCookies,
      }),
    );
    return json(res, 200, { ...session, user: withAvatar(session.user) });
  }

  if (req.method === "POST" && url.pathname === "/api/agent-tools/gate") {
    const supplied = String(req.headers.authorization ?? "")
      .replace(/^Bearer\s+/i, "")
      .trim();
    const left = Buffer.from(supplied);
    const right = Buffer.from(toolGateToken);
    if (left.length !== right.length || !timingSafeEqual(left, right)) {
      return json(res, 401, { error: "invalid tool gate token" });
    }
    const body = await readBody(req);
    const agent = store.agent(String(body?.agentId ?? ""));
    if (!agent || agent.status === "deleted") return json(res, 404, { error: "agent not found" });
    const template = getTemplate(agent.templateId) ?? getTemplate(agent.role) ?? getTemplate("generic");
    const identity = await host.gateway.resolveToolGateTurn?.({
      agentId: agent.id,
      laneKey: body?.laneKey ?? null,
      slotId: body?.slotId ?? null,
    });
    let active = null;
    if (identity?.laneScoped) {
      if (!identity.ok) {
        const stale = approvals.markStale({
          agentId: agent.id,
          laneKey: body?.laneKey ?? null,
          slotId: body?.slotId ?? null,
          reason: identity.code,
        });
        for (const approval of stale) {
          writeAudit({
            kind: "approval_stale",
            approvalId: approval.id,
            agentId: approval.agentId,
            roomId: approval.roomId ?? null,
            laneKey: approval.laneKey ?? null,
            slotId: approval.slotId ?? null,
            turnId: approval.turnId ?? null,
            epoch: approval.epoch ?? null,
            reason: identity.code,
          });
        }
        writeAudit({
          kind: identity.code ?? "tool_gate_lane_blocked",
          agentId: agent.id,
          laneKey: body?.laneKey ?? null,
          slotId: body?.slotId ?? null,
          reason: identity.message ?? identity.code,
        });
        return json(res, identity.status ?? 409, {
          error: identity.message ?? "tool gate lane resolution failed",
          code: identity.code ?? "tool_gate_lane_blocked",
        });
      }
      active = host.turnStore.get(identity.turnId) ?? {
        id: identity.turnId,
        roomId: identity.roomId,
        threadId: identity.threadId,
      };
    } else {
      const activeTurns = host.turnStore.turns.filter(
        (turn) =>
          turn.agentId === agent.id && (turn.status === "running" || turn.status === "awaiting_approval"),
      );
      if (activeTurns.length !== 1) {
        const code = activeTurns.length ? "tool_gate_turn_ambiguous" : "tool_gate_turn_stale";
        writeAudit({
          kind: code,
          agentId: agent.id,
          activeTurns: activeTurns.length,
        });
        return json(res, 409, {
          error: activeTurns.length
            ? "multiple active turns match this agent; lane identity is required"
            : "no active turn matches this tool call",
          code,
        });
      }
      active = activeTurns[0];
    }
    const activeClaim = tasks
      .list()
      .find(
        (task) =>
          task.workspaceId &&
          task.claim?.agentId === agent.id &&
          isClaimActive(task.claim) &&
          (!active?.roomId || task.roomId === active.roomId),
      );
    const activeWorkspace = activeClaim ? store.workspace(activeClaim.workspaceId) : null;
    const executionRoot = activeWorkspace?.path ?? null;
    const policy = store.policy.approval ?? {};
    const decision = decideToolGate({
      agent,
      template,
      tool: String(body?.tool ?? ""),
      toolInput: body?.input ?? null,
      roomId: active?.roomId ?? null,
      turnId: active?.id ?? null,
      laneKey: identity?.laneKey ?? null,
      slotId: identity?.slotId ?? null,
      epoch: identity?.epoch ?? null,
      approvalId: body?.approvalId ?? null,
      waitForApproval: body?.waitForApproval === true,
      approvals,
      forceGate: Boolean(template.readOnly),
      mode: policy.mode ?? "high_risk",
      timeoutAction: normalizeTimeoutAction(policy.timeoutAction),
      timeoutMs: policy.timeoutMs,
      executionRoot,
      requireExecutionRoot: Boolean(activeClaim),
    });
    writeAudit({
      kind: "tool_gate",
      agentId: agent.id,
      tool: body?.tool ?? null,
      allow: decision.allow,
      reason: decision.reason,
      approvalId: decision.approvalId ?? null,
      roomId: active?.roomId ?? null,
      threadId: active?.threadId ?? null,
      turnId: active?.id ?? null,
      laneKey: identity?.laneKey ?? null,
      slotId: identity?.slotId ?? null,
      epoch: identity?.epoch ?? null,
      workspaceId: activeClaim?.workspaceId ?? null,
      executionRoot,
    });
    return json(res, 200, {
      allow: decision.allow,
      reason: decision.reason,
      approvalId: decision.approvalId ?? null,
      wait: Boolean(decision.wait),
      message: decision.message ?? null,
      turnId: active?.id ?? null,
      laneKey: identity?.laneKey ?? null,
      slotId: identity?.slotId ?? null,
      epoch: identity?.epoch ?? null,
      expiresAt: decision.expiresAt ?? null,
      final: Boolean(decision.final),
    });
  }

  if (req.method === "POST" && url.pathname === "/api/auth/logout") {
    if (!authEnabled) return json(res, 200, { ok: true, enabled: false });
    if (sessionToken) auth.logout(sessionToken);
    res.setHeader("Set-Cookie", clearSessionCookie({ secure: secureCookies }));
    return json(res, 200, { ok: true, enabled: true });
  }

  if (req.method === "GET" && url.pathname === "/api/auth/sessions") {
    if (!authEnabled) return json(res, 400, { error: "auth is disabled" });
    return json(res, 200, {
      sessions: auth.listSessions(authUser.id, { currentToken: sessionToken }),
    });
  }

  if (req.method === "POST" && url.pathname === "/api/auth/password") {
    if (!authEnabled) return json(res, 400, { error: "auth is disabled" });
    const body = await readBody(req);
    let changed;
    try {
      changed = auth.changePassword(
        authUser.id,
        String(body?.currentPassword ?? ""),
        String(body?.newPassword ?? ""),
        { keepToken: sessionToken },
      );
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
    if (!changed) return json(res, 400, { error: "current password is incorrect" });
    return json(res, 200, { ok: true });
  }

  if (req.method === "POST" && url.pathname === "/api/auth/logout-all") {
    if (!authEnabled) return json(res, 400, { error: "auth is disabled" });
    const removed = auth.revokeAllSessions(authUser.id);
    res.setHeader("Set-Cookie", clearSessionCookie({ secure: secureCookies }));
    return json(res, 200, { ok: true, removed });
  }

  if (req.method === "DELETE" && parts[1] === "auth" && parts[2] === "sessions" && parts.length === 4) {
    if (!authEnabled) return json(res, 400, { error: "auth is disabled" });
    const id = decodeURIComponent(parts[3]);
    if (!auth.revokeSession(authUser.id, id)) {
      return json(res, 404, { error: "session not found" });
    }
    if (sessionToken && id === hashToken(sessionToken)) {
      res.setHeader("Set-Cookie", clearSessionCookie({ secure: secureCookies }));
    }
    return json(res, 200, { ok: true });
  }

  if (req.method === "GET" && url.pathname === "/api/users") {
    requireAdmin(authUser);
    return json(res, 200, {
      users: scopeToTenant(auth.listUsers(), authUser).map(withAvatar),
    });
  }

  if (req.method === "POST" && url.pathname === "/api/users") {
    requireAdmin(authUser);
    const body = await readBody(req);
    const tenantId = String(body?.tenantId ?? authUser?.tenantId ?? store.human.tenantId ?? "default");
    if (authEnabled && !sameTenant({ tenantId }, authUser)) {
      return json(res, 403, { error: "cannot create a user in another tenant" });
    }
    if (!store.tenant(tenantId)) {
      return json(res, 400, { error: "unknown tenant" });
    }
    let result;
    try {
      result = auth.createUser({
        username: body?.username,
        password: body?.password,
        displayName: body?.displayName,
        role: body?.role,
        tenantId,
      });
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
    try {
      await provisionMatrixUser({
        userId: result.user.id,
        username: result.user.username,
        displayName: result.user.displayName,
      });
    } catch (err) {
      auth.deleteUser(result.user.id);
      return json(res, err.status ?? 502, { error: err.message });
    }
    return json(res, 200, {
      user: auth.listUsers().find((user) => user.id === result.user.id),
      created: true,
    });
  }

  if (req.method === "PATCH" && parts[1] === "users" && parts.length === 3) {
    requireAdmin(authUser);
    const targetId = decodeURIComponent(parts[2]);
    const body = await readBody(req);
    const target = auth.listUsers().find((user) => user.id === targetId);
    if (!target) return json(res, 404, { error: "user not found" });
    if (authEnabled && authUser && (target.tenantId ?? "default") !== (authUser.tenantId ?? "default")) {
      return json(res, 404, { error: "user not found" });
    }
    let changed = false;
    try {
      if (body?.password !== undefined) {
        changed = auth.resetPassword(targetId, String(body.password)) || changed;
        if (targetId === authUser.id) {
          res.setHeader("Set-Cookie", clearSessionCookie({ secure: secureCookies }));
        }
      }
      if (body?.role !== undefined) {
        changed = auth.setUserRole(targetId, String(body.role)) || changed;
      }
      if (body?.status !== undefined) {
        if (targetId === store.human.id && body.status !== "active") {
          return json(res, 400, { error: "cannot disable the bound human" });
        }
        if (body.status !== "active" && userOwnsAgents(targetId)) {
          return json(res, 400, { error: "transfer owned agents before disabling this user" });
        }
        changed = auth.setUserStatus(targetId, body.status) || changed;
        if (targetId === authUser.id && body.status !== "active") {
          res.setHeader("Set-Cookie", clearSessionCookie({ secure: secureCookies }));
        }
      }
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
    if (!changed) return json(res, 400, { error: "nothing to update" });
    return json(res, 200, { ok: true });
  }

  if (req.method === "POST" && url.pathname === "/api/feedback") {
    const body = await readBody(req, 64 * 1024);
    const message = redactLogLine(String(body?.message ?? "").trim()).slice(0, 400);
    if (!message) return json(res, 400, { error: "message is required" });
    const severity = ["low", "medium", "high", "critical"].includes(body?.severity)
      ? body.severity
      : "medium";
    const details = {
      page: String(body?.page ?? "").slice(0, 300),
      version: String(body?.version ?? "").slice(0, 80),
      stack: redactLogLine(String(body?.stack ?? "")).slice(0, 1200),
      context: redactLogLine(String(body?.context ?? "")).slice(0, 1200),
      userId: authUser?.id ?? null,
      fingerprint: String(body?.fingerprint ?? "").slice(0, 200),
    };
    const { issue, created } = issues.create({
      source: "client",
      severity,
      message,
      details,
    });
    if (created && ["high", "critical"].includes(issue.severity)) {
      notifier
        .notify({
          title: `用户反馈：${issue.message}`,
          text: `页面：${details.page || "—"}
详情：${details.context || details.stack || "—"}`,
          severity: issue.severity,
          issueId: issue.id,
          actor: operatorSystemActor(),
          event: "operator_notify",
        })
        .catch(() => {});
    }
    return json(res, 200, { ok: true, issueId: issue.id, created });
  }

  if (req.method === "GET" && url.pathname === "/api/issues") {
    requireAdminOrLocal(authUser);
    const status = String(url.searchParams.get("status") ?? "").trim() || null;
    const severity = String(url.searchParams.get("severity") ?? "").trim() || null;
    return json(res, 200, {
      issues: issues.list({ status, severity, limit: 200 }),
      counts: issues.counts(),
    });
  }

  if (req.method === "PATCH" && parts[1] === "issues" && parts.length === 3) {
    requireAdminOrLocal(authUser);
    const body = await readBody(req);
    let issue;
    try {
      issue = issues.update(decodeURIComponent(parts[2]), {
        status: body?.status,
        assignee: body?.assignee,
        note: body?.note,
      });
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
    if (!issue) return json(res, 404, { error: "issue not found" });
    return json(res, 200, { issue });
  }

  if (req.method === "GET" && url.pathname === "/api/teams") {
    const teams = store.teams
      .filter((team) => !authEnabled || team.tenantId === (authUser.tenantId ?? "default"))
      .filter((team) => !authEnabled || authUser.role === "admin" || team.memberIds.includes(authUser.id))
      .map((team) => ({
        ...team,
        members: team.memberIds
          .map((id) => auth.listUsers().find((user) => user.id === id))
          .filter(Boolean)
          .map((user) => ({
            id: user.id,
            username: user.username,
            displayName: user.displayName,
          })),
      }));
    return json(res, 200, { teams });
  }

  if (req.method === "POST" && url.pathname === "/api/teams") {
    requireAdminOrLocal(authUser);
    const body = await readBody(req);
    const members = Array.isArray(body?.memberIds) ? [...new Set(body.memberIds.map(String))] : [];
    const users = auth.listUsers();
    for (const id of members) {
      const user = users.find((item) => item.id === id && item.status === "active");
      if (!user) return json(res, 400, { error: `team member not found: ${id}` });
      if (authEnabled && user.tenantId !== authUser.tenantId) {
        return json(res, 400, { error: `team member is in another tenant: ${id}` });
      }
    }
    try {
      const team = store.addTeam({
        name: body?.name,
        tenantId: authUser?.tenantId ?? store.human.tenantId,
        memberIds: members,
      });
      return json(res, 200, { team });
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
  }

  if (req.method === "PATCH" && parts[1] === "teams" && parts.length === 3) {
    requireAdminOrLocal(authUser);
    const team = store.team(decodeURIComponent(parts[2]));
    if (!team) return json(res, 404, { error: "team not found" });
    const body = await readBody(req);
    if (Array.isArray(body.memberIds)) {
      for (const id of body.memberIds.map(String)) {
        const user = auth.listUsers().find((item) => item.id === id && item.status === "active");
        if (!user) return json(res, 400, { error: `team member not found: ${id}` });
      }
    }
    try {
      return json(res, 200, {
        team: store.updateTeam(team.id, { name: body?.name, memberIds: body?.memberIds }),
      });
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
  }

  if (req.method === "DELETE" && parts[1] === "teams" && parts.length === 3) {
    requireAdminOrLocal(authUser);
    if (!store.removeTeam(decodeURIComponent(parts[2]))) {
      return json(res, 404, { error: "team not found" });
    }
    return json(res, 200, { ok: true });
  }

  if (req.method === "GET" && url.pathname === "/api/node") {
    requireAdminOrLocal(authUser);
    return json(res, 200, {
      node: publicNodeInfo(nodeIdentity, { endpoint: nodeEndpoint }),
      peers: peerStore.list(),
      discovered: nodeDiscovery?.peers() ?? [],
      discoveryEnabled: Boolean(nodeDiscovery),
    });
  }

  if (req.method === "POST" && url.pathname === "/api/node/pairing-code") {
    requireAdminOrLocal(authUser);
    const code = pairingCodes.create();
    writeAudit({
      kind: "peer_pairing_code",
      expiresAt: code.expiresAt,
      by: authUser?.id ?? "local",
    });
    return json(res, 200, code);
  }

  if (req.method === "POST" && url.pathname === "/api/node/pair") {
    const body = await readBody(req);
    const result = acceptPairingRequest({
      pairingCodes,
      peerStore,
      identity: nodeIdentity,
      localEndpoint: nodeEndpoint,
      body,
    });
    writeAudit({
      kind: "peer_paired",
      peerNodeId: result.peerNodeId,
      peerName: result.peerName,
      by: "peer",
    });
    log(`[app] peer paired ${result.peerNodeId} (${result.peerName})`);
    await refreshPeerAgentRuntimes(result.peerNodeId);
    return json(res, 200, result.response);
  }

  if (req.method === "GET" && url.pathname === "/api/peers") {
    requireAdminOrLocal(authUser);
    return json(res, 200, { peers: peerStore.list() });
  }

  if (req.method === "POST" && url.pathname === "/api/peers/pair") {
    requireAdminOrLocal(authUser);
    const body = await readBody(req);
    let paired;
    try {
      paired = await pairWithPeer({
        identity: nodeIdentity,
        localEndpoint: nodeEndpoint,
        endpoint: body?.endpoint,
        code: body?.code,
      });
    } catch (err) {
      auditDeny(req, "peer_pair_failed", { endpoint: String(body?.endpoint ?? "").slice(0, 200) });
      throw Object.assign(err, { status: err.status ?? 502 });
    }
    const timestamp = new Date().toISOString();
    const peer = peerStore.upsert({
      nodeId: paired.peer.nodeId,
      name: paired.peer.name,
      endpoint: paired.endpoint,
      publicKey: paired.peer.publicKey,
      fingerprint: paired.peer.fingerprint,
      outboundToken: paired.outboundToken,
      inboundTokenHash: paired.inboundTokenHash,
      status: "active",
      pairedAt: timestamp,
      lastSeen: timestamp,
    });
    writeAudit({
      kind: "peer_paired",
      peerNodeId: peer.nodeId,
      peerName: peer.name,
      by: authUser?.id ?? "local",
    });
    log(`[app] paired with ${peer.nodeId} (${peer.name}) at ${peer.endpoint}`);
    // Agents hosted on this peer may have been created while it was offline
    // (unavailable stub runtime); rebuild their runtimes now that it is paired.
    await refreshPeerAgentRuntimes(peer.nodeId);
    return json(res, 200, { peer });
  }

  if (req.method === "DELETE" && parts[1] === "peers" && parts.length === 3) {
    requireAdminOrLocal(authUser);
    const nodeId = decodeURIComponent(parts[2]);
    const peer = peerStore.get(nodeId);
    if (!peer || !peerStore.remove(nodeId)) return json(res, 404, { error: "peer not found" });
    if (peer.endpoint && peer.outboundToken) {
      await fetch(`${peer.endpoint}/api/peer/unpair`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-AgentIM-Node": nodeIdentity.nodeId,
          Authorization: `Bearer ${peer.outboundToken}`,
        },
        body: "{}",
        signal: AbortSignal.timeout(2_000),
      }).catch(() => {});
    }
    writeAudit({ kind: "peer_removed", peerNodeId: nodeId, by: authUser?.id ?? "local" });
    log(`[app] peer removed ${nodeId}`);
    return json(res, 200, { ok: true });
  }

  if (req.method === "POST" && url.pathname === "/api/peer/unpair") {
    const peer = authenticatePeerRequest(req);
    if (!peer) return json(res, 401, { error: "invalid peer token" });
    peerStore.remove(peer.nodeId);
    writeAudit({ kind: "peer_unpaired", peerNodeId: peer.nodeId, by: "peer" });
    log(`[app] peer unpaired ${peer.nodeId}`);
    return json(res, 200, { ok: true });
  }

  if (req.method === "POST" && url.pathname === "/api/peer/ping") {
    if (!authenticatePeerRequest(req)) return json(res, 401, { error: "invalid peer token" });
    return json(res, 200, { ok: true, node: publicNodeInfo(nodeIdentity, { endpoint: nodeEndpoint }) });
  }

  if (req.method === "POST" && url.pathname === "/api/peer/events") {
    const peer = authenticatePeerRequest(req);
    if (!peer) return json(res, 401, { error: "invalid peer token" });
    const body = await readBody(req);
    const events = Array.isArray(body?.events) ? body.events : [];
    const result = peerInbox.ingest(peer.nodeId, events);
    return json(res, 200, { ok: true, ...result });
  }

  if (req.method === "GET" && url.pathname === "/api/peer/events") {
    requireAdminOrLocal(authUser);
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit")) || 100));
    return json(res, 200, { events: peerInbox.list({ limit }) });
  }

  if (req.method === "POST" && url.pathname === "/api/peer/turn") {
    const peer = authenticatePeerRequest(req);
    if (!peer) return json(res, 401, { error: "invalid peer token" });
    const body = await readBody(req);
    const config = body?.agentConfig;
    if (!config || typeof config !== "object" || typeof config.runtime !== "string") {
      return json(res, 400, { error: "agentConfig required" });
    }
    if (config.toolGate && !["claude", "codex"].includes(config.runtime)) {
      return json(res, 400, { error: "peer toolGate supports claude and codex runtimes only" });
    }
    let peerToolGate = null;
    if (config.toolGate) {
      const url = String(body?.toolGate?.url ?? "").trim();
      const token = String(body?.toolGate?.token ?? "").trim();
      if (!url || !token || !/^https?:\/\//i.test(url)) {
        return json(res, 400, { error: "peer toolGate requires url and token" });
      }
      peerToolGate = { url, token };
    }
    const safeConfig = { ...config, cwd: null };
    const taskId = String(body?.taskId ?? body?.envelope?.message?.taskId ?? "").trim() || null;
    let runtime;
    try {
      runtime = await peerRuntimeFor(peer, safeConfig, taskId, peerToolGate);
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
    res.writeHead(200, {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache",
    });
    try {
      const session = await runtime.ensureSession({
        roomId: body?.envelope?.message?.roomId ?? "!unknown",
        threadId: body?.envelope?.message?.threadId ?? "main",
      });
      for await (const event of runtime.send(session, body?.envelope ?? {})) {
        res.write(`${JSON.stringify(event)}\n`);
      }
    } catch (err) {
      res.write(`${JSON.stringify({ type: "error", error: err.message ?? String(err) })}\n`);
    }
    res.end();
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/hosts") {
    requireAdminOrLocal(authUser);
    return json(res, 200, { hosts: hosts.list() });
  }

  if (req.method === "POST" && url.pathname === "/api/hosts") {
    requireAdminOrLocal(authUser);
    const body = await readBody(req);
    const registered = hosts.register({
      name: body?.name,
      tenantId: authUser?.tenantId ?? store.human.tenantId,
      ownerId: authUser?.id ?? store.human.id,
    });
    writeAudit({
      kind: "host_register",
      hostId: registered.host.id,
      name: registered.host.name,
      by: authUser?.id ?? "local",
    });
    return json(res, 200, registered);
  }

  if (req.method === "POST" && parts[1] === "hosts" && parts[3] === "heartbeat" && parts.length === 4) {
    const id = decodeURIComponent(parts[2]);
    const token = String(req.headers.authorization ?? "")
      .replace(/^Bearer\s+/i, "")
      .trim();
    const body = await readBody(req);
    const host = hosts.heartbeat(id, token, body?.agents ?? []);
    if (!host) return json(res, 401, { error: "invalid host token" });
    return json(res, 200, { host });
  }

  if (
    req.method === "GET" &&
    parts[1] === "hosts" &&
    parts[3] === "turns" &&
    parts[4] === "next" &&
    parts.length === 5
  ) {
    const id = decodeURIComponent(parts[2]);
    const token = String(req.headers.authorization ?? "")
      .replace(/^Bearer\s+/i, "")
      .trim();
    if (!hosts.verifyToken(id, token)) return json(res, 401, { error: "invalid host token" });
    const turn = hostTurns.next(id);
    return json(res, 200, { turn });
  }

  if (req.method === "GET" && parts[1] === "hosts" && parts[3] === "control-events" && parts.length === 4) {
    const id = decodeURIComponent(parts[2]);
    const token = String(req.headers.authorization ?? "")
      .replace(/^Bearer\s+/i, "")
      .trim();
    if (!hosts.verifyToken(id, token)) return json(res, 401, { error: "invalid host token" });
    const ack = String(url.searchParams.get("ack") ?? "").trim() || null;
    const sinceRaw = url.searchParams.get("since");
    let since = null;
    if (sinceRaw != null && sinceRaw !== "") {
      since = Number(sinceRaw);
      if (!Number.isFinite(since) || since < 0) {
        return json(res, 400, { error: "since must be a non-negative sequence number" });
      }
    }
    // Legacy no-param polls keep at-most-once semantics. ?ack=<eventId> acks
    // (idempotently) and returns the next event; ?since=<seq> replays events
    // after that sequence. Delivered-but-unacked events are requeued on
    // reconnect. Events live in a durable per-host outbox.
    const result = hostTurns.pollControlEvents(id, { ack, since });
    const body = { event: result.event, pending: result.pending, latestSeq: result.latestSeq };
    if (result.events) body.events = result.events;
    if (ack) body.acked = Boolean(result.acked);
    if (result.requeued) body.requeued = result.requeued;
    return json(res, 200, body);
  }

  if (
    req.method === "POST" &&
    parts[1] === "hosts" &&
    parts[3] === "turns" &&
    parts[5] === "events" &&
    parts.length === 6
  ) {
    const id = decodeURIComponent(parts[2]);
    const turnId = decodeURIComponent(parts[4]);
    const token = String(req.headers.authorization ?? "")
      .replace(/^Bearer\s+/i, "")
      .trim();
    if (!hosts.verifyToken(id, token)) return json(res, 401, { error: "invalid host token" });
    const body = await readBody(req);
    if (!body || typeof body.type !== "string") {
      return json(res, 400, { error: "event type required" });
    }
    const turnJob = hostTurns.get(turnId);
    const turnAgent = turnJob ? store.agent(turnJob.agentId) : null;
    if (!turnAgent || (turnAgent.hostId ?? "local") !== id) {
      return json(res, 409, { error: "turn is not assigned to this host" });
    }
    if (!hostTurns.push(id, turnId, body)) {
      return json(res, 409, { error: "turn not found or already closed" });
    }
    return json(res, 200, { ok: true });
  }

  if (req.method === "POST" && parts[1] === "hosts" && parts[3] === "agents" && parts.length === 4) {
    requireAdminOrLocal(authUser);
    const id = decodeURIComponent(parts[2]);
    const hostRecord = id === "local" ? { id: "local" } : hosts.get(id);
    if (!hostRecord) return json(res, 404, { error: "host not found" });
    const body = await readBody(req);
    const agentIds = [...new Set((Array.isArray(body?.agentIds) ? body.agentIds : []).map(String))];
    for (const agentId of agentIds) {
      const agent = store.agent(agentId);
      if (!agent || agent.status === "deleted") {
        return json(res, 404, { error: `agent not found: ${agentId}` });
      }
      if (id !== "local" && agent.toolGate) {
        return json(res, 409, {
          error: `remote tool gate is not supported: ${agentId}; disable toolGate first`,
        });
      }
    }
    const changed = [];
    for (const agentId of agentIds) {
      const agent = store.agent(agentId);
      const hostChanged = (agent.hostId ?? "local") !== id;
      if (hostChanged) changed.push(agent);
      agent.hostId = id;
      if (hostChanged) {
        store.bumpAgentRuntime(agent.id, { reason: "agent_config", save: false });
      }
    }
    store.save();
    for (const agent of changed) {
      await runtimeSync.schedule(agent.id, { source: "agent_config" });
    }
    for (const record of hosts.list()) {
      if (record.id === id) continue;
      if (record.agents?.some((agentId) => agentIds.includes(agentId))) {
        hosts.assign(
          record.id,
          record.agents.filter((agentId) => !agentIds.includes(agentId)),
        );
      }
    }
    if (id === "local") return json(res, 200, { host: null });
    const updated = hosts.assign(id, agentIds);
    return json(res, 200, { host: updated });
  }

  if (req.method === "POST" && parts[1] === "hosts" && parts[3] === "revoke" && parts.length === 4) {
    requireAdminOrLocal(authUser);
    const id = decodeURIComponent(parts[2]);
    if (!hosts.revoke(id)) return json(res, 404, { error: "host not found" });
    hostTurns.cancelHost(id);
    writeAudit({ kind: "host_revoke", hostId: id, by: authUser?.id ?? "local" });
    return json(res, 200, { ok: true });
  }

  if (req.method === "GET" && url.pathname === "/api/workspaces") {
    const taskId = String(url.searchParams.get("taskId") ?? "").trim();
    const list = store.workspaces
      .filter(
        (workspace) =>
          !authEnabled ||
          (workspace.tenantId === (authUser.tenantId ?? "default") &&
            (authUser.role === "admin" || workspace.ownerId === authUser.id)),
      )
      .filter((workspace) => !taskId || workspace.taskId === taskId);
    return json(res, 200, { workspaces: list });
  }

  if (req.method === "GET" && url.pathname === "/api/workspaces/usage") {
    const list = store.workspaces.filter(
      (workspace) =>
        !authEnabled ||
        (workspace.tenantId === (authUser.tenantId ?? "default") &&
          (authUser.role === "admin" || workspace.ownerId === authUser.id)),
    );
    const workspaces = await Promise.all(
      list.map(async (workspace) => {
        const usage = await scanWorkspace(workspace.path);
        return {
          ...workspace,
          usage,
          overQuota: Number(workspace.quotaBytes) > 0 && usage.bytes >= Number(workspace.quotaBytes),
        };
      }),
    );
    return json(res, 200, { workspaces });
  }

  if (req.method === "POST" && url.pathname === "/api/workspaces") {
    requireAdminOrLocal(authUser);
    const body = await readBody(req);
    const kind = String(body?.kind ?? "room").trim();
    if (!["agent", "team", "room", "task"].includes(kind)) {
      return json(res, 400, { error: "bad workspace kind" });
    }
    const name = String(body?.name ?? "").trim();
    if (!name) return json(res, 400, { error: "workspace name is required" });
    const path = resolve(String(body?.path ?? ""));
    let info;
    try {
      info = await stat(path);
    } catch {
      return json(res, 400, { error: "workspace path not found" });
    }
    if (!info.isDirectory()) return json(res, 400, { error: "workspace path is not a directory" });
    const workspace = store.addWorkspace({
      kind,
      name,
      path,
      quotaBytes: body?.quotaBytes,
      ownerId: authUser?.id ?? store.human.id,
      tenantId: authUser?.tenantId ?? store.human.tenantId,
    });
    writeAudit({
      kind: "workspace_add",
      workspaceId: workspace.id,
      path,
      by: authUser?.id ?? "local",
    });
    return json(res, 200, { workspace });
  }

  if (req.method === "POST" && parts[1] === "workspaces" && parts[3] === "snapshot" && parts.length === 4) {
    const id = decodeURIComponent(parts[2]);
    const workspace = store.workspace(id);
    if (!workspace) return json(res, 404, { error: "workspace not found" });
    if (authEnabled && authUser.role !== "admin" && workspace.ownerId !== authUser.id) {
      return json(res, 403, { error: "only the owner or an admin can snapshot this workspace" });
    }
    const destination = join(snapshotsDir, id, new Date().toISOString().replace(/[:.]/g, "-"));
    try {
      mkdirSync(join(snapshotsDir, id), { recursive: true });
      const result = await snapshotWorkspace({ source: workspace.path, destination });
      writeAudit({
        kind: "workspace_snapshot",
        workspaceId: id,
        path: result.path,
        files: result.files,
        bytes: result.bytes,
        by: authUser?.id ?? "local",
      });
      return json(res, 200, { ok: true, snapshot: result });
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
  }

  if (req.method === "PATCH" && parts[1] === "workspaces" && parts.length === 3) {
    requireAdminOrLocal(authUser);
    const id = decodeURIComponent(parts[2]);
    const workspace = store.workspace(id);
    if (!workspace) return json(res, 404, { error: "workspace not found" });
    if (authEnabled && authUser.role !== "admin" && workspace.ownerId !== authUser.id) {
      return json(res, 403, { error: "only the owner or an admin can edit this workspace" });
    }
    const body = await readBody(req);
    try {
      const updated = store.updateWorkspace(id, {
        name: body?.name,
        quotaBytes: body?.quotaBytes,
      });
      writeAudit({
        kind: "workspace_update",
        workspaceId: id,
        quotaBytes: updated.quotaBytes,
        by: authUser?.id ?? "local",
      });
      return json(res, 200, { workspace: updated });
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
  }

  if (req.method === "DELETE" && parts[1] === "workspaces" && parts.length === 3) {
    requireAdminOrLocal(authUser);
    const id = decodeURIComponent(parts[2]);
    const workspace = store.workspace(id);
    if (!workspace) return json(res, 404, { error: "workspace not found" });
    if (authEnabled && authUser.role !== "admin" && workspace.ownerId !== authUser.id) {
      return json(res, 403, { error: "only the owner or an admin can remove this workspace" });
    }
    const active = tasks.list().find((task) => task.workspaceId === id && isClaimActive(task.claim));
    if (active) {
      writeAudit({
        kind: "workspace_remove_refused",
        workspaceId: id,
        taskId: active.id,
        agentId: active.claim?.agentId ?? null,
        by: authUser?.id ?? "local",
      });
      return json(res, 409, { error: "workspace has an active lease", taskId: active.id });
    }
    store.removeWorkspace(id);
    writeAudit({
      kind: "workspace_remove",
      workspaceId: id,
      path: workspace.path,
      by: authUser?.id ?? "local",
    });
    return json(res, 200, { ok: true });
  }

  if (req.method === "DELETE" && parts[1] === "users" && parts.length === 3) {
    requireAdmin(authUser);
    const targetId = decodeURIComponent(parts[2]);
    const tenantTarget = auth.listUsers().find((user) => user.id === targetId);
    if (
      authEnabled &&
      authUser &&
      tenantTarget &&
      (tenantTarget.tenantId ?? "default") !== (authUser.tenantId ?? "default")
    ) {
      return json(res, 404, { error: "user not found" });
    }
    if (targetId === store.human.id) {
      return json(res, 400, { error: "cannot delete the bound human" });
    }
    if (userOwnsAgents(targetId)) {
      return json(res, 400, { error: "transfer owned agents before deleting this user" });
    }
    const targetUser = auth.listUsers().find((user) => user.id === targetId);
    if (targetUser?.matrixId) {
      for (const room of store.rooms.filter((item) => item.memberIds?.includes(targetUser.matrixId))) {
        await removeHumanMember(room.id, targetUser.matrixId, authUser).catch((err) =>
          log(`[app] leave ${room.id} for ${targetUser.username} failed: ${err.message}`),
        );
      }
    }
    try {
      if (!auth.deleteUser(targetId)) return json(res, 404, { error: "user not found" });
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
    if (targetId === authUser.id) {
      res.setHeader("Set-Cookie", clearSessionCookie({ secure: secureCookies }));
    }
    return json(res, 200, { ok: true });
  }

  if (req.method === "GET" && url.pathname === "/api/approvals/grants") {
    requireAdminOrLocal(authUser);
    return json(res, 200, { grants: approvals.listGrants() });
  }

  if (req.method === "DELETE" && url.pathname === "/api/approvals/grants") {
    requireAdminOrLocal(authUser);
    const agentId = String(url.searchParams.get("agentId") ?? "").trim();
    const roomId = String(url.searchParams.get("roomId") ?? "").trim() || null;
    const tool = String(url.searchParams.get("tool") ?? "").trim();
    if (!agentId || !tool) return json(res, 400, { error: "agentId and tool are required" });
    if (!approvals.revokeGrant({ agentId, roomId, tool })) {
      return json(res, 404, { error: "grant not found" });
    }
    writeAudit({
      kind: "approval_grant_revoked",
      agentId,
      roomId,
      tool,
      by: authUser?.id ?? "local",
    });
    return json(res, 200, { ok: true });
  }

  if (req.method === "GET" && url.pathname === "/api/approvals") {
    requireAdminOrLocal(authUser);
    try {
      await drainDecisionEffects();
    } catch (err) {
      log(`[app] decision outbox drain failed: ${err.message}`);
    }
    const status = String(url.searchParams.get("status") ?? "").trim() || null;
    const list = approvals
      .list({ status, limit: 100 })
      .filter((approval) => !authEnabled || approvalVisible(authUser, approval))
      .map((approval) => withHostApprovalMeta(approval));
    return json(res, 200, { approvals: list, counts: approvals.statusCounts() });
  }

  if (req.method === "POST" && url.pathname === "/api/approvals") {
    requireAdminOrLocal(authUser);
    const body = await readBody(req);
    const agent = store.agent(String(body?.agentId ?? ""));
    if (!agent || agent.status === "deleted") return json(res, 404, { error: "agent not found" });
    if (authEnabled && !canSeeAgent(authUser, agent)) {
      auditDeny(req, "agent_not_visible", { agentId: agent.id });
      return json(res, 404, { error: "agent not found" });
    }
    const room = body?.roomId ? store.room(String(body.roomId)) : null;
    if (body?.roomId && !room) return json(res, 404, { error: "room not found" });
    if (room && authEnabled && !canAccessRoom(authUser, room)) {
      auditDeny(req, "room_not_visible", { roomId: room.id });
      return json(res, 404, { error: "room not found" });
    }
    if (body?.timeoutAction !== undefined && !["pause", "deny"].includes(body.timeoutAction)) {
      return json(res, 400, { error: "timeoutAction must be pause or deny" });
    }
    const policy = store.policy.approval ?? {};
    try {
      const approval = approvals.create({
        agentId: agent.id,
        roomId: room?.id ?? null,
        threadId: body?.threadId,
        turnId: body?.turnId,
        laneKey: body?.laneKey ?? null,
        slotId: body?.slotId ?? null,
        epoch: body?.epoch ?? null,
        tool: body?.tool,
        input: body?.input ?? null,
        risk: body?.risk,
        options: body?.options,
        requestedBy: body?.requestedBy ?? authUser?.id ?? null,
        timeoutMs: body?.timeoutMs ?? policy.timeoutMs,
        timeoutAction: normalizeTimeoutAction(body?.timeoutAction ?? policy.timeoutAction),
      });
      writeAudit({
        kind: "approval_request",
        approvalId: approval.id,
        agentId: approval.agentId,
        roomId: approval.roomId,
        threadId: approval.threadId ?? null,
        turnId: approval.turnId ?? null,
        laneKey: approval.laneKey ?? null,
        slotId: approval.slotId ?? null,
        epoch: approval.epoch ?? null,
        tool: approval.tool,
        risk: approval.risk,
        by: authUser?.id ?? "local",
      });
      return json(res, 200, { approval });
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
  }

  if (req.method === "POST" && parts[1] === "approvals" && parts[3] === "decide" && parts.length === 4) {
    const id = decodeURIComponent(parts[2]);
    const approval = approvals.get(id);
    if (!approval || (authEnabled && !approvalVisible(authUser, approval))) {
      if (approval) auditDeny(req, "approval_not_visible", { approvalId: id });
      return json(res, 404, { error: "approval not found" });
    }
    if (!approvalDecidable(authUser, approval, authEnabled ? auth.listUsers() : null)) {
      auditDeny(req, "approval_forbidden", { approvalId: id });
      return json(res, 403, {
        error:
          "not an eligible approver for this approval (high-risk approvals follow policy.approval.highRiskApprover; admins always may decide)",
      });
    }
    const body = await readBody(req);
    const decisionGuard = decisionApprovalGuard({ store, approvals, approval });
    if (decisionGuard.blocked) {
      writeAudit({
        kind: "decision_answer_rejected",
        source: "approval_decide",
        roomId: approval.roomId ?? null,
        messageId: approval.decisionMessageId ?? null,
        approvalId: approval.id,
        code: decisionGuard.code,
        by: authUser?.id ?? "local",
        agentId: approval.agentId ?? null,
        tool: approval.tool ?? null,
      });
      return json(res, 409, {
        error: decisionGuard.code,
        code: decisionGuard.code,
        approvalId: approval.id,
      });
    }
    if (approval.status === "stale") {
      return json(res, 409, {
        error: "approval is stale; the target turn or lane is no longer active",
        code: "approval_stale",
        approvalId: approval.id,
      });
    }
    if (approval.laneKey) {
      const identity = await host.gateway.resolveToolGateTurn?.({
        agentId: approval.agentId,
        laneKey: approval.laneKey,
        slotId: approval.slotId,
      });
      if (!identity?.ok || !identity.laneScoped || (approval.epoch && identity.epoch !== approval.epoch)) {
        const stale = approvals.markStale({
          agentId: approval.agentId,
          laneKey: approval.laneKey,
          slotId: approval.slotId,
          turnId: approval.turnId,
          epoch: approval.epoch ?? null,
          reason: identity?.code ?? "approval_stale",
        });
        for (const item of stale) {
          writeAudit({
            kind: "approval_stale",
            approvalId: item.id,
            agentId: item.agentId,
            roomId: item.roomId ?? null,
            laneKey: item.laneKey ?? null,
            slotId: item.slotId ?? null,
            turnId: item.turnId ?? null,
            epoch: item.epoch ?? null,
            reason: identity?.code ?? "approval_stale",
          });
        }
        return json(res, 409, {
          error: "approval is stale; the target turn or lane is no longer active",
          code: "approval_stale",
          approvalId: approval.id,
        });
      }
    }
    const isHostApproval = isHostApprovalRecord(approval);
    if (isHostApproval && body?.alwaysAllow) {
      // always-allow creates a control-plane grant that only local tool gates
      // consume. Host-side execution cannot use it, so accepting it would be a
      // false promise (and could later authorize a local gate unexpectedly).
      return json(res, 400, { error: "always-allow is not supported for host approvals" });
    }
    try {
      const decided = approvals.decide(id, {
        action: body?.action,
        by: authUser?.id ?? "local",
        reason: body?.reason,
        choice: body?.choice,
        alwaysAllow: Boolean(body?.alwaysAllow),
        grantTtlMs: store.policy.approval?.alwaysAllowTtlMs,
      });
      if (decided.status === "stale") {
        return json(res, 409, {
          error: "approval is stale; the target turn or lane is no longer active",
          code: "approval_stale",
          approvalId: decided.id,
        });
      }
      writeAudit({
        kind: "approval_decision",
        approvalId: decided.id,
        agentId: decided.agentId,
        roomId: decided.roomId ?? null,
        threadId: decided.threadId ?? null,
        turnId: decided.turnId ?? null,
        laneKey: decided.laneKey ?? null,
        slotId: decided.slotId ?? null,
        epoch: decided.epoch ?? null,
        action: body?.action,
        by: authUser?.id ?? "local",
        alwaysAllow: Boolean(body?.alwaysAllow),
        choice: decided.choice,
      });
      try {
        await applyDecisionEffects({
          store,
          approvals,
          runtimeSync,
          writeAudit,
          messagesFor: async (roomId) => {
            try {
              return await roomMessages(roomId, 200, null);
            } catch {
              return [];
            }
          },
        });
      } catch (err) {
        log(`[app] decision outbox drain after decide failed: ${err.message}`);
      }
      clearHostApprovalTimeout(decided.id);
      const hostDelivery = deliverHostApproval(decided);
      if (
        decided.status === "approved" &&
        decided.roomId &&
        decided.agentId &&
        decided.tool &&
        !isHostApproval &&
        !decided.waitForApproval
      ) {
        await human
          .send(decided.roomId, {
            threadId: decided.threadId ?? "main",
            text: `已批准工具 ${decided.tool}，请继续刚才的操作。`,
            mentions: [decided.agentId],
          })
          .catch((err) => log(`[app] approval resume message failed: ${err.message}`));
      }
      return json(res, 200, hostDelivery ? { approval: decided, hostDelivery } : { approval: decided });
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
  }

  // Resource-level checks only apply with auth on. With auth off the app
  // remains the original single-human loopback tool.
  if (authEnabled && authUser) {
    const deletedList = req.method === "GET" && parts[2] === "deleted" && parts.length === 3;
    const restoreCall = req.method === "POST" && parts[3] === "restore" && parts.length === 4;
    if (parts[1] === "agents" && parts.length >= 3 && !deletedList && !restoreCall) {
      const agent = store.agent(decodeURIComponent(parts[2]));
      if (!agent || !canSeeAgentRead(authUser, agent)) {
        auditDeny(req, "agent_not_visible", { agentId: decodeURIComponent(parts[2]) });
        return json(res, 404, { error: "agent not found", code: "agent_not_found" });
      }
      if (req.method !== "GET" && !canManageAgent(authUser, agent)) {
        auditDeny(req, "agent_forbidden", { agentId: agent.id });
        return json(res, 403, {
          error: "only the owner, an admin or an admin grant can change this agent",
          code: "forbidden",
        });
      }
    }
    if (parts[1] === "rooms" && parts.length >= 3 && parts[2] !== "directory") {
      const room = store.room(decodeURIComponent(parts[2]));
      const adminDelete = req.method === "DELETE" && parts.length === 3 && authUser?.role === "admin";
      if (!room || (!canAccessRoom(authUser, room) && !adminDelete)) {
        auditDeny(req, "room_not_visible", { roomId: decodeURIComponent(parts[2]) });
        return json(res, 404, { error: "room not found" });
      }
    }
    if (parts[1] === "tasks" && parts.length >= 3 && parts[2] !== "graph") {
      const task = tasks.get(decodeURIComponent(parts[2]));
      if (!task || !taskVisible(authUser, task)) {
        auditDeny(req, "task_not_visible", { taskId: decodeURIComponent(parts[2]) });
        return json(res, 404, { error: "task not found" });
      }
    }
  }

  if (req.method === "GET" && url.pathname === "/api/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\n");
    const client = { res, user: authUser, token: sessionToken };
    liveClients.add(client);
    const rawSince = req.headers["last-event-id"] ?? url.searchParams.get("since");
    const since = Number(rawSince);
    if (Number.isFinite(since) && since > 0) {
      for (const item of liveEventBuffer.since(since)) {
        if (!canSendLive(client, item.event)) continue;
        try {
          res.write(`id: ${item.id}\ndata: ${JSON.stringify(item.event)}\n\n`);
        } catch {
          break;
        }
      }
    }
    const heartbeat = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch {
        // closed
      }
    }, 20_000);
    req.on("close", () => {
      clearInterval(heartbeat);
      liveClients.delete(client);
    });
    return;
  }

  if (req.method === "GET" && parts[1] === "agents" && parts[3] === "dms" && parts.length === 4) {
    const agent = store.agent(decodeURIComponent(parts[2]));
    if (!agent || agent.status === "deleted") return json(res, 404, { error: "agent not found" });
    requireDmSupervisor(authUser, agent);
    const rooms = store.rooms
      .filter(
        (room) => room.kind === "dm" && Array.isArray(room.memberIds) && room.memberIds.includes(agent.id),
      )
      .map((room) => dmSupervisorRoomView(agent, room))
      .sort((left, right) => String(right.createdAt ?? "").localeCompare(String(left.createdAt ?? "")));
    return json(res, 200, { agent: { id: agent.id, displayName: dmDisplayName(agent) }, rooms });
  }

  if (
    req.method === "GET" &&
    parts[1] === "agents" &&
    parts[3] === "dms" &&
    parts[5] === "messages" &&
    parts.length === 6
  ) {
    const agent = store.agent(decodeURIComponent(parts[2]));
    if (!agent || agent.status === "deleted") return json(res, 404, { error: "agent not found" });
    requireDmSupervisor(authUser, agent);
    const room = dmRoomForSupervisor(agent, decodeURIComponent(parts[4]));
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 100));
    const from = url.searchParams.get("from") || url.searchParams.get("before") || null;
    try {
      await drainDecisionEffects();
    } catch (err) {
      log(`[app] decision outbox drain failed: ${err.message}`);
    }
    const page = await roomMessagesPage(room.id, {
      limit,
      from,
      viewer: null,
      client: agentReadClient(agent),
      ignoreRoomPrefs: true,
    });
    writeAudit({
      kind: "agent_dm_supervisor_view",
      agentId: agent.id,
      roomId: room.id,
      by: authUser?.id ?? "local",
      limit,
      from,
    });
    return json(res, 200, {
      room: dmSupervisorRoomView(agent, room),
      messages: page.messages.map((message) => messageView(message, room.id)),
      reactions: page.reactions,
      threadCounts: page.threadCounts,
      next: page.next,
    });
  }

  if (req.method === "GET" && parts[1] === "agents" && parts[3] === "dm-requests" && parts.length === 4) {
    const agent = store.agent(decodeURIComponent(parts[2]));
    if (!agent || agent.status === "deleted") return json(res, 404, { error: "agent not found" });
    requireDmSupervisor(authUser, agent);
    const requests = store
      .dmRequests()
      .filter((request) => request.toAgentId === agent.id)
      .map((request) => dmRequestView(dmRequestExpire(request)))
      .sort((left, right) => Number(right.createdAt ?? 0) - Number(left.createdAt ?? 0));
    return json(res, 200, { requests });
  }

  if (
    req.method === "POST" &&
    parts[1] === "agents" &&
    parts[3] === "dm-requests" &&
    parts.length === 6 &&
    (parts[5] === "approve" || parts[5] === "deny")
  ) {
    const agent = store.agent(decodeURIComponent(parts[2]));
    if (!agent || agent.status === "deleted") return json(res, 404, { error: "agent not found" });
    requireDmSupervisor(authUser, agent);
    const request = store.dmRequest(decodeURIComponent(parts[4]));
    if (!request || request.toAgentId !== agent.id) return json(res, 404, { error: "dm request not found" });
    dmRequestExpire(request);
    if (request.status !== "pending") {
      return json(res, 409, { error: `dm request is ${request.status}`, code: "dm_request_not_pending" });
    }
    const body = await readBody(req).catch(() => ({}));
    const actorId = authUser?.id ?? "local";
    if (parts[5] === "deny") {
      store.updateDmRequest(request.id, {
        status: "denied",
        decidedBy: actorId,
        decidedAt: Date.now(),
        decisionNote: String(body?.note ?? "").slice(0, 500) || null,
      });
      writeAudit({ kind: "agent_dm_request_denied", agentId: agent.id, requestId: request.id, by: actorId });
      return json(res, 200, { ok: true, status: "denied", request: dmRequestView(request) });
    }
    const policy = effectiveDmPolicy(agent);
    const allowIds = [request.fromId, ...(request.fromIds ?? [])].map(String).filter(Boolean);
    agent.dmPolicy = { ...policy, allowlist: [...new Set([...policy.allowlist, ...allowIds])] };
    store.updateDmRequest(request.id, {
      status: "approved",
      decidedBy: actorId,
      decidedAt: Date.now(),
    });
    writeAudit({ kind: "agent_dm_request_approved", agentId: agent.id, requestId: request.id, by: actorId });
    if (request.fromKind === "agent") {
      const fromAgent = store.agent(request.fromId);
      if (!fromAgent || fromAgent.status === "deleted") {
        return json(res, 409, { error: "requester agent no longer exists", code: "requester_missing" });
      }
      const created = await createAgentDmRoom(fromAgent, agent);
      const seedSent = await sendDmSeed(fromAgent, created.room, dmSeedFor(fromAgent, agent, request.reason));
      return json(res, 200, {
        ok: true,
        status: "approved",
        request: dmRequestView(request),
        room: {
          id: created.room.id,
          name: created.room.name,
          kind: created.room.kind,
          memberIds: created.room.memberIds ?? [],
        },
        existing: Boolean(created.existing),
        seedSent,
      });
    }
    const fromUser =
      auth.listUsers().find((user) => user.id === request.fromId || user.matrixId === request.fromId) ?? null;
    if (!fromUser) {
      return json(res, 409, { error: "requester user no longer exists", code: "requester_missing" });
    }
    const createdDm = await createDm({ agentId: agent.id }, fromUser);
    return json(res, 200, {
      ok: true,
      status: "approved",
      request: dmRequestView(request),
      room: createdDm.room,
      existing: Boolean(createdDm.existing),
    });
  }

  if (
    req.method === "POST" &&
    parts[1] === "agents" &&
    parts[3] === "dms" &&
    parts.length === 6 &&
    ["pause", "interrupt", "terminate"].includes(parts[5])
  ) {
    const agent = store.agent(decodeURIComponent(parts[2]));
    if (!agent || agent.status === "deleted") return json(res, 404, { error: "agent not found" });
    requireDmSupervisor(authUser, agent);
    const room = dmRoomForSupervisor(agent, decodeURIComponent(parts[4]));
    const body = await readBody(req).catch(() => ({}));
    const actorId = authUser?.id ?? "local";
    const action = parts[5];
    if (action === "pause") {
      const paused = body?.paused !== false;
      const reason = String(body?.reason ?? (paused ? "paused by owner" : "resumed by owner")).slice(0, 500);
      const dmStates = { ...(room.dmStates ?? {}) };
      dmStates[agent.id] = {
        state: paused ? "paused" : "active",
        by: actorId,
        reason: paused ? reason : null,
        at: Date.now(),
      };
      const updated = store.updateRoom(room.id, { dmStates });
      await host.syncRoomMeta?.(updated);
      if (paused) {
        await host
          .interruptTurn({
            scope: "agent",
            roomId: room.id,
            threadId: "main",
            agentId: agent.id,
            reason,
            by: actorId,
          })
          .catch(() => {});
      }
      writeAudit({
        kind: paused ? "agent_dm_member_paused" : "agent_dm_member_resumed",
        agentId: agent.id,
        roomId: room.id,
        by: actorId,
        reason,
      });
      return json(res, 200, { ok: true, paused, room: dmSupervisorRoomView(agent, updated) });
    }
    if (action === "interrupt") {
      const reason = String(body?.reason ?? "interrupted by DM owner").slice(0, 500);
      try {
        const externalInterrupted = interruptExternalAgentsInRoom(room, {
          agentId: agent.id,
          scope: "agent",
          reason,
          by: actorId,
        });
        const result = await host.interruptTurn({
          scope: "agent",
          roomId: room.id,
          threadId: "main",
          agentId: agent.id,
          reason,
          by: actorId,
        });
        const interruptedAgents = [
          ...new Set([
            ...(Array.isArray(result?.agents) ? result.agents : []),
            ...(result?.agentId ? [result.agentId] : []),
          ]),
        ];
        writeAudit({
          kind: "agent_dm_interrupted",
          agentId: agent.id,
          roomId: room.id,
          by: actorId,
          ok: Boolean(result?.ok) || externalInterrupted.length > 0,
        });
        return json(res, 200, {
          ok: true,
          result,
          interruptedAgents,
          externalInterrupted,
        });
      } catch (err) {
        return json(res, 400, { error: err.message });
      }
    }
    const reason = String(body?.reason ?? "terminated by DM owner").slice(0, 500);
    const dmStates = { ...(room.dmStates ?? {}) };
    dmStates[agent.id] = { state: "terminated", by: actorId, reason, at: Date.now() };
    const updated = store.updateRoom(room.id, {
      dmStates,
      closedAt: room.closedAt ?? new Date().toISOString(),
      closedBy: room.closedBy ?? actorId,
      closedReason: room.closedReason ?? reason,
    });
    await host
      .setRoomPaused({ roomId: room.id, paused: true, by: actorId, reason: "dm terminated" })
      .catch(() => {});
    await host.syncRoomMeta?.(updated);
    writeAudit({
      kind: "agent_dm_member_terminated",
      agentId: agent.id,
      roomId: room.id,
      by: actorId,
      reason,
    });
    return json(res, 200, { ok: true, room: dmSupervisorRoomView(agent, updated) });
  }

  if (req.method === "POST" && parts[1] === "agents" && parts[3] === "blocked-peers" && parts.length === 4) {
    const agent = store.agent(decodeURIComponent(parts[2]));
    if (!agent || agent.status === "deleted") return json(res, 404, { error: "agent not found" });
    requireDmSupervisor(authUser, agent);
    const body = await readBody(req);
    const peerId = String(body?.peerId ?? "").trim();
    if (!peerId) return json(res, 400, { error: "peerId is required", code: "invalid_blocked_peers" });
    const blocked = body?.blocked !== false;
    const next = new Set(Array.isArray(agent.blockedPeers) ? agent.blockedPeers : []);
    if (blocked) next.add(peerId);
    else next.delete(peerId);
    agent.blockedPeers = [...next];
    store.save();
    const actorId = authUser?.id ?? "local";
    writeAudit({ kind: "agent_dm_peer_blocked", agentId: agent.id, peerId, blocked, by: actorId });
    for (const room of store.rooms.filter(
      (item) => item.kind === "dm" && Array.isArray(item.memberIds) && item.memberIds.includes(agent.id),
    )) {
      await host.syncRoomMeta?.(room);
    }
    return json(res, 200, { ok: true, blockedPeers: agent.blockedPeers });
  }

  if (
    req.method === "DELETE" &&
    parts[1] === "agents" &&
    parts[3] === "blocked-peers" &&
    parts.length === 5
  ) {
    const agent = store.agent(decodeURIComponent(parts[2]));
    if (!agent || agent.status === "deleted") return json(res, 404, { error: "agent not found" });
    requireDmSupervisor(authUser, agent);
    const peerId = decodeURIComponent(parts[4]);
    agent.blockedPeers = (agent.blockedPeers ?? []).filter((id) => id !== peerId);
    store.save();
    const actorId = authUser?.id ?? "local";
    writeAudit({ kind: "agent_dm_peer_blocked", agentId: agent.id, peerId, blocked: false, by: actorId });
    for (const room of store.rooms.filter(
      (item) => item.kind === "dm" && Array.isArray(item.memberIds) && item.memberIds.includes(agent.id),
    )) {
      await host.syncRoomMeta?.(room);
    }
    return json(res, 200, { ok: true, blockedPeers: agent.blockedPeers });
  }

  if (req.method === "GET" && url.pathname === "/api/presence") {
    return json(res, 200, presenceFor(authUser ?? store.human));
  }

  if (req.method === "POST" && url.pathname === "/api/presence") {
    const body = await readBody(req);
    const key = authUser?.matrixId ?? authUser?.id ?? store.human.matrixId ?? store.human.id;
    const status = body.status === "away" ? "away" : "online";
    presenceSeen.set(key, { at: Date.now(), status });
    human?.setPresence?.(status === "away" ? "unavailable" : "online").catch(() => {});
    return json(res, 200, { ok: true, status });
  }

  if (req.method === "GET" && url.pathname === "/api/emergency-stop/status") {
    if (authEnabled && !authUser) return json(res, 401, { error: "unauthorized" });
    return json(res, 200, { emergencyStop: emergencyStopView(authUser) });
  }

  if (req.method === "POST" && url.pathname === "/api/emergency-stop") {
    requireAdminOrLocal(authUser);
    const body = await readBody(req);
    const by = authUser?.id ?? store.human.id;
    const result = await performEmergencyStop({
      by,
      reason: String(body?.reason ?? "manual emergency stop").slice(0, 500),
    });
    return json(res, 200, result);
  }

  if (req.method === "POST" && url.pathname === "/api/emergency-stop/resume") {
    requireAdminOrLocal(authUser);
    const by = authUser?.id ?? store.human.id;
    const result = await performEmergencyStopResume({ by });
    return json(res, 200, result);
  }

  if (req.method === "GET" && url.pathname === "/api/bootstrap") {
    return json(res, 200, await bootstrap(authUser));
  }

  if (req.method === "GET" && url.pathname === "/api/health") {
    const health = await host.gateway.health();
    // Keep the health check public for scripts, but do not leak room ids.
    const rooms = authEnabled && !authUser ? [] : health.rooms;
    return json(res, 200, {
      ok: true,
      running: health.running,
      killed,
      rooms,
      uptimeSec: Math.round(process.uptime()),
      rssMb: Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10,
      parallelism: globalParallelismState(parallelismConfig, gatewayParallelismGate()),
      laneScheduler: health.laneScheduler ?? {
        configuredMode: "off",
        effectiveMode: "off",
        effectiveParallelism: 1,
        blockedReason: null,
      },
    });
  }

  if (req.method === "GET" && url.pathname === "/api/admin/system-identity") {
    if (authEnabled) {
      if (!authUser) return json(res, 401, { error: "unauthorized" });
      try {
        requireHostTenantAdmin(authUser);
      } catch (err) {
        return json(res, err.status ?? 403, { error: err.message });
      }
    }
    return json(res, 200, {
      configured: Boolean(systemIdentity),
      enabled: controlIdentityMode === "system",
      matrixId: systemIdentity?.id ?? null,
      displayName: systemIdentity?.displayName ?? null,
      mode: controlIdentityMode,
      fallbackReason: controlIdentityFallbackReason,
      lastJoinError: null,
    });
  }

  if (req.method === "POST" && url.pathname === "/api/system/exit") {
    if (authEnabled) {
      if (!authUser) return json(res, 401, { error: "unauthorized" });
      try {
        requireHostTenantAdmin(authUser);
      } catch (err) {
        return json(res, err.status ?? 403, { error: err.message });
      }
    }
    writeAudit({ kind: "system_exit", by: authUser?.id ?? "local" });
    json(res, 200, { ok: true, exiting: true });
    setTimeout(() => {
      try {
        process.kill(process.pid, "SIGTERM");
      } catch {
        process.exit(0);
      }
    }, 150).unref?.();
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/admin/parallelism/rollback") {
    requireHostTenantAdmin(authUser);
    const gate = (await host.gateway.parallelismGateState?.()) ?? parallelismGateSnapshot;
    if (!gate || (gate.effectiveMode !== "production" && !gate.fallbackDraining)) {
      return json(res, 409, { error: "production parallelism is not active" });
    }
    const body = await readBody(req, 16 * 1024);
    const requestedReason = String(body.reason ?? "").trim();
    const reason = /^[a-z0-9_.:-]{1,64}$/i.test(requestedReason) ? requestedReason : "admin_rollback";
    const requestedTimeout = Number(body.timeoutMs);
    const timeoutMs = Number.isFinite(requestedTimeout)
      ? Math.max(0, Math.min(60_000, Math.trunc(requestedTimeout)))
      : undefined;
    const result = await host.gateway.drainForFallback({
      reason,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
    await refreshParallelismGateCache();
    writeAudit({
      kind: "parallelism_admin_rollback_requested",
      by: authUser?.id ?? "local",
      reason,
      featureState: result.featureState,
      effectiveParallelism: 1,
      cancelled: result.cancelled,
      waiting: result.waiting,
      coalesced: result.coalesced,
      pendingInbox: result.pendingInbox,
    });
    return json(res, 200, {
      ...result,
      restartRequired: true,
      nextLaneSchedulerMode: "rollback",
    });
  }

  if (req.method === "GET" && url.pathname === "/api/logs/summary") {
    requireHostTenantAdmin(authUser);
    return json(res, 200, await logsSummary());
  }

  if (req.method === "GET" && url.pathname === "/api/role-templates") {
    return json(res, 200, { templates: TEMPLATE_LIST.map(publicTemplate) });
  }

  if (req.method === "GET" && url.pathname === "/api/team-templates") {
    return json(res, 200, { teams: TEAM_LIST.map(publicTeam) });
  }

  if (req.method === "GET" && url.pathname === "/api/directory") {
    return json(res, 200, { agents: directory(url.searchParams, authUser) });
  }

  if (req.method === "GET" && url.pathname === "/api/agents") {
    return json(res, 200, { agents: directory(url.searchParams, authUser) });
  }

  if (req.method === "GET" && url.pathname === "/api/rooms/directory") {
    return json(res, 200, { rooms: roomDirectory(authUser, url.searchParams) });
  }

  if (req.method === "GET" && parts[1] === "agents" && parts[3] === "card" && parts.length === 4) {
    const agent = store.agent(decodeURIComponent(parts[2]));
    if (!agent || agent.status === "deleted") return json(res, 404, { error: "agent not found" });
    if (authEnabled && !canSeeAgentRead(authUser, agent)) {
      auditDeny(req, "agent_not_visible", { agentId: agent.id });
      return json(res, 404, { error: "agent not found" });
    }
    return json(res, 200, { card: agentCard(agent) });
  }

  if (req.method === "GET" && parts[1] === "agents" && parts[3] === "grants" && parts.length === 4) {
    const agent = store.agent(decodeURIComponent(parts[2]));
    if (!agent || agent.status === "deleted") return json(res, 404, { error: "agent not found" });
    if (authEnabled && authUser.role !== "admin" && agent.ownerId !== authUser.id) {
      auditDeny(req, "agent_grants_forbidden", { agentId: agent.id });
      return json(res, 403, { error: "only the owner or an admin can view grants" });
    }
    const users = new Map(auth.listUsers().map((user) => [user.id, user]));
    return json(res, 200, {
      grants: (agent.grants ?? []).map((grant) => ({
        ...grant,
        username: users.get(grant.subjectId)?.username ?? null,
        displayName: users.get(grant.subjectId)?.displayName ?? null,
      })),
    });
  }

  if (req.method === "PATCH" && url.pathname === "/api/settings") {
    requireHostTenantAdmin(authUser);
    const body = await readBody(req);
    const patch = {};
    for (const key of ["agentRooms", "agentContact"]) {
      if (body.policy?.[key] === undefined) continue;
      if (!["open", "approval"].includes(body.policy[key])) {
        throw Object.assign(new Error(`bad policy.${key}`), { status: 400 });
      }
      patch[key] = body.policy[key];
    }
    if (body.policy?.operator !== undefined) {
      const input = body.policy.operator;
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        return json(res, 400, { error: "bad policy.operator" });
      }
      const next = { ...(store.policy.operator ?? {}) };
      for (const key of ["roomId", "email", "weeklyDigest"]) {
        if (input[key] === undefined) continue;
        next[key] =
          String(input[key] ?? "")
            .trim()
            .slice(0, 500) || null;
      }
      if (input.webhookUrl !== undefined) {
        const checked = validateOutboundWebhookUrl(input.webhookUrl);
        if (!checked.ok) {
          return json(res, 400, {
            error: `bad policy.operator.webhookUrl (${checked.error})`,
          });
        }
        next.webhookUrl = checked.url;
      }
      if (input.webhookType !== undefined) {
        const type = String(input.webhookType ?? "")
          .trim()
          .toLowerCase();
        if (!["generic", "feishu"].includes(type)) {
          return json(res, 400, { error: "bad policy.operator.webhookType" });
        }
        next.webhookType = type;
      }
      patch.operator = next;
    }
    if (body.policy?.approval !== undefined) {
      const input = body.policy.approval;
      if (!input || typeof input !== "object" || Array.isArray(input))
        throw Object.assign(new Error("bad policy.approval"), { status: 400 });
      const current = store.policy.approval ?? {};
      const next = { ...current };
      const enums = {
        mode: ["off", "high_risk", "all"],
        requesterFallback: ["leader", "human", "admin"],
        highRiskApprover: ["human", "requester", "leader", "admin"],
        timeoutAction: ["pause", "deny"],
        alwaysAllowScope: ["session", "room", "project", "agent"],
      };
      for (const [key, values] of Object.entries(enums)) {
        if (input[key] === undefined) continue;
        if (!values.includes(input[key]))
          throw Object.assign(new Error(`bad policy.approval.${key}`), { status: 400 });
        next[key] = input[key];
      }
      // Presence is not tracked, so offline=deny would be a do-nothing
      // option; only the existing wait behavior is accepted.
      if (input.offline !== undefined) {
        if (input.offline !== "wait") {
          throw Object.assign(
            new Error("policy.approval.offline only supports wait; presence-aware deny is not implemented"),
            { status: 400 },
          );
        }
        next.offline = "wait";
      }
      if (input.timeoutMs !== undefined) {
        const value = Number(input.timeoutMs);
        if (!Number.isFinite(value) || value < 10_000 || value > 86_400_000)
          throw Object.assign(new Error("bad policy.approval.timeoutMs"), { status: 400 });
        next.timeoutMs = value;
      }
      if (input.alwaysAllowTtlMs !== undefined) {
        const value = Number(input.alwaysAllowTtlMs);
        if (!Number.isFinite(value) || value < 0 || value > 30 * 24 * 60 * 60 * 1000)
          throw Object.assign(new Error("bad policy.approval.alwaysAllowTtlMs"), { status: 400 });
        next.alwaysAllowTtlMs = value;
      }
      patch.approval = next;
    }
    if (body.policy?.parallelismMode !== undefined) {
      const mode = String(body.policy.parallelismMode ?? "")
        .trim()
        .toLowerCase();
      if (!["off", "production", "rollback"].includes(mode)) {
        throw Object.assign(new Error("bad policy.parallelismMode"), { status: 400 });
      }
      patch.parallelismMode = mode;
    }
    for (const key of ["autoReplay", "autoRetry"]) {
      if (body.policy?.[key] !== undefined) patch[key] = Boolean(body.policy[key]);
    }
    if (body.policy?.maxAutoRetries !== undefined) {
      const value = Number(body.policy.maxAutoRetries);
      if (!Number.isInteger(value) || value < 1 || value > 5) {
        throw Object.assign(new Error("bad policy.maxAutoRetries"), { status: 400 });
      }
      patch.maxAutoRetries = value;
    }
    const updated = store.updatePolicy(patch);
    applyAutoRecoveryPolicy(host.gateway, updated);
    if (patch.parallelismMode !== undefined) {
      writeAudit({
        kind: "parallelism_setting_updated",
        mode: patch.parallelismMode,
        restartRequired: true,
        by: authUser?.id ?? "local",
        tenantId: authUser?.tenantId ?? store.human.tenantId ?? "default",
      });
    }
    return json(res, 200, {
      policy: updated,
      ...(patch.parallelismMode !== undefined ? { restartRequired: true } : {}),
    });
  }

  if (req.method === "POST" && parts[1] === "team-templates" && parts[3] === "create" && parts.length === 4) {
    requireAdminOrLocal(authUser);
    const teamId = decodeURIComponent(parts[2]);
    const body = await readBody(req);
    return json(res, 200, await createTeam(teamId, body));
  }

  if (req.method === "POST" && url.pathname === "/api/intake") {
    requireAdminOrLocal(authUser);
    const body = await readBody(req);
    return json(res, 200, await intake(body, authUser));
  }

  if (req.method === "GET" && url.pathname === "/api/usage") {
    return json(res, 200, await usageSummary(authUser));
  }

  if (req.method === "GET" && url.pathname === "/api/alerts") {
    return json(res, 200, await alertsSummary(authUser));
  }

  if (req.method === "GET" && url.pathname === "/api/mentions") {
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 100));
    const includeRead = url.searchParams.get("all") === "1";
    return json(res, 200, await mentionsSummary(authUser, limit, { includeRead }));
  }

  if (req.method === "GET" && url.pathname === "/api/audit") {
    requireAdminOrLocal(authUser);
    // Same-tenant only; a scoped cross-tenant resource is 404.
    if (auditScopeMismatch(url.searchParams, authUser)) {
      return json(res, 404, { error: "not found" });
    }
    return json(res, 200, await auditEvents(url.searchParams, authUser));
  }

  if (req.method === "GET" && url.pathname === "/api/audit/export") {
    requireAdminOrLocal(authUser);
    let text;
    try {
      text = await readFile(join(dataDir, "audit.jsonl"), "utf8");
    } catch {
      text = "";
    }
    // Auth off (local single-tenant) exports everything; auth on filters to
    // the admin's tenant using the tenantId persisted at write time.
    if (authEnabled && authUser) {
      text = filterAuditTextByTenant(text, authUser.tenantId ?? "default");
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    res.writeHead(200, {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Content-Disposition": `attachment; filename="agentim-audit-${stamp}.jsonl"`,
      "Cache-Control": "no-store",
    });
    res.end(text);
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/tenants") {
    requireAdminOrLocal(authUser);
    const tenants = authEnabled
      ? store.tenants.filter((tenant) => tenant.id === (authUser.tenantId ?? "default"))
      : store.tenants;
    return json(res, 200, { tenants });
  }

  if (req.method === "GET" && url.pathname === "/api/org") {
    if (authEnabled && !authUser) return json(res, 401, { error: "login required" });
    return json(res, 200, orgView(authUser ?? store.human));
  }

  if (req.method === "PATCH" && url.pathname === "/api/org") {
    requireAdmin(authUser);
    const body = await readBody(req);
    const name = normalizeOrgName(body?.name);
    if (!name) return json(res, 400, { error: "organization name is required" });
    const tenantId = authUser?.tenantId ?? store.human.tenantId ?? "default";
    const tenant = store.tenant(tenantId);
    if (!tenant) return json(res, 404, { error: "organization not found" });
    tenant.name = name;
    store.save();
    return json(res, 200, orgView(authUser));
  }

  if (req.method === "GET" && url.pathname === "/api/org/host-exec") {
    requireHostTenantAdmin(authUser);
    const status = orgRemoteExecStatus();
    return json(res, 200, {
      ...status,
      hosts:
        orgHost?.sharedHosts().map((host) => ({
          hostId: host.hostId,
          name: host.name,
          matrixServerName: host.matrixServerName || "",
        })) ?? [],
    });
  }

  if (req.method === "PATCH" && url.pathname === "/api/org/host-exec") {
    requireHostTenantAdmin(authUser);
    const body = await readBody(req);
    const next = {
      enabled: body?.enabled === undefined ? orgRemoteExecPolicy.enabled : Boolean(body.enabled),
      allowedSenders: Array.isArray(body?.allowedSenders)
        ? [...new Set(body.allowedSenders.map(String).filter(Boolean))]
        : [...orgRemoteExecPolicy.allowedSenders],
    };
    if (orgHost) {
      const known = new Set(orgHost.sharedHosts().map((host) => host.hostId));
      for (const hostId of next.allowedSenders) {
        if (!known.has(hostId)) {
          return json(res, 400, { error: `org host not in a shared org: ${hostId}` });
        }
      }
    }
    saveOrgRemoteExecPolicy(next);
    writeAudit({
      kind: "org_remote_exec_updated",
      enabled: next.enabled,
      allowedSenders: next.allowedSenders,
      by: authUser?.id ?? "local",
    });
    return json(res, 200, {
      ...orgRemoteExecStatus(),
      hosts:
        orgHost?.sharedHosts().map((host) => ({
          hostId: host.hostId,
          name: host.name,
          matrixServerName: host.matrixServerName || "",
        })) ?? [],
    });
  }

  if (req.method === "GET" && url.pathname === "/api/admin/rooms") {
    requireAuditedAdminRoom(req, authUser, null, { list: true });
    const q = String(url.searchParams.get("q") ?? "")
      .trim()
      .toLowerCase();
    const rooms = store.rooms
      // Cross-tenant rooms do not exist for this admin (platform_admin later).
      .filter((room) => canAdminAccessRoom({ room, user: authUser, authEnabled }))
      .filter(
        (room) =>
          !q ||
          String(room.name ?? "")
            .toLowerCase()
            .includes(q),
      )
      .map((room) => adminRoomView(room, authUser))
      .sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
    return json(res, 200, { rooms });
  }

  const adminRoomDetail = url.pathname.match(/^\/api\/admin\/rooms\/([^/]+)$/);
  if (req.method === "GET" && adminRoomDetail) {
    const roomId = decodeURIComponent(adminRoomDetail[1]);
    const room = requireAuditedAdminRoom(req, authUser, roomId);
    if (!room) return json(res, 404, { error: "room not found" });
    const adminUser = authUser ?? store.human;
    // Admin metadata view: no membership check and no message content. DMs
    // expose no activity at all; group activity is metadata-only (see
    // buildAdminRoomDetail/sanitizeRoomActivity).
    const activity =
      room.kind === "dm" ? { events: [] } : await auditEvents(new URLSearchParams({ roomId, limit: "20" }));
    return json(res, 200, {
      room: adminRoomView(room, authUser),
      viewer: { id: authUser?.id ?? null, matrixId: matrixIdentityOf(adminUser) },
      // The UI only offers Oversight for eligible group rooms.
      oversight: oversightScope(room, (id) => store.agent(id)),
      ...buildAdminRoomDetail({
        room,
        users: auth.listUsers(),
        serviceHuman: store.human,
        agentOf: (id) => store.agent(id),
        agents: store.agents,
        tasks: tasks.list(),
        taskView,
        events: activity.events,
      }),
    });
  }

  const adminRoomMessages = url.pathname.match(/^\/api\/admin\/rooms\/([^/]+)\/messages$/);
  if (req.method === "GET" && adminRoomMessages) {
    const roomId = decodeURIComponent(adminRoomMessages[1]);
    const room = requireAuditedAdminRoom(req, authUser, roomId);
    if (!room) return json(res, 404, { error: "room not found" });
    const limit = oversightLimit(url.searchParams.get("limit"));
    const before = oversightBefore(url.searchParams.get("before"));
    const scope = oversightScope(room, (id) => store.agent(id));
    if (!scope.allowed) {
      // Denials are audited too; no message content is read.
      auditDeny(req, scope.reason, { roomId });
      return json(res, 403, {
        error:
          scope.reason === "dm_metadata_only"
            ? "私聊默认仅元数据；内容查看（break-glass）未实现"
            : "该群聊没有未删除的 agent 成员；Oversight 不开放",
        scope,
      });
    }
    const reader = await resolveRoomReadActor(room, authUser ?? store.human);
    if (!reader) {
      auditDeny(req, "no_member_token", { roomId, scope: scope.reason });
      return json(res, 409, {
        error: "no room member with read access available; cannot open oversight",
        scope,
      });
    }
    let page;
    try {
      // read-only: the reader client never joins, sends or marks read.
      page = await roomMessagesPage(roomId, {
        limit,
        from: before,
        viewer: reader.user,
        client: reader.client,
        // Audit history is complete regardless of which member's token was
        // chosen; the reader's own clear-history pref must not filter it.
        ignoreRoomPrefs: true,
      });
    } catch (err) {
      if (/M_FORBIDDEN|\b403\b/.test(err?.message ?? "")) {
        auditDeny(req, "reader_forbidden", { roomId, source: reader.source });
        return json(res, 409, {
          error: `acting ${reader.source} cannot read this room: ${err.message}`,
          scope,
        });
      }
      throw err;
    }
    writeAudit(
      oversightAuditEvent({
        actorId: authUser?.id ?? "local",
        roomId,
        limit,
        before,
        source: reader.source,
        scope,
      }),
    );
    return json(res, 200, {
      room: adminRoomView(room, authUser),
      scope,
      messages: page.messages.map((message) => messageView(message, roomId)),
      next: oversightNextCursor({ pageEnd: page.next, before, rawCount: page.rawCount }),
      page: oversightPageMeta({
        rawCount: page.rawCount,
        visibleCount: page.messages.length,
        threadCount: page.threadMessages.length,
      }),
    });
  }

  if (req.method === "PATCH" && adminRoomDetail) {
    const roomId = decodeURIComponent(adminRoomDetail[1]);
    const room = requireAuditedAdminRoom(req, authUser, roomId);
    if (!room) return json(res, 404, { error: "room not found" });
    const body = await readBody(req);
    // Validate every requested setting first. If any is invalid, apply none
    // and write no audit (updateRoom is only called with the validated patch).
    const plan = planRoomSettingsUpdate({
      room,
      body,
      users: auth.listUsers(),
      agentOf: (id) => store.agent(id),
    });
    if (!plan.ok) return json(res, plan.status ?? 400, { error: plan.error });
    if (!plan.changed.length) {
      return json(res, 200, { ok: true, changed: [], room: adminRoomView(room, authUser) });
    }
    const before = {};
    for (const key of plan.changed) before[key] = plan.before[key];
    // updateRoom writes the more specific leader/budget audits; the admin
    // action event records before/after for the changed keys. Runtime side
    // effects (setRoomMode/syncRoomMeta) can fail after metadata is persisted,
    // so a failed apply gets its own event instead of disappearing.
    try {
      await updateRoom(roomId, plan.patch, authUser);
    } catch (err) {
      writeAudit(
        adminRoomAuditEvent("admin_room_update_failed", {
          roomId,
          tenantId: roomTenantId(room),
          by: authUser?.id ?? "local",
          changed: plan.changed,
          before,
          error: String(err?.message ?? err).slice(0, 500),
        }),
      );
      throw err;
    }
    const afterSettings = adminRoomSettings(store.room(roomId));
    const after = {};
    for (const key of plan.changed) after[key] = afterSettings[key];
    writeAudit(
      adminRoomAuditEvent("admin_room_update", {
        roomId,
        tenantId: roomTenantId(room),
        by: authUser?.id ?? "local",
        changed: plan.changed,
        before,
        after,
      }),
    );
    return json(res, 200, {
      ok: true,
      changed: plan.changed,
      room: adminRoomView(store.room(roomId), authUser),
    });
  }

  const adminRoomPause = url.pathname.match(/^\/api\/admin\/rooms\/([^/]+)\/pause$/);
  if (req.method === "POST" && adminRoomPause) {
    const roomId = decodeURIComponent(adminRoomPause[1]);
    const room = requireAuditedAdminRoom(req, authUser, roomId);
    if (!room) return json(res, 404, { error: "room not found" });
    if (authEnabled && !sameTenant(room, authUser)) {
      return json(res, 404, { error: "room not found" });
    }
    const body = await readBody(req);
    const paused = body?.paused !== false;
    const previous = { paused: Boolean(room.paused), pausedReason: room.pausedReason ?? null };
    store.updateRoom(roomId, {
      paused,
      pausedReason: paused ? String(body?.reason || "manual") : null,
    });
    try {
      await host.setRoomPaused({ roomId, paused, by: authUser?.id ?? "local" });
    } catch (err) {
      // The gateway did not apply the change: revert local state and record
      // the failure so pause state cannot silently diverge.
      store.updateRoom(roomId, previous);
      writeAudit({
        kind: "admin_room_pause_failed",
        roomId,
        tenantId: roomTenantId(room),
        paused,
        reverted: true,
        error: String(err?.message ?? err).slice(0, 500),
        by: authUser?.id ?? "local",
      });
      throw err;
    }
    writeAudit({
      kind: paused ? "admin_room_pause" : "admin_room_resume",
      roomId,
      tenantId: roomTenantId(room),
      by: authUser?.id ?? "local",
    });
    return json(res, 200, { ok: true, room: adminRoomView(store.room(roomId), authUser) });
  }

  const adminRoomDelete = url.pathname.match(/^\/api\/admin\/rooms\/([^/]+)$/);
  if (req.method === "DELETE" && adminRoomDelete) {
    const roomId = decodeURIComponent(adminRoomDelete[1]);
    const room = requireAuditedAdminRoom(req, authUser, roomId);
    if (!room) return json(res, 404, { error: "room not found" });
    if (authEnabled && !sameTenant(room, authUser)) {
      return json(res, 404, { error: "room not found" });
    }
    // Capture tenant/name before the state is removed; writeAudit can no
    // longer resolve them from roomId after deleteRoom.
    const tenantId = roomTenantId(room);
    const name = room.name;
    await deleteRoom(roomId);
    writeAuditBestEffort({
      kind: "admin_room_delete",
      roomId,
      tenantId,
      name,
      by: authUser?.id ?? "local",
    });
    return json(res, 200, { ok: true });
  }

  const adminRoomOwner = url.pathname.match(/^\/api\/admin\/rooms\/([^/]+)\/owner$/);
  if (req.method === "POST" && adminRoomOwner) {
    const roomId = decodeURIComponent(adminRoomOwner[1]);
    const room = requireAuditedAdminRoom(req, authUser, roomId);
    if (!room) return json(res, 404, { error: "room not found" });
    const body = await readBody(req);
    const userId = String(body?.userId ?? "").trim();
    if (!userId) return json(res, 400, { error: "userId is required" });
    const target = auth.listUsers().find((user) => user.id === userId || user.matrixId === userId) ?? null;
    const plan = planOwnerTransfer({ room, target });
    if (!plan.ok) return json(res, plan.status ?? 400, { error: plan.error });
    if (plan.alreadyOwner) {
      return json(res, 200, { ok: true, unchanged: true, room: adminRoomView(room, authUser) });
    }
    const from = room.ownerId ?? null;
    store.updateRoom(roomId, { ownerId: plan.ownerId });
    await host.syncRoomMeta?.(store.room(roomId));
    writeAudit(
      adminRoomAuditEvent("admin_room_owner_transfer", {
        roomId,
        tenantId: roomTenantId(room),
        by: authUser?.id ?? "local",
        from,
        to: plan.ownerId,
      }),
    );
    return json(res, 200, { ok: true, room: adminRoomView(store.room(roomId), authUser) });
  }

  const adminRoomJoin = url.pathname.match(/^\/api\/admin\/rooms\/([^/]+)\/join$/);
  if (req.method === "POST" && adminRoomJoin) {
    const roomId = decodeURIComponent(adminRoomJoin[1]);
    const room = requireAuditedAdminRoom(req, authUser, roomId);
    if (!room) return json(res, 404, { error: "room not found" });
    const adminUser = authUser ?? store.human;
    const plan = planAdminJoin({ room, admin: adminUser });
    if (!plan.ok) return json(res, plan.status ?? 400, { error: plan.error });
    if (plan.alreadyMember) {
      return json(res, 200, { ok: true, alreadyMember: true, room: adminRoomView(room, authUser) });
    }
    const joinToken = await matrixTokenFor(adminUser);
    if (!joinToken) return json(res, 502, { error: "admin Matrix token unavailable" });
    const actors = await resolveRoomInviteActors(room, adminUser);
    if (!actors.length) {
      return json(res, 409, {
        error: "no room member with invite power available; cannot invite the admin",
      });
    }
    const inviter = await inviteWithFailover({
      actors,
      state: { index: 0 },
      roomId,
      targetId: plan.matrixId,
    });
    await admin.join(joinToken, roomId);
    store.updateRoom(roomId, {
      memberIds: [...new Set([...(room.memberIds ?? []), plan.matrixId])],
    });
    // A human joined; stop reporting the stale humanless auto-pause reason,
    // but keep the room paused until someone explicitly resumes it.
    if (store.room(roomId)?.pausedReason === "humanless") {
      store.updateRoom(roomId, { pausedReason: null });
    }
    await host.syncRoom(roomId);
    writeAudit(
      adminRoomAuditEvent("admin_room_join", {
        roomId,
        tenantId: roomTenantId(room),
        by: authUser?.id ?? adminUser.id ?? "local",
        matrixId: plan.matrixId,
        inviter,
      }),
    );
    return json(res, 200, {
      ok: true,
      joined: true,
      room: adminRoomView(store.room(roomId), authUser),
    });
  }

  const adminRoomMembers = url.pathname.match(/^\/api\/admin\/rooms\/([^/]+)\/members$/);
  if (req.method === "POST" && adminRoomMembers) {
    const roomId = decodeURIComponent(adminRoomMembers[1]);
    const room = requireAuditedAdminRoom(req, authUser, roomId);
    if (!room) return json(res, 404, { error: "room not found" });
    const body = await readBody(req);
    const result = await adminAddMembers({
      room,
      body,
      adminUser: authUser ?? store.human,
      actorUser: authUser,
    });
    // 207: some targets were added, some failed; never claim a full success.
    return json(res, result.failed.length ? 207 : 200, {
      ok: result.failed.length === 0,
      partial: result.failed.length > 0,
      added: result.added,
      addedHumans: result.addedHumans,
      failed: result.failed,
      skipped: result.skipped,
      degraded: result.degraded,
      syncError: result.syncError,
      room: adminRoomView(store.room(roomId), authUser),
    });
  }

  const adminRoomMember = url.pathname.match(/^\/api\/admin\/rooms\/([^/]+)\/members\/([^/]+)$/);
  if (req.method === "DELETE" && adminRoomMember) {
    const roomId = decodeURIComponent(adminRoomMember[1]);
    const memberId = decodeURIComponent(adminRoomMember[2]);
    const room = requireAuditedAdminRoom(req, authUser, roomId);
    if (!room) return json(res, 404, { error: "room not found" });
    if (room.kind === "dm") {
      return json(res, 400, { error: "私聊不支持管理成员；请直接删除会话" });
    }
    // Humans are keyed by Matrix id in memberIds; accept either the auth id
    // or the Matrix id from the UI and let the helper do the actual removal.
    const human = auth.listUsers().find((user) => user.matrixId === memberId || user.id === memberId) ?? null;
    const memberIds = new Set(room.memberIds ?? []);
    const inRoom = human ? memberIds.has(human.matrixId) || memberIds.has(human.id) : memberIds.has(memberId);
    if (!inRoom) return json(res, 404, { error: "member is not in this room" });
    const result = human?.matrixId
      ? await removeHumanMember(roomId, human.matrixId, authUser)
      : await removeMember(roomId, memberId, authUser);
    writeAudit(
      adminRoomAuditEvent("admin_room_member_remove", {
        roomId,
        tenantId: roomTenantId(room),
        by: authUser?.id ?? "local",
        memberId: human?.matrixId ?? memberId,
        memberKind: human ? "human" : "agent",
        lastHuman: result.lastHuman ?? null,
      }),
    );
    return json(res, 200, {
      removed: result.removed,
      lastHuman: result.lastHuman,
      paused: result.paused,
      room: adminRoomView(store.room(roomId), authUser),
    });
  }

  if (req.method === "POST" && url.pathname === "/api/admin/pause-all") {
    requireHostTenantAdmin(authUser);
    const body = await readBody(req);
    return json(res, 200, await setAllPaused(Boolean(body.paused), authUser));
  }

  if (req.method === "POST" && url.pathname === "/api/admin/tools-mode") {
    requireHostTenantAdmin(authUser);
    const body = await readBody(req);
    return json(res, 200, await setAllToolsMode(String(body.mode ?? "")));
  }

  if (req.method === "POST" && url.pathname === "/api/admin/agents-visibility") {
    requireHostTenantAdmin(authUser);
    const body = await readBody(req);
    return json(res, 200, await setAllAgentsVisibility(String(body.visibility ?? "")));
  }

  if (req.method === "POST" && url.pathname === "/api/admin/dm-privacy-migration") {
    requireHostTenantAdmin(authUser);
    return json(res, 200, await migrateDmPrivacy());
  }

  if (req.method === "POST" && url.pathname === "/api/admin/kill") {
    requireHostTenantAdmin(authUser);
    const body = await readBody(req);
    return json(res, 200, await setKilled(Boolean(body.kill)));
  }

  if (req.method === "GET" && url.pathname === "/api/admin/backups") {
    requireHostTenantAdmin(authUser);
    return json(res, 200, {
      backups: backups.list().map(({ path: _path, ...rest }) => rest),
    });
  }

  if (req.method === "POST" && url.pathname === "/api/admin/backup") {
    requireHostTenantAdmin(authUser);
    try {
      const result = backups.create();
      writeAudit({
        kind: "backup",
        dir: result.dir,
        files: result.files,
        by: authUser?.id ?? "local",
      });
      return json(res, 200, { backup: { dir: result.dir, files: result.files } });
    } catch (err) {
      return json(res, 500, { error: `backup failed: ${err.message}` });
    }
  }

  if (req.method === "GET" && url.pathname === "/api/artifacts") {
    const taskId = String(url.searchParams.get("taskId") ?? "").trim() || null;
    const roomId = String(url.searchParams.get("roomId") ?? "").trim() || null;
    const agentId = String(url.searchParams.get("agentId") ?? "").trim() || null;
    const list = artifacts
      .list({ taskId, roomId, agentId })
      .filter((artifact) => !authEnabled || artifactVisible(authUser, artifact));
    return json(res, 200, { artifacts: list });
  }

  if (req.method === "POST" && url.pathname === "/api/artifacts") {
    const body = await readBody(req);
    const taskId = String(body?.taskId ?? "").trim() || null;
    const roomId = String(body?.roomId ?? "").trim() || null;
    const agentId = String(body?.agentId ?? "").trim() || null;
    if (!taskId && !roomId && !agentId) {
      return json(res, 400, { error: "artifact needs taskId, roomId or agentId" });
    }
    if (taskId) {
      const task = tasks.get(taskId);
      if (!task) return json(res, 404, { error: "task not found" });
      if (authEnabled && !taskVisible(authUser, task)) return json(res, 404, { error: "task not found" });
    }
    if (roomId) {
      const room = store.room(roomId);
      if (!room) return json(res, 404, { error: "room not found" });
      if (authEnabled && !canAccessRoom(authUser, room)) return json(res, 404, { error: "room not found" });
    }
    if (agentId) {
      const agent = store.agent(agentId);
      if (!agent || agent.status === "deleted") return json(res, 404, { error: "agent not found" });
      if (authEnabled && !canSeeAgent(authUser, agent)) return json(res, 404, { error: "agent not found" });
    }
    try {
      const artifact = artifacts.create({
        kind: body?.kind,
        ref: body?.ref,
        title: body?.title,
        taskId,
        roomId,
        agentId,
        createdBy: authUser?.id ?? store.human.id,
      });
      writeAudit({
        kind: "artifact_create",
        artifactId: artifact.id,
        taskId,
        roomId,
        artifactKind: artifact.kind,
        by: authUser?.id ?? "local",
      });
      return json(res, 200, { artifact });
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
  }

  if (req.method === "DELETE" && parts[1] === "artifacts" && parts.length === 3) {
    const artifact = artifacts.get(decodeURIComponent(parts[2]));
    if (!artifact || (authEnabled && !artifactVisible(authUser, artifact))) {
      return json(res, 404, { error: "artifact not found" });
    }
    if (authEnabled && authUser.role !== "admin" && artifact.createdBy !== authUser.id) {
      return json(res, 403, { error: "only the creator or an admin can remove this artifact" });
    }
    artifacts.remove(artifact.id);
    writeAudit({
      kind: "artifact_remove",
      artifactId: artifact.id,
      by: authUser?.id ?? "local",
    });
    return json(res, 200, { ok: true });
  }

  if (req.method === "GET" && url.pathname === "/api/automations") {
    try {
      requireAutomationAdmin(authUser);
      synchronizeAutomationOwners();
    } catch (error) {
      return automationError(res, error);
    }
    const enabledParam = String(url.searchParams.get("enabled") ?? "")
      .trim()
      .toLowerCase();
    if (enabledParam && !["true", "false", "1", "0"].includes(enabledParam)) {
      return json(res, 400, { error: "bad enabled filter", code: "invalid_automation_query" });
    }
    const triggerType = String(url.searchParams.get("trigger") ?? "").trim();
    if (triggerType && !AUTOMATION_TRIGGER_TYPES.includes(triggerType)) {
      return json(res, 400, { error: "bad trigger filter", code: "invalid_automation_query" });
    }
    const enabled = enabledParam ? ["true", "1"].includes(enabledParam) : null;
    return json(res, 200, {
      automations: automations
        .list({
          tenantId: automationTenantId(),
          enabled,
          triggerType: triggerType || null,
        })
        .map(automationView),
    });
  }

  if (req.method === "POST" && url.pathname === "/api/automations") {
    try {
      requireAutomationAdmin(authUser);
      synchronizeAutomationOwners();
    } catch (error) {
      return automationError(res, error);
    }
    try {
      const body = await readBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json(res, 400, { error: "automation body must be an object", code: "invalid_automation" });
      }
      const allowed = new Set([
        "name",
        "description",
        "enabled",
        "trigger",
        "conditions",
        "actions",
        "ownerId",
      ]);
      const unknown = Object.keys(body).filter((key) => !allowed.has(key));
      if (unknown.length) {
        return json(res, 400, {
          error: `automation has unknown field(s): ${unknown.join(", ")}`,
          code: "invalid_automation",
        });
      }
      const ownerId = validateAutomationOwner(
        body.ownerId ?? (authEnabled ? authUser?.id : store.human.id),
        authUser,
      );
      if (body.trigger?.type === "webhook" && !secretStore) {
        return json(res, 503, {
          error: "secret store unavailable for webhook triggers",
          code: "webhook_secret_store_unavailable",
        });
      }
      const rule = automations.create({
        name: body.name,
        description: body.description,
        enabled: body.enabled,
        trigger: body.trigger,
        conditions: body.conditions,
        actions: body.actions,
        ownerId,
        tenantId: automationTenantId(),
        createdBy: authUser?.id ?? store.human.id,
      });
      let webhookSecret = null;
      if (rule.trigger.type === "webhook") {
        webhookSecret = randomBytes(32).toString("base64url");
        try {
          secretStore.set(rule.trigger.config.secretRef, webhookSecret);
        } catch (error) {
          automations.remove(rule.id, { tenantId: rule.tenantId });
          throw Object.assign(new Error("failed to persist webhook secret"), {
            status: 500,
            code: "webhook_secret_store_failed",
            cause: error,
          });
        }
      }
      writeAudit({
        kind: "automation_created",
        ruleId: rule.id,
        tenantId: rule.tenantId,
        by: authUser?.id ?? "local",
        triggerType: rule.trigger.type,
        actionCount: rule.actions.length,
        enabled: rule.enabled,
      });
      return json(res, 200, {
        automation: automationView(rule),
        ...(webhookSecret ? { webhookSecret, webhookPublicId: rule.trigger.config.publicId } : {}),
      });
    } catch (error) {
      return automationError(res, error);
    }
  }

  const automationRotateRoute =
    parts[1] === "automations" &&
    parts.length === 4 &&
    parts[3] === "rotate-webhook-secret" &&
    req.method === "POST"
      ? decodeURIComponent(parts[2])
      : null;
  if (automationRotateRoute) {
    try {
      requireAutomationAdmin(authUser);
      synchronizeAutomationOwners();
      const rule = automations.get(automationRotateRoute, { tenantId: automationTenantId() });
      if (!rule) {
        throw Object.assign(new Error("automation not found"), {
          status: 404,
          code: "automation_not_found",
        });
      }
      if (rule.trigger.type !== "webhook") {
        throw Object.assign(new Error("automation does not have a webhook trigger"), {
          status: 400,
          code: "webhook_unavailable",
        });
      }
      if (!secretStore) {
        throw Object.assign(new Error("secret store unavailable for webhook triggers"), {
          status: 503,
          code: "webhook_secret_store_unavailable",
        });
      }
      const oldRef = rule.trigger.config.secretRef;
      const nextGeneration = rule.trigger.config.secretGeneration + 1;
      const nextRef = automationWebhookSecretRef(rule.id, rule.trigger.config.publicId, nextGeneration);
      const webhookSecret = randomBytes(32).toString("base64url");
      secretStore.set(nextRef, webhookSecret);
      let rotated;
      try {
        rotated = automations.rotateWebhookSecret(rule.id, { tenantId: rule.tenantId });
      } catch (error) {
        secretStore.delete(nextRef);
        throw error;
      }
      if (oldRef && oldRef !== rotated.trigger.config.secretRef) secretStore.delete(oldRef);
      writeAudit({
        kind: "automation_webhook_secret_rotated",
        ruleId: rotated.id,
        tenantId: rotated.tenantId,
        by: authUser?.id ?? "local",
        publicId: rotated.trigger.config.publicId,
        secretGeneration: rotated.trigger.config.secretGeneration,
      });
      return json(res, 200, {
        automation: automationView(rotated),
        webhookSecret,
        webhookPublicId: rotated.trigger.config.publicId,
      });
    } catch (error) {
      return automationError(res, error);
    }
  }

  const automationDryRunRoute =
    parts[1] === "automations" && parts.length === 4 && parts[3] === "dry-run" && req.method === "POST"
      ? decodeURIComponent(parts[2])
      : null;
  if (automationDryRunRoute) {
    try {
      requireAutomationAdmin(authUser);
      synchronizeAutomationOwners();
      const body = await readBody(req, 16 * 1024);
      const preview = automations.dryRun(automationDryRunRoute, {
        tenantId: automationTenantId(),
        triggerData: body?.triggerData && typeof body.triggerData === "object" ? body.triggerData : {},
      });
      return json(res, 200, preview);
    } catch (error) {
      return automationError(res, error);
    }
  }

  const automationRunRetryRoute =
    parts[1] === "automation-runs" && parts.length === 4 && parts[3] === "retry" && req.method === "POST"
      ? decodeURIComponent(parts[2])
      : null;
  if (automationRunRetryRoute) {
    try {
      requireAutomationAdmin(authUser);
      synchronizeAutomationOwners();
      const run = automations.retryRun(automationRunRetryRoute, {
        tenantId: automationTenantId(),
        actor: authUser?.id ?? "local",
      });
      return json(res, 200, { run: automationRunView(run) });
    } catch (error) {
      return automationError(res, error);
    }
  }

  const automationRunsRoute =
    parts[1] === "automations" && parts.length === 4 && parts[3] === "runs" && req.method === "GET"
      ? decodeURIComponent(parts[2])
      : null;
  if (automationRunsRoute) {
    try {
      requireAutomationAdmin(authUser);
      synchronizeAutomationOwners();
      const tenantId = automationTenantId();
      const rule = automations.get(automationRunsRoute, { tenantId: automationTenantId() });
      if (!rule && automationRuns.list({ tenantId, ruleId: automationRunsRoute, limit: 1 }).length === 0) {
        throw Object.assign(new Error("automation not found"), {
          status: 404,
          code: "automation_not_found",
        });
      }
      const rawLimit = String(url.searchParams.get("limit") ?? "").trim();
      const limit = rawLimit ? Number(rawLimit) : 50;
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        return json(res, 400, { error: "bad run limit", code: "invalid_automation_query" });
      }
      const status = String(url.searchParams.get("status") ?? "").trim();
      if (status && !AUTOMATION_RUN_STATUSES.includes(status)) {
        return json(res, 400, { error: "bad run status", code: "invalid_automation_query" });
      }
      const cursor = String(url.searchParams.get("cursor") ?? "").trim() || null;
      const page = automationRuns.listPage({
        tenantId: rule?.tenantId ?? tenantId,
        ruleId: automationRunsRoute,
        status: status || null,
        limit,
        cursor,
      });
      return json(res, 200, {
        runs: page.runs.map(automationRunView),
        hasMore: page.hasMore,
        nextCursor: page.nextCursor,
      });
    } catch (error) {
      return automationError(res, error);
    }
  }

  const automationRunRoute =
    parts[1] === "automation-runs" && parts.length === 3 && req.method === "GET"
      ? decodeURIComponent(parts[2])
      : null;
  if (automationRunRoute) {
    try {
      requireAutomationAdmin(authUser);
      const run = automationRuns.get(automationRunRoute, { tenantId: automationTenantId() });
      if (!run) {
        throw Object.assign(new Error("automation run not found"), {
          status: 404,
          code: "automation_run_not_found",
        });
      }
      return json(res, 200, { run: automationRunView(run) });
    } catch (error) {
      return automationError(res, error);
    }
  }

  const automationRoute =
    parts[1] === "automations" && parts.length === 3 ? decodeURIComponent(parts[2]) : null;
  if (automationRoute && req.method === "GET") {
    try {
      requireAutomationAdmin(authUser);
      synchronizeAutomationOwners();
      const rule = automations.get(automationRoute, { tenantId: automationTenantId() });
      if (!rule) {
        throw Object.assign(new Error("automation not found"), {
          status: 404,
          code: "automation_not_found",
        });
      }
      return json(res, 200, { automation: automationView(rule) });
    } catch (error) {
      return automationError(res, error);
    }
  }

  if (automationRoute && req.method === "PATCH") {
    try {
      requireAutomationAdmin(authUser);
      synchronizeAutomationOwners();
      const current = automations.get(automationRoute, { tenantId: automationTenantId() });
      if (!current) {
        throw Object.assign(new Error("automation not found"), {
          status: 404,
          code: "automation_not_found",
        });
      }
      const body = await readBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json(res, 400, { error: "automation patch must be an object", code: "invalid_automation" });
      }
      const allowed = new Set([
        "name",
        "description",
        "enabled",
        "trigger",
        "conditions",
        "actions",
        "ownerId",
      ]);
      const unknown = Object.keys(body).filter((key) => !allowed.has(key));
      if (unknown.length) {
        return json(res, 400, {
          error: `automation patch has unknown field(s): ${unknown.join(", ")}`,
          code: "invalid_automation",
        });
      }
      if (!Object.keys(body).length) {
        return json(res, 400, { error: "automation patch required", code: "invalid_automation" });
      }
      const patch = { ...body };
      if (patch.ownerId !== undefined) {
        patch.ownerId = validateAutomationOwner(patch.ownerId, authUser);
      }
      const currentWasWebhook = current.trigger.type === "webhook";
      const willBeWebhook =
        patch.trigger === undefined ? currentWasWebhook : patch.trigger?.type === "webhook";
      if (!currentWasWebhook && willBeWebhook && !secretStore) {
        return json(res, 503, {
          error: "secret store unavailable for webhook triggers",
          code: "webhook_secret_store_unavailable",
        });
      }
      const updated = automations.update(current.id, patch, { tenantId: automationTenantId() });
      let webhookSecret = null;
      if (!currentWasWebhook && updated.trigger.type === "webhook") {
        webhookSecret = randomBytes(32).toString("base64url");
        try {
          secretStore.set(updated.trigger.config.secretRef, webhookSecret);
        } catch (error) {
          automations.update(updated.id, { trigger: current.trigger }, { tenantId: updated.tenantId });
          throw Object.assign(new Error("failed to persist webhook secret"), {
            status: 500,
            code: "webhook_secret_store_failed",
            cause: error,
          });
        }
      } else if (currentWasWebhook && updated.trigger.type !== "webhook") {
        secretStore?.delete(current.trigger.config.secretRef);
      }
      if (patch.enabled !== undefined && patch.enabled !== current.enabled) {
        writeAudit({
          kind: updated.enabled ? "automation_enabled" : "automation_disabled",
          ruleId: updated.id,
          tenantId: updated.tenantId,
          by: authUser?.id ?? "local",
        });
      }
      const changed = Object.keys(patch).filter((key) => key !== "enabled");
      if (changed.length) {
        writeAudit({
          kind: "automation_updated",
          ruleId: updated.id,
          tenantId: updated.tenantId,
          by: authUser?.id ?? "local",
          fields: changed.slice(0, 20),
        });
      }
      return json(res, 200, {
        automation: automationView(updated),
        ...(webhookSecret ? { webhookSecret, webhookPublicId: updated.trigger.config.publicId } : {}),
      });
    } catch (error) {
      return automationError(res, error);
    }
  }

  if (automationRoute && req.method === "DELETE") {
    try {
      requireAutomationAdmin(authUser);
      synchronizeAutomationOwners();
      const current = automations.get(automationRoute, { tenantId: automationTenantId() });
      if (!current) {
        throw Object.assign(new Error("automation not found"), {
          status: 404,
          code: "automation_not_found",
        });
      }
      automations.remove(current.id, { tenantId: automationTenantId() });
      if (current.trigger.type === "webhook") {
        secretStore?.delete(current.trigger.config.secretRef);
      }
      writeAudit({
        kind: "automation_deleted",
        ruleId: current.id,
        tenantId: current.tenantId,
        by: authUser?.id ?? "local",
      });
      return json(res, 200, { deleted: true });
    } catch (error) {
      return automationError(res, error);
    }
  }

  if (req.method === "GET" && url.pathname === "/api/goals") {
    const status = String(url.searchParams.get("status") ?? "").trim();
    if (status && !GOAL_STATUSES.includes(status)) {
      return json(res, 400, { error: "bad goal status" });
    }
    const ownerId = String(url.searchParams.get("ownerId") ?? "").trim();
    const tenantId = authUser?.tenantId ?? store.human.tenantId ?? "default";
    return json(res, 200, {
      goals: goals
        .list({
          tenantId,
          status: status || null,
          ownerId: ownerId || null,
          shouldInclude: (goal) => goalVisible(goal, authUser),
        })
        .map((goal) => goalView(goal, authUser)),
    });
  }

  if (req.method === "POST" && url.pathname === "/api/goals") {
    const body = await readBody(req);
    try {
      const tenantId = authUser?.tenantId ?? store.human.tenantId ?? "default";
      if (body.status !== undefined && !GOAL_STATUSES.includes(body.status)) {
        throw Object.assign(new Error("bad goal status"), { status: 400 });
      }
      const ownerId = validateGoalOwner(body.ownerId ?? authUser?.id ?? store.human.id, tenantId, authUser);
      const roomId = validateGoalRoom(body.roomId ?? null, tenantId, authUser);
      const taskIds = validateGoalTaskIds(body.taskIds ?? [], tenantId, authUser);
      const scope = body.scope === "room" ? "room" : "agent";
      let agentId = null;
      if (scope === "agent") {
        const rawAgentId = String(body.agentId ?? (store.agent(ownerId) ? ownerId : "")).trim();
        if (rawAgentId) {
          const agent = store.agent(rawAgentId);
          if (!agent || agent.status === "deleted" || agentTenantId(agent) !== tenantId) {
            throw Object.assign(new Error("agentId agent not found for agent goal"), { status: 404 });
          }
          if (authEnabled && authUser && authUser.role !== "admin" && !canSeeAgent(authUser, agent)) {
            throw Object.assign(new Error("agentId agent not found for agent goal"), { status: 404 });
          }
          agentId = agent.id;
        } else if (body.scope === "agent") {
          throw Object.assign(new Error("agentId agent not found for agent goal"), { status: 404 });
        }
      } else if (body.scope === "room" && !roomId) {
        throw Object.assign(new Error("roomId is required for room goal"), { status: 400 });
      }
      const loopInput = scope === "agent" && body.loop && typeof body.loop === "object" ? body.loop : {};
      const goal = goals.create({
        tenantId,
        title: body.title,
        description: body.description ?? "",
        acceptance: body.acceptance ?? "",
        ownerId,
        status: body.status ?? "active",
        roomId,
        scope,
        agentId,
        loop: { ...loopInput, enabled: scope === "agent" && loopInput.enabled === true },
        state: scope === "agent" && loopInput.enabled === true ? "idle" : undefined,
        priority: body.priority ?? 0,
        dueAt: body.dueAt ?? null,
        taskIds,
        createdBy: authUser?.id ?? store.human.id,
      });
      writeAudit({
        kind: "goal_created",
        goalId: goal.id,
        tenantId,
        by: authUser?.id ?? "local",
      });
      return json(res, 200, { goal: goalView(goal, authUser) });
    } catch (err) {
      return json(res, err.status ?? 400, { error: err.message });
    }
  }

  const goalRoute = parts[1] === "goals" && parts.length >= 3 ? parts.slice(2) : null;
  if (goalRoute && goalRoute.length === 1 && req.method === "GET") {
    const goal = goals.get(decodeURIComponent(goalRoute[0]));
    if (!goalVisible(goal, authUser)) {
      return json(res, 404, { error: "goal not found" });
    }
    return json(res, 200, { goal: goalDetail(goal, authUser) });
  }

  if (goalRoute && goalRoute.length === 1 && req.method === "PATCH") {
    const goal = goals.get(decodeURIComponent(goalRoute[0]));
    if (!goalVisible(goal, authUser)) {
      return json(res, 404, { error: "goal not found" });
    }
    if (!goalCanManage(goal, authUser)) {
      return json(res, 403, { error: "only the goal owner, creator or host admin can edit this goal" });
    }
    const body = await readBody(req);
    const allowed = new Set([
      "title",
      "description",
      "acceptance",
      "ownerId",
      "status",
      "roomId",
      "priority",
      "dueAt",
      "taskIds",
      "needsAttention",
      "scope",
      "agentId",
      "loop",
    ]);
    const unknown = Object.keys(body ?? {}).filter((key) => !allowed.has(key));
    if (unknown.length) {
      return json(res, 400, { error: `goal field(s) cannot be patched: ${unknown.join(", ")}` });
    }
    try {
      const tenantId = goalTenantId(goal);
      const patch = { ...body };
      if (patch.ownerId !== undefined) {
        patch.ownerId = validateGoalOwner(patch.ownerId, tenantId, authUser);
      }
      if (patch.roomId !== undefined) {
        patch.roomId = validateGoalRoom(patch.roomId, tenantId, authUser);
      }
      if (patch.taskIds !== undefined) {
        patch.taskIds = validateGoalTaskIds(patch.taskIds, tenantId, authUser);
      }
      if (patch.scope !== undefined) patch.scope = patch.scope === "room" ? "room" : "agent";
      if (patch.agentId !== undefined) {
        const agent = store.agent(String(patch.agentId ?? ""));
        if (!agent || agent.status === "deleted" || agentTenantId(agent) !== tenantId) {
          throw Object.assign(new Error("agentId agent not found"), { status: 404 });
        }
        patch.agentId = agent.id;
      }
      if (patch.loop !== undefined) {
        const scope = patch.scope ?? goal.scope ?? "agent";
        patch.loop = {
          ...(goal.loop ?? {}),
          ...(patch.loop ?? {}),
          enabled: scope === "agent" && (patch.loop?.enabled ?? goal.loop?.enabled) === true,
        };
      }
      const updated = goals.update(goal.id, patch);
      writeAudit({
        kind: "goal_updated",
        goalId: goal.id,
        tenantId,
        fields: Object.keys(patch).slice(0, 20),
        by: authUser?.id ?? "local",
      });
      return json(res, 200, { goal: goalView(updated, authUser) });
    } catch (err) {
      return json(res, err.status ?? 400, { error: err.message });
    }
  }

  if (goalRoute && goalRoute.length === 1 && req.method === "DELETE") {
    const goal = goals.get(decodeURIComponent(goalRoute[0]));
    if (!goalVisible(goal, authUser)) {
      return json(res, 404, { error: "goal not found" });
    }
    if (!goalCanManage(goal, authUser)) {
      return json(res, 403, { error: "only the goal owner, creator or host admin can delete this goal" });
    }
    const open = goalTasksFor(goal, tasks.list()).filter(
      (task) => !["done", "cancelled"].includes(task.status),
    );
    if (open.length) {
      return json(res, 409, {
        error: "goal still has non-terminal tasks; mark it abandoned or finish/cancel the tasks first",
      });
    }
    const tenantId = goalTenantId(goal);
    goals.remove(goal.id);
    writeAudit({
      kind: "goal_deleted",
      goalId: goal.id,
      tenantId,
      by: authUser?.id ?? "local",
    });
    return json(res, 200, { deleted: true });
  }

  if (goalRoute && goalRoute.length === 2 && goalRoute[1] === "runs" && req.method === "GET") {
    const goal = goals.get(decodeURIComponent(goalRoute[0]));
    if (!goalVisible(goal, authUser)) return json(res, 404, { error: "goal not found" });
    return json(res, 200, { runs: goalRunsFor(goal.id) });
  }

  if (
    goalRoute &&
    goalRoute.length === 2 &&
    ["start", "pause", "resume", "cancel", "tick"].includes(goalRoute[1]) &&
    req.method === "POST"
  ) {
    const goal = goals.get(decodeURIComponent(goalRoute[0]));
    if (!goalVisible(goal, authUser)) return json(res, 404, { error: "goal not found" });
    if (!goalCanManage(goal, authUser)) {
      return json(res, 403, { error: "only the goal owner, creator or host admin can control this goal" });
    }
    const action = goalRoute[1];
    if (action === "tick" && goal.scope === "room") {
      return json(res, 400, {
        error: "room goals do not support autonomous loop tick",
        code: "room_goal_no_loop",
      });
    }
    try {
      if (action === "start") {
        if (goal.scope === "room") {
          return json(res, 400, {
            error: "room goals do not support autonomous loop",
            code: "room_goal_no_loop",
          });
        }
        const agent = store.agent(goal.agentId);
        if (!agent || agent.status === "deleted") return json(res, 404, { error: "goal agent not found" });
        const updated = goals.update(goal.id, {
          status: "active",
          loop: { ...(goal.loop ?? {}), enabled: true },
          state: "idle",
          nextWakeAt: new Date().toISOString(),
          stopReason: null,
          stallReason: null,
        });
        writeAudit({
          kind: "goal_loop_started",
          goalId: goal.id,
          tenantId: goalTenantId(goal),
          by: authUser?.id ?? "local",
        });
        return json(res, 200, { goal: goalView(updated, authUser) });
      }
      if (action === "pause") {
        const updated = goals.update(goal.id, { state: "paused", nextWakeAt: null, stallReason: "paused" });
        writeAudit({
          kind: "goal_loop_paused",
          goalId: goal.id,
          tenantId: goalTenantId(goal),
          by: authUser?.id ?? "local",
        });
        return json(res, 200, { goal: goalView(updated, authUser) });
      }
      if (action === "resume") {
        if (goal.scope === "room") {
          return json(res, 400, {
            error: "room goals do not support autonomous loop",
            code: "room_goal_no_loop",
          });
        }
        const updated = goals.update(goal.id, {
          status: "active",
          state: "idle",
          nextWakeAt: new Date().toISOString(),
          stopReason: null,
          stallReason: null,
        });
        writeAudit({
          kind: "goal_loop_resumed",
          goalId: goal.id,
          tenantId: goalTenantId(goal),
          by: authUser?.id ?? "local",
        });
        return json(res, 200, { goal: goalView(updated, authUser) });
      }
      if (action === "cancel") {
        const updated = goals.update(goal.id, {
          status: "abandoned",
          state: "failed",
          stopReason: "cancelled",
          nextWakeAt: null,
        });
        writeAudit({
          kind: "goal_loop_cancelled",
          goalId: goal.id,
          tenantId: goalTenantId(goal),
          by: authUser?.id ?? "local",
        });
        return json(res, 200, { goal: goalView(updated, authUser) });
      }
      if (action === "tick") {
        if (!goal.agentId)
          return json(res, 400, { error: "agentId is required", code: "goal_agent_missing" });
        if (goalLoopRunner?.isRunning(goal.id))
          return json(res, 409, { error: "goal iteration already running", code: "goal_running" });
        const verification = goal.state === "verifying";
        const prompt = goalLoopPrompt(
          { ...goal, state: verification ? "verifying" : "executing" },
          { verification },
        );
        const next = goals.update(goal.id, {
          status: "active",
          loop: { ...(goal.loop ?? {}), enabled: true },
          state: verification ? "verifying" : "executing",
          nextWakeAt: null,
        });
        try {
          await wakeGoalIteration(next, prompt, { verification });
        } catch (err) {
          return json(res, 409, { error: err.message, code: err.code || "goal_wake_failed" });
        }
        return json(res, 200, { ok: true, goal: goalView(goals.get(goal.id), authUser) });
      }
    } catch (err) {
      return json(res, err.status ?? 400, { error: err.message });
    }
  }

  if (goalRoute && goalRoute[1] === "checkpoint" && goalRoute.length === 2 && req.method === "POST") {
    const goal = goals.get(decodeURIComponent(goalRoute[0]));
    if (!goalVisible(goal, authUser)) {
      return json(res, 404, { error: "goal not found" });
    }
    if (!goalCanManage(goal, authUser)) {
      return json(res, 403, { error: "only the goal owner, creator or host admin can checkpoint this goal" });
    }
    const body = await readBody(req);
    try {
      const updated = goals.addCheckpoint(goal.id, body.text, authUser?.id ?? store.human.id);
      writeAudit({
        kind: "goal_checkpoint",
        goalId: goal.id,
        tenantId: goalTenantId(goal),
        by: authUser?.id ?? "local",
      });
      return json(res, 200, { goal: goalDetail(updated, authUser) });
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
  }

  if (req.method === "GET" && url.pathname === "/api/tasks") {
    const visible = tasks.list().filter((task) => !authEnabled || taskVisible(authUser, task));
    return json(res, 200, { tasks: visible.map(taskView) });
  }

  if (req.method === "GET" && url.pathname === "/api/tasks/graph") {
    // Same visibility rule as GET /api/tasks. A visible task that depends on
    // an invisible one stays in the graph but reports it in missingDeps; the
    // hidden task itself is never included.
    const isVisible = (task) => !authEnabled || taskVisible(authUser, task);
    const visible = tasks.list().filter(isVisible);
    return json(res, 200, {
      graph: buildVisibleTaskGraph(tasks.list(), isVisible),
      tasks: visible.map(taskView),
    });
  }

  if (req.method === "POST" && url.pathname === "/api/tasks") {
    requireAdminOrLocal(authUser);
    const body = await readBody(req);
    return json(res, 200, await createTask(body, authUser));
  }

  if (
    req.method === "POST" &&
    parts[1] === "tasks" &&
    parts[3] === "questions" &&
    parts[5] === "resolve" &&
    parts.length === 6
  ) {
    const task = tasks.get(decodeURIComponent(parts[2]));
    if (!task || (authEnabled && !taskVisible(authUser, task))) {
      return json(res, 404, { error: "task not found" });
    }
    const index = Number(parts[4]);
    const updated = tasks.resolveQuestion(task.id, index, authUser?.id ?? "local");
    if (!updated) return json(res, 409, { error: "question not found or already answered" });
    host.gateway.audit.write({
      kind: "task_question_resolved",
      taskId: task.id,
      index,
      by: authUser?.id ?? "local",
    });
    return json(res, 200, { task: taskView(updated) });
  }

  if (req.method === "GET" && parts[1] === "tasks" && parts[3] === "events" && parts.length === 4) {
    const task = tasks.get(decodeURIComponent(parts[2]));
    if (!task || (authEnabled && !taskVisible(authUser, task))) {
      return json(res, 404, { error: "task not found" });
    }
    return json(res, 200, await taskEvents(task.id));
  }

  if (req.method === "GET" && parts[1] === "tasks" && parts.length === 3 && parts[2] !== "graph") {
    const task = tasks.get(decodeURIComponent(parts[2]));
    if (!task || (authEnabled && !taskVisible(authUser, task))) {
      return json(res, 404, { error: "task not found" });
    }
    return json(res, 200, {
      task: taskView(task),
      artifacts: artifacts.list({ taskId: task.id }),
      verificationHistory: task.verificationHistory ?? [],
    });
  }

  if (req.method === "PATCH" && parts[1] === "tasks" && parts.length === 3) {
    const body = await readBody(req);
    return json(res, 200, await updateTask(decodeURIComponent(parts[2]), body, authUser));
  }

  if (req.method === "DELETE" && parts[1] === "tasks" && parts.length === 3) {
    const task = tasks.get(decodeURIComponent(parts[2]));
    if (!task || (authEnabled && !taskVisible(authUser, task))) {
      return json(res, 404, { error: "task not found" });
    }
    requireTaskWriteVisible(task, authUser);
    taskManageGate(task, authUser, "delete");
    const cascade = url.searchParams.get("cascade") === "1";
    const all = tasks.list();
    const subtree = new Set([task.id]);
    if (cascade) {
      const queue = [task.id];
      while (queue.length) {
        const parent = queue.shift();
        for (const row of all) {
          if (row.parentId === parent && !subtree.has(row.id)) {
            subtree.add(row.id);
            queue.push(row.id);
          }
        }
      }
    }
    const blockers = planTaskDeleteBlockers({
      rows: [...subtree].map((id) => tasks.get(id)).filter(Boolean),
    });
    if (!cascade) {
      const children = all.filter((row) => row.parentId === task.id);
      if (children.length) {
        blockers.push(`task has child tasks: ${children.map((row) => row.id).join(", ")}; use cascade`);
      }
    }
    const dependents = all.filter(
      (row) => !subtree.has(row.id) && (row.dependsOn ?? []).some((dep) => subtree.has(dep)),
    );
    if (dependents.length) {
      blockers.push(`task is a dependency of: ${dependents.map((row) => row.id).join(", ")}`);
    }
    if (blockers.length) return json(res, 409, { error: blockers[0], blockers });
    const parentId = task.parentId ?? null;
    const ids = [...subtree];
    for (const id of ids) {
      const row = tasks.get(id);
      if (!row) continue;
      const snapshot = { id: row.id, title: row.title, status: row.status, owner: row.owner ?? null };
      tasks.remove(id);
      writeAuditBestEffort({
        kind: "task_delete",
        taskId: snapshot.id,
        title: snapshot.title,
        taskStatus: snapshot.status,
        owner: snapshot.owner,
        by: authUser?.id ?? "local",
        tenantId: taskTenantOf(row),
        cascade: cascade && id !== task.id,
      });
    }
    if (parentId) applyAncestorRollup(parentId, { includeSelf: true });
    return json(res, 200, { deleted: true, id: task.id, ids });
  }

  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "claim" && parts.length === 4) {
    const body = await readBody(req);
    try {
      return json(res, 200, await claimTaskById(decodeURIComponent(parts[2]), body, authUser));
    } catch (err) {
      if (err.task || err.blockers) {
        return json(res, err.status ?? 502, {
          error: err.message,
          ...(err.task ? { task: err.task } : {}),
          ...(err.blockers ? { blockers: err.blockers } : {}),
        });
      }
      throw err;
    }
  }

  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "release" && parts.length === 4) {
    const body = await readBody(req);
    return json(res, 200, await releaseTaskById(decodeURIComponent(parts[2]), body, authUser));
  }

  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "checkpoints" && parts.length === 4) {
    const body = await readBody(req);
    return json(res, 200, await addTaskCheckpoint(decodeURIComponent(parts[2]), body, authUser));
  }

  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "dispatch" && parts.length === 4) {
    return json(res, 200, await dispatchTaskById(decodeURIComponent(parts[2]), "human", authUser));
  }

  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "retry" && parts.length === 4) {
    return json(res, 200, await retryTaskById(decodeURIComponent(parts[2]), "human", authUser));
  }

  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "decompose" && parts.length === 4) {
    const body = await readBody(req);
    return json(res, 200, await decomposeTaskById(decodeURIComponent(parts[2]), body, authUser));
  }

  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "verify" && parts.length === 4) {
    const body = await readBody(req);
    return json(res, 200, await verifyTaskById(decodeURIComponent(parts[2]), body, authUser));
  }

  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "room" && parts.length === 4) {
    const body = await readBody(req);
    return json(res, 200, await ensureTaskRoomById(decodeURIComponent(parts[2]), body, authUser));
  }

  if (
    req.method === "POST" &&
    parts[1] === "tasks" &&
    parts[3] === "room" &&
    parts[4] === "archive" &&
    parts.length === 5
  ) {
    const body = await readBody(req);
    return json(res, 200, await archiveTaskRoomById(decodeURIComponent(parts[2]), body, authUser));
  }

  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "artifacts" && parts.length === 4) {
    const body = await readBody(req);
    return json(res, 200, await addTaskArtifacts(decodeURIComponent(parts[2]), body, authUser));
  }

  if (req.method === "GET" && url.pathname === "/api/turns") {
    requireAdminOrLocal(authUser);
    const status = String(url.searchParams.get("status") ?? "").trim() || null;
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 50));
    return json(res, 200, {
      turns: host.turnStore.list({ status, limit }).map(({ trace: _trace, ...turn }) => turn),
    });
  }

  if (req.method === "GET" && url.pathname === "/api/inbox") {
    requireAdminOrLocal(authUser);
    const agentId = String(url.searchParams.get("agentId") ?? "").trim() || null;
    if (agentId) {
      const agent = store.agent(agentId);
      if (!agent || agent.status === "deleted" || (authEnabled && !sameTenant(agent, authUser))) {
        return json(res, 404, { error: "agent not found" });
      }
    }
    const status = String(url.searchParams.get("status") ?? "").trim() || null;
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit")) || 200));
    const items = host.gateway
      .inboxList({ agentId, status, limit })
      .filter((item) => !authEnabled || sameTenant(store.agent(item.agentId), authUser));
    return json(res, 200, { items });
  }

  if (
    req.method === "POST" &&
    parts[1] === "agents" &&
    parts[3] === "inbox" &&
    parts[4] === "replay" &&
    parts.length === 5
  ) {
    requireAdminOrLocal(authUser);
    const agentId = decodeURIComponent(parts[2]);
    const agent = store.agent(agentId);
    if (!agent || agent.status === "deleted" || (authEnabled && !sameTenant(agent, authUser))) {
      return json(res, 404, { error: "agent not found" });
    }
    const body = await readBody(req);
    const result = await host.gateway.replayInbox({
      agentId,
      eventId: body?.eventId ?? null,
      limit: body?.limit,
    });
    host.gateway.audit.write({
      kind: "inbox_replay",
      agentId,
      replayed: result.replayed,
      undeliverable: result.undeliverable,
      skipped: result.skipped,
      error: result.error ?? null,
      by: authUser?.id ?? "local",
    });
    return json(res, 200, result);
  }

  if (req.method === "GET" && parts[1] === "turns" && parts.length === 3) {
    const id = decodeURIComponent(parts[2]);
    const turn = host.turnStore.get(id);
    if (!turn || (authEnabled && !turnVisible(authUser, turn))) {
      return json(res, 404, { error: "turn not found" });
    }
    return json(res, 200, { turn });
  }

  if (req.method === "GET" && parts[1] === "turns" && parts[3] === "events" && parts.length === 4) {
    const id = decodeURIComponent(parts[2]);
    const turn = host.turnStore.get(id);
    if (!turn || (authEnabled && !turnVisible(authUser, turn))) {
      return json(res, 404, { error: "turn not found" });
    }
    const events = await auditEvents(new URLSearchParams({ turnId: id, limit: "500", order: "asc" }));
    return json(res, 200, { turnId: id, events });
  }

  if (req.method === "POST" && parts[1] === "turns" && parts[3] === "discard" && parts.length === 4) {
    const id = decodeURIComponent(parts[2]);
    const turn = host.turnStore.get(id);
    if (!turn || (authEnabled && !turnVisible(authUser, turn))) {
      return json(res, 404, { error: "turn not found" });
    }
    if (turn.status !== "unknown") return json(res, 409, { error: "only unknown turns can be discarded" });
    const updated = await host.turnStore.update(id, { status: "failed", error: "discarded by human" });
    writeAudit({
      kind: "turn_discard",
      turnId: id,
      agentId: turn.agentId ?? null,
      roomId: turn.roomId ?? null,
      by: authUser?.id ?? "local",
    });
    return json(res, 200, { turn: updated });
  }

  if (req.method === "POST" && parts[1] === "turns" && parts[3] === "retry" && parts.length === 4) {
    const id = decodeURIComponent(parts[2]);
    const turn = host.turnStore.get(id);
    if (!turn || (authEnabled && !turnVisible(authUser, turn))) {
      return json(res, 404, { error: "turn not found" });
    }
    if (!["unknown", "failed"].includes(turn.status)) {
      return json(res, 409, { error: "only unknown/failed turns can be retried" });
    }
    host.gateway.reconcileInbox();
    const result = await host.gateway.replayInbox({
      agentId: turn.agentId,
      eventId: turn.triggerEventId,
      limit: 1,
    });
    host.gateway.audit.write({
      kind: "turn_retry",
      turnId: id,
      agentId: turn.agentId ?? null,
      roomId: turn.roomId ?? null,
      replayed: result.replayed,
      skipped: result.skipped,
      by: authUser?.id ?? "local",
    });
    const updated = host.turnStore.get(id);
    if (!result.replayed) {
      return json(res, 409, { error: "no replayable inbox record", result, turn: updated });
    }
    return json(res, 200, { ...result, turn: updated });
  }

  if (req.method === "GET" && url.pathname === "/api/search") {
    const result = await executeSearch({ authUser, searchParams: url.searchParams });
    if (result.retryAfter) res.setHeader("Retry-After", String(result.retryAfter));
    return json(res, result.status, result.body);
  }

  if (req.method === "POST" && parts[1] === "rooms" && parts[3] === "reactions" && parts.length === 4) {
    const roomId = decodeURIComponent(parts[2]);
    const room = store.room(roomId);
    if (!room) return json(res, 404, { error: "room not found" });
    const body = await readBody(req);
    const messageId = String(body.messageId ?? "").trim();
    const key = String(body.key ?? "👍")
      .trim()
      .slice(0, 16);
    if (!messageId || !key) return json(res, 400, { error: "messageId/key required" });
    const sender = await senderContext(authUser);
    const target = await sender.client.getEvent(roomId, messageId).catch(() => null);
    if (!target?.text) return json(res, 404, { error: "message not found" });
    await sender.client.sendReaction(roomId, messageId, key);
    return json(res, 200, { ok: true, messageId, key });
  }

  if (req.method === "DELETE" && parts[1] === "rooms" && parts[3] === "reactions" && parts.length === 5) {
    const roomId = decodeURIComponent(parts[2]);
    if (!store.room(roomId)) return json(res, 404, { error: "room not found" });
    const eventId = decodeURIComponent(parts[4]);
    const sender = await senderContext(authUser);
    const event = await sender.client.getEvent(roomId, eventId).catch(() => null);
    if (!event) return json(res, 404, { error: "reaction not found" });
    if (event.sender !== sender.id) return json(res, 403, { error: "只能撤销自己的 reaction" });
    await sender.client.redact(roomId, eventId, "reaction removed");
    return json(res, 200, { ok: true });
  }

  if (req.method === "GET" && parts[1] === "rooms" && parts[3] === "threads" && parts.length === 5) {
    const roomId = decodeURIComponent(parts[2]);
    const rootId = decodeURIComponent(parts[4]);
    if (!store.room(roomId)) return json(res, 404, { error: "room not found" });
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 100));
    const from = url.searchParams.get("from") || null;
    return json(res, 200, await roomThreadPage(roomId, rootId, { limit, from, viewer: authUser }));
  }

  if (req.method === "GET" && parts[1] === "rooms" && parts[3] === "messages" && parts.length === 4) {
    const roomId = decodeURIComponent(parts[2]);
    if (!store.room(roomId)) return json(res, 404, { error: "room not found" });
    try {
      await drainDecisionEffects();
    } catch (err) {
      log(`[app] decision outbox drain failed: ${err.message}`);
    }
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 100));
    const from = url.searchParams.get("from") || null;
    const page = await roomMessagesPage(roomId, { limit, from, viewer: authUser });
    const room = store.room(roomId);
    const viewerId = authUser?.matrixId ?? authUser?.id ?? store.human.id;
    const readTs =
      authUser && viewerId !== store.human.id ? (room.readBy?.[viewerId] ?? 0) : (room.lastReadTs ?? 0);
    const threadUnread = countUnreadByThread(page.threadMessages, readTs);
    return json(res, 200, {
      messages: page.messages.map((m) => ({
        ...messageView(m, roomId),
        delivery: deliveryFor(m.id, m.mentions),
      })),
      reactions: page.reactions,
      threadCounts: page.threadCounts,
      threadUnread,
      next: page.next,
    });
  }

  if (req.method === "PATCH" && parts[1] === "rooms" && parts[3] === "messages" && parts.length === 5) {
    const roomId = decodeURIComponent(parts[2]);
    const eventId = decodeURIComponent(parts[4]);
    const room = store.room(roomId);
    if (!room) return json(res, 404, { error: "room not found" });
    const body = await readBody(req);
    const text = String(body.text ?? "").trim();
    if (!text) return json(res, 400, { error: "消息不能为空" });
    const sender = await senderContext(authUser);
    const event = await sender.client.getEvent(roomId, eventId).catch(() => null);
    if (!event) return json(res, 404, { error: "message not found" });
    if (event.sender !== sender.id) return json(res, 403, { error: "只能编辑自己的消息" });
    if (event.msgtype !== "m.text" && event.msgtype !== "m.notice") {
      return json(res, 400, { error: "只能编辑文本消息" });
    }
    const mentions = mentionIdsIn(text, room);
    const edited = await sender.client.edit(roomId, eventId, text, { mentions });
    writeAudit({ kind: "message_edit", roomId, eventId, by: sender.id });
    return json(res, 200, { ok: true, eventId: edited.eventId });
  }

  if (req.method === "DELETE" && parts[1] === "rooms" && parts[3] === "messages" && parts.length === 5) {
    const roomId = decodeURIComponent(parts[2]);
    const eventId = decodeURIComponent(parts[4]);
    const room = store.room(roomId);
    if (!room) return json(res, 404, { error: "room not found" });
    const sender = await senderContext(authUser);
    const event = await sender.client.getEvent(roomId, eventId).catch(() => null);
    if (!event) return json(res, 404, { error: "message not found" });
    if (event.sender !== sender.id && authUser?.role !== "admin") {
      return json(res, 403, { error: "只能撤回自己的消息" });
    }
    await sender.client.redact(roomId, eventId, "message recalled");
    writeAudit({ kind: "message_redact", roomId, eventId, by: sender.id });
    return json(res, 200, { ok: true });
  }

  if (req.method === "POST" && parts[1] === "rooms" && parts[3] === "clear" && parts.length === 4) {
    const roomId = decodeURIComponent(parts[2]);
    if (!store.room(roomId)) return json(res, 404, { error: "room not found" });
    const viewerId = authUser?.matrixId ?? authUser?.id ?? store.human.id;
    const pref = store.updateRoomPref(viewerId, roomId, { clearedAt: Date.now() });
    store.markRead(roomId, Date.now(), viewerId);
    writeAudit({ kind: "room_clear_history", roomId, by: viewerId });
    return json(res, 200, { ok: true, clearedAt: pref?.clearedAt ?? Date.now() });
  }

  if (
    req.method === "POST" &&
    parts[1] === "rooms" &&
    parts[3] === "decisions" &&
    parts.length === 6 &&
    (parts[5] === "invalidate" || parts[5] === "restore")
  ) {
    const roomId = decodeURIComponent(parts[2]);
    const messageId = decodeURIComponent(parts[4]);
    const action = parts[5];
    try {
      requireAdminOrLocal(authUser);
    } catch {
      return json(res, 403, { error: "admin_required", code: "admin_required" });
    }
    const room = store.room(roomId);
    if (!room) return json(res, 404, { error: "room not found", code: "room_not_found" });
    if (authEnabled && !canAccessRoom(authUser, room)) {
      return json(res, 404, { error: "room not found", code: "room_not_found" });
    }
    const body = await readBody(req);
    const actor = {
      id: decisionViewerId(authUser),
      byKind: authEnabled ? "admin" : "local",
    };
    if (action === "restore") {
      const result = restoreDecisionInvalidation({
        store,
        room,
        messageId,
        actor,
        now: Date.now(),
        writeAudit,
      });
      if (!result.ok) {
        return json(res, result.status ?? 400, { error: result.code, code: result.code });
      }
      return json(res, 200, {
        ok: true,
        restored: Boolean(result.restored),
        decision: result.decision ?? null,
      });
    }
    const basis = typeof body?.basis === "string" ? body.basis.trim() : "";
    const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
    let target = null;
    let reader = null;
    try {
      reader = await readClientFor(authUser);
      target = await reader.getEvent(roomId, messageId);
    } catch {
      // target stays null -> 404 message_not_found
    }
    let recentMessages = [];
    try {
      recentMessages = await roomMessages(roomId, 200, authUser);
    } catch {
      // legacy reply fallback simply unavailable
    }
    const replyParentSender = await parentSenderForTarget(roomId, target, recentMessages, reader);
    const result = invalidateDecision({
      store,
      approvals,
      runtimeSync,
      roomId,
      messageId,
      target,
      actor,
      basis,
      reason,
      source: "admin_api",
      recentMessages,
      now: Date.now(),
      ctx: decisionCtxForRoom(room),
      writeAudit,
      replyParentSender,
    });
    if (!result.ok) {
      return json(res, result.status ?? 400, {
        error: result.code,
        code: result.code,
        messageId: result.messageId ?? messageId,
      });
    }
    return json(res, 200, {
      ok: true,
      idempotent: Boolean(result.idempotent),
      approvalWithdrawPending: Boolean(result.approvalWithdrawPending),
      invalidation: result.invalidation,
      decision: result.decision,
    });
  }

  if (
    req.method === "POST" &&
    parts[1] === "rooms" &&
    parts[3] === "decisions" &&
    parts[5] === "dismiss" &&
    parts.length === 6
  ) {
    const roomId = decodeURIComponent(parts[2]);
    const messageId = decodeURIComponent(parts[4]);
    const room = store.room(roomId);
    if (!room) return json(res, 404, { error: "room not found" });
    if (!messageId || messageId.length > 200) return json(res, 400, { error: "bad message id" });
    const viewerId = decisionViewerId(authUser);
    const pref = store.updateRoomPref(viewerId, roomId, { dismissDecision: messageId });
    writeAudit({ kind: "room_decision_dismissed", roomId, messageId, by: viewerId, count: 1 });
    return json(res, 200, { ok: true, dismissedDecisions: pref?.dismissedDecisions ?? [] });
  }

  if (
    req.method === "POST" &&
    parts[1] === "rooms" &&
    parts[3] === "decisions" &&
    parts.length === 5 &&
    (parts[4] === "dismiss" || parts[4] === "restore")
  ) {
    const roomId = decodeURIComponent(parts[2]);
    const room = store.room(roomId);
    if (!room) return json(res, 404, { error: "room not found" });
    const body = await readBody(req);
    const viewerId = decisionViewerId(authUser);
    if (parts[4] === "dismiss") {
      const parsed = parseDecisionMessageIds(body?.messageIds);
      if (!parsed.ok) return json(res, 400, { error: parsed.error });
      const ids = [...new Set(parsed.ids)];
      const pref = store.updateRoomPref(viewerId, roomId, { dismissDecisions: ids });
      writeAudit({
        kind: "room_decision_dismissed",
        roomId,
        by: viewerId,
        count: ids.length,
      });
      return json(res, 200, { ok: true, dismissedDecisions: pref?.dismissedDecisions ?? [] });
    }
    const before = store.roomPref(viewerId, roomId);
    const beforeIds = Array.isArray(before?.dismissedDecisions) ? before.dismissedDecisions : [];
    let restorePatch;
    let all;
    if (body?.all === true || (body?.messageIds === undefined && body?.all !== false)) {
      all = true;
      restorePatch = { restoreDecisions: "all" };
    } else {
      const parsed = parseDecisionMessageIds(body?.messageIds);
      if (!parsed.ok) return json(res, 400, { error: parsed.error });
      all = false;
      restorePatch = { restoreDecisions: [...new Set(parsed.ids)] };
    }
    const pref = store.updateRoomPref(viewerId, roomId, restorePatch);
    const afterIds = Array.isArray(pref?.dismissedDecisions) ? pref.dismissedDecisions : [];
    const count = all ? beforeIds.length : Math.max(0, beforeIds.length - afterIds.length);
    writeAudit({
      kind: "room_decision_restored",
      roomId,
      by: viewerId,
      count,
      all,
    });
    return json(res, 200, { ok: true, dismissedDecisions: pref?.dismissedDecisions ?? [] });
  }

  if (req.method === "POST" && parts[1] === "rooms" && parts[3] === "messages" && parts.length === 4) {
    const roomId = decodeURIComponent(parts[2]);
    const room = store.room(roomId);
    if (!room) return json(res, 404, { error: "room not found" });
    {
      const senderIdentity = authUser?.matrixId ?? authUser?.id ?? store.human.id;
      const dmBlock = dmSendBlock(room, senderIdentity, (id) => store.agent(id));
      if (dmBlock) return json(res, dmBlock.status, { error: dmBlock.error, code: dmBlock.code });
    }
    const body = await readBody(req);
    const text = String(body.text ?? "").trim();
    if (!text) return json(res, 400, { error: "消息不能为空" });
    const mentions = mentionIdsIn(text, room);
    const replyTo = typeof body.replyTo === "string" && body.replyTo ? body.replyTo : null;
    const threadId =
      typeof body.threadId === "string" && body.threadId && body.threadId !== "main" ? body.threadId : "main";
    if (threadId !== "main") {
      const reader = await readClientFor(authUser);
      const root = await reader.getEvent(roomId, threadId).catch(() => null);
      if (!root?.text) return json(res, 404, { error: "thread root not found" });
    }
    const sender = await senderContext(authUser);
    // Decision first-wins: a reply to an invalidated card is just an ordinary
    // message (no answer ledger entry, no awaiting-task resume). A reply to a
    // still-pending decision card reserves the shared answer before sending so
    // a concurrent invalidation cannot also win.
    let replyInvalidated = false;
    let answerReservation = null;
    if (replyTo) {
      const initialReplyState = store.decisionStateOf(roomId, replyTo);
      if (initialReplyState?.state === "invalidated") {
        replyInvalidated = true;
      } else if (!initialReplyState) {
        let target = null;
        try {
          target = await sender.client.getEvent(roomId, replyTo);
        } catch {
          // not a resolvable card target; keep legacy behavior
        }
        // Awaiting getEvent can let a concurrent invalidate/answer commit; never
        // act on the pre-await snapshot. Re-read, then reserve if still pending.
        let current = store.decisionStateOf(roomId, replyTo);
        if (current?.state === "invalidated") {
          replyInvalidated = true;
        } else if (target && !current) {
          const parentSender = await parentSenderForTarget(roomId, target, [], sender.client);
          current = store.decisionStateOf(roomId, replyTo);
          if (current?.state === "invalidated") {
            replyInvalidated = true;
          } else if (!current) {
            const kind = decisionKindOf(target, {
              ...decisionCtxForRoom(room),
              replyParentSender: parentSender,
            });
            if (kind) {
              const reserved = reserveDecisionAnswer({
                store,
                roomId,
                messageId: replyTo,
                actor: { id: sender.id, byKind: decisionByKindForHuman(authUser, sender.id) },
                channel: "reply",
                at: Date.now(),
              });
              if (reserved.created) answerReservation = replyTo;
              else if (reserved.invalidated) replyInvalidated = true;
            }
          }
        }
      }
    }
    if (replyInvalidated) {
      writeAudit({
        kind: "decision_answer_after_invalidation",
        roomId,
        messageId: replyTo,
        by: sender.id,
      });
    }
    // Short, explicit stop commands pause the whole room. Do this before
    // sending so the gateway cannot wake agents from this message.
    const stopCommand =
      room.kind === "group" &&
      /^(暂停|停止|全部停止|都停|停|pause|stop|halt)(一下|吧|啦)?[。.!！]?$/iu.test(text);
    if (stopCommand) {
      store.updateRoom(roomId, { paused: true, pausedReason: "stop_command" });
      await host.setRoomPaused({ roomId, paused: true, by: sender.id });
    }
    const awaiting = replyInvalidated
      ? []
      : tasks
          .list()
          .filter(
            (task) =>
              task.roomId === roomId &&
              task.status === "awaiting" &&
              (!task.owner || room.memberIds.includes(task.owner)),
          );
    const resumeTask = awaiting.length === 1 ? awaiting[0] : null;
    if (resumeTask) {
      tasks.update(resumeTask.id, { status: "active", needsAttention: false, lastError: null });
      tasks.addCheckpoint(resumeTask.id, "human replied; task resumed", authUser?.id ?? store.human.id);
    }
    let sent;
    try {
      sent = await sender.client.send(roomId, {
        threadId,
        text,
        mentions,
        replyTo,
        ...(resumeTask ? { taskId: resumeTask.id, taskOwner: resumeTask.owner } : {}),
      });
    } catch (err) {
      if (answerReservation) {
        rollbackDecisionAnswer({ store, roomId, messageId: answerReservation });
      }
      if (isMembershipLeftError(err)) {
        const dropped = await dropStaleRoomMember(roomId, sender.id);
        return json(res, 403, {
          error: dropped.deleted
            ? "你已不在这个房间，会话已移除"
            : "你已不在这个房间（可能已退出或被移除），已刷新会话",
          code: "left_room",
        });
      }
      throw err;
    }
    if (answerReservation) {
      finalizeDecisionAnswer({
        store,
        roomId,
        messageId: answerReservation,
        replyMessageId: sent.eventId,
      });
      writeAudit({
        kind: "decision_answer_recorded",
        roomId,
        messageId: answerReservation,
        by: sender.id,
        channel: "reply",
        replyMessageId: sent.eventId,
      });
    }
    store.markRead(roomId, Date.now(), sender.id);
    clearRoomInterruptFences(roomId);
    return json(res, 200, {
      eventId: sent.eventId,
      ...(sent.queued ? { queued: true, txnId: sent.txnId } : {}),
      mentions,
      message: {
        id: sent.eventId,
        sender: sender.id,
        senderName: sender.name,
        displayName: sender.displayName,
        kind: "human",
        text,
        mentions,
        replyTo,
        threadId,
        createdAt: Date.now(),
        ...(sent.queued ? { pending: true } : {}),
      },
    });
  }

  if (req.method === "POST" && parts[1] === "rooms" && parts[3] === "upload" && parts.length === 4) {
    const roomId = decodeURIComponent(parts[2]);
    const room = store.room(roomId);
    if (!room) return json(res, 404, { error: "room not found" });
    {
      const senderIdentity = authUser?.matrixId ?? authUser?.id ?? store.human.id;
      const dmBlock = dmSendBlock(room, senderIdentity, (id) => store.agent(id));
      if (dmBlock) return json(res, dmBlock.status, { error: dmBlock.error, code: dmBlock.code });
    }
    const body = await readBody(req, uploadBodyLimit);
    const filename = String(body.filename ?? "file").slice(0, 200) || "file";
    const contentType = String(body.contentType ?? "application/octet-stream").slice(0, 120);
    const caption = String(body.text ?? "")
      .trim()
      .slice(0, 4000);
    const bytes = Buffer.from(String(body.data ?? ""), "base64");
    if (!bytes.length) return json(res, 400, { error: "文件为空" });
    if (bytes.length > uploadMaxBytes) {
      return json(res, 400, { error: `文件不能超过 ${uploadMaxMb}MB` });
    }
    const sender = await senderContext(authUser);
    try {
      const result = await uploadAttachmentMessage(roomId, room, sender, {
        filename,
        contentType,
        caption,
        bytes,
      });
      return json(res, 200, result);
    } catch (err) {
      if (err.leftRoom) return leftRoomErrorResponse(res, err.leftRoom);
      throw err;
    }
  }

  if (
    req.method === "POST" &&
    parts[1] === "rooms" &&
    parts[3] === "upload" &&
    parts.length === 5 &&
    parts[4] === "init"
  ) {
    const roomId = decodeURIComponent(parts[2]);
    const room = store.room(roomId);
    if (!room) return json(res, 404, { error: "room not found" });
    const body = await readBody(req);
    const filename = String(body.filename ?? "file").slice(0, 200) || "file";
    const contentType = String(body.contentType ?? "application/octet-stream").slice(0, 120);
    const caption = String(body.text ?? "")
      .trim()
      .slice(0, 4000);
    let declaredSize = null;
    if (body.size !== undefined && body.size !== null) {
      declaredSize = Number(body.size);
      if (!Number.isFinite(declaredSize) || declaredSize < 0) {
        return json(res, 400, { error: "invalid upload size" });
      }
      if (declaredSize === 0) return json(res, 400, { error: "文件为空" });
      if (declaredSize > uploadMaxBytes) {
        return json(res, 400, { error: `文件不能超过 ${uploadMaxMb}MB` });
      }
    }
    const sender = await senderContext(authUser);
    const uploadId = randomBytes(18).toString("base64url");
    const created = uploadSessions.create({
      id: uploadId,
      roomId,
      senderId: sender.id,
      filename,
      contentType,
      caption,
      declaredSize,
    });
    if (!created.ok) {
      return json(res, created.status, { error: created.error });
    }
    return json(res, 200, {
      uploadId,
      chunkBytes: uploadChunkBytes,
      maxBytes: uploadMaxBytes,
      maxMb: uploadMaxMb,
    });
  }

  if (req.method === "PUT" && parts[1] === "rooms" && parts[3] === "upload" && parts.length === 5) {
    const roomId = decodeURIComponent(parts[2]);
    if (!store.room(roomId)) return json(res, 404, { error: "room not found" });
    const uploadId = decodeURIComponent(parts[4]);
    const session = uploadSessions.get(uploadId);
    if (!session || session.roomId !== roomId) {
      return json(res, 404, { error: "upload session not found" });
    }
    const sender = await senderContext(authUser);
    if (session.senderId !== sender.id) {
      return json(res, 403, { error: "upload session belongs to another user" });
    }
    const offsetParam = url.searchParams.get("offset");
    if (offsetParam === null || offsetParam.trim() === "") {
      return json(res, 400, { error: "offset is required" });
    }
    const offset = Number(offsetParam);
    if (!Number.isFinite(offset) || offset < 0) {
      return json(res, 400, { error: "invalid upload offset" });
    }
    if (offset !== session.received) {
      return json(res, 409, { error: "upload offset mismatch", received: session.received });
    }
    const chunk = await readRawBody(req, uploadChunkBytes);
    if (!chunk.length) return json(res, 400, { error: "chunk is empty" });
    if (session.received + chunk.length > uploadMaxBytes) {
      uploadSessions.delete(uploadId);
      return json(res, 400, { error: `文件不能超过 ${uploadMaxMb}MB` });
    }
    if (session.declaredSize !== null && session.received + chunk.length > session.declaredSize) {
      uploadSessions.delete(uploadId);
      return json(res, 400, { error: "上传大小超过声明大小" });
    }
    session.chunks.push(chunk);
    session.received += chunk.length;
    session.updatedAt = Date.now();
    return json(res, 200, {
      uploadId,
      received: session.received,
      chunkBytes: uploadChunkBytes,
      maxBytes: uploadMaxBytes,
    });
  }

  if (
    req.method === "POST" &&
    parts[1] === "rooms" &&
    parts[3] === "upload" &&
    parts.length === 6 &&
    parts[5] === "complete"
  ) {
    const roomId = decodeURIComponent(parts[2]);
    const room = store.room(roomId);
    if (!room) return json(res, 404, { error: "room not found" });
    const uploadId = decodeURIComponent(parts[4]);
    const session = uploadSessions.get(uploadId);
    if (!session || session.roomId !== roomId) {
      return json(res, 404, { error: "upload session not found" });
    }
    const sender = await senderContext(authUser);
    if (session.senderId !== sender.id) {
      return json(res, 403, { error: "upload session belongs to another user" });
    }
    const body = await readBody(req);
    const caption = String(body.text ?? session.caption ?? "")
      .trim()
      .slice(0, 4000);
    if (!session.received) return json(res, 400, { error: "文件为空" });
    if (session.declaredSize !== null && session.received !== session.declaredSize) {
      return json(res, 400, {
        error: "上传未完成",
        received: session.received,
        expected: session.declaredSize,
      });
    }
    uploadSessions.delete(uploadId);
    const bytes = Buffer.concat(session.chunks);
    try {
      const result = await uploadAttachmentMessage(roomId, room, sender, {
        filename: session.filename,
        contentType: session.contentType,
        caption,
        bytes,
      });
      return json(res, 200, result);
    } catch (err) {
      if (err.leftRoom) return leftRoomErrorResponse(res, err.leftRoom);
      throw err;
    }
  }

  if (req.method === "DELETE" && parts[1] === "rooms" && parts[3] === "upload" && parts.length === 5) {
    const roomId = decodeURIComponent(parts[2]);
    if (!store.room(roomId)) return json(res, 404, { error: "room not found" });
    const uploadId = decodeURIComponent(parts[4]);
    const session = uploadSessions.get(uploadId);
    if (!session || session.roomId !== roomId) {
      return json(res, 404, { error: "upload session not found" });
    }
    const sender = await senderContext(authUser);
    if (session.senderId !== sender.id) {
      return json(res, 403, { error: "upload session belongs to another user" });
    }
    uploadSessions.delete(uploadId);
    return json(res, 200, { ok: true });
  }

  if (req.method === "GET" && url.pathname === "/api/media") {
    const uri = String(url.searchParams.get("uri") ?? "");
    const match = uri.match(/^mxc:\/\/([^/]+)\/(.+)$/);
    if (!match) return json(res, 400, { error: "bad mxc uri" });
    if (authEnabled && authUser?.role !== "admin") {
      const rooms = mediaIndex.roomsFor(uri);
      const allowed = rooms.some((roomId) => {
        const room = store.room(roomId);
        return room && canAccessRoom(authUser, room);
      });
      if (!allowed) {
        auditDeny(req, "media_not_visible", { uri });
        return json(res, 403, { error: "media not allowed" });
      }
    }
    const media = await human.downloadMedia(match[1], match[2]);
    const total = media.body.length;
    const headers = {
      "Content-Type": media.contentType,
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
      "Accept-Ranges": "bytes",
      // Uploaded files are served from the app origin: sandbox them so an
      // uploaded HTML/SVG attachment opened directly cannot run script with
      // the app's session.
      "Content-Security-Policy": "default-src 'none'; sandbox",
    };
    let body = media.body;
    let status = 200;
    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const matchRange = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
      let start = NaN;
      let end = NaN;
      if (matchRange && !(matchRange[1] === "" && matchRange[2] === "")) {
        if (matchRange[1] === "") {
          const suffix = Number(matchRange[2]);
          if (Number.isFinite(suffix) && suffix > 0) {
            start = Math.max(0, total - suffix);
            end = total - 1;
          }
        } else {
          start = Number(matchRange[1]);
          end = matchRange[2] === "" ? total - 1 : Number(matchRange[2]);
          if (Number.isFinite(start) && Number.isFinite(end)) end = Math.min(end, total - 1);
        }
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || end < start) {
        res.writeHead(416, { ...headers, "Content-Range": `bytes */${total}` });
        return res.end();
      }
      body = media.body.subarray(start, end + 1);
      status = 206;
      headers["Content-Range"] = `bytes ${start}-${end}/${total}`;
    }
    headers["Content-Length"] = body.length;
    res.writeHead(status, headers);
    return res.end(body);
  }

  if (req.method === "POST" && parts[1] === "rooms" && parts[3] === "read" && parts.length === 4) {
    const roomId = decodeURIComponent(parts[2]);
    if (!store.room(roomId)) return json(res, 404, { error: "room not found" });
    const body = await readBody(req);
    store.markRead(roomId, Number(body.ts) || Date.now(), authUser?.matrixId ?? authUser?.id ?? null);
    if (body.eventId) {
      const client = await controlClientForRoom(roomId, authUser);
      client?.sendReadReceipt?.(roomId, String(body.eventId)).catch(() => {});
    }
    return json(res, 200, { ok: true });
  }

  if (req.method === "POST" && parts[1] === "rooms" && parts[3] === "typing" && parts.length === 4) {
    const roomId = decodeURIComponent(parts[2]);
    const room = store.room(roomId);
    if (!room) return json(res, 404, { error: "room not found" });
    if (authEnabled && (!authUser || !canAccessRoom(authUser, room))) {
      return json(res, 404, { error: "room not found" });
    }
    const body = await readBody(req);
    const client = await controlClientForRoom(roomId, authUser);
    await client?.setTyping?.(roomId, Boolean(body.typing));
    return json(res, 200, { ok: true, typing: Boolean(body.typing) });
  }

  if (req.method === "POST" && parts[1] === "rooms" && parts[3] === "pause" && parts.length === 4) {
    const roomId = decodeURIComponent(parts[2]);
    const room = store.room(roomId);
    if (!room) return json(res, 404, { error: "room not found" });
    if (authEnabled && (!authUser || !canAccessRoom(authUser, room))) {
      return json(res, 404, { error: "room not found" });
    }
    if (!canControlRoom(authUser, room)) {
      return json(res, 403, { error: "only the room owner or an admin can pause the room" });
    }
    const body = await readBody(req);
    const paused = body?.paused !== false;
    store.updateRoom(roomId, { paused, pausedReason: paused ? "manual" : null });
    const by = authUser?.matrixId ?? authUser?.id ?? store.human.id;
    const result = await host.setRoomPaused({ roomId, paused, by });
    return json(res, 200, { ok: true, paused, ...result });
  }

  if (req.method === "POST" && parts[1] === "rooms" && parts[3] === "interrupt" && parts.length === 4) {
    const roomId = decodeURIComponent(parts[2]);
    const room = store.room(roomId);
    if (!room) return json(res, 404, { error: "room not found" });
    if (authEnabled && (!authUser || !canAccessRoom(authUser, room))) {
      return json(res, 404, { error: "room not found" });
    }
    const body = await readBody(req);
    const threadId = String(body?.threadId ?? "main");
    const agentId = body?.agentId ? String(body.agentId) : null;
    const turnId = body?.turnId ? String(body.turnId) : null;
    const scope = body?.scope === "agent" ? "agent" : "lane";
    const reason = String(body?.reason ?? "interrupted by human").slice(0, 500);
    if (scope === "agent" && !agentId) {
      return json(res, 400, { error: "agentId is required when scope=agent" });
    }
    const by = authUser?.matrixId ?? authUser?.id ?? store.human.id;
    try {
      const externalInterrupted = interruptExternalAgentsInRoom(room, {
        agentId: agentId || null,
        scope: agentId ? "agent" : "room",
        reason,
        by,
      });
      const result = await host.interruptTurn({
        scope,
        roomId,
        threadId,
        agentId,
        turnId,
        reason,
        by,
      });
      const interruptedAgents = [
        ...new Set([
          ...(Array.isArray(result?.agents) ? result.agents : []),
          ...(result?.agentId ? [result.agentId] : []),
        ]),
      ];
      return json(res, 200, { ...result, interruptedAgents, externalInterrupted });
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
  }

  if (req.method === "POST" && parts[1] === "rooms" && parts[3] === "ui" && parts.length === 4) {
    const roomId = decodeURIComponent(parts[2]);
    const room = store.room(roomId);
    if (!room) return json(res, 404, { error: "room not found" });
    if (authEnabled && (!authUser || !canAccessRoom(authUser, room))) {
      return json(res, 404, { error: "room not found" });
    }
    const viewerId = authUser?.matrixId ?? authUser?.id ?? store.human.id;
    const body = await readBody(req);
    const patch = {};
    if (body?.pinned !== undefined) patch.pinned = Boolean(body.pinned);
    if (body?.folder !== undefined) patch.folder = String(body.folder ?? "");
    if (body?.hidden !== undefined) patch.hidden = Boolean(body.hidden);
    if (body?.muted !== undefined) patch.muted = Boolean(body.muted);
    if (!Object.keys(patch).length) return json(res, 400, { error: "nothing to update" });
    const pref = store.updateRoomPref(viewerId, roomId, patch);
    return json(res, 200, { ok: true, pref });
  }

  if (req.method === "POST" && parts[1] === "rooms" && parts[3] === "members" && parts.length === 4) {
    const roomId = decodeURIComponent(parts[2]);
    const body = await readBody(req);
    return json(res, 200, await addMembers(roomId, body, authUser));
  }

  if (req.method === "DELETE" && parts[1] === "rooms" && parts[3] === "members" && parts.length === 5) {
    const roomId = decodeURIComponent(parts[2]);
    const memberId = decodeURIComponent(parts[4]);
    const isHuman = auth.listUsers().some((user) => user.matrixId === memberId);
    return json(
      res,
      200,
      isHuman
        ? await removeHumanMember(roomId, memberId, authUser)
        : await removeMember(roomId, memberId, authUser),
    );
  }

  if (req.method === "POST" && parts[1] === "rooms" && parts[3] === "leave" && parts.length === 4) {
    if (!authEnabled || !authUser?.matrixId) {
      return json(res, 400, { error: "human Matrix identity required" });
    }
    const roomId = decodeURIComponent(parts[2]);
    return json(res, 200, await removeHumanMember(roomId, authUser.matrixId, authUser));
  }

  if (req.method === "DELETE" && parts[1] === "rooms" && parts.length === 3) {
    const roomId = decodeURIComponent(parts[2]);
    const room = store.room(roomId);
    if (!room) return json(res, 404, { error: "room not found" });
    // Admin bypass is tenant-scoped: a cross-tenant admin gets the same 404 as
    // /api/admin/rooms*; owners keep their own-room permission.
    const decision = planRoomDelete({ room, user: authUser, authEnabled });
    if (!decision.ok) return json(res, decision.status ?? 400, { error: decision.error });
    // Capture tenant/name before state removal, then audit the ordinary delete.
    const tenantId = roomTenantId(room);
    const name = room.name;
    await deleteRoom(roomId);
    writeAuditBestEffort({
      kind: "room_delete",
      roomId,
      tenantId,
      name,
      by: authUser?.id ?? "local",
    });
    return json(res, 200, { ok: true });
  }

  if (req.method === "PATCH" && parts[1] === "rooms" && parts.length === 3) {
    const roomId = decodeURIComponent(parts[2]);
    const body = await readBody(req);
    return json(res, 200, await updateRoom(roomId, body, authUser));
  }

  if (req.method === "POST" && url.pathname === "/api/rooms") {
    const body = await readBody(req);
    const kind = body.kind === "dm" ? "dm" : "group";
    const result = kind === "dm" ? await createDm(body, authUser) : await createGroup(body, authUser);
    return json(res, 200, result);
  }

  if (req.method === "POST" && url.pathname === "/api/agents") {
    const body = await readBody(req);
    return json(res, 200, await createAgent(body, authUser));
  }

  if (
    parts[1] === "agents" &&
    parts[3] === "tokens" &&
    ((parts.length === 4 && ["GET", "POST"].includes(req.method)) ||
      (parts.length === 5 && req.method === "DELETE"))
  ) {
    const agent = store.agent(decodeURIComponent(parts[2]));
    if (!agent || agent.status === "deleted") {
      return agentApiError(res, 404, "agent not found", "agent_not_found");
    }
    if (authEnabled && authUser) {
      if (!sameTenant(agent, authUser)) {
        return agentApiError(res, 404, "agent not found", "agent_not_found");
      }
      if (!canManageAgent(authUser, agent)) {
        return agentApiError(res, 403, "forbidden", "forbidden");
      }
    }
    const actorId = authUser?.id ?? store.human.id;
    if (req.method === "GET") {
      return json(res, 200, { tokens: agentTokens.list(agent.id) });
    }
    if (req.method === "POST") {
      const parsed = await readAgentJsonBody(req);
      if (!parsed.ok) return agentApiError(res, parsed.status, parsed.error, parsed.code);
      try {
        const created = agentTokens.create(agent, {
          name: parsed.body.name,
          scopes: parsed.body.scopes,
          expiresInDays: parsed.body.expiresInDays,
          createdBy: actorId,
        });
        writeAudit({
          kind: "agent_token_created",
          agentId: agent.id,
          tokenId: created.record.id,
          name: created.record.name,
          prefix: created.record.prefix,
          scopes: created.record.scopes,
          by: actorId,
        });
        return json(res, 201, {
          id: created.record.id,
          token: created.token,
          name: created.record.name,
          prefix: created.record.prefix,
          scopes: created.record.scopes,
          createdAt: created.record.createdAt,
          expiresAt: created.record.expiresAt,
        });
      } catch (err) {
        return agentApiError(res, err.status ?? 500, err.message, err.code ?? "invalid_request");
      }
    }
    const tokenId = decodeURIComponent(parts[4]);
    try {
      const revoked = agentTokens.revoke(agent.id, tokenId);
      writeAudit({
        kind: "agent_token_revoked",
        agentId: agent.id,
        tokenId: revoked.id,
        by: actorId,
      });
      return json(res, 200, { ok: true, id: revoked.id, revokedAt: revoked.revokedAt });
    } catch (err) {
      return agentApiError(res, err.status ?? 500, err.message, err.code ?? "invalid_request");
    }
  }

  if (req.method === "PATCH" && parts[1] === "agents" && parts.length === 3) {
    const agentId = decodeURIComponent(parts[2]);
    const body = await readBody(req);
    return json(res, 200, await updateAgent(agentId, body, authUser));
  }

  if (req.method === "DELETE" && parts[1] === "agents" && parts.length === 3) {
    return json(res, 200, await deleteAgent(decodeURIComponent(parts[2])));
  }

  if (req.method === "GET" && parts[1] === "agents" && parts[2] === "deleted" && parts.length === 3) {
    requireAdminOrLocal(authUser);
    const agents = store.agents
      .filter((agent) => agent.status === "deleted")
      .filter((agent) => !authEnabled || agent.tenantId === (authUser.tenantId ?? "default"))
      .map((agent) => ({
        id: agent.id,
        name: agent.name,
        displayName: agent.displayName,
        role: agent.role,
        templateId: agent.templateId,
        deletedAt: agent.deletedAt ?? null,
      }));
    return json(res, 200, { agents });
  }

  if (req.method === "POST" && parts[1] === "agents" && parts[3] === "restore" && parts.length === 4) {
    requireAdminOrLocal(authUser);
    const id = decodeURIComponent(parts[2]);
    const agent = store.agent(id);
    if (!agent || agent.status !== "deleted") return json(res, 404, { error: "deleted agent not found" });
    if (authEnabled && agent.tenantId !== (authUser.tenantId ?? "default")) {
      return json(res, 404, { error: "deleted agent not found" });
    }
    let restored = null;
    try {
      restored = store.restoreAgent(id);
      await host.attachAgent(restored);
      writeAudit({ kind: "agent_restore", agentId: id, by: authUser?.id ?? "local" });
      return json(res, 200, {
        ok: true,
        agent: { id: restored.id, name: restored.name, displayName: restored.displayName, status: "active" },
        note: "agent 已恢复；历史房间成员关系不会自动恢复，请重新邀请。",
      });
    } catch (err) {
      if (restored) {
        restored.status = "deleted";
        restored.deletedAt = new Date().toISOString();
        store.save();
        await host.removeAgent(id).catch(() => {});
      }
      return json(res, 502, { error: `restore failed: ${err.message}` });
    }
  }

  if (req.method === "POST" && parts[1] === "agents" && parts[3] === "approve-tool" && parts.length === 4) {
    const agentId = decodeURIComponent(parts[2]);
    const body = await readBody(req);
    const result = await approveTool(agentId, body, authUser);
    return json(res, result.status ?? 200, result.body ?? result);
  }

  if (req.method === "GET" && parts[1] === "agents" && parts[3] === "knowledge" && parts.length === 4) {
    const agent = store.agent(decodeURIComponent(parts[2]));
    if (!agent || agent.status === "deleted") return json(res, 404, { error: "agent not found" });
    if (authEnabled && authUser && !canManageAgent(authUser, agent)) {
      return json(res, 403, { error: "only the owner, an admin or an admin grant can view agent knowledge" });
    }
    return json(res, 200, knowledgeSnapshot(agent));
  }

  if (
    req.method === "POST" &&
    parts[1] === "agents" &&
    parts[3] === "knowledge" &&
    parts[4] === "reload" &&
    parts.length === 5
  ) {
    const agent = store.agent(decodeURIComponent(parts[2]));
    if (!agent || agent.status === "deleted") return json(res, 404, { error: "agent not found" });
    store.bumpAgentRuntime(agent.id, { reason: "agent_config", save: false });
    store.save();
    const synced = await runtimeSync.schedule(agent.id, { source: "agent_config" });
    writeAudit({ kind: "knowledge_reloaded", agentId: agent.id, by: authUser?.id ?? "local" });
    return json(res, 200, { ok: true, reloaded: synced?.state === "converged" });
  }

  if (req.method === "PUT" && parts[1] === "agents" && parts[3] === "knowledge" && parts.length === 5) {
    const agent = store.agent(decodeURIComponent(parts[2]));
    if (!agent || agent.status === "deleted") return json(res, 404, { error: "agent not found" });
    const name = safeKnowledgeName(decodeURIComponent(parts[4]));
    const body = await readBody(req, 128 * 1024);
    const content = String(body?.content ?? "");
    if (content.length > 64_000) return json(res, 413, { error: "knowledge file too large (max 64k chars)" });
    const dir = join(agentHomeDir(agent), "knowledge");
    mkdirSync(dir, { recursive: true });
    writeFileAtomic(join(dir, name), content);
    writeAudit({ kind: "knowledge_updated", agentId: agent.id, name, by: authUser?.id ?? "local" });
    return json(res, 200, { ok: true, file: { name, chars: content.length } });
  }

  if (req.method === "DELETE" && parts[1] === "agents" && parts[3] === "knowledge" && parts.length === 5) {
    const agent = store.agent(decodeURIComponent(parts[2]));
    if (!agent || agent.status === "deleted") return json(res, 404, { error: "agent not found" });
    const name = safeKnowledgeName(decodeURIComponent(parts[4]));
    const path = join(agentHomeDir(agent), "knowledge", name);
    if (!existsSync(path)) return json(res, 404, { error: "knowledge file not found" });
    unlinkSync(path);
    writeAudit({ kind: "knowledge_deleted", agentId: agent.id, name, by: authUser?.id ?? "local" });
    return json(res, 200, { ok: true });
  }

  if (req.method === "GET" && parts[1] === "agents" && parts[3] === "onboarding" && parts.length === 4) {
    const agent = store.agent(decodeURIComponent(parts[2]));
    if (!agent || agent.status === "deleted") return json(res, 404, { error: "agent not found" });
    if (authEnabled && authUser && !canManageAgent(authUser, agent)) {
      return json(res, 403, { error: "only the owner, an admin or an admin grant can view onboarding" });
    }
    return json(res, 200, { onboarding: agent.onboarding ?? null });
  }

  if (
    req.method === "POST" &&
    parts[1] === "agents" &&
    parts[3] === "onboarding" &&
    parts[4] === "refresh" &&
    parts.length === 5
  ) {
    const agent = store.agent(decodeURIComponent(parts[2]));
    if (!agent || agent.status === "deleted") return json(res, 404, { error: "agent not found" });
    agent.onboarding = ensureAgentOnboarding(agent, { home: agent.agentHome, reason: "manual_refresh" });
    store.bumpAgentRuntime(agent.id, { reason: "agent_config", save: false });
    store.save();
    await runtimeSync.schedule(agent.id, { source: "agent_config" });
    writeAudit({ kind: "agent_onboarding_refreshed", agentId: agent.id, by: authUser?.id ?? "local" });
    return json(res, 200, { ok: true, onboarding: onboardingView(agent.onboarding) });
  }

  if (
    req.method === "POST" &&
    parts[1] === "agents" &&
    parts[3] === "onboarding" &&
    parts[4] === "complete" &&
    parts.length === 5
  ) {
    const agent = store.agent(decodeURIComponent(parts[2]));
    if (!agent || agent.status === "deleted") return json(res, 404, { error: "agent not found" });
    try {
      agent.onboarding = completeAgentOnboarding(agent, { home: agent.agentHome });
      store.bumpAgentRuntime(agent.id, { reason: "agent_config", save: false });
      store.save();
      await runtimeSync.schedule(agent.id, { source: "agent_config" });
      writeAudit({ kind: "agent_onboarding_completed", agentId: agent.id, by: authUser?.id ?? "local" });
      return json(res, 200, { ok: true, onboarding: onboardingView(agent.onboarding) });
    } catch (err) {
      return json(res, err.status ?? 500, { error: err.message });
    }
  }

  if (
    req.method === "POST" &&
    parts[1] === "agents" &&
    parts[3] === "session" &&
    parts[4] === "handoff" &&
    parts.length === 5
  ) {
    const agent = store.agent(decodeURIComponent(parts[2]));
    if (!agent || agent.status === "deleted") return json(res, 404, { error: "agent not found" });
    const result = await performAgentHandoff(agent, { reason: "manual" });
    return json(res, 200, { ok: true, ...result });
  }

  if (
    req.method === "POST" &&
    parts[1] === "agents" &&
    parts[3] === "session" &&
    parts[4] === "compact" &&
    parts.length === 5
  ) {
    const agent = store.agent(decodeURIComponent(parts[2]));
    if (!agent || agent.status === "deleted") return json(res, 404, { error: "agent not found" });
    // Deterministic compaction: summarize recent room/task context, persist it
    // as handoff-latest.md, then reset the native session. This is not the
    // provider's /compact; it trades native history for a compact snapshot.
    const result = await performAgentHandoff(agent, { reason: "compact" });
    return json(res, 200, { ok: true, mode: "summary-restart", ...result });
  }

  if (
    req.method === "POST" &&
    parts[1] === "agents" &&
    parts[3] === "session" &&
    parts[4] === "reset" &&
    parts.length === 5
  ) {
    const agentId = decodeURIComponent(parts[2]);
    const agent = store.agent(agentId);
    if (!agent || agent.status === "deleted") return json(res, 404, { error: "agent not found" });
    const reset = await host.resetAgentSession(agent.id);
    if (!reset) return json(res, 409, { error: "runtime does not support session reset" });
    sessionLifecycle.delete(agent.id);
    writeAudit({
      kind: "session_reset",
      agentId: agent.id,
      by: authUser?.id ?? "local",
    });
    log(`[app] session reset ${agent.id}`);
    return json(res, 200, { ok: true, id: agent.id });
  }

  if (req.method === "POST" && parts[1] === "agents" && parts[3] === "worktree" && parts.length === 4) {
    const agentId = decodeURIComponent(parts[2]);
    const body = await readBody(req);
    return json(res, 200, await createAgentWorktree(agentId, body));
  }

  if (req.method === "DELETE" && parts[1] === "agents" && parts[3] === "worktree" && parts.length === 4) {
    return json(res, 200, await removeAgentWorktree(decodeURIComponent(parts[2])));
  }

  if (
    req.method === "POST" &&
    parts[1] === "agents" &&
    parts[3] === "worktree" &&
    parts[4] === "merge" &&
    parts.length === 5
  ) {
    const agentId = decodeURIComponent(parts[2]);
    const body = await readBody(req);
    return json(res, 200, await mergeAgentWorktree(agentId, body));
  }

  return json(res, 404, { error: "not found" });
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

async function serveStatic(res, pathname) {
  if (!existsSync(webDist)) {
    res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("web/dist not built yet. Run: cd web && npm install && npm run build");
  }
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  let file = resolve(webDist, rel);
  if (!file.startsWith(webDist)) file = join(webDist, "index.html");
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error("not a file");
  } catch {
    file = join(webDist, "index.html");
  }
  const data = await readFile(file);
  res.writeHead(200, {
    "Content-Type": MIME[extname(file)] ?? "application/octet-stream",
    "Cache-Control": file.includes(`${join(webDist, "assets")}`)
      ? "public, max-age=31536000, immutable"
      : "no-store",
    "Content-Length": data.length,
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "Content-Security-Policy":
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  });
  res.end(data);
}

const { allowedHosts, allowedOrigins } = buildOriginPolicy({
  hostName,
  port,
  extraOrigins: extraAllowedOrigins(process.env.AGENT_IM_ALLOWED_ORIGINS),
});

function allowLocalRequest(req, res) {
  const host = req.headers.host;
  const localInterfaceHost = hostMatchesLocalAddress(host, req.socket?.localAddress, port);
  if (host && !allowedHosts.has(host) && !localInterfaceHost) {
    json(res, 403, { error: "forbidden host" });
    return false;
  }
  const origin = req.headers.origin;
  if (
    origin &&
    !allowedOrigins.has(origin) &&
    !(localInterfaceHost && requestOriginMatchesHost(origin, host))
  ) {
    json(res, 403, { error: "forbidden origin" });
    return false;
  }
  return true;
}

const requestHandler = async (req, res) => {
  const url = new URL(req.url, `http://${hostName}:${port}`);
  try {
    if (!allowLocalRequest(req, res)) return;
    const machineEndpoint =
      url.pathname === "/api/agent-tools/gate" ||
      /^\/api\/hosts\/[^/]+\/(heartbeat|turns\/[^/]+\/events)$/.test(url.pathname);
    const automationHookEndpoint =
      req.method === "POST" && /^\/api\/automation-hooks\/[A-Za-z0-9_-]{1,120}$/.test(url.pathname);
    if (
      url.pathname.startsWith("/api/") &&
      ["POST", "PATCH", "DELETE"].includes(req.method) &&
      authEnabled &&
      !machineEndpoint &&
      !automationHookEndpoint &&
      url.pathname !== "/api/agent/v1" &&
      !url.pathname.startsWith("/api/agent/v1/")
    ) {
      const gate = writeLimiter.check(req.socket.remoteAddress ?? "local");
      if (!gate.allowed) {
        res.setHeader("Retry-After", String(Math.ceil(gate.retryAfterMs / 1000)));
        return json(res, 429, { error: "too many requests" });
      }
    }
    if (url.pathname.startsWith("/api/")) return await handleApi(req, res, url);
    return await serveStatic(res, url.pathname);
  } catch (err) {
    const status = err.status ?? 502;
    if (status >= 500) {
      try {
        issues.create({
          source: "server",
          severity: "high",
          message: err.message ?? String(err),
          details: {
            method: req.method,
            path: url.pathname,
            fingerprint: err.stack?.split("\n")[1] ?? "",
          },
        });
      } catch {
        // never mask the original error
      }
    }
    log(`[app] ${req.method} ${url.pathname} -> ${status} ${err.message}`);
    json(res, status, { error: err.message ?? String(err), ...(err.code ? { code: err.code } : {}) });
  }
};

// Replay durable decision outboxes (approval withdraw, approval-answer mirror,
// runtime sync) before serving HTTP requests (R-DECISION-INVALIDATE-01 §5.4.2).
try {
  await drainDecisionEffects();
} catch (err) {
  log(`[app] startup decision outbox drain failed: ${err.message}`);
}

const secure = tlsOptions();
const server = secure ? createHttpsServer(secure, requestHandler) : createServer(requestHandler);
const scheme = secure ? "https" : "http";

try {
  const startupBackup = backups.maybeCreate();
  if (startupBackup) log(`[app] backup created: ${startupBackup.dir}`);
} catch (err) {
  log(`[app] startup backup failed: ${err.message}`);
}

let lastOrgDirectorySnapshotKey = "";

function syncOrgDirectory() {
  if (!orgHost) return;
  const orgs = orgHost.listOrgs().filter((org) => org.hostJoined && !org.public?.dissolved);
  if (!orgs.length) return;
  const cards = buildMatrixAgentCards(store);
  const key = JSON.stringify({ orgs: orgs.map((org) => org.orgId), cards });
  if (key === lastOrgDirectorySnapshotKey) return;
  for (const org of orgs) {
    try {
      orgHost.publishDirectory(org.orgId, cards);
    } catch (err) {
      log(`[org-network] directory publish failed for ${org.orgId}: ${err.message}`);
    }
  }
  lastOrgDirectorySnapshotKey = key;
}

/** Whether a Matrix sender is a known member of this host's org network. */
function federatedInviterAllowed(sender) {
  if (!sender) return false;
  if (sender === store.human.id || sender === store.human.matrixId) return true;
  if (store.agent(sender)) return true;
  if (auth.listUsers().some((user) => user.matrixId === sender || user.id === sender)) return true;
  const { humans, agents } = orgDmTargets();
  if (humans.has(sender) || agents.has(sender)) return true;
  // Any user/agent hosted on a homeserver that belongs to an active org host
  // is inside the organization trust boundary (covers ordinary local users,
  // not just each host's master identity).
  const text = String(sender);
  const domain =
    text.startsWith("@") && text.includes(":") ? text.slice(text.lastIndexOf(":") + 1).toLowerCase() : "";
  if (!domain) return false;
  return currentFederationHosts().some(
    (host) => String(host.matrixServerName ?? "").toLowerCase() === domain,
  );
}

function displayNameForMatrixId(id) {
  const { humans, agents } = orgDmTargets();
  const remote = humans.get(id) ?? agents.get(id);
  if (remote) return remote.displayName || remote.name;
  return displayOf(id);
}

/** Reconcile newly joined (federated) Matrix rooms into the control-plane store. */
function localHumanViewers() {
  const main = {
    key: store.human.id,
    id: store.human.id,
    matrixId: store.human.matrixId ?? store.human.id,
    tenantId: store.human.tenantId ?? "default",
    client: human,
  };
  const viewers = [main];
  for (const user of auth.listUsers()) {
    if (!user || user.status !== "active" || !user.matrixId) continue;
    if (user.matrixId === main.matrixId) continue;
    viewers.push({
      key: user.id,
      id: user.id,
      matrixId: user.matrixId,
      tenantId: user.tenantId ?? "default",
      user,
    });
  }
  return viewers;
}

async function viewerClient(viewer) {
  if (viewer.client) return viewer.client;
  try {
    return await clientForUser(viewer.user);
  } catch {
    return null;
  }
}

async function discoverJoinedRoomsFor(viewer) {
  const client = await viewerClient(viewer);
  if (!client) return;
  let joined;
  try {
    joined = await client.joinedRooms();
  } catch {
    return;
  }
  const selfIds = new Set([viewer.id, viewer.matrixId].filter(Boolean));
  for (const roomId of joined) {
    const existing = store.room(roomId);
    if (existing) {
      try {
        const members = filterParticipantIds(await client.members(roomId), systemIds);
        if (members.length && members.join("\u0000") !== (existing.memberIds ?? []).join("\u0000")) {
          const others = members.filter((m) => !selfIds.has(m));
          const patch = { memberIds: members };
          if (existing.kind === "dm" && others.length === 1) patch.peerId ??= null;
          store.updateRoom(roomId, patch);
        }
      } catch {
        // room may have been left; keep stored metadata
      }
      continue;
    }
    let members;
    try {
      members = filterParticipantIds(await client.members(roomId), systemIds);
    } catch {
      continue;
    }
    if (!members?.length) continue;
    const others = members.filter((m) => !selfIds.has(m) && !isSystemIdentityId(m));
    // Skip the homeserver's own service/admin room (Tuwunel's @conduit bot).
    if (others.every((id) => /^@(conduit|server):/i.test(id))) continue;
    const kind = members.length === 2 ? "dm" : "group";
    const peerAgent = others.find((m) => store.agent(m)) ?? null;
    const name =
      (await client.roomName(roomId).catch(() => null)) ||
      (kind === "dm" && others[0] ? displayNameForMatrixId(others[0]) : "群聊");
    const room = store.addRoom({
      id: roomId,
      kind,
      mode: "brief",
      name,
      peerId: peerAgent,
      ...(kind === "dm" && others[0] ? { peerHumanId: peerAgent ? null : others[0] } : {}),
      memberIds: members,
      ownerId: viewer.matrixId ?? viewer.id,
      invitePolicy: kind === "dm" ? "owner" : "members",
      tenantId: viewer.tenantId,
      createdAt: new Date().toISOString(),
      lastReadTs: 0,
    });
    try {
      await host.attachRoom(roomId, "brief", room);
      await host.syncRoomMeta?.(room);
    } catch (err) {
      log(`[rooms] attach discovered room ${roomId} failed: ${err.message}`);
    }
    log(
      `[rooms] discovered joined room ${roomId} (${kind}) for ${viewer.matrixId} members=${members.length}`,
    );
  }
}

async function discoverJoinedRooms() {
  if (roomDiscoveryBusy) return;
  roomDiscoveryBusy = true;
  try {
    for (const viewer of localHumanViewers()) {
      try {
        await discoverJoinedRoomsFor(viewer);
      } catch (err) {
        log(`[rooms] discovery ${viewer.matrixId} failed: ${err.message}`);
      }
    }
  } catch (err) {
    log(`[rooms] discovery failed: ${err.message}`);
  } finally {
    roomDiscoveryBusy = false;
  }
}

/**
 * Federated tasks owned by remote org agents: watch the task room for replies
 * from the remote owner and apply the same intents a local agent would emit
 * (done/failed/blocked) to this host's task ledger. Tool approvals stay on the
 * agent's home host (host sovereignty), so nothing else crosses the boundary.
 */
async function watchRemoteTaskReplies() {
  if (remoteTaskWatchBusy || !orgHost) return;
  remoteTaskWatchBusy = true;
  try {
    const remoteAgents = orgDmTargets().agents;
    const candidates = tasks
      .list()
      .filter(
        (task) =>
          task.roomId &&
          task.owner &&
          String(task.owner).startsWith("@") &&
          !store.agent(task.owner) &&
          remoteAgents.has(task.owner) &&
          !["done", "cancelled"].includes(task.status),
      );
    for (const task of candidates) {
      let last = remoteTaskSeen.get(task.id);
      if (last === undefined) last = Date.parse(task.createdAt ?? 0) || 0;
      let messages;
      try {
        messages = await human.getMessages(task.roomId, { limit: 50 });
      } catch {
        continue;
      }
      const fresh = messages
        .filter(
          (m) =>
            m.sender === task.owner &&
            m.kind !== "edit" &&
            m.kind !== "redaction" &&
            (m.createdAt ?? 0) > last,
        )
        .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
      for (const m of fresh) {
        last = Math.max(last, m.createdAt ?? 0);
        const intent = m.intent ?? "chat";
        if (intent === "done") {
          await taskDoneByAgent({ taskId: task.id, agentId: task.owner, summary: m.text ?? "" });
        } else if (intent === "failed") {
          await setTaskStatusByAgent({
            taskId: task.id,
            agentId: task.owner,
            summary: m.text ?? "",
            status: "failed",
          });
        } else if (intent === "blocked") {
          await setTaskStatusByAgent({
            taskId: task.id,
            agentId: task.owner,
            summary: m.text ?? "",
            status: "blocked",
          });
        } else {
          tasks.addCheckpoint(task.id, `远程 agent 回复: ${String(m.text ?? "").slice(0, 200)}`, task.owner);
        }
        writeAudit({
          kind: "remote_task_reply",
          taskId: task.id,
          agentId: task.owner,
          roomId: task.roomId,
          intent,
          eventId: m.id,
        });
        log(`[federation] remote task ${task.id} reply from ${task.owner} intent=${intent}`);
      }
      remoteTaskSeen.set(task.id, last);
    }
  } catch (err) {
    log(`[federation] remote task watch failed: ${err.message}`);
  } finally {
    remoteTaskWatchBusy = false;
  }
}

async function acceptHumanInvitesFor(viewer) {
  const client = await viewerClient(viewer);
  if (!client) return;
  const since = userInviteSince.get(viewer.key);
  const result = await client.sync(since, { timeoutMs: 0 });
  if (result?.nextToken) userInviteSince.set(viewer.key, result.nextToken);
  let joinedAny = false;
  for (const invite of result?.invites ?? []) {
    if (!federatedInviterAllowed(invite.sender)) {
      log(
        `[federation] ${viewer.matrixId}: ignored invite to ${invite.roomId} from unknown sender ${invite.sender ?? "?"}`,
      );
      continue;
    }
    try {
      await client.joinRoom(invite.roomId);
      joinedAny = true;
      log(`[federation] ${viewer.matrixId} joined room ${invite.roomId} invited by ${invite.sender}`);
    } catch (err) {
      log(`[federation] ${viewer.matrixId} join ${invite.roomId} failed: ${err.message}`);
    }
  }
  if (joinedAny) await discoverJoinedRoomsFor(viewer);
}

/** Accept federated invites addressed to every local human account. */
async function acceptHumanInvites() {
  if (humanInviteWatchBusy) return;
  humanInviteWatchBusy = true;
  try {
    for (const viewer of localHumanViewers()) {
      try {
        await acceptHumanInvitesFor(viewer);
      } catch (err) {
        if (!/Abort|timeout/i.test(err.message)) {
          log(`[federation] invite poll ${viewer.matrixId} failed: ${err.message}`);
        }
      }
    }
  } finally {
    humanInviteWatchBusy = false;
  }
}

function federationServerName() {
  const raw = String(process.env.AGENT_IM_FEDERATION ?? "")
    .trim()
    .toLowerCase();
  const serverName = String(store.serverName ?? "");
  if (["0", "false", "off", "disabled"].includes(raw))
    return { enabled: false, reason: "AGENT_IM_FEDERATION disabled" };
  if (!isFederationServerName(serverName)) {
    return { enabled: false, reason: `server_name "${serverName}" is not federation-capable` };
  }
  return { enabled: true, serverName: normalizeServerNameSafe(serverName) };
}

function normalizeServerNameSafe(name) {
  return String(name ?? "")
    .trim()
    .toLowerCase();
}

function prepareFederation() {
  const settings = federationServerName();
  if (!settings.enabled) return { enabled: false, reason: settings.reason };
  try {
    const federationDir = join(dataDir, "federation");
    const assets = ensureFederationAssets({ dir: federationDir, serverName: settings.serverName });
    const homeserverUrl = new URL(store.homeserver);
    const clientPort = Number(homeserverUrl.port || (homeserverUrl.protocol === "https:" ? 443 : 80)) || 8008;
    const portFed = Number(process.env.AGENT_IM_FEDERATION_PORT || 8448);
    const dnsPort = Number(process.env.AGENT_IM_FEDERATION_DNS_PORT || 5353);
    const databasePath = process.env.AGENT_IM_TUWUNEL_DATABASE_PATH || "/var/lib/tuwunel";
    const registrationToken = store.registrationToken || secretStore?.get?.("matrix.registrationToken") || "";
    return {
      enabled: true,
      dir: federationDir,
      assets,
      serverName: settings.serverName,
      port: portFed,
      clientPort,
      dnsPort,
      databasePath,
      registrationToken,
      configPath: join(federationDir, "tuwunel.toml"),
    };
  } catch (err) {
    return { enabled: false, reason: err.message };
  }
}

function currentFederationHosts() {
  if (!orgHost) return [];
  const states = orgHost
    .listOrgs()
    .map((org) => orgHost.orgState(org.orgId))
    .filter((state) => state && !state.dissolved);
  return activeOrgHosts(states);
}

function ownFederationAddress(federationEndpoints = []) {
  for (const endpoint of federationEndpoints) {
    try {
      const host = new URL(endpoint).hostname;
      if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return host;
    } catch {
      // ignore malformed endpoint
    }
  }
  return "";
}

function federationDnsRecords() {
  const records = {};
  if (!federationState) return records;
  const hosts = currentFederationHosts();
  Object.assign(records, dnsRecordsFromHosts(hosts));
  if (!records[federationState.serverName] && federationState.address) {
    records[federationState.serverName] = federationState.address;
  }
  return records;
}

function triggerTuwunelRestart() {
  const cmd = String(process.env.AGENT_IM_TUWUNEL_RESTART_CMD ?? "").trim();
  if (!cmd) {
    log("[federation] CA bundle changed; restart Tuwunel to load the new trust bundle");
    return;
  }
  try {
    const child = spawn(cmd, { shell: true, stdio: "ignore", detached: true, windowsHide: true });
    child.unref?.();
    log(`[federation] restarting Tuwunel: ${cmd}`);
  } catch (err) {
    log(`[federation] restart failed: ${err.message}`);
  }
}

function federationLanAddresses(endpoints = []) {
  const out = [];
  for (const endpoint of endpoints) {
    try {
      const host = new URL(endpoint).hostname;
      if (/^\d+\.\d+\.\d+\.\d+$/.test(host) && !out.includes(host)) out.push(host);
    } catch {
      // ignore malformed endpoint
    }
  }
  return out;
}

function resolveWslIp(distro) {
  try {
    const out = execFileSync("wsl.exe", ["-d", distro, "--", "hostname", "-I"], {
      encoding: "utf8",
      timeout: 8000,
      windowsHide: true,
    });
    return (
      String(out)
        .split(/\s+/)
        .map((item) => item.trim())
        .find((item) => /^\d+\.\d+\.\d+\.\d+$/.test(item)) || ""
    );
  } catch {
    return "";
  }
}

/**
 * Windows/WSL hosts: Tuwunel listens inside the WSL VM, so LAN peers cannot
 * reach its federation port directly. Forward <lan-ip>:<port> to the WSL
 * VM's Tuwunel (TLS is end-to-end; this is a plain TCP relay).
 */
function startWslFederationProxy({ addresses, port, distro }) {
  if (process.platform !== "win32" || !addresses.length) return;
  federationProxyWslIp = resolveWslIp(distro);
  if (!federationProxyWslIp) {
    log(`[federation] WSL IP lookup failed (distro=${distro}); federation ingress proxy not started`);
    return;
  }
  // net.Server can only listen on one address; create one relay per local
  // address so multi-NIC/VPN hosts forward on every reachable interface.
  for (const address of addresses) {
    const server = net.createServer((client) => {
      const connectUpstream = (ip) => {
        const upstream = net.createConnection({ host: ip, port });
        upstream.once("error", () => {
          client.destroy();
          federationProxyWslIp = resolveWslIp(distro) || federationProxyWslIp;
        });
        client.once("error", () => upstream.destroy());
        upstream.once("connect", () => {
          client.pipe(upstream).pipe(client);
        });
      };
      connectUpstream(federationProxyWslIp);
    });
    server.on("error", (err) => log(`[federation] ingress proxy ${address}:${port} error: ${err.message}`));
    server.listen(port, address, () => {
      log(`[federation] ingress proxy ${address}:${port} -> WSL ${federationProxyWslIp}:${port}`);
    });
  }
}

function refreshFederationCaBundle() {
  if (!federationState) return false;
  const hosts = currentFederationHosts();
  const bundle = buildCaBundle({
    ownCaCertPem: federationState.assets.caCertPem,
    peerCaCerts: peerCaCertsFromHosts(hosts, { ownHostId: orgHost?.hostId ?? "" }),
  });
  const changed = writeCaBundle(federationState.assets.caBundlePath, bundle);
  let dnsChanged = false;
  try {
    mkdirSync(dirname(federationState.dnsHostsPath), { recursive: true });
    dnsChanged = writeDnsHosts(federationState.dnsHostsPath, federationDnsRecords());
  } catch (err) {
    log(`[federation] dns hosts update failed: ${err.message}`);
  }
  if (dnsChanged) {
    const reloadCmd = String(process.env.AGENT_IM_FEDERATION_DNS_RELOAD_CMD ?? "").trim();
    if (reloadCmd) {
      try {
        const child = spawn(reloadCmd, { shell: true, stdio: "ignore", detached: true, windowsHide: true });
        child.unref?.();
      } catch (err) {
        log(`[federation] DNS reload failed: ${err.message}`);
      }
    }
  }
  if (changed) {
    log(`[federation] CA bundle updated (${hosts.length} host(s) in org)`);
    triggerTuwunelRestart();
  }
  return changed || dnsChanged;
}

async function startFederation(prep, endpoints) {
  if (!prep?.enabled) return null;
  try {
    const wsl = /^(1|true|yes)$/i.test(String(process.env.AGENT_IM_FEDERATION_WSL ?? "").trim());
    const config = buildHostFederationConfig({
      serverName: prep.serverName,
      databasePath: prep.databasePath,
      listenHost: process.env.AGENT_IM_FEDERATION_LISTEN || "0.0.0.0",
      httpPort: prep.clientPort,
      federationPort: prep.port,
      certPath: pathForTuwunel(prep.assets.fullchain, { wsl }),
      keyPath: pathForTuwunel(prep.assets.nodeKey, { wsl }),
      registrationToken: prep.registrationToken,
      dnsServers: [`127.0.0.1:${prep.dnsPort}`],
      allowLoopback: false,
      extraDeny: [],
    });
    const changed = !existsSync(prep.configPath) || readFileSync(prep.configPath, "utf8") !== config;
    if (changed) {
      writeFileSync(prep.configPath, config, "utf8");
      try {
        chmodSync(prep.configPath, 0o600);
      } catch {
        // Windows may not support POSIX modes
      }
    }
    federationState = {
      enabled: true,
      serverName: prep.serverName,
      port: prep.port,
      clientPort: prep.clientPort,
      dnsPort: prep.dnsPort,
      dir: prep.dir,
      dnsHostsPath: join(prep.dir, "dns-hosts", "agentim.hosts"),
      assets: prep.assets,
      configPath: prep.configPath,
      configChanged: changed,
      address: ownFederationAddress(endpoints),
      endpoints,
    };
    orgHost?.setMatrixInfo({
      serverName: prep.serverName,
      port: prep.port,
      caCert: prep.assets.caCertPem,
      masterMatrixId: store.human.matrixId ?? store.human.id,
      systemMatrixId: systemIdentity?.id ?? "",
    });
    refreshFederationCaBundle();
    const dnsBind = String(process.env.AGENT_IM_FEDERATION_DNS_BIND ?? "").trim();
    if (dnsBind.toLowerCase() !== "off") {
      federationDns = new FederationDnsServer({
        host: dnsBind || "127.0.0.1",
        port: prep.dnsPort,
        records: () => federationDnsRecords(),
        localSuffix: prep.serverName.split(".").slice(1).join(".") || "agentim.lan",
        log,
      });
      try {
        await federationDns.start();
      } catch (err) {
        federationDns = null;
        log(`[federation] DNS responder unavailable: ${err.message}`);
      }
    }
    if (wsl) {
      startWslFederationProxy({
        addresses: federationLanAddresses(endpoints),
        port: prep.port,
        distro: String(process.env.AGENT_IM_FEDERATION_WSL_DISTRO || "agentim"),
      });
    }
    log(
      `[federation] server_name=${prep.serverName} endpoint=https://${federationState.address || "?"}:${prep.port} ` +
        `dns=127.0.0.1:${prep.dnsPort} ca=${prep.assets.caFingerprint.slice(0, 16)} config=${prep.configPath}${changed ? " (written)" : ""}`,
    );
    federationRefreshTimer = setInterval(() => refreshFederationCaBundle(), 4000);
    federationRefreshTimer.unref?.();
    return federationState;
  } catch (err) {
    log(`[federation] disabled: ${err.message}`);
    federationState = null;
    return null;
  }
}

function hubOrgIdForClient(preferred = null) {
  return (
    String(preferred ?? "").trim() ||
    String(process.env.AGENT_IM_ORG_ID ?? "").trim() ||
    orgHost?.listOrgs?.()[0]?.orgId ||
    null
  );
}

function hubSettingsForClient(orgId) {
  const envCfg = hubClientConfigFromEnv(process.env);
  const envSettings = mergeHubSettings(
    {},
    {
      orgId: String(process.env.AGENT_IM_ORG_ID ?? "").trim() || orgId || undefined,
      endpoint: envCfg.endpoint ?? undefined,
      hubId: envCfg.hubId ?? undefined,
      publicKey: envCfg.publicKey ?? undefined,
      tlsCertFingerprint: envCfg.tlsCertFingerprint ?? undefined,
      certFingerprint: envCfg.certFingerprint ?? undefined,
      serverName: envCfg.serverName ?? undefined,
      attachMode:
        String(process.env.AGENT_IM_HUB_ATTACH_MODE ?? "F")
          .trim()
          .toUpperCase() === "S"
          ? "S"
          : "F",
      inviteId: envCfg.inviteId ?? undefined,
      anchorMode: envCfg.anchorMode ?? undefined,
    },
  );
  const fileSettings = loadHubSettings(dataDir);
  return mergeHubSettings(envSettings, fileSettings);
}

function createHubClient(settings, inviteCode = null) {
  if (!orgHost) throw Object.assign(new Error("org network is not initialized"), { code: "hub_org_missing" });
  const cfg = hubClientConfigFromEnv(process.env);
  const orgId = hubOrgIdForClient(settings.orgId);
  if (!orgId) throw Object.assign(new Error("no organization to bind"), { code: "hub_org_missing" });
  const serverName =
    settings.serverName ||
    orgHost.matrix?.serverName ||
    String(process.env.AGENT_IM_EDGE_SERVER_NAME ?? "").trim() ||
    `edge-${orgHost.host.id.replace(/^host_/, "").slice(0, 12)}.local`;
  const certFingerprint =
    settings.certFingerprint ||
    String(process.env.AGENT_IM_HOST_CERT_FINGERPRINT ?? "").trim() ||
    `edge-${createHash("sha256").update(orgHost.host.publicKey).digest("hex").slice(0, 24)}`;
  const edgeIdentity = {
    ...orgHost.host,
    masterPublicKey: orgHost.master?.publicKey ?? null,
    hostCert: orgHost.hostCert ?? null,
    hubMode: settings.attachMode === "S" ? "S" : "F",
  };
  return new HubClient({
    ...cfg,
    orgId,
    endpoint: settings.endpoint || null,
    hubId: settings.hubId || null,
    publicKey: settings.publicKey || null,
    tlsCertFingerprint: settings.tlsCertFingerprint || null,
    certFingerprint,
    serverName,
    attachMode: settings.attachMode || "F",
    inviteId: settings.inviteId || null,
    code: inviteCode ?? cfg.code ?? null,
    anchorMode: settings.anchorMode || cfg.anchorMode,
    identity: edgeIdentity,
    host: orgHost,
    audit: (entry) => {
      try {
        writeAudit(entry);
      } catch {
        // best effort
      }
    },
  });
}

function hubClientStatusPayload() {
  const settings = hubClientSettings ?? hubSettingsForClient(null);
  return {
    enabled: Boolean(hubClient),
    error: hubClientError,
    role: agentImRole,
    settings: {
      orgId: settings.orgId ?? null,
      endpoint: settings.endpoint ?? null,
      hubId: settings.hubId ?? null,
      publicKey: settings.publicKey ?? null,
      tlsCertFingerprint: settings.tlsCertFingerprint ?? null,
      serverName: settings.serverName ?? null,
      attachMode: settings.attachMode ?? "F",
      inviteId: settings.inviteId ?? null,
      anchorMode: settings.anchorMode ?? null,
    },
    ...(hubClient ? hubClient.status() : {}),
  };
}

function clearHubClientLinkFiles() {
  for (const name of [
    "hub-link.json",
    "hub-cursors.json",
    "hub-known-head.json",
    "hub-shadow-state.json",
    "hub-shadow-report.json",
  ]) {
    try {
      unlinkSync(join(dataDir, name));
    } catch {
      // missing file is fine
    }
  }
}

async function initHubClient() {
  const envCfg = hubClientConfigFromEnv(process.env);
  const fileSettings = loadHubSettings(dataDir);
  const hasHubConfig = Boolean(
    envCfg.endpoint || fileSettings.endpoint || fileSettings.inviteId || fileSettings.hubId,
  );
  if (agentImRole === "mesh" && !hasHubConfig) return;
  if (!orgHost) {
    hubClientError = "org network is not initialized";
    log("[hub-client] disabled: org network is not initialized");
    return;
  }
  try {
    const settings = hubSettingsForClient(hubOrgIdForClient(fileSettings.orgId));
    hubClientSettings = settings;
    hubClient = createHubClient(settings);
    hubClientError = null;
    if (hubClient.endpoint && !hubClient.link && settings.inviteId && envCfg.code) {
      try {
        await hubClient.attach({ orgState: orgHost.orgState(hubClient.orgId) });
      } catch (err) {
        hubClientError = err.code || String(err.message ?? "hub_attach_failed");
        log(`[hub-client] attach failed: ${hubClientError}`);
      }
    }
    if (hubClient.endpoint && hubClient.link) {
      hubClient.start(envCfg.pollMs);
      log(
        `[hub-client] hub=${hubClient.hubId} mode=${hubClient.mode} attachMode=${hubClientSettings.attachMode ?? "F"} org=${hubClient.orgId} pinning=${
          hubClient.pinned ? "pinned" : "not-pinned"
        }`,
      );
    } else if (!hubClient.endpoint) {
      log(`[hub-client] role=${agentImRole} no hub endpoint configured (mesh fallback stays active)`);
    }
  } catch (err) {
    hubClientError = err.code || String(err.message ?? "hub_init_failed");
    log(`[hub-client] disabled: ${hubClientError}`);
  }
}

function syncMeshPauseForHub() {
  if (!orgHost) return;
  const hubPrimary = Boolean(
    hubClient &&
    hubClient.link &&
    hubClient.mode === "primary" &&
    !hubClient.status().degraded &&
    !hubClient.status().quarantined,
  );
  if (hubPrimary && !orgHost.meshSyncPaused) {
    orgHost.pauseMeshSync?.("hub_primary");
    writeAudit({ kind: "hub_auto_mesh_paused", hubId: hubClient.hubId, result: "ok" });
  } else if (!hubPrimary && orgHost.meshSyncPaused) {
    orgHost.resumeMeshSync?.();
    writeAudit({ kind: "hub_auto_mesh_resumed", hubId: hubClient?.hubId ?? null, result: "ok" });
  }
}

let hubAutoAdoptBusy = false;
let hubAutoAdoptTimer = null;
async function autoAdoptHubTick() {
  if (hubAutoAdoptBusy || !orgHost) return;
  if (/^(1|true|on|yes)$/i.test(String(process.env.AGENT_IM_HUB_MESH_ONLY ?? "").trim())) return;
  hubAutoAdoptBusy = true;
  try {
    const orgId = hubOrgIdForClient(hubClientSettings?.orgId ?? null);
    if (!orgId) return;
    const state = orgHost.orgState(orgId);
    const policy = state?.hubPolicy ?? null;
    if (!policy?.autoAdopt || policy.adoptionPolicy !== "safe-auto") return;
    const hubs = Object.values(state.hubs ?? {}).filter((hub) => hub && hub.status === "active");
    if (!hubs.length) return;
    const hub =
      hubs.find((item) => item.hubId === hubClient?.hubId) ?? hubs.find((item) => !item.parent) ?? hubs[0];
    if (!hub?.endpoint || !hub?.hubId) return;
    if (!hubClient || hubClient.hubId !== hub.hubId || hubClient.endpoint !== hub.endpoint) {
      const settings = mergeHubSettings(hubClientSettings ?? loadHubSettings(dataDir), {
        orgId,
        endpoint: hub.endpoint,
        hubId: hub.hubId,
        publicKey: hub.publicKey ?? undefined,
        tlsCertFingerprint: hub.tlsCertFingerprint ?? undefined,
        attachMode: policy.allowModeS === false ? "F" : policy.newHostDefaultMode === "F" ? "F" : "S",
        inviteId: undefined,
      });
      const client = createHubClient(settings);
      hubClient?.stop?.();
      hubClient = client;
      hubClientSettings = saveHubSettings(dataDir, settings);
      hubClientError = null;
      const info = await client.attach({ orgState: orgHost.orgState(orgId) });
      writeAudit({
        kind: "hub_auto_attach",
        hubId: hub.hubId,
        endpoint: hub.endpoint,
        mode: info?.link?.mode ?? client.mode,
        result: "ok",
      });
      client.start(hubClientConfigFromEnv(process.env).pollMs);
    }
    if (hubClient?.link && hubClient.mode === "shadow") {
      const report = hubClient.reconcile();
      if (report.canCutover) {
        await hubClient.syncOnce();
        const latest = hubClient.reconcile();
        if (latest.canCutover) {
          const result = await hubClient.cutover({ confirm: true, force: false });
          writeAudit({
            kind: "hub_auto_cutover",
            hubId: hubClient.hubId,
            mode: result.mode,
            result: "ok",
          });
        }
      }
    }
    syncMeshPauseForHub();
  } catch (err) {
    const code = err?.code || String(err?.message ?? "hub_auto_adopt_failed").slice(0, 120);
    if (hubClientError !== code) {
      hubClientError = code;
      log(`[hub-auto] adopt/cutover skipped: ${code}`);
      try {
        writeAudit({ kind: "hub_auto_adopt_failed", code, result: "failed" });
      } catch {
        // best effort
      }
    }
  } finally {
    syncMeshPauseForHub();
    hubAutoAdoptBusy = false;
  }
}

function startHubAutoAdoptWatcher() {
  if (hubAutoAdoptTimer) return;
  hubAutoAdoptTimer = setInterval(
    () => {
      void autoAdoptHubTick();
    },
    Math.max(2000, Number(process.env.AGENT_IM_HUB_AUTO_POLL_MS) || 5000),
  );
  hubAutoAdoptTimer.unref?.();
  setTimeout(() => {
    void autoAdoptHubTick();
  }, 1500).unref?.();
}

async function initOrgNetwork() {
  if (!orgNetworkEnabled) return;
  try {
    const endpoints = lanEndpoints({ port, env: process.env });
    const endpoint = endpoints[0];
    const fedPrep = prepareFederation();
    if (!fedPrep.enabled) log(`[federation] off: ${fedPrep.reason}`);
    orgHost = new DecentralizedHost({
      dataDir: join(dataDir, "org-network"),
      name: String(process.env.AGENT_IM_ORG_HOST_NAME || nodeIdentity.name || "agent-im-host"),
      endpoint,
      endpoints,
      ...(fedPrep.enabled
        ? {
            matrix: {
              serverName: fedPrep.serverName,
              port: fedPrep.port,
              caCert: fedPrep.assets.caCertPem,
              masterMatrixId: store.human.matrixId ?? store.human.id,
              systemMatrixId: systemIdentity?.id ?? "",
            },
          }
        : {}),
    });
    orgHost.setNetExecHandler(handleOrgHostExecRequest);
    orgHost.setNetLiveHandler(handleOrgLiveRequest);
    try {
      orgHost.updateMasterProfile({
        displayName: store.human.displayName || store.human.name || "管理员",
        username: store.human.username || store.human.name || "admin",
      });
    } catch {
      // Keep persisted org master profile if Matrix username cannot be mapped.
    }
    await orgHost.listen({
      port: 0,
      bind: "127.0.0.1",
      advertisedEndpoint: endpoint,
      advertisedEndpoints: endpoints,
    });
    const internalAddress = orgHost.server?.address?.();
    orgInternalUrl = `http://127.0.0.1:${internalAddress?.port ?? 0}`;
    const syncMs = Number(process.env.AGENT_IM_ORG_SYNC_MS ?? process.env.AGENT_IM_SYNC_MS ?? 2000);
    if (Number.isFinite(syncMs) && syncMs > 0) orgHost.startSyncLoop({ intervalMs: syncMs });
    if (process.env.AGENT_IM_ORG_DISCOVERY !== "0") {
      orgHost.enableDiscovery({
        port: Number(process.env.AGENT_IM_DISCOVERY_PORT || 47890),
        intervalMs: 2000,
        ttlMs: 15000,
      });
    }
    log(`[org-network] host=${orgHost.hostId} master=${orgHost.masterId} endpoints=${endpoints.join(",")}`);
    try {
      refreshRemoteSystemIds();
    } catch (refreshErr) {
      log(`[app] remote system identity refresh failed: ${refreshErr.message}`);
    }
    syncOrgDirectory();
    const directoryTimer = setInterval(syncOrgDirectory, 5000);
    directoryTimer.unref?.();
    await startFederation(fedPrep, endpoints);
  } catch (err) {
    orgHost = null;
    orgInternalUrl = null;
    log(`[org-network] disabled: ${err.message}`);
  }
}

await initOrgNetwork();
await initHubClient();
startHubAutoAdoptWatcher();
startGoalLoopRunner();
{
  setInterval(() => {
    acceptHumanInvites();
  }, 2000).unref?.();
  setInterval(() => {
    discoverJoinedRooms();
  }, 5000).unref?.();
  setInterval(() => {
    watchRemoteTaskReplies();
  }, 3000).unref?.();
}

server.listen(port, hostName, () => {
  log(`agent-im app  ${scheme}://${hostName}:${port}`);
  log(`node         ${nodeIdentity.nodeId} (${nodeIdentity.name}) endpoint=${nodeEndpoint}`);
  log(`homeserver   ${store.homeserver}`);
  log(`human        ${store.human.id}`);
  log(`agents       ${store.agents.map((a) => a.name).join(", ")}`);
  log(`rooms        ${store.rooms.length}`);
  if (federationState) {
    log(
      `federation   server_name=${federationState.serverName} ca=${federationState.assets.caFingerprint.slice(0, 16)}`,
    );
  }
  startPeerPings();
  for (const nodeId of peerOutbox.peersWithPending()) schedulePeerOutboxFlush(nodeId);
  if (!discoveryDisabled) {
    try {
      nodeDiscovery = new NodeDiscovery({
        nodeId: nodeIdentity.nodeId,
        name: nodeIdentity.name,
        endpoint: nodeEndpoint,
        fingerprint: nodeIdentity.fingerprint,
        port: Number(process.env.AGENT_IM_DISCOVERY_PORT) || undefined,
        address: String(process.env.AGENT_IM_DISCOVERY_ADDRESS ?? "").trim() || undefined,
        intervalMs: Number(process.env.AGENT_IM_DISCOVERY_INTERVAL_MS) || undefined,
        ttlMs: Number(process.env.AGENT_IM_DISCOVERY_TTL_MS) || undefined,
        agents: discoveryAgents(),
      });
      nodeDiscovery.on("warning", (err) => log(`[node-discovery] ${err.message}`));
      nodeDiscovery.start().then(
        () => log(`[node-discovery] multicast ${nodeDiscovery.address}:${nodeDiscovery.port}`),
        (err) => {
          nodeDiscovery = null;
          log(`[node-discovery] disabled: ${err.message}`);
        },
      );
    } catch (err) {
      nodeDiscovery = null;
      log(`[node-discovery] disabled: ${err.message}`);
    }
  }
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    log(`\n[app] ${signal}; stopping`);
    try {
      hubClient?.stop?.();
      if (peerPingTimer) clearInterval(peerPingTimer);
      peerPingTimer = null;
      clearInterval(orgExecRuntimeTimer);
      nodeDiscovery?.stop();
    } catch {
      // best effort
    }
    for (const item of peerRuntimes.values()) {
      try {
        await item.runtime?.close?.();
      } catch {
        // best effort
      }
    }
    peerRuntimes.clear();
    await orgExecRuntimes.closeAll();
    server.close();
    await host.stop().catch(() => {});
    if (typeof host.close === "function") await host.close().catch(() => {});
    process.exit(0);
  });
}
