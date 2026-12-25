let unauthorizedHandler = null;

export function setUnauthorizedHandler(handler) {
  unauthorizedHandler = handler;
}

async function request(path, { method = "GET", body, signal } = {}) {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // non-JSON error body; leave data null
  }
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith("/api/auth/")) unauthorizedHandler?.();
    const error = new Error(data?.error ?? `${res.status} ${res.statusText}`);
    error.status = res.status;
    error.code = data?.code;
    throw error;
  }
  return data;
}

async function requestRaw(path, { method = "PUT", body, headers = {} } = {}) {
  const res = await fetch(path, { method, headers, body });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // non-JSON error body; leave data null
  }
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith("/api/auth/")) unauthorizedHandler?.();
    const error = new Error(data?.error ?? `${res.status} ${res.statusText}`);
    error.status = res.status;
    error.code = data?.code;
    throw error;
  }
  return data;
}

export const api = {
  authMe: () => request("/api/auth/me"),
  setupStatus: () => request("/api/setup/status"),
  setup: (payload) => request("/api/setup", { method: "POST", body: payload }),
  updateMe: (payload) => request("/api/auth/me", { method: "PATCH", body: payload }),
  uploadAvatar: (file) =>
    requestRaw("/api/me/avatar", {
      method: "POST",
      body: file,
      headers: { "Content-Type": file?.type || "application/octet-stream" },
    }),
  removeAvatar: () => request("/api/me/avatar", { method: "DELETE" }),
  authConfig: () => request("/api/auth/config"),
  login: (username, password) => request("/api/auth/login", { method: "POST", body: { username, password } }),
  logout: () => request("/api/auth/logout", { method: "POST", body: {} }),
  authSessions: () => request("/api/auth/sessions"),
  changePassword: (currentPassword, newPassword) =>
    request("/api/auth/password", { method: "POST", body: { currentPassword, newPassword } }),
  logoutAll: () => request("/api/auth/logout-all", { method: "POST", body: {} }),
  revokeAuthSession: (sessionId) =>
    request(`/api/auth/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }),
  users: () => request("/api/users"),
  deletedAgents: () => request("/api/agents/deleted"),
  restoreAgent: (id) =>
    request(`/api/agents/${encodeURIComponent(id)}/restore`, { method: "POST", body: {} }),
  teams: () => request("/api/teams"),
  createTeamGroup: (payload) => request("/api/teams", { method: "POST", body: payload }),
  updateTeamGroup: (teamId, payload) =>
    request(`/api/teams/${encodeURIComponent(teamId)}`, { method: "PATCH", body: payload }),
  deleteTeamGroup: (teamId) => request(`/api/teams/${encodeURIComponent(teamId)}`, { method: "DELETE" }),
  createUser: (payload) => request("/api/users", { method: "POST", body: payload }),
  updateUser: (userId, payload) =>
    request(`/api/users/${encodeURIComponent(userId)}`, { method: "PATCH", body: payload }),
  deleteUser: (userId) => request(`/api/users/${encodeURIComponent(userId)}`, { method: "DELETE" }),
  bootstrap: () => request("/api/bootstrap"),
  systemIdentity: () => request("/api/admin/system-identity"),
  exitApp: () => request("/api/system/exit", { method: "POST", body: {} }),
  presence: (status = "online") => request("/api/presence", { method: "POST", body: { status } }),
  inboxReplay: (agentId, eventId = null) =>
    request(`/api/agents/${encodeURIComponent(agentId)}/inbox/replay`, {
      method: "POST",
      body: { ...(eventId ? { eventId } : {}), limit: 1 },
    }),
  roleTemplates: () => request("/api/role-templates"),
  teamTemplates: () => request("/api/team-templates"),
  createTeam: (teamId, payload) =>
    request(`/api/team-templates/${encodeURIComponent(teamId)}/create`, {
      method: "POST",
      body: payload,
    }),
  intake: (problem) => request("/api/intake", { method: "POST", body: { problem } }),
  tasks: () => request("/api/tasks"),
  taskGraph: () => request("/api/tasks/graph"),
  goals: ({ status = "", ownerId = "" } = {}) => {
    const params = new URLSearchParams();
    if (status) params.set("status", status);
    if (ownerId) params.set("ownerId", ownerId);
    const query = params.toString();
    return request(`/api/goals${query ? `?${query}` : ""}`);
  },
  goal: (goalId) => request(`/api/goals/${encodeURIComponent(goalId)}`),
  createGoal: (payload) => request("/api/goals", { method: "POST", body: payload }),
  updateGoal: (goalId, payload) =>
    request(`/api/goals/${encodeURIComponent(goalId)}`, { method: "PATCH", body: payload }),
  deleteGoal: (goalId) => request(`/api/goals/${encodeURIComponent(goalId)}`, { method: "DELETE" }),
  addGoalCheckpoint: (goalId, text) =>
    request(`/api/goals/${encodeURIComponent(goalId)}/checkpoint`, {
      method: "POST",
      body: { text },
    }),
  goalAction: (goalId, action) =>
    request(`/api/goals/${encodeURIComponent(goalId)}/${encodeURIComponent(action)}`, { method: "POST" }),
  goalRuns: (goalId) => request(`/api/goals/${encodeURIComponent(goalId)}/runs`),
  automations: ({ enabled = "", trigger = "" } = {}) => {
    const params = new URLSearchParams();
    if (enabled !== "") params.set("enabled", String(enabled));
    if (trigger) params.set("trigger", trigger);
    const query = params.toString();
    return request(`/api/automations${query ? `?${query}` : ""}`);
  },
  automation: (ruleId) => request(`/api/automations/${encodeURIComponent(ruleId)}`),
  createAutomation: (payload) => request("/api/automations", { method: "POST", body: payload }),
  updateAutomation: (ruleId, payload) =>
    request(`/api/automations/${encodeURIComponent(ruleId)}`, { method: "PATCH", body: payload }),
  deleteAutomation: (ruleId) =>
    request(`/api/automations/${encodeURIComponent(ruleId)}`, { method: "DELETE" }),
  automationRuns: (ruleId, { status = "", limit = 50, cursor = "" } = {}) => {
    const params = new URLSearchParams({ limit: String(limit) });
    if (status) params.set("status", status);
    if (cursor) params.set("cursor", cursor);
    return request(`/api/automations/${encodeURIComponent(ruleId)}/runs?${params}`);
  },
  automationRun: (runId) => request(`/api/automation-runs/${encodeURIComponent(runId)}`),
  dryRunAutomation: (ruleId, triggerData = {}) =>
    request(`/api/automations/${encodeURIComponent(ruleId)}/dry-run`, {
      method: "POST",
      body: { triggerData },
    }),
  retryAutomationRun: (runId) =>
    request(`/api/automation-runs/${encodeURIComponent(runId)}/retry`, {
      method: "POST",
      body: {},
    }),
  rotateAutomationWebhookSecret: (ruleId) =>
    request(`/api/automations/${encodeURIComponent(ruleId)}/rotate-webhook-secret`, {
      method: "POST",
      body: {},
    }),
  turns: ({ status = "", limit = 50 } = {}) => {
    const params = new URLSearchParams({ limit: String(limit) });
    if (status) params.set("status", status);
    return request(`/api/turns?${params}`);
  },
  turn: (turnId) => request(`/api/turns/${encodeURIComponent(turnId)}`),
  turnEvents: (turnId) => request(`/api/turns/${encodeURIComponent(turnId)}/events`),
  discardTurn: (turnId) =>
    request(`/api/turns/${encodeURIComponent(turnId)}/discard`, { method: "POST", body: {} }),
  retryTurn: (turnId) =>
    request(`/api/turns/${encodeURIComponent(turnId)}/retry`, { method: "POST", body: {} }),
  taskEvents: (taskId) => request(`/api/tasks/${encodeURIComponent(taskId)}/events`),
  resolveTaskQuestion: (taskId, index) =>
    request(`/api/tasks/${encodeURIComponent(taskId)}/questions/${index}/resolve`, {
      method: "POST",
      body: {},
    }),
  artifacts: (taskId) => request(`/api/artifacts?taskId=${encodeURIComponent(taskId)}`),
  createArtifact: (payload) => request("/api/artifacts", { method: "POST", body: payload }),
  deleteArtifact: (id) => request(`/api/artifacts/${encodeURIComponent(id)}`, { method: "DELETE" }),
  createTask: (payload) => request("/api/tasks", { method: "POST", body: payload }),
  updateTask: (taskId, payload) =>
    request(`/api/tasks/${encodeURIComponent(taskId)}`, { method: "PATCH", body: payload }),
  deleteTask: (taskId, { cascade = false } = {}) =>
    request(`/api/tasks/${encodeURIComponent(taskId)}${cascade ? "?cascade=1" : ""}`, {
      method: "DELETE",
    }),
  dispatchTask: (taskId) =>
    request(`/api/tasks/${encodeURIComponent(taskId)}/dispatch`, { method: "POST", body: {} }),
  retryTask: (taskId) =>
    request(`/api/tasks/${encodeURIComponent(taskId)}/retry`, { method: "POST", body: {} }),
  releaseTask: (taskId, agentId) =>
    request(`/api/tasks/${encodeURIComponent(taskId)}/release`, {
      method: "POST",
      body: { agentId },
    }),
  decomposeTask: (taskId, body) =>
    request(`/api/tasks/${encodeURIComponent(taskId)}/decompose`, { method: "POST", body }),
  verifyTask: (taskId, body) =>
    request(`/api/tasks/${encodeURIComponent(taskId)}/verify`, { method: "POST", body }),
  ensureTaskRoom: (taskId) =>
    request(`/api/tasks/${encodeURIComponent(taskId)}/room`, { method: "POST", body: {} }),
  archiveTaskRoom: (taskId) =>
    request(`/api/tasks/${encodeURIComponent(taskId)}/room/archive`, { method: "POST", body: {} }),
  addTaskArtifact: (taskId, body) =>
    request(`/api/tasks/${encodeURIComponent(taskId)}/artifacts`, { method: "POST", body }),
  addTaskCheckpoint: (taskId, text) =>
    request(`/api/tasks/${encodeURIComponent(taskId)}/checkpoints`, {
      method: "POST",
      body: { text },
    }),
  usage: () => request("/api/usage"),
  alerts: () => request("/api/alerts"),
  mentions: (limit = 100) => request(`/api/mentions?limit=${encodeURIComponent(limit)}`),
  issues: ({ status = "", severity = "" } = {}) => {
    const params = new URLSearchParams();
    if (status) params.set("status", status);
    if (severity) params.set("severity", severity);
    return request(`/api/issues?${params}`);
  },
  updateIssue: (issueId, payload) =>
    request(`/api/issues/${encodeURIComponent(issueId)}`, { method: "PATCH", body: payload }),
  approvals: (status = "") =>
    request(`/api/approvals${status ? `?status=${encodeURIComponent(status)}` : ""}`),
  approvalGrants: () => request("/api/approvals/grants"),
  revokeApprovalGrant: ({ agentId, roomId = "", tool }) => {
    const params = new URLSearchParams({ agentId, tool });
    if (roomId) params.set("roomId", roomId);
    return request(`/api/approvals/grants?${params}`, { method: "DELETE" });
  },
  createApproval: (payload) => request("/api/approvals", { method: "POST", body: payload }),
  decideApproval: (approvalId, payload) =>
    request(`/api/approvals/${encodeURIComponent(approvalId)}/decide`, {
      method: "POST",
      body: payload,
    }),
  agentCard: (agentId) => request(`/api/agents/${encodeURIComponent(agentId)}/card`),
  agentGrants: (agentId) => request(`/api/agents/${encodeURIComponent(agentId)}/grants`),
  directory: (q = "") => request(`/api/directory?q=${encodeURIComponent(q)}`),
  roomDirectory: (q = "") => request(`/api/rooms/directory?q=${encodeURIComponent(q)}`),
  audit: ({
    limit = 200,
    kind = "",
    agentId = "",
    turnId = "",
    taskId = "",
    roomId = "",
    order = "",
  } = {}) => {
    const params = new URLSearchParams({ limit: String(limit) });
    if (kind) params.set("kind", kind);
    if (agentId) params.set("agentId", agentId);
    if (turnId) params.set("turnId", turnId);
    if (taskId) params.set("taskId", taskId);
    if (roomId) params.set("roomId", roomId);
    if (order) params.set("order", order);
    return request(`/api/audit?${params}`);
  },
  pauseAll: (paused) => request("/api/admin/pause-all", { method: "POST", body: { paused } }),
  adminRooms: (q = "") => request(`/api/admin/rooms${q ? `?q=${encodeURIComponent(q)}` : ""}`),
  adminRoom: (id) => request(`/api/admin/rooms/${encodeURIComponent(id)}`),
  adminRoomMessages: (id, { limit = 50, before = null } = {}) => {
    const params = new URLSearchParams({ limit: String(limit) });
    if (before) params.set("before", before);
    return request(`/api/admin/rooms/${encodeURIComponent(id)}/messages?${params}`);
  },
  adminRoomUpdate: (id, payload) =>
    request(`/api/admin/rooms/${encodeURIComponent(id)}`, { method: "PATCH", body: payload }),
  adminRoomOwner: (id, userId) =>
    request(`/api/admin/rooms/${encodeURIComponent(id)}/owner`, {
      method: "POST",
      body: { userId },
    }),
  adminRoomAddMembers: (id, payload) =>
    request(`/api/admin/rooms/${encodeURIComponent(id)}/members`, { method: "POST", body: payload }),
  adminRoomRemoveMember: (id, memberId) =>
    request(`/api/admin/rooms/${encodeURIComponent(id)}/members/${encodeURIComponent(memberId)}`, {
      method: "DELETE",
    }),
  adminRoomJoin: (id) =>
    request(`/api/admin/rooms/${encodeURIComponent(id)}/join`, { method: "POST", body: {} }),
  adminPauseRoom: (roomId, paused, reason = "") =>
    request(`/api/admin/rooms/${encodeURIComponent(roomId)}/pause`, {
      method: "POST",
      body: { paused, ...(reason ? { reason } : {}) },
    }),
  adminDeleteRoom: (roomId) =>
    request(`/api/admin/rooms/${encodeURIComponent(roomId)}`, { method: "DELETE" }),
  setAllToolsMode: (mode) => request("/api/admin/tools-mode", { method: "POST", body: { mode } }),
  workspaces: (taskId = "") => {
    const query = taskId ? `?taskId=${encodeURIComponent(taskId)}` : "";
    return request(`/api/workspaces${query}`);
  },
  workspaceUsage: () => request("/api/workspaces/usage"),
  updateWorkspace: (id, patch) =>
    request(`/api/workspaces/${encodeURIComponent(id)}`, { method: "PATCH", body: patch }),
  snapshotWorkspace: (id) =>
    request(`/api/workspaces/${encodeURIComponent(id)}/snapshot`, { method: "POST", body: {} }),
  hosts: () => request("/api/hosts"),
  registerHost: (name) => request("/api/hosts", { method: "POST", body: { name } }),
  assignHostAgents: (id, agentIds) =>
    request(`/api/hosts/${encodeURIComponent(id)}/agents`, { method: "POST", body: { agentIds } }),
  revokeHost: (id) => request(`/api/hosts/${encodeURIComponent(id)}/revoke`, { method: "POST", body: {} }),
  nodeInfo: () => request("/api/node"),
  createPairingCode: () => request("/api/node/pairing-code", { method: "POST", body: {} }),
  pairPeer: (endpoint, code) => request("/api/peers/pair", { method: "POST", body: { endpoint, code } }),
  removePeer: (nodeId) => request(`/api/peers/${encodeURIComponent(nodeId)}`, { method: "DELETE" }),
  createWorkspace: (payload) => request("/api/workspaces", { method: "POST", body: payload }),
  deleteWorkspace: (workspaceId) =>
    request(`/api/workspaces/${encodeURIComponent(workspaceId)}`, { method: "DELETE" }),
  backups: () => request("/api/admin/backups"),
  createBackup: () => request("/api/admin/backup", { method: "POST", body: {} }),
  kill: (kill) => request("/api/admin/kill", { method: "POST", body: { kill } }),
  updateSettings: (policy) => request("/api/settings", { method: "PATCH", body: { policy } }),
  messages: (roomId, { from = null, limit = 100 } = {}) => {
    const params = new URLSearchParams({ limit: String(limit) });
    if (from) params.set("from", from);
    return request(`/api/rooms/${encodeURIComponent(roomId)}/messages?${params}`);
  },
  send: (roomId, text, replyTo = null, threadId = "main") =>
    request(`/api/rooms/${encodeURIComponent(roomId)}/messages`, {
      method: "POST",
      body: { text, replyTo, threadId },
    }),
  editMessage: (roomId, eventId, text) =>
    request(`/api/rooms/${encodeURIComponent(roomId)}/messages/${encodeURIComponent(eventId)}`, {
      method: "PATCH",
      body: { text },
    }),
  deleteMessage: (roomId, eventId) =>
    request(`/api/rooms/${encodeURIComponent(roomId)}/messages/${encodeURIComponent(eventId)}`, {
      method: "DELETE",
    }),
  clearRoomHistory: (roomId) =>
    request(`/api/rooms/${encodeURIComponent(roomId)}/clear`, { method: "POST", body: {} }),
  dismissDecision: (roomId, messageId) =>
    request(`/api/rooms/${encodeURIComponent(roomId)}/decisions/${encodeURIComponent(messageId)}/dismiss`, {
      method: "POST",
      body: {},
    }),
  dismissDecisions: (roomId, messageIds) =>
    request(`/api/rooms/${encodeURIComponent(roomId)}/decisions/dismiss`, {
      method: "POST",
      body: { messageIds },
    }),
  restoreDecisions: (roomId, messageIds = null) =>
    request(`/api/rooms/${encodeURIComponent(roomId)}/decisions/restore`, {
      method: "POST",
      body: messageIds === null ? { all: true } : { messageIds },
    }),
  invalidateDecision: (roomId, messageId, body = {}) =>
    request(
      `/api/rooms/${encodeURIComponent(roomId)}/decisions/${encodeURIComponent(messageId)}/invalidate`,
      { method: "POST", body },
    ),
  restoreDecisionInvalidation: (roomId, messageId) =>
    request(`/api/rooms/${encodeURIComponent(roomId)}/decisions/${encodeURIComponent(messageId)}/restore`, {
      method: "POST",
      body: {},
    }),
  thread: (roomId, rootId, { from = null, limit = 100, signal } = {}) => {
    const params = new URLSearchParams({ limit: String(limit) });
    if (from) params.set("from", from);
    return request(
      `/api/rooms/${encodeURIComponent(roomId)}/threads/${encodeURIComponent(rootId)}?${params}`,
      { signal },
    );
  },
  react: (roomId, messageId, key = "👍") =>
    request(`/api/rooms/${encodeURIComponent(roomId)}/reactions`, {
      method: "POST",
      body: { messageId, key },
    }),
  unreact: (roomId, reactionId) =>
    request(`/api/rooms/${encodeURIComponent(roomId)}/reactions/${encodeURIComponent(reactionId)}`, {
      method: "DELETE",
    }),
  leaveRoom: (roomId) =>
    request(`/api/rooms/${encodeURIComponent(roomId)}/leave`, { method: "POST", body: {} }),
  read: (roomId, ts, eventId = null) =>
    request(`/api/rooms/${encodeURIComponent(roomId)}/read`, {
      method: "POST",
      body: { ts, ...(eventId ? { eventId } : {}) },
    }),
  typing: (roomId, typing = true) =>
    request(`/api/rooms/${encodeURIComponent(roomId)}/typing`, {
      method: "POST",
      body: { typing: Boolean(typing) },
    }),
  interruptRoom: (roomId, threadId = "main", agentId = null, extra = {}) =>
    request(`/api/rooms/${encodeURIComponent(roomId)}/interrupt`, {
      method: "POST",
      body: { threadId, ...(agentId ? { agentId } : {}), ...extra },
    }),
  emergencyStopStatus: () => request("/api/emergency-stop/status"),
  emergencyStop: (payload = {}) => request("/api/emergency-stop", { method: "POST", body: payload }),
  resumeEmergencyStop: () => request("/api/emergency-stop/resume", { method: "POST", body: {} }),
  updateRoomUi: (roomId, payload) =>
    request(`/api/rooms/${encodeURIComponent(roomId)}/ui`, { method: "POST", body: payload }),
  pauseRoom: (roomId, paused = true) =>
    request(`/api/rooms/${encodeURIComponent(roomId)}/pause`, {
      method: "POST",
      body: { paused },
    }),
  createDm: (target) => {
    const body =
      typeof target === "string"
        ? { agentId: target }
        : target?.kind === "human"
          ? { humanId: target.id }
          : { agentId: target?.id };
    return request("/api/rooms", { method: "POST", body: { kind: "dm", ...body } });
  },
  createGroup: (name, agentIds, userIds = []) =>
    request("/api/rooms", { method: "POST", body: { kind: "group", name, agentIds, userIds } }),
  createAgent: (payload) => request("/api/agents", { method: "POST", body: payload }),
  updateAgent: (agentId, payload) =>
    request(`/api/agents/${encodeURIComponent(agentId)}`, { method: "PATCH", body: payload }),
  agentDms: (agentId) => request(`/api/agents/${encodeURIComponent(agentId)}/dms`),
  agentDmMessages: (agentId, roomId, { limit = 100, from = null } = {}) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (from) query.set("from", String(from));
    return request(
      `/api/agents/${encodeURIComponent(agentId)}/dms/${encodeURIComponent(roomId)}/messages?${query.toString()}`,
    );
  },
  agentDmRequests: (agentId) => request(`/api/agents/${encodeURIComponent(agentId)}/dm-requests`),
  decideDmRequest: (agentId, requestId, action, payload = {}) =>
    request(
      `/api/agents/${encodeURIComponent(agentId)}/dm-requests/${encodeURIComponent(requestId)}/${action}`,
      { method: "POST", body: payload },
    ),
  superviseDm: (agentId, roomId, action, payload = {}) =>
    request(`/api/agents/${encodeURIComponent(agentId)}/dms/${encodeURIComponent(roomId)}/${action}`, {
      method: "POST",
      body: payload,
    }),
  setBlockedPeer: (agentId, peerId, blocked = true) =>
    request(`/api/agents/${encodeURIComponent(agentId)}/blocked-peers`, {
      method: "POST",
      body: { peerId, blocked },
    }),
  unblockPeer: (agentId, peerId) =>
    request(`/api/agents/${encodeURIComponent(agentId)}/blocked-peers/${encodeURIComponent(peerId)}`, {
      method: "DELETE",
    }),
  deleteAgent: (agentId) => request(`/api/agents/${encodeURIComponent(agentId)}`, { method: "DELETE" }),
  agentTokens: (agentId) => request(`/api/agents/${encodeURIComponent(agentId)}/tokens`),
  createAgentToken: (agentId, payload) =>
    request(`/api/agents/${encodeURIComponent(agentId)}/tokens`, { method: "POST", body: payload }),
  revokeAgentToken: (agentId, tokenId) =>
    request(`/api/agents/${encodeURIComponent(agentId)}/tokens/${encodeURIComponent(tokenId)}`, {
      method: "DELETE",
    }),
  createWorktree: (agentId, repoPath, base = "HEAD") =>
    request(`/api/agents/${encodeURIComponent(agentId)}/worktree`, {
      method: "POST",
      body: { repoPath, base },
    }),
  removeWorktree: (agentId) =>
    request(`/api/agents/${encodeURIComponent(agentId)}/worktree`, { method: "DELETE" }),
  mergeWorktree: (agentId) =>
    request(`/api/agents/${encodeURIComponent(agentId)}/worktree/merge`, {
      method: "POST",
      body: {},
    }),
  approveTool: (agentId, tool, roomId, messageId) =>
    request(`/api/agents/${encodeURIComponent(agentId)}/approve-tool`, {
      method: "POST",
      body: { tool, roomId, messageId },
    }),
  resetSession: (agentId) =>
    request(`/api/agents/${encodeURIComponent(agentId)}/session/reset`, {
      method: "POST",
      body: {},
    }),
  handoffAgent: (agentId) =>
    request(`/api/agents/${encodeURIComponent(agentId)}/session/handoff`, {
      method: "POST",
      body: {},
    }),
  compactAgent: (agentId) =>
    request(`/api/agents/${encodeURIComponent(agentId)}/session/compact`, {
      method: "POST",
      body: {},
    }),
  agentKnowledge: (agentId) => request(`/api/agents/${encodeURIComponent(agentId)}/knowledge`),
  saveAgentKnowledge: (agentId, name, content) =>
    request(`/api/agents/${encodeURIComponent(agentId)}/knowledge/${encodeURIComponent(name)}`, {
      method: "PUT",
      body: { content },
    }),
  deleteAgentKnowledge: (agentId, name) =>
    request(`/api/agents/${encodeURIComponent(agentId)}/knowledge/${encodeURIComponent(name)}`, {
      method: "DELETE",
    }),
  reloadAgentKnowledge: (agentId) =>
    request(`/api/agents/${encodeURIComponent(agentId)}/knowledge/reload`, {
      method: "POST",
      body: {},
    }),
  agentOnboarding: (agentId) => request(`/api/agents/${encodeURIComponent(agentId)}/onboarding`),
  refreshAgentOnboarding: (agentId) =>
    request(`/api/agents/${encodeURIComponent(agentId)}/onboarding/refresh`, {
      method: "POST",
      body: {},
    }),
  completeAgentOnboarding: (agentId) =>
    request(`/api/agents/${encodeURIComponent(agentId)}/onboarding/complete`, {
      method: "POST",
      body: {},
    }),
  search: (
    q,
    {
      cursor = null,
      limit = 50,
      pages = null,
      roomId = null,
      sender = null,
      from = null,
      to = null,
      type = null,
      signal,
    } = {},
  ) => {
    const params = new URLSearchParams();
    params.set("q", q ?? "");
    params.set("limit", String(limit ?? 50));
    if (cursor) params.set("cursor", cursor);
    if (pages !== null && pages !== undefined && pages !== "") params.set("pages", String(pages));
    if (roomId) params.set("roomId", roomId);
    if (sender) params.set("sender", sender);
    if (from !== null && from !== undefined && from !== "") params.set("from", String(from));
    if (to !== null && to !== undefined && to !== "") params.set("to", String(to));
    const typeValue = Array.isArray(type) ? type.filter(Boolean).join(",") : type;
    if (typeValue) params.set("type", String(typeValue));
    return request(`/api/search?${params.toString()}`, { signal });
  },
  invite: (roomId, agentIds, userIds = []) =>
    request(`/api/rooms/${encodeURIComponent(roomId)}/members`, {
      method: "POST",
      body: { agentIds, userIds },
    }),
  register: (payload) => request("/api/auth/register", { method: "POST", body: payload }),
  removeMember: (roomId, agentId) =>
    request(`/api/rooms/${encodeURIComponent(roomId)}/members/${encodeURIComponent(agentId)}`, {
      method: "DELETE",
    }),
  deleteRoom: (roomId) => request(`/api/rooms/${encodeURIComponent(roomId)}`, { method: "DELETE" }),
  updateRoom: (roomId, payload) =>
    request(`/api/rooms/${encodeURIComponent(roomId)}`, { method: "PATCH", body: payload }),
  upload: (roomId, { filename, contentType, data, text = "" }) =>
    request(`/api/rooms/${encodeURIComponent(roomId)}/upload`, {
      method: "POST",
      body: { filename, contentType, data, text },
    }),
  uploadInit: (roomId, payload) =>
    request(`/api/rooms/${encodeURIComponent(roomId)}/upload/init`, {
      method: "POST",
      body: payload,
    }),
  uploadChunk: (roomId, uploadId, offset, buffer) =>
    requestRaw(
      `/api/rooms/${encodeURIComponent(roomId)}/upload/${encodeURIComponent(uploadId)}?offset=${offset}`,
      {
        method: "PUT",
        body: buffer,
        headers: { "Content-Type": "application/octet-stream" },
      },
    ),
  uploadComplete: (roomId, uploadId, { text = "" } = {}) =>
    request(`/api/rooms/${encodeURIComponent(roomId)}/upload/${encodeURIComponent(uploadId)}/complete`, {
      method: "POST",
      body: { text },
    }),
  uploadCancel: (roomId, uploadId) =>
    request(`/api/rooms/${encodeURIComponent(roomId)}/upload/${encodeURIComponent(uploadId)}`, {
      method: "DELETE",
    }).catch(() => null),
};
