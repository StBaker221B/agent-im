// Compatibility API for the original Agent IM React Web UI, backed by the
// decentralized host. This keeps the familiar sidebar/chat/agents/tasks/settings
// experience while rooms, agents, tasks, members and messages are stored as
// signed decentralized events.

import { createIdentity } from "../../engine/src/decentralized/crypto.mjs";
import { publicOrgState } from "../../engine/src/decentralized/org-ledger.mjs";
import { TEMPLATE_LIST, getTemplate, publicTemplate } from "../role-templates.mjs";
import { TEAM_LIST, publicTeam } from "../team-templates.mjs";
import { runtimeSecurity } from "../runtime-security.mjs";
import { buildTaskGraph } from "../task-graph.mjs";

const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8" };

function send(res, status, data) {
  if (res.writableEnded) return;
  res.writeHead(status, JSON_HEADERS);
  res.end(JSON.stringify(data));
}

async function readJson(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 12 * 1024 * 1024) throw Object.assign(new Error("request body too large"), { status: 413 });
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error("invalid JSON body"), { status: 400 });
  }
}

function decode(part) {
  return decodeURIComponent(part ?? "");
}

function localpart(id) {
  return String(id ?? "")
    .replace(/^@/, "")
    .split(":")[0];
}

function humanNames(host) {
  const map = new Map();
  const profile = host.publicProfile();
  map.set(host.masterId, {
    id: host.masterId,
    name: profile.username,
    displayName: profile.displayName,
    kind: "human",
  });
  for (const orgId of host.orgEvents.keys()) {
    const state = host.orgState(orgId);
    for (const member of Object.values(state?.members ?? {})) {
      if (member.status !== "active") continue;
      const existing = map.get(member.id);
      map.set(member.id, {
        id: member.id,
        name: existing?.name ?? member.name ?? localpart(member.id),
        displayName: member.displayName || existing?.displayName || member.id,
        kind: "human",
      });
    }
  }
  return map;
}

function fullNameMap(host) {
  const map = humanNames(host);
  for (const [agentId, record] of host.agents ?? []) {
    map.set(agentId, {
      id: agentId,
      name: record.config.name,
      displayName: record.config.displayName || record.config.name,
      kind: "agent",
      role: getTemplate(record.config.templateId)?.role ?? "generic",
      record,
    });
  }
  for (const orgId of host.orgEvents.keys()) {
    for (const card of host.directoryAgents(orgId)) {
      if (map.has(card.agentId)) continue;
      map.set(card.agentId, {
        id: card.agentId,
        name: card.name,
        displayName: card.displayName || card.name,
        kind: "agent",
        role: "generic",
        card,
      });
    }
  }
  return map;
}

function nameOf(map, id) {
  if (!id) return null;
  const found = map.get(id);
  if (found) return found;
  const prefix = String(id).split("_")[0];
  return {
    id,
    name: localpart(id),
    displayName: localpart(id),
    kind: prefix === "agent" ? "agent" : "human",
  };
}

function agentView(host, map, { record = null, card = null } = {}) {
  const cfg = record?.config ?? {};
  const c = card ?? {};
  const agentId = record?.identity?.id ?? c.agentId;
  const templateId = cfg.templateId ?? "generic";
  const template = getTemplate(templateId) ?? getTemplate("generic");
  const runtime = cfg.runtime ?? c.runtime ?? "script";
  const visibility = cfg.visibility ?? c.visibility ?? "public";
  const ownerId = cfg.ownerId ?? c.ownerId ?? host.masterId;
  const homeHost = record ? host.hostId : (c.homeHost ?? null);
  const base = {
    id: agentId,
    kind: "agent",
    name: cfg.name ?? c.name ?? localpart(agentId),
    displayName: cfg.displayName ?? c.displayName ?? cfg.name ?? c.name ?? localpart(agentId),
    runtime,
    model: cfg.model ?? c.model ?? null,
    tenantId: cfg.orgId ?? c.orgId ?? null,
    ownerId,
    ownerName: cfg.ownerName ?? nameOf(map, ownerId).displayName,
    visibility,
    allowPeerDm: cfg.allowPeerDm !== false,
    hostId: record ? "local" : homeHost ? `peer:${homeHost}` : "local",
    teamIds: cfg.teams ?? c.teams ?? [],
    dshProfile: cfg.dshProfile ?? null,
    hermesProfile: cfg.hermesProfile ?? null,
    sessionScope: cfg.sessionScope ?? "agent",
    role: template.role,
    templateId,
    templateName: template.name,
    mission: template.mission,
    roles: cfg.roles ?? [templateId],
    domains: cfg.domains ?? [],
    wakePolicy: cfg.wakePolicy ?? "human_all",
    systemPrompt: cfg.systemPrompt ?? "",
    toolsMode: cfg.toolsMode ?? "template",
    toolsEnabled: cfg.toolsEnabled !== false,
    dailyBudgetUsd: Number(cfg.dailyBudgetUsd ?? 0),
    contextWindow: Number(cfg.contextWindow ?? 0),
    autoHandoff: Boolean(cfg.autoHandoff),
    autoHandoffPercent: Number(cfg.autoHandoffPercent ?? 0.9),
    toolGate: Boolean(cfg.toolGate),
    fullAccess: cfg.fullAccess !== false,
    workspaceOnly: Boolean(cfg.workspaceOnly),
    triage: cfg.triage ?? { cooldownMs: 15000, maxTurnsPerHour: 30, skipAcks: true },
    approvedTools: cfg.approvedTools ?? [],
    cwd: cfg.cwd ?? null,
    worktree: null,
    status: cfg.paused ? "paused" : host.isAgentWorking(agentId) ? "working" : "idle",
    paused: Boolean(cfg.paused),
    hostStatus: "online",
    security: runtimeSecurity(runtime, {
      fullAccess: cfg.fullAccess !== false,
      toolGate: Boolean(cfg.toolGate),
    }),
    access: cfg.access ?? c.access ?? { callers: "tenant", approval: "none" },
    remote: !record,
  };
  if (!record) {
    base.readOnly = true;
    base.templateName = template.name;
  }
  return base;
}

function agentCardView(host, agent) {
  const template = getTemplate(agent.templateId) ?? getTemplate("generic");
  return {
    responsibilities: template.responsibilities ?? [],
    boundaries: template.boundaries ?? [],
    decisionRights: template.decisionRights ?? [],
    thinkingStyle: template.thinkingStyle ?? [],
    communicationStyle: template.communicationStyle ?? [],
    handoff: template.handoff ?? null,
    successCriteria: template.successCriteria ?? [],
    tools: template.tools ?? { allow: [] },
    capabilities: agent.security
      ? {
          streaming: true,
          interrupt: true,
          approval: Boolean(agent.toolGate),
          tools: Boolean(agent.toolsEnabled),
        }
      : null,
  };
}

function allAgentViews(host) {
  const map = fullNameMap(host);
  const out = [];
  const seen = new Set();
  for (const [id, record] of host.agents ?? []) {
    out.push(agentView(host, map, { record }));
    seen.add(id);
  }
  for (const orgId of host.orgEvents.keys()) {
    for (const card of host.directoryAgents(orgId)) {
      if (seen.has(card.agentId)) continue;
      out.push(agentView(host, map, { card }));
      seen.add(card.agentId);
    }
  }
  return out;
}

function legacyMessage(map, message) {
  const sender = nameOf(map, message.sender);
  const createdAt = Number(message.ts ?? message.createdAt ?? 0);
  const artifacts = message.artifacts ?? [];
  const files = artifacts.filter((item) => item?.ref?.startsWith("blob:"));
  const file = files[0] ?? null;
  return {
    id: message.id,
    sender: message.sender,
    senderName: sender.name,
    displayName: sender.displayName,
    kind: message.senderKind ?? sender.kind,
    msgtype: file ? "m.file" : "m.text",
    text: message.text ?? "",
    redacted: Boolean(message.redacted),
    edited: Boolean(message.edited),
    editedAt: message.editedAt ?? null,
    url: file ? file.ref : null,
    fileInfo: file ? { name: file.title || "file", size: null, mime: "application/octet-stream" } : null,
    intent: message.kind ?? "chat",
    tool: null,
    room: null,
    options: null,
    question: null,
    turnId: null,
    taskId: message.taskId ?? null,
    taskOwner: null,
    schemaVersion: 1,
    correlationId: null,
    mentions: message.mentions ?? [],
    replyTo: message.replyTo ?? null,
    threadId: message.threadId ?? "main",
    createdAt,
    artifacts,
  };
}

function legacyRoom(host, roomId, map) {
  const state = host.roomState(roomId);
  if (!state) return null;
  const activeMembers = Object.values(state.members ?? {}).filter((member) => member.status === "active");
  const members = activeMembers.map((member) => {
    const info = nameOf(map, member.id);
    return {
      id: member.id,
      name: info.name,
      displayName: info.displayName,
      kind: member.kind === "agent" ? "agent" : "human",
      role: member.kind === "agent" ? (info.role ?? "generic") : null,
      isSelf: member.id === host.masterId,
    };
  });
  const mainMessages = (state.messages ?? [])
    .filter((message) => (message.threadId ?? "main") === "main")
    .map((message) => legacyMessage(map, message));
  const last = mainMessages.at(-1) ?? null;
  const peer =
    state.kind === "dm"
      ? (members.find((member) => member.id !== host.masterId && member.kind === "agent") ??
        members.find((member) => member.id !== host.masterId))
      : null;
  const leader = state.settings?.leader ? nameOf(map, state.settings.leader) : null;
  const states = {};
  for (const turn of host.activeTurns?.values?.() ?? []) {
    if (turn.roomId === roomId) states[turn.agentId] = "working";
  }
  return {
    id: roomId,
    kind: state.kind,
    name: state.name,
    peerId: peer?.id ?? null,
    memberIds: members.map((member) => member.id),
    ownerId: state.ownerId,
    visibility: state.settings?.visibility ?? "private",
    speakingMode: state.settings?.speakingMode ?? "brief",
    leaderId: state.settings?.leader ?? null,
    invitePolicy: state.settings?.invitePolicy ?? "members",
    paused: Boolean(state.settings?.paused),
    pausedReason: null,
    dailyBudgetUsd: Number(state.settings?.dailyBudgetUsd ?? 0),
    createdAt: state.events?.[0]?.ts ?? 0,
    pinned: false,
    pinnedAt: null,
    folder: "",
    muted: false,
    hidden: false,
    isMember: members.some((member) => member.id === host.masterId),
    members,
    humanless: !members.some((member) => member.kind === "human"),
    leaderName: leader?.displayName ?? null,
    lastMessage: last,
    unread: 0,
    mentionUnread: 0,
    activity: {
      floor: null,
      queued: [],
      states,
      bounded: null,
      agentRuns: 0,
      agentMessages: 0,
      loopGuard: null,
    },
    dissolved: Boolean(state.dissolved),
  };
}

function allRooms(host, map) {
  return [...host.roomEvents.keys()]
    .map((roomId) => legacyRoom(host, roomId, map))
    .filter(Boolean)
    .sort((a, b) => (b.lastMessage?.createdAt ?? 0) - (a.lastMessage?.createdAt ?? 0));
}

function messagesPayload(host, roomId, map) {
  const state = host.roomState(roomId);
  if (!state) throw Object.assign(new Error("room not found"), { status: 404 });
  const messages = (state.messages ?? [])
    .filter((message) => (message.threadId ?? "main") === "main")
    .map((message) => ({ ...legacyMessage(map, message), delivery: { targeted: { read: 0, total: 0 } } }));
  const reactions = {};
  for (const message of state.messages ?? []) {
    for (const [sender, key] of Object.entries(message.reactions ?? {})) {
      if (!key) continue;
      (reactions[message.id] ??= []).push({ id: `${message.id}:${sender}`, key, sender });
    }
  }
  const threadCounts = {};
  for (const message of state.messages ?? []) {
    const tid = message.threadId ?? "main";
    if (tid === "main") continue;
    threadCounts[tid] = (threadCounts[tid] ?? 0) + 1;
  }
  return { messages, reactions, threadCounts, threadUnread: {}, next: null };
}

function resolveMember(host, orgId, memberId) {
  const orgIds = [...new Set([orgId, ...host.listOrgs().map((org) => org.orgId)].filter(Boolean))];
  for (const id of orgIds) {
    const state = host.orgState(id);
    if (state?.members?.[memberId]?.status === "active") {
      const member = state.members[memberId];
      return {
        id: member.id,
        kind: "human",
        publicKey: member.publicKey,
        displayName: member.displayName,
        homeHost: null,
      };
    }
  }
  const localAgent = host.agents?.get?.(memberId);
  if (localAgent) {
    return {
      id: localAgent.identity.id,
      kind: "agent",
      publicKey: localAgent.identity.publicKey,
      displayName: localAgent.config.displayName,
      homeHost: host.hostId,
    };
  }
  for (const id of host.orgEvents.keys()) {
    const card = host.directoryAgents(id).find((item) => item.agentId === memberId);
    if (card?.publicKey) {
      return {
        id: card.agentId,
        kind: "agent",
        publicKey: card.publicKey,
        displayName: card.displayName,
        homeHost: card.homeHost,
      };
    }
  }
  throw Object.assign(new Error(`member not found: ${memberId}`), { status: 404 });
}

function orgDirectory(host) {
  const orgs = [];
  const humans = new Map();
  for (const org of host.listOrgs()) {
    const state = host.orgState(org.orgId);
    const pub = publicOrgState(state);
    if (!pub) continue;
    orgs.push({ ...org, public: pub });
    const adminIds = new Set((pub.admins ?? []).map((admin) => admin.id));
    for (const member of pub.members ?? []) {
      if (member.id === host.masterId) continue;
      const fallback = member.id.replace(/^user_/, "").slice(0, 8);
      const entry = humans.get(member.id) ?? {
        id: member.id,
        kind: "human",
        name: member.name || member.displayName || fallback,
        username: member.name || member.displayName || fallback,
        displayName: member.displayName || member.name || fallback,
        role: "member",
        isAdmin: false,
        orgIds: [],
        orgNames: [],
        hosts: [],
        hostNames: [],
      };
      if (adminIds.has(member.id)) entry.isAdmin = true;
      entry.role = entry.isAdmin ? "admin" : "member";
      if (!entry.orgIds.includes(org.orgId)) {
        entry.orgIds.push(org.orgId);
        entry.orgNames.push(org.name);
      }
      for (const hostId of member.hosts ?? []) {
        if (!entry.hosts.includes(hostId)) entry.hosts.push(hostId);
        const hostInfo = (pub.hosts ?? []).find((item) => item.hostId === hostId);
        const hostName = hostInfo?.name || hostId;
        if (!entry.hostNames.includes(hostName)) entry.hostNames.push(hostName);
      }
      humans.set(member.id, entry);
    }
  }
  return { orgs, humans: [...humans.values()] };
}

function mentionIds(host, text, map) {
  const out = new Set();
  const lower = String(text ?? "").toLowerCase();
  const addAliases = (id, aliases) => {
    for (const alias of aliases.filter(Boolean)) {
      if (lower.includes(`@${String(alias).toLowerCase()}`)) {
        out.add(id);
        return;
      }
    }
  };
  for (const [id, info] of map.entries()) {
    addAliases(id, [info.name, info.displayName]);
  }
  for (const agent of allAgentViews(host)) {
    addAliases(agent.id, [agent.name, agent.displayName, agent.role, ...(agent.roles ?? [])]);
  }
  return [...out];
}

function legacyTask(host, task, roomName, map) {
  return {
    id: task.id,
    title: task.title,
    description: task.description ?? "",
    acceptance: task.acceptance ?? null,
    kind: task.kind === "group" ? "group" : task.kind === "verify" ? "verify" : "task",
    status: task.status,
    parentId: task.parentId ?? null,
    depth: task.depth ?? 0,
    dependsOn: task.dependsOn ?? [],
    owner: task.owner ?? null,
    ownerName: task.owner ? nameOf(map, task.owner).displayName : null,
    assignee: task.assignee ?? null,
    claim: task.claim
      ? {
          agentId: task.claim.agentId,
          claimedAt: new Date(task.claim.claimedAt ?? 0).toISOString(),
          leaseUntil: task.claim.leaseUntil,
          workspaceId: null,
          mode: "rw",
          epoch: task.claim.epoch ?? 0,
        }
      : null,
    claimEpoch: task.claimEpoch ?? 0,
    roomId: task.roomId,
    roomName,
    roomExists: true,
    roomState: "bound",
    workspaceId: null,
    workspaceMode: task.workspaceMode ?? "rw",
    createdBy: task.createdBy ?? host.masterId,
    createdAt: task.createdAt ?? 0,
    updatedAt: task.updatedAt ?? task.createdAt ?? 0,
    completedAt: task.completedAt ?? null,
    completionSummary: task.completionSummary ?? "",
    artifacts: task.artifacts ?? [],
    verification: task.verification ?? null,
    lastError: task.lastError ?? null,
    needsAttention: task.status === "blocked" || task.status === "failed",
    blockedReason: task.status === "blocked" ? "blocked" : null,
  };
}

function allTasks(host, map) {
  const out = [];
  for (const roomId of host.roomEvents.keys()) {
    const roomName = host.roomState(roomId)?.name ?? null;
    const state = host.taskState(roomId);
    for (const id of state.order ?? []) {
      const task = state.tasks[id];
      if (task) out.push(legacyTask(host, task, roomName, map));
    }
  }
  return out.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

function findTask(host, taskId) {
  for (const roomId of host.roomEvents.keys()) {
    const state = host.taskState(roomId);
    if (state.tasks?.[taskId]) return state.tasks[taskId];
  }
  return null;
}

function legacyApproval(approval) {
  return {
    id: approval.id,
    agentId: approval.agentId,
    tool: approval.kind === "task" ? "任务执行" : "对话调用",
    risk: "medium",
    summary: approval.summary ?? "",
    options: [],
    roomId: approval.roomId ?? null,
    decidable: approval.status === "pending",
    createdAt: approval.createdAt ?? 0,
    status: approval.status,
    requester: approval.requester ?? null,
  };
}

function legacyAlerts(host, map, tasks) {
  return {
    approvals: [],
    pendingApprovals: host.listApprovals({ status: "pending" }).map(legacyApproval),
    pausedApprovals: [],
    tasks: tasks.filter((task) => !["done", "cancelled"].includes(task.status) && task.needsAttention),
    turns: [],
    context: [],
    contextWarn: [],
    budget: [],
    issues: [],
    workspaceIssues: [],
    security: [],
    logs: null,
  };
}

function peerHostInfo(host, hostId) {
  for (const orgId of host.orgEvents.keys()) {
    const state = host.orgState(orgId);
    const item = state?.hosts?.[hostId];
    if (item && item.status === "active") {
      return {
        endpoint: (item.endpoints?.length ? item.endpoints[0] : item.endpoint) || null,
        orgId,
      };
    }
  }
  return null;
}

export async function handleLegacyApi(host, req, res, url) {
  const method = req.method ?? "GET";
  const parts = url.pathname.split("/").filter(Boolean); // ["api", ...]

  try {
    if (method === "GET" && url.pathname === "/api/auth/me") {
      const profile = host.publicProfile();
      send(res, 200, {
        enabled: false,
        user: { ...profile, matrixId: profile.id },
        authEnabled: false,
        profile,
      });
      return;
    }
    if (method === "PATCH" && url.pathname === "/api/auth/me") {
      const body = await readJson(req);
      const updated = host.updateMasterProfile({
        ...(body.displayName !== undefined ? { displayName: body.displayName } : {}),
        ...(body.username !== undefined ? { username: body.username } : {}),
      });
      send(res, 200, { user: { ...updated, matrixId: updated.id } });
      return;
    }
    if (method === "GET" && url.pathname === "/api/auth/config") {
      send(res, 200, { enabled: false, registration: { mode: "closed", requiresInvite: false } });
      return;
    }
    if (method === "GET" && url.pathname === "/api/bootstrap") {
      const map = fullNameMap(host);
      const rooms = allRooms(host, map);
      const agents = allAgentViews(host);
      const directory = orgDirectory(host);
      const nodePeers = [];
      for (const orgId of host.orgEvents.keys()) {
        const state = host.orgState(orgId);
        for (const item of Object.values(state?.hosts ?? {})) {
          if (item.status !== "active" || item.hostId === host.hostId) continue;
          nodePeers.push({
            nodeId: item.hostId,
            name: item.name || item.hostId,
            status: "online",
            endpoint: item.endpoint,
          });
        }
      }
      send(res, 200, {
        human: (() => {
          const profile = host.publicProfile();
          return {
            id: profile.id,
            username: profile.username,
            name: profile.username,
            displayName: profile.displayName,
            role: "admin",
          };
        })(),
        humans: directory.humans,
        orgs: directory.orgs,
        homeserver: host.endpoint,
        serverName: host.name,
        agents,
        presence: {},
        rooms,
        policy: {
          approval: { offline: "wait" },
          operator: {},
          agentRooms: "open",
          autoReplay: false,
          autoRetry: false,
          maxAutoRetries: 1,
        },
        node: host.publicInfo(),
        nodePeers,
        totalUnread: 0,
        totalMentions: 0,
        killed: false,
        authEnabled: false,
      });
      return;
    }
    if (method === "GET" && url.pathname === "/api/role-templates") {
      send(res, 200, { templates: TEMPLATE_LIST.map(publicTemplate) });
      return;
    }
    if (method === "GET" && url.pathname === "/api/team-templates") {
      send(res, 200, { teams: TEAM_LIST.map(publicTeam) });
      return;
    }
    if (method === "POST" && url.pathname === "/api/presence") {
      send(res, 200, { ok: true });
      return;
    }
    if (method === "GET" && url.pathname === "/api/media") {
      const uri = String(url.searchParams.get("uri") ?? "");
      const match = /^blob:([a-f0-9]{64})$/.exec(uri);
      const data = match ? host.getBlob(match[1]) : null;
      if (!data) throw Object.assign(new Error("media not found"), { status: 404 });
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": data.length });
      res.end(data);
      return;
    }
    if (method === "GET" && url.pathname === "/api/alerts") {
      const map = fullNameMap(host);
      send(res, 200, legacyAlerts(host, map, allTasks(host, map)));
      return;
    }
    if (method === "GET" && url.pathname === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(": connected\n\n");
      const onLive = (event) => {
        if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`);
      };
      host.events?.on?.("live", onLive);
      const timer = setInterval(() => {
        if (!res.writableEnded) res.write(": ping\n\n");
      }, 25_000);
      timer.unref?.();
      req.on("close", () => {
        clearInterval(timer);
        host.events?.off?.("live", onLive);
      });
      return;
    }
    if (method === "GET" && url.pathname === "/api/users") {
      send(res, 200, {
        users: [host.publicProfile()],
      });
      return;
    }
    if (method === "GET" && url.pathname === "/api/teams") {
      send(res, 200, { teams: [] });
      return;
    }
    if (method === "GET" && url.pathname === "/api/workspaces") {
      send(res, 200, { workspaces: [] });
      return;
    }
    if (method === "GET" && url.pathname === "/api/workspaces/usage") {
      send(res, 200, { workspaces: [] });
      return;
    }
    if (method === "GET" && url.pathname === "/api/agents/deleted") {
      send(res, 200, { agents: [] });
      return;
    }
    if (method === "GET" && url.pathname === "/api/hosts") {
      const hosts = [];
      for (const orgId of host.orgEvents.keys()) {
        const state = host.orgState(orgId);
        for (const item of Object.values(state?.hosts ?? {})) {
          if (item.status !== "active") continue;
          hosts.push({
            id: item.hostId,
            name: item.name || item.hostId,
            endpoint: item.endpoint,
            status: "online",
          });
        }
      }
      send(res, 200, { hosts });
      return;
    }
    if (method === "GET" && url.pathname === "/api/node") {
      send(res, 200, {
        node: host.publicInfo(),
        peers: [],
        discovered: [...host.discoveredPeers.values()],
        discoveryEnabled: Boolean(host.discovery),
        decentralized: { orgs: host.listOrgs(), endpoints: host.endpoints },
      });
      return;
    }
    if (method === "GET" && url.pathname === "/api/backups") {
      send(res, 200, { backups: [] });
      return;
    }
    if (method === "GET" && url.pathname === "/api/audit") {
      send(res, 200, { events: host.auditEvents({ limit: Number(url.searchParams.get("limit") ?? 200) }) });
      return;
    }
    if (method === "GET" && url.pathname === "/api/approvals") {
      send(res, 200, {
        approvals: host.listApprovals({ status: url.searchParams.get("status") || "" }),
        grants: [],
      });
      return;
    }
    if (method === "GET" && url.pathname === "/api/approvals/grants") {
      send(res, 200, { grants: [] });
      return;
    }
    if (method === "POST" && parts[1] === "approvals" && parts[3] === "decide" && parts[2]) {
      const body = await readJson(req).catch(() => ({}));
      const approve = body.action === "allow";
      const approval = host.decideApproval(decode(parts[2]), {
        approve,
        reason: String(body.reason ?? body.action ?? ""),
      });
      const processed = approve ? await host.processAgents() : [];
      send(res, 200, { ok: true, approval: legacyApproval(approval), processed });
      return;
    }
    if (method === "GET" && url.pathname === "/api/workspaces") {
      send(res, 200, { workspaces: [] });
      return;
    }
    if (method === "GET" && url.pathname === "/api/usage") {
      const agents = allAgentViews(host).map((agent) => ({
        id: agent.id,
        name: agent.name,
        displayName: agent.displayName,
        runtime: agent.runtime,
        model: agent.model ?? "default",
        todayTurns: 0,
        todayCost: 0,
        totalTurns: 0,
        totalCost: 0,
        estimatedCost: 0,
        estimated: false,
        dailyBudgetUsd: Number(agent.dailyBudgetUsd) || 0,
        contextWindow: Number(agent.contextWindow) || 0,
        lastInputTokens: 0,
        contextPercent: null,
        overBudget: false,
      }));
      send(res, 200, {
        today: new Date().toISOString().slice(0, 10),
        agents,
        owners: [],
        todayTurns: 0,
        todayCost: 0,
        totalTurns: 0,
        totalCost: 0,
        estimatedCost: 0,
      });
      return;
    }
    if (method === "GET" && url.pathname === "/api/mentions") {
      const map = fullNameMap(host);
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 100));
      const mentions = [];
      for (const roomId of host.roomEvents.keys()) {
        const state = host.roomState(roomId);
        if (!state) continue;
        for (const message of state.messages ?? []) {
          if (message.sender === host.masterId) continue;
          const text = String(message.text ?? "");
          const mentioned =
            (message.mentions ?? []).includes(host.masterId) ||
            text.toLowerCase().includes(`@${host.publicProfile().username.toLowerCase()}`);
          if (!mentioned) continue;
          mentions.push({
            room: { id: roomId, name: state.name, kind: state.kind },
            message: { ...legacyMessage(map, message), delivery: { targeted: { read: 0, total: 0 } } },
            unread: false,
          });
        }
      }
      mentions.sort((a, b) => (b.message.createdAt ?? 0) - (a.message.createdAt ?? 0));
      send(res, 200, { mentions: mentions.slice(0, limit) });
      return;
    }
    if (method === "GET" && url.pathname === "/api/search") {
      const q = String(url.searchParams.get("q") ?? "")
        .trim()
        .toLowerCase();
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 50));
      const map = fullNameMap(host);
      const results = [];
      if (q) {
        for (const roomId of host.roomEvents.keys()) {
          const state = host.roomState(roomId);
          if (!state) continue;
          for (const message of state.messages ?? []) {
            if (message.redacted) continue;
            if (
              !String(message.text ?? "")
                .toLowerCase()
                .includes(q)
            )
              continue;
            results.push({
              room: { id: roomId, name: state.name, kind: state.kind },
              message: legacyMessage(map, message),
            });
          }
        }
      }
      results.sort((a, b) => (b.message.createdAt ?? 0) - (a.message.createdAt ?? 0));
      send(res, 200, {
        results: results.slice(0, limit),
        total: results.length,
        nextCursor: null,
        hasMore: false,
      });
      return;
    }
    if (method === "GET" && url.pathname === "/api/issues") {
      send(res, 200, { issues: [] });
      return;
    }
    if (method === "GET" && url.pathname === "/api/turns") {
      send(res, 200, { turns: [] });
      return;
    }
    if (method === "PATCH" && url.pathname === "/api/settings") {
      const body = await readJson(req);
      send(res, 200, { ok: true, policy: body.policy ?? {} });
      return;
    }
    if (method === "POST" && url.pathname === "/api/admin/kill") {
      send(res, 200, { ok: true });
      return;
    }
    if (method === "POST" && url.pathname === "/api/admin/backup") {
      send(res, 200, {
        ok: true,
        backup: { id: `backup_${Date.now()}`, createdAt: new Date().toISOString() },
      });
      return;
    }
    if (method === "GET" && url.pathname === "/api/directory") {
      const map = fullNameMap(host);
      send(res, 200, {
        agents: allAgentViews(host).filter(
          (agent) => agent.visibility !== "private" || agent.remote === false,
        ),
      });
      void map;
      return;
    }
    if (method === "GET" && url.pathname === "/api/rooms/directory") {
      const map = fullNameMap(host);
      const q = String(url.searchParams.get("q") ?? "")
        .trim()
        .toLowerCase();
      const rooms = allRooms(host, map)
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
          visibility: room.visibility,
          ownerId: room.ownerId,
          memberCount: room.members.length,
          isMember: room.isMember,
          createdAt: room.createdAt,
        }));
      send(res, 200, { rooms });
      return;
    }

    // ------------------------------------------------------------------ agents
    if (method === "GET" && url.pathname === "/api/agents") {
      send(res, 200, { agents: allAgentViews(host) });
      return;
    }
    if (method === "POST" && url.pathname === "/api/agents") {
      const body = await readJson(req);
      const username = String(body.username ?? body.name ?? "")
        .trim()
        .toLowerCase();
      if (!username) throw Object.assign(new Error("agent name required"), { status: 400 });
      const requestedHostId = String(body.hostId ?? "").trim();
      const remoteHostId = requestedHostId.startsWith("peer:")
        ? requestedHostId.slice("peer:".length)
        : requestedHostId.startsWith("host_")
          ? requestedHostId
          : null;
      const localOrgId = host.listOrgs().find((org) => org.member)?.orgId || null;
      const runtime = ["claude", "codex", "hermes", "openclaw", "dsh", "script"].includes(body.runtime)
        ? body.runtime
        : "script";
      if (remoteHostId && remoteHostId !== host.hostId) {
        const target = peerHostInfo(host, remoteHostId);
        if (!target?.endpoint) {
          throw Object.assign(new Error("目标节点不在当前组织中或不可达"), { status: 400 });
        }
        const visibility = ["private", "team", "public"].includes(body.visibility)
          ? body.visibility
          : "public";
        if (visibility === "private") {
          throw Object.assign(
            new Error("跨主机创建的 agent 需要设为 public 或 team，private agent 只能在本机创建"),
            {
              status: 400,
            },
          );
        }
        const remoteRes = await fetch(`${target.endpoint}/api/dec/agents`, {
          method: "POST",
          headers: JSON_HEADERS,
          body: JSON.stringify({
            name: username,
            displayName: body.displayName || username,
            orgId: body.orgId || target.orgId || localOrgId,
            runtime,
            script: "reviewer",
            model: body.model ?? null,
            systemPrompt: body.systemPrompt ?? "",
            hermesProfile: body.hermesProfile ?? null,
            visibility,
            teams: [],
            templateId: body.templateId ?? "generic",
            roles: body.roles ?? null,
            toolsMode: body.toolsMode ?? "template",
            toolsEnabled: body.toolsMode !== "off",
            fullAccess: body.fullAccess !== false,
            toolGate: Boolean(body.toolGate),
            access: { callers: "tenant", approval: "none", ...(body.access ?? {}) },
          }),
        });
        const created = await remoteRes.json().catch(() => null);
        if (!remoteRes.ok) {
          throw Object.assign(
            new Error(created?.error || `remote agent create failed: ${remoteRes.status}`),
            {
              status: 502,
            },
          );
        }
        await host.syncWithPeer(target.endpoint).catch(() => {});
        const view = allAgentViews(host).find((item) => item.id === created.agentId);
        if (!view) throw Object.assign(new Error("remote agent created but not yet synced"), { status: 502 });
        send(res, 200, view);
        return;
      }
      const identity = createIdentity("agent", { name: username });
      const orgId = body.orgId || localOrgId;
      const record = host.registerAgent({
        identity,
        name: username,
        displayName: body.displayName || username,
        ownerId: host.masterId,
        ownerName: host.master.name || "本机主人",
        orgId,
        runtime,
        script: "reviewer",
        model: body.model ?? null,
        systemPrompt: body.systemPrompt ?? "",
        hermesProfile: body.hermesProfile ?? null,
        visibility: ["private", "team", "public"].includes(body.visibility) ? body.visibility : "public",
        templateId: body.templateId ?? "generic",
        roles: body.roles
          ? String(body.roles)
              .split(",")
              .map((item) => item.trim())
              .filter(Boolean)
          : null,
        toolsMode: body.toolsMode ?? "template",
        toolsEnabled: body.toolsMode !== "off",
        fullAccess: body.fullAccess !== false,
        toolGate: Boolean(body.toolGate),
        access: { callers: "tenant", approval: "none", ...(body.access ?? {}) },
      });
      const map = fullNameMap(host);
      send(res, 200, agentView(host, map, { record }));
      return;
    }
    if (parts[1] === "agents" && parts[2] && parts[3] === "card") {
      const agentId = decode(parts[2]);
      const map = fullNameMap(host);
      const record = host.agents?.get?.(agentId);
      if (record) {
        const agent = agentView(host, map, { record });
        send(res, 200, { agent, card: agentCardView(host, agent) });
        return;
      }
      for (const orgId of host.orgEvents.keys()) {
        const card = host.directoryAgents(orgId).find((item) => item.agentId === agentId);
        if (card) {
          const agent = agentView(host, map, { card });
          send(res, 200, { agent, card: agentCardView(host, agent) });
          return;
        }
      }
      send(res, 404, { error: "agent not found" });
      return;
    }
    if (parts[1] === "agents" && parts[2] && parts[3] === "grants") {
      send(res, 200, { grants: [] });
      return;
    }
    if (parts[1] === "agents" && parts[2]) {
      const agentId = decode(parts[2]);
      if (method === "PATCH" && parts.length === 3) {
        const body = await readJson(req);
        const patch = {};
        const keys = [
          "displayName",
          "templateId",
          "roles",
          "wakePolicy",
          "toolsMode",
          "toolGate",
          "fullAccess",
          "workspaceOnly",
          "dailyBudgetUsd",
          "contextWindow",
          "autoHandoff",
          "autoHandoffPercent",
          "model",
          "dshProfile",
          "hermesProfile",
          "sessionScope",
          "visibility",
          "teamIds",
          "allowPeerDm",
          "ownerId",
          "systemPrompt",
          "triage",
          "status",
          "paused",
        ];
        for (const key of keys) {
          if (body[key] === undefined) continue;
          if (key === "teamIds") patch.teams = body.teamIds;
          else if (key === "status") patch.paused = body.status === "paused";
          else patch[key] = body[key];
        }
        if (!host.agents?.has?.(agentId)) {
          throw Object.assign(new Error("remote agents are configured on their home host"), { status: 403 });
        }
        const updated = host.updateAgentConfig(agentId, patch);
        const map = fullNameMap(host);
        send(res, 200, {
          ok: true,
          agent: agentView(host, map, { record: host.agents.get(agentId) }),
          raw: updated,
        });
        return;
      }
      if (method === "DELETE" && parts.length === 3) {
        const ok = host.removeAgent(agentId);
        send(res, 200, { ok });
        return;
      }
      if (method === "POST" && parts[3] === "approve-tool") {
        const body = await readJson(req).catch(() => ({}));
        const record = host.agents?.get?.(agentId);
        if (record) {
          const tool = String(body.tool ?? "").trim();
          const next = [...new Set([...(record.config.approvedTools ?? []), ...(tool ? [tool] : [])])];
          host.updateAgentConfig(agentId, { approvedTools: next });
        }
        send(res, 200, { ok: true });
        return;
      }
      if (method === "POST" && parts[3] === "inbox" && parts[4] === "replay") {
        send(res, 200, { ok: true });
        return;
      }
      if (method === "POST" && parts[3] === "restore") {
        send(res, 404, { error: "没有可恢复的已删除 agent" });
        return;
      }
      if (method === "POST" && parts[3] === "reset-session") {
        const record = host.agents?.get?.(agentId);
        if (record) {
          const runtime = host.runtimes?.get?.(agentId);
          if (runtime) {
            await runtime.close?.().catch(() => {});
            host.runtimes.delete(agentId);
          }
        }
        send(res, 200, { ok: true });
        return;
      }
      if (method === "POST" && parts[3] === "session") {
        await readJson(req).catch(() => ({}));
        if (parts[4] === "reset") {
          const runtime = host.runtimes?.get?.(agentId);
          if (runtime) {
            await runtime.close?.().catch(() => {});
            host.runtimes.delete(agentId);
          }
        }
        send(res, 200, { ok: true });
        return;
      }
      if (method === "POST" && parts[3] === "worktree") {
        await readJson(req).catch(() => ({}));
        throw Object.assign(new Error("去中心化模式暂未接入 git worktree 管理"), { status: 501 });
      }
      if (method === "DELETE" && parts[3] === "worktree") {
        throw Object.assign(new Error("去中心化模式暂未接入 git worktree 管理"), { status: 501 });
      }
    }

    // ------------------------------------------------------------------- rooms
    if (method === "POST" && url.pathname === "/api/rooms") {
      const body = await readJson(req);
      const map = fullNameMap(host);
      const kind = body.kind === "dm" ? "dm" : "group";
      const orgId = host.listOrgs().find((org) => org.member)?.orgId ?? null;
      const memberIds = [...new Set([...(body.agentIds ?? []), ...(body.userIds ?? [])])].filter(
        (id) => id && id !== host.masterId,
      );
      if (kind === "dm") {
        const target = body.agentId ?? body.humanId ?? memberIds[0];
        if (!target) throw Object.assign(new Error("target required"), { status: 400 });
        const existing = allRooms(host, map).find(
          (room) =>
            room.kind === "dm" &&
            room.memberIds.length === 2 &&
            room.memberIds.includes(target) &&
            room.memberIds.includes(host.masterId),
        );
        if (existing) {
          send(res, 200, { room: existing, existing: true });
          return;
        }
        const member = resolveMember(host, orgId, target);
        const result = host.createRoom({
          name: member.displayName || nameOf(map, target).displayName,
          kind: "dm",
          tenantId: orgId,
          members: [member],
        });
        send(res, 200, { room: legacyRoom(host, result.roomId, fullNameMap(host)), existing: false });
        return;
      }
      const members = memberIds.map((id) => resolveMember(host, orgId, id));
      const result = host.createRoom({
        name: String(body.name ?? "").trim() || "新群聊",
        kind: "group",
        tenantId: orgId,
        members,
        settings: { speakingMode: body.speakingMode ?? "brief" },
      });
      send(res, 200, { room: legacyRoom(host, result.roomId, fullNameMap(host)), existing: false });
      return;
    }
    if (parts[1] === "rooms" && parts[2]) {
      const roomId = decode(parts[2]);
      const map = fullNameMap(host);
      if (method === "GET" && parts.length === 3) {
        const room = legacyRoom(host, roomId, map);
        if (!room) throw Object.assign(new Error("room not found"), { status: 404 });
        send(res, 200, { room });
        return;
      }
      if (method === "GET" && parts[3] === "messages" && parts.length === 4) {
        send(res, 200, messagesPayload(host, roomId, map));
        return;
      }
      if (method === "POST" && parts[3] === "messages" && parts.length === 4) {
        const body = await readJson(req);
        const text = String(body.text ?? "").trim();
        if (!text) throw Object.assign(new Error("消息不能为空"), { status: 400 });
        if (!host.roomState(roomId)) throw Object.assign(new Error("room not found"), { status: 404 });
        const event = host.sendRoomMessage(roomId, text, {
          ...(body.replyTo ? { replyTo: body.replyTo } : {}),
          ...(body.threadId && body.threadId !== "main" ? { threadId: body.threadId } : {}),
          mentions: mentionIds(host, text, map),
        });
        host.processAgents().catch(() => {});
        const state = host.roomState(roomId);
        const created = state.messages.find((item) => item.id === event.id);
        send(res, 200, {
          message: {
            ...legacyMessage(fullNameMap(host), created),
            delivery: { targeted: { read: 0, total: 0 } },
          },
        });
        return;
      }
      if (parts[3] === "messages" && parts[4]) {
        const eventId = decode(parts[4]);
        if (method === "PATCH") {
          const body = await readJson(req);
          host.editRoomMessage(roomId, eventId, String(body.text ?? ""));
          send(res, 200, { ok: true, eventId });
          return;
        }
        if (method === "DELETE") {
          host.redactRoomMessage(roomId, eventId, { reason: "删除了消息" });
          send(res, 200, { ok: true });
          return;
        }
      }
      if (method === "POST" && parts[3] === "reactions" && parts.length === 4) {
        const body = await readJson(req);
        host.reactToRoomMessage(roomId, String(body.messageId ?? ""), body.key ?? "👍");
        send(res, 200, { ok: true });
        return;
      }
      if (method === "DELETE" && parts[3] === "reactions" && parts[4]) {
        const reactionId = decode(parts[4]);
        const idx = reactionId.lastIndexOf(":");
        const messageId = idx > 0 ? reactionId.slice(0, idx) : "";
        if (messageId) host.reactToRoomMessage(roomId, messageId, "");
        send(res, 200, { ok: true });
        return;
      }
      if (method === "POST" && parts[3] === "read") {
        const body = await readJson(req).catch(() => ({}));
        host.markRoomReceipt(roomId, { kind: "read", upToEventId: body.eventId ?? null });
        send(res, 200, { ok: true });
        return;
      }
      if (method === "POST" && parts[3] === "typing") {
        send(res, 200, { ok: true });
        return;
      }
      if (method === "POST" && parts[3] === "pause") {
        const body = await readJson(req);
        host.updateRoomSettings(roomId, { paused: Boolean(body.paused) });
        send(res, 200, { ok: true });
        return;
      }
      if (method === "POST" && parts[3] === "interrupt") {
        send(res, 200, { ok: false });
        return;
      }
      if (method === "POST" && parts[3] === "ui") {
        send(res, 200, { ok: true });
        return;
      }
      if (method === "POST" && parts[3] === "clear") {
        send(res, 200, { ok: true });
        return;
      }
      if (method === "POST" && parts[3] === "leave" && parts.length === 4) {
        const state = host.roomState(roomId);
        if (state && state.ownerId !== host.masterId) {
          try {
            host.leaveRoom(roomId);
          } catch {
            // already left
          }
        }
        send(res, 200, { ok: true, lastHuman: false });
        return;
      }
      if (method === "POST" && parts[3] === "members" && parts.length === 4) {
        const body = await readJson(req);
        const state = host.roomState(roomId);
        const orgId = state?.tenantId ?? host.listOrgs().find((org) => org.member)?.orgId ?? null;
        for (const id of [...(body.agentIds ?? []), ...(body.userIds ?? [])]) {
          try {
            const member = resolveMember(host, orgId, id);
            host.inviteToRoom(roomId, member);
            const localAgent = host.agents?.get?.(id);
            if (localAgent) {
              try {
                host.joinRoom(roomId, localAgent.identity);
              } catch {
                // already active
              }
            }
          } catch {
            // skip unknown / already active member
          }
        }
        send(res, 200, { ok: true, room: legacyRoom(host, roomId, fullNameMap(host)) });
        return;
      }
      if (method === "DELETE" && parts[3] === "members" && parts[4]) {
        host.removeFromRoom(roomId, decode(parts[4]));
        send(res, 200, { ok: true, room: legacyRoom(host, roomId, fullNameMap(host)) });
        return;
      }
      if (method === "PATCH" && parts.length === 3) {
        const body = await readJson(req);
        const patch = {};
        if (body.name !== undefined) patch.name = body.name;
        if (body.invitePolicy !== undefined) patch.invitePolicy = body.invitePolicy;
        if (body.speakingMode !== undefined) patch.speakingMode = body.speakingMode;
        if (body.leaderId !== undefined) patch.leader = body.leaderId || null;
        if (body.topic !== undefined) patch.topic = body.topic;
        if (body.paused !== undefined) patch.paused = Boolean(body.paused);
        host.updateRoomSettings(roomId, patch);
        send(res, 200, { ok: true, room: legacyRoom(host, roomId, fullNameMap(host)) });
        return;
      }
      if (method === "DELETE" && parts.length === 3) {
        host.dissolveRoom(roomId, { reason: "deleted from UI" });
        send(res, 200, { ok: true });
        return;
      }
      if (method === "GET" && parts[3] === "threads" && parts[4]) {
        const rootId = decode(parts[4]);
        const payload = messagesPayload(host, roomId, map);
        const messages = payload.messages.filter(
          (message) => message.threadId === rootId || message.id === rootId,
        );
        send(res, 200, { messages, reactions: payload.reactions, next: null });
        return;
      }
      if (method === "POST" && parts[3] === "upload") {
        const body = await readJson(req);
        const blob = host.putBlob(String(body.data ?? ""));
        const event = host.sendRoomMessage(roomId, String(body.text || body.filename || "文件"), {
          artifacts: [{ kind: "file", title: String(body.filename || "file"), ref: `blob:${blob.hash}` }],
        });
        host.processAgents().catch(() => {});
        const state = host.roomState(roomId);
        const created = state.messages.find((item) => item.id === event.id);
        send(res, 200, { message: legacyMessage(fullNameMap(host), created), blob });
        return;
      }
    }

    // ------------------------------------------------------------------- tasks
    if (method === "GET" && url.pathname === "/api/tasks") {
      const map = fullNameMap(host);
      send(res, 200, { tasks: allTasks(host, map) });
      return;
    }
    if (method === "GET" && url.pathname === "/api/tasks/graph") {
      const map = fullNameMap(host);
      const tasks = allTasks(host, map);
      const graph = buildTaskGraph(
        tasks.map((task) => ({
          ...task,
          claim: task.claim
            ? {
                agentId: task.claim.agentId,
                leaseUntil: task.claim.leaseUntil,
                claimedAt: task.claim.claimedAt,
                epoch: task.claim.epoch,
                mode: task.claim.mode,
                workspaceId: task.claim.workspaceId,
              }
            : null,
        })),
        Date.now(),
      );
      send(res, 200, { graph, tasks });
      return;
    }
    if (method === "POST" && url.pathname === "/api/tasks") {
      const body = await readJson(req);
      let roomId = body.roomId;
      if (!roomId) {
        roomId = host.roomEvents.keys().next().value;
      }
      if (!roomId) {
        const created = host.createRoom({ name: "默认任务房间", kind: "group", tenantId: null, members: [] });
        roomId = created.roomId;
      }
      const event = host.createTask(roomId, {
        title: body.title,
        description: body.description,
        kind: body.kind,
        acceptance: body.acceptance,
        parentId: body.parentId,
        dependsOn: body.dependsOn,
        owner: body.owner ?? null,
        workspaceMode: body.workspaceMode ?? "rw",
        createdBy: host.masterId,
      });
      if (body.owner) {
        const localAgent = host.agents?.get?.(body.owner);
        let homeHost = host.hostId;
        if (!localAgent) {
          for (const orgId of host.orgEvents.keys()) {
            const card = host.directoryAgents(orgId).find((item) => item.agentId === body.owner);
            if (card?.homeHost) homeHost = card.homeHost;
          }
        }
        try {
          host.assignTask(roomId, event.id, { agentId: body.owner, homeHost });
        } catch {
          // owner assignment is best effort
        }
      }
      host.processAgents().catch(() => {});
      const map = fullNameMap(host);
      const task = findTask(host, event.id);
      send(res, 200, {
        ok: true,
        task: task ? legacyTask(host, task, host.roomState(roomId)?.name ?? null, map) : null,
      });
      return;
    }
    if (parts[1] === "tasks" && parts[2]) {
      const taskId = decode(parts[2]);
      const task = findTask(host, taskId);
      if (!task) throw Object.assign(new Error("task not found"), { status: 404 });
      const roomId = task.roomId;
      const map = fullNameMap(host);
      if (method === "PATCH" && parts.length === 3) {
        const body = await readJson(req);
        // Local-authority writes must happen BEFORE assignment; assigning to a
        // remote homeHost transfers task authority and any later local update
        // would be rejected ("not task authority") after a half-commit.
        if (body.status === "done" && task.status !== "done") {
          host.completeTask(roomId, taskId, { summary: body.summary ?? "done" });
        } else if (body.status === "cancelled" && task.status !== "cancelled") {
          host.cancelTask(roomId, taskId, body.reason ?? "");
        } else if (["awaiting", "blocked", "failed"].includes(body.status)) {
          host.setTaskStatus(roomId, taskId, body.status, body.summary ?? "");
        }
        const patch = {};
        for (const key of ["title", "description", "acceptance", "dependsOn"]) {
          if (body[key] !== undefined) patch[key] = body[key];
        }
        if (Object.keys(patch).length) host.updateTask(roomId, taskId, patch);
        if (body.owner !== undefined) {
          let homeHost = host.hostId;
          if (!host.agents?.has?.(body.owner)) {
            for (const orgId of host.orgEvents.keys()) {
              const card = host.directoryAgents(orgId).find((item) => item.agentId === body.owner);
              if (card?.homeHost) homeHost = card.homeHost;
            }
          }
          if (body.owner) host.assignTask(roomId, taskId, { agentId: body.owner, homeHost });
        }
        host.processAgents().catch(() => {});
        const updated = findTask(host, taskId);
        send(res, 200, {
          ok: true,
          task: updated ? legacyTask(host, updated, host.roomState(roomId)?.name ?? null, map) : null,
        });
        return;
      }
      if (method === "DELETE" && parts.length === 3) {
        try {
          host.cancelTask(roomId, taskId, "deleted");
        } catch {
          // already terminal
        }
        send(res, 200, { ok: true });
        return;
      }
      if (method === "POST" && parts[3] === "dispatch") {
        host.processAgents().catch(() => {});
        send(res, 200, { ok: true });
        return;
      }
      if (method === "POST" && parts[3] === "retry") {
        host.processAgents().catch(() => {});
        send(res, 200, { ok: true });
        return;
      }
      if (method === "POST" && parts[3] === "release") {
        const body = await readJson(req);
        try {
          host.releaseTask(roomId, taskId, { agentId: body.agentId ?? task.claim?.agentId });
        } catch {
          // ignore
        }
        send(res, 200, { ok: true });
        return;
      }
      if (method === "POST" && parts[3] === "decompose") {
        const body = await readJson(req);
        try {
          host.decomposeTask(roomId, taskId, body.children ?? []);
        } catch (err) {
          throw Object.assign(new Error(err.message), { status: 400 });
        }
        send(res, 200, { ok: true });
        return;
      }
      if (method === "POST" && parts[3] === "verify") {
        const body = await readJson(req);
        host.verifyTask(roomId, taskId, {
          passed: body.verdict !== "failed",
          evidence: body.evidence ?? [],
          verifier: host.masterId,
        });
        send(res, 200, { ok: true });
        return;
      }
      if (method === "POST" && parts[3] === "artifacts") {
        await readJson(req).catch(() => ({}));
        send(res, 200, { ok: true });
        return;
      }
      if (method === "POST" && parts[3] === "checkpoints") {
        await readJson(req).catch(() => ({}));
        send(res, 200, { ok: true });
        return;
      }
      if (method === "GET" && parts[3] === "events") {
        const artifacts = (task.artifacts ?? []).map((artifact, index) => ({
          id: `${taskId}:${index}`,
          kind: artifact.kind ?? "file",
          ref: artifact.ref ?? "",
          title: artifact.title ?? "",
          createdAt: artifact.createdAt ?? task.completedAt ?? task.createdAt ?? Date.now(),
        }));
        for (const extra of host.legacyArtifacts?.get?.(taskId) ?? []) artifacts.push(extra);
        const events = host
          .auditEvents({ limit: 500, agentId: "" })
          .filter((entry) => entry.taskId === taskId)
          .map((entry) => ({ ...entry, ts: entry.ts ?? 0 }));
        send(res, 200, {
          task: legacyTask(host, task, host.roomState(roomId)?.name ?? null, map),
          events,
          artifacts,
          questions: [],
        });
        return;
      }
      if (method === "POST" && parts[3] === "room" && parts[4] === "archive") {
        send(res, 200, { ok: true });
        return;
      }
      if (method === "POST" && parts[3] === "room" && parts.length === 4) {
        send(res, 200, { ok: true, roomId });
        return;
      }
      if (method === "POST" && parts[3] === "questions" && parts[5] === "resolve") {
        send(res, 200, { ok: true });
        return;
      }
    }

    if (method === "GET" && url.pathname === "/api/artifacts") {
      const taskId = String(url.searchParams.get("taskId") ?? "");
      send(res, 200, { artifacts: host.legacyArtifacts?.get?.(taskId) ?? [] });
      return;
    }
    if (method === "POST" && url.pathname === "/api/artifacts") {
      const body = await readJson(req);
      const taskId = String(body.taskId ?? "");
      if (!taskId) throw Object.assign(new Error("taskId required"), { status: 400 });
      const artifact = {
        id: `artifact_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        taskId,
        roomId: body.roomId ?? null,
        kind: String(body.kind ?? "file"),
        ref: String(body.ref ?? ""),
        title: String(body.title ?? ""),
        createdAt: Date.now(),
      };
      host.legacyArtifacts ??= new Map();
      const list = host.legacyArtifacts.get(taskId) ?? [];
      list.push(artifact);
      host.legacyArtifacts.set(taskId, list);
      send(res, 200, { ok: true, artifact });
      return;
    }
    if (method === "DELETE" && parts[1] === "artifacts" && parts[2]) {
      const id = decode(parts[2]);
      if (host.legacyArtifacts) {
        for (const [taskId, list] of host.legacyArtifacts) {
          host.legacyArtifacts.set(
            taskId,
            list.filter((item) => item.id !== id),
          );
        }
      }
      send(res, 200, { ok: true });
      return;
    }

    // Unsupported/legacy admin or team endpoints can be safe no-ops so the
    // original UI keeps working instead of failing whole screens.
    if (url.pathname.startsWith("/api/teams")) {
      send(res, 200, { ok: true, teams: [] });
      return;
    }
    if (url.pathname.startsWith("/api/users")) {
      send(res, 200, { ok: true, users: [] });
      return;
    }
    if (url.pathname.startsWith("/api/workspaces")) {
      send(res, 200, { ok: true, workspaces: [] });
      return;
    }
    if (url.pathname.startsWith("/api/approvals")) {
      send(res, 200, { ok: true, approvals: [], grants: [] });
      return;
    }
    if (method === "GET" && url.pathname === "/api/admin/rooms") {
      const q = String(url.searchParams.get("q") ?? "")
        .trim()
        .toLowerCase();
      const map = fullNameMap(host);
      const rooms = allRooms(host, map)
        .filter(
          (room) =>
            !q ||
            String(room.name ?? "")
              .toLowerCase()
              .includes(q),
        )
        .map((room) => {
          const humanMembers = room.members.filter((member) => member.kind === "human");
          const agentMembers = room.members.filter((member) => member.kind === "agent");
          const owner = room.ownerId ? map.get(room.ownerId) : null;
          return {
            id: room.id,
            name: room.name,
            kind: room.kind,
            visibility: room.visibility,
            ownerId: room.ownerId ?? null,
            ownerName: owner?.displayName ?? null,
            ownerless: !owner,
            humanless: humanMembers.length === 0,
            humanCount: humanMembers.length,
            agentCount: agentMembers.length,
            memberCount: room.members.length,
            paused: Boolean(room.paused),
            pausedReason: room.pausedReason ?? null,
            invitePolicy: room.invitePolicy ?? null,
            speakingMode: room.speakingMode ?? null,
            createdAt: room.createdAt ?? null,
            isMember: room.isMember,
          };
        });
      send(res, 200, { rooms });
      return;
    }
    if (parts[1] === "admin" && parts[2] === "rooms" && parts[3]) {
      const roomId = decode(parts[3]);
      const map = fullNameMap(host);
      const state = host.roomState(roomId);
      if (!state) throw Object.assign(new Error("room not found"), { status: 404 });
      if (method === "GET" && parts.length === 4) {
        const room = legacyRoom(host, roomId, map);
        const roomTasks = allTasks(host, map).filter((task) => task.roomId === roomId);
        send(res, 200, {
          room,
          settings: {
            visibility: room.visibility,
            invitePolicy: room.invitePolicy,
            speakingMode: room.speakingMode,
            mode: state.settings?.mode ?? "bus",
            tenantId: state.tenantId ?? null,
            createdAt: room.createdAt ?? null,
            leaderId: room.leaderId,
            dailyBudgetUsd: room.dailyBudgetUsd ?? 0,
          },
          viewer: {
            id: host.masterId,
            matrixId: host.masterId,
            username: host.publicProfile().username,
            displayName: host.publicProfile().displayName,
            role: "admin",
          },
          members: room.members.map((member) => ({
            ...member,
            status: "active",
            matrixId: member.id,
            templateId: "generic",
            ownerId: host.masterId,
            hostId: "local",
          })),
          tasks: roomTasks,
          activity: { events: [] },
          candidates: {
            humans: orgDirectory(host).humans.filter((human) => !room.memberIds.includes(human.id)),
            agents: allAgentViews(host).filter((agent) => !room.memberIds.includes(agent.id)),
          },
          messages: [],
        });
        return;
      }
      if (method === "GET" && parts[4] === "messages") {
        const payload = messagesPayload(host, roomId, map);
        send(res, 200, { messages: payload.messages, page: null, next: null });
        return;
      }
      if (method === "PATCH" && parts.length === 4) {
        const body = await readJson(req);
        const patch = {};
        if (body.name !== undefined) patch.name = body.name;
        if (body.visibility !== undefined) patch.visibility = body.visibility;
        if (body.invitePolicy !== undefined) patch.invitePolicy = body.invitePolicy;
        if (body.speakingMode !== undefined) patch.speakingMode = body.speakingMode;
        if (body.mode !== undefined) patch.mode = body.mode;
        if (body.leaderId !== undefined) patch.leader = body.leaderId || null;
        if (body.dailyBudgetUsd !== undefined) patch.dailyBudgetUsd = Number(body.dailyBudgetUsd) || 0;
        host.updateRoomSettings(roomId, patch);
        send(res, 200, { ok: true });
        return;
      }
      if (method === "DELETE" && parts.length === 4) {
        host.dissolveRoom(roomId, { reason: "deleted from admin" });
        send(res, 200, { ok: true });
        return;
      }
      if (method === "POST" && parts[4] === "owner") {
        const body = await readJson(req);
        host.transferRoomOwner(roomId, String(body.userId ?? ""));
        send(res, 200, { ok: true });
        return;
      }
      if (method === "POST" && parts[4] === "members") {
        const body = await readJson(req);
        const orgId = state.tenantId ?? host.listOrgs().find((org) => org.member)?.orgId ?? null;
        const added = [];
        const failed = [];
        for (const id of [...(body.agentIds ?? []), ...(body.userIds ?? [])]) {
          try {
            const member = resolveMember(host, orgId, id);
            host.inviteToRoom(roomId, member);
            const localAgent = host.agents?.get?.(id);
            if (localAgent) host.joinRoom(roomId, localAgent.identity);
            added.push(id);
          } catch (err) {
            failed.push({ id, error: String(err?.message ?? err) });
          }
        }
        send(res, 200, { ok: true, added, failed });
        return;
      }
      if (method === "DELETE" && parts[4] === "members" && parts[5]) {
        host.removeFromRoom(roomId, decode(parts[5]));
        send(res, 200, { ok: true });
        return;
      }
      if (method === "POST" && parts[4] === "join") {
        try {
          host.joinRoom(roomId);
        } catch {
          // already active
        }
        send(res, 200, { ok: true });
        return;
      }
      if (method === "POST" && parts[4] === "pause") {
        const body = await readJson(req);
        host.updateRoomSettings(roomId, { paused: Boolean(body.paused) });
        send(res, 200, { ok: true });
        return;
      }
    }
    if (method === "POST" && url.pathname === "/api/admin/tools-mode") {
      const body = await readJson(req);
      const mode = ["template", "full", "off"].includes(body.mode) ? body.mode : "template";
      for (const agentId of host.agents?.keys?.() ?? []) {
        host.updateAgentConfig(agentId, { toolsMode: mode, toolsEnabled: mode !== "off" });
      }
      send(res, 200, { ok: true });
      return;
    }
    if (method === "POST" && url.pathname === "/api/admin/pause-all") {
      const body = await readJson(req).catch(() => ({}));
      for (const agentId of host.agents?.keys?.() ?? []) {
        host.updateAgentConfig(agentId, { paused: Boolean(body.paused) });
      }
      send(res, 200, { ok: true });
      return;
    }
    if (parts[1] === "issues" && parts[2]) {
      await readJson(req).catch(() => ({}));
      send(res, 200, { ok: true });
      return;
    }
    if (method === "POST" && /^\/api\/team-templates\/[^/]+\/create$/.test(url.pathname)) {
      await readJson(req).catch(() => ({}));
      throw Object.assign(new Error("去中心化模式暂未接入小队模板一键创建"), { status: 501 });
    }
    if (method === "POST" && url.pathname === "/api/intake") {
      await readJson(req).catch(() => ({}));
      throw Object.assign(new Error("去中心化模式暂未接入需求顾问（intake）"), { status: 501 });
    }
    if (url.pathname === "/api/hosts" && method !== "GET") {
      await readJson(req).catch(() => ({}));
      throw Object.assign(new Error("去中心化模式使用组织 host（设置 → 去中心化组织网络）管理节点"), {
        status: 501,
      });
    }
    if (url.pathname.startsWith("/api/auth/")) {
      if (method === "GET" && url.pathname === "/api/auth/sessions") {
        send(res, 200, { sessions: [] });
        return;
      }
      if (url.pathname === "/api/auth/logout" || url.pathname === "/api/auth/logout-all") {
        send(res, 200, { ok: true });
        return;
      }
      throw Object.assign(new Error("本机模式无需登录/注册；身份由本机机主密钥确定"), { status: 400 });
    }
    if (url.pathname.startsWith("/api/admin/")) {
      if (method === "GET") send(res, 200, { rooms: [], approvals: [], tasks: [], turns: [] });
      else send(res, 200, { ok: true });
      return;
    }
    if (url.pathname === "/api/team-templates" || url.pathname === "/api/role-templates") {
      send(res, 200, {});
      return;
    }
    send(res, 404, { error: `legacy api not found: ${method} ${url.pathname}` });
  } catch (err) {
    send(res, err?.status ?? 500, { error: String(err?.message ?? err) });
  }
}
