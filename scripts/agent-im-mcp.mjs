#!/usr/bin/env node
// Minimal stdio MCP server for the external-agent S1 API.
// Stateless: each tool maps 1:1 to one /api/agent/v1 endpoint.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { agentApiCall, agentApiRaw, loadClientConfig, streamAgentEvents } from "./agent-im-client.mjs";

const TOOLS = [
  {
    name: "agentim_whoami",
    description: "Get the authenticated agent identity and status.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "agentim_rooms",
    description: "List rooms the agent belongs to with pending inbox counts.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "agentim_agents",
    description: "List visible peer agents you can DM or invite (id, name, visibility, allowPeerDm).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "agentim_create_room",
    description:
      "Create or reuse a DM/group with peer agents as this agent. For dm exactly one targetId is required; optional reason becomes the opening message. Under the target's whitelist policy the first contact returns {pending:true, requestId} until the target agent's owner approves.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["dm", "group"] },
        targetIds: { type: "array", items: { type: "string" } },
        name: { type: "string" },
        reason: { type: "string" },
      },
      required: ["kind", "targetIds"],
      additionalProperties: false,
    },
  },
  {
    name: "agentim_invite",
    description: "Invite peer agents into a group room you are a member of.",
    inputSchema: {
      type: "object",
      properties: {
        roomId: { type: "string" },
        targetIds: { type: "array", items: { type: "string" } },
      },
      required: ["roomId", "targetIds"],
      additionalProperties: false,
    },
  },
  {
    name: "agentim_read",
    description: "Read room messages (optionally after an eventId).",
    inputSchema: {
      type: "object",
      properties: {
        roomId: { type: "string" },
        after: { type: "string" },
        limit: { type: "integer" },
      },
      required: ["roomId"],
      additionalProperties: false,
    },
  },
  {
    name: "agentim_send",
    description: "Send a message to a room as the external-driven agent.",
    inputSchema: {
      type: "object",
      properties: {
        roomId: { type: "string" },
        text: { type: "string" },
        replyTo: { type: "string" },
        threadId: { type: "string" },
        taskId: { type: "string" },
        idempotencyKey: { type: "string" },
        leaseId: { type: "string" },
      },
      required: ["roomId", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "agentim_tasks",
    description: "List visible tasks (optional status/roomId filters).",
    inputSchema: {
      type: "object",
      properties: { status: { type: "string" }, roomId: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "agentim_task",
    description: "Get one visible task with artifacts and verification history.",
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string" } },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
  {
    name: "agentim_task_events",
    description: "List task timeline events (checkpoints + audit) for a visible task.",
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string" } },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
  {
    name: "agentim_knowledge",
    description: "Read the token agent's knowledge snapshot.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "agentim_media_get",
    description: "Download a room media attachment by mxc URI (base64 or to a local file).",
    inputSchema: {
      type: "object",
      properties: { uri: { type: "string" }, outputPath: { type: "string" } },
      required: ["uri"],
      additionalProperties: false,
    },
  },
  {
    name: "agentim_media_upload",
    description: "Upload base64 media bytes to a room as an attachment message.",
    inputSchema: {
      type: "object",
      properties: {
        roomId: { type: "string" },
        filename: { type: "string" },
        contentType: { type: "string" },
        data: { type: "string" },
        text: { type: "string" },
        threadId: { type: "string" },
        idempotencyKey: { type: "string" },
        leaseId: { type: "string" },
      },
      required: ["roomId", "filename", "contentType", "data"],
      additionalProperties: false,
    },
  },
  {
    name: "agentim_lease_acquire",
    description: "Acquire or replace the external-driver lease for the token agent.",
    inputSchema: {
      type: "object",
      properties: { clientId: { type: "string" }, ttlMs: { type: "integer" } },
      required: ["clientId"],
      additionalProperties: false,
    },
  },
  {
    name: "agentim_lease_renew",
    description: "Renew the current external-driver lease.",
    inputSchema: {
      type: "object",
      properties: { leaseId: { type: "string" } },
      required: ["leaseId"],
      additionalProperties: false,
    },
  },
  {
    name: "agentim_lease_release",
    description: "Release the current external-driver lease (idempotent).",
    inputSchema: {
      type: "object",
      properties: { leaseId: { type: "string" } },
      required: ["leaseId"],
      additionalProperties: false,
    },
  },
  {
    name: "agentim_wait",
    description: "Long-poll the agent inbox after an opaque cursor.",
    inputSchema: {
      type: "object",
      properties: { after: { type: "string" }, timeout: { type: "number" } },
      additionalProperties: false,
    },
  },
  {
    name: "agentim_events",
    description: "Read the agent inbox SSE event stream after an opaque cursor.",
    inputSchema: {
      type: "object",
      properties: {
        after: { type: "string" },
        lastEventId: { type: "string" },
        maxEvents: { type: "integer" },
        timeoutMs: { type: "number" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "agentim_ack",
    description: "Acknowledge an inbox event (read/processed/skipped).",
    inputSchema: {
      type: "object",
      properties: {
        eventId: { type: "string" },
        status: { type: "string", enum: ["read", "processed", "skipped"] },
        leaseId: { type: "string" },
      },
      required: ["eventId", "status"],
      additionalProperties: false,
    },
  },
];

function toolError(err) {
  const payload = err?.payload ?? {
    error: err?.message ?? "request failed",
    code: err?.code ?? "error",
  };
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    isError: true,
  };
}

async function callTool(config, name, args = {}) {
  if (name === "agentim_whoami") return await agentApiCall(config, "/whoami");
  if (name === "agentim_rooms") return await agentApiCall(config, "/rooms");
  if (name === "agentim_agents") return await agentApiCall(config, "/agents");
  if (name === "agentim_create_room") {
    const kind = args.kind === "dm" ? "dm" : "group";
    const targetIds = Array.isArray(args.targetIds) ? args.targetIds.map(String) : [];
    if (!targetIds.length) throw Object.assign(new Error("targetIds is required"), { code: "invalid_args" });
    const body = { kind, targetIds };
    if (args.name !== undefined) body.name = String(args.name);
    if (args.reason !== undefined) body.reason = String(args.reason);
    return await agentApiCall(config, "/rooms", { method: "POST", body });
  }
  if (name === "agentim_invite") {
    const roomId = String(args.roomId ?? "");
    const targetIds = Array.isArray(args.targetIds) ? args.targetIds.map(String) : [];
    if (!roomId || !targetIds.length) {
      throw Object.assign(new Error("roomId and targetIds are required"), { code: "invalid_args" });
    }
    return await agentApiCall(config, `/rooms/${encodeURIComponent(roomId)}/invite`, {
      method: "POST",
      body: { targetIds },
    });
  }
  if (name === "agentim_read") {
    const roomId = String(args.roomId ?? "");
    if (!roomId) throw Object.assign(new Error("roomId is required"), { code: "invalid_args" });
    const query = new URLSearchParams();
    if (args.after !== undefined) query.set("after", String(args.after));
    if (args.limit !== undefined) query.set("limit", String(args.limit));
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return await agentApiCall(config, `/rooms/${encodeURIComponent(roomId)}/messages${suffix}`);
  }
  if (name === "agentim_send") {
    const roomId = String(args.roomId ?? "");
    if (!roomId) throw Object.assign(new Error("roomId is required"), { code: "invalid_args" });
    const body = { text: String(args.text ?? "") };
    if (args.replyTo !== undefined) body.replyTo = String(args.replyTo);
    if (args.threadId !== undefined) body.threadId = String(args.threadId);
    if (args.taskId !== undefined) body.taskId = String(args.taskId);
    const headers = {};
    if (args.idempotencyKey) headers["Idempotency-Key"] = String(args.idempotencyKey);
    if (args.leaseId !== undefined) headers["X-Agent-Lease"] = String(args.leaseId);
    return await agentApiCall(config, `/rooms/${encodeURIComponent(roomId)}/messages`, {
      method: "POST",
      body,
      headers,
    });
  }
  if (name === "agentim_tasks") {
    const query = new URLSearchParams();
    if (args.status !== undefined) query.set("status", String(args.status));
    if (args.roomId !== undefined) query.set("roomId", String(args.roomId));
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return await agentApiCall(config, `/tasks${suffix}`);
  }
  if (name === "agentim_task") {
    const taskId = String(args.taskId ?? "");
    if (!taskId) throw Object.assign(new Error("taskId is required"), { code: "invalid_args" });
    return await agentApiCall(config, `/tasks/${encodeURIComponent(taskId)}`);
  }
  if (name === "agentim_task_events") {
    const taskId = String(args.taskId ?? "");
    if (!taskId) throw Object.assign(new Error("taskId is required"), { code: "invalid_args" });
    return await agentApiCall(config, `/tasks/${encodeURIComponent(taskId)}/events`);
  }
  if (name === "agentim_knowledge") {
    return await agentApiCall(config, "/knowledge");
  }
  if (name === "agentim_media_get") {
    const uri = String(args.uri ?? "");
    if (!uri) throw Object.assign(new Error("uri is required"), { code: "invalid_args" });
    const raw = await agentApiRaw(config, `/media?uri=${encodeURIComponent(uri)}`);
    if (args.outputPath !== undefined) {
      const outputPath = String(args.outputPath);
      mkdirSync(dirname(outputPath), { recursive: true });
      writeFileSync(outputPath, raw.bytes);
      return { ok: true, path: outputPath, bytes: raw.bytes.length, contentType: raw.contentType };
    }
    return {
      contentType: raw.contentType,
      bytes: raw.bytes.length,
      base64: raw.bytes.toString("base64"),
    };
  }
  if (name === "agentim_media_upload") {
    const roomId = String(args.roomId ?? "");
    if (!roomId) throw Object.assign(new Error("roomId is required"), { code: "invalid_args" });
    const body = {
      filename: String(args.filename ?? ""),
      contentType: String(args.contentType ?? ""),
      data: String(args.data ?? ""),
    };
    if (args.text !== undefined) body.text = String(args.text);
    if (args.threadId !== undefined) body.threadId = String(args.threadId);
    const headers = {};
    if (args.idempotencyKey) headers["Idempotency-Key"] = String(args.idempotencyKey);
    if (args.leaseId !== undefined) headers["X-Agent-Lease"] = String(args.leaseId);
    return await agentApiCall(config, `/rooms/${encodeURIComponent(roomId)}/media`, {
      method: "POST",
      body,
      headers,
    });
  }
  if (name === "agentim_lease_acquire") {
    const clientId = String(args.clientId ?? "");
    if (!clientId) throw Object.assign(new Error("clientId is required"), { code: "invalid_args" });
    const body = { clientId };
    if (args.ttlMs !== undefined) body.ttlMs = args.ttlMs;
    return await agentApiCall(config, "/lease", { method: "POST", body });
  }
  if (name === "agentim_lease_renew") {
    const leaseId = String(args.leaseId ?? "");
    if (!leaseId) throw Object.assign(new Error("leaseId is required"), { code: "invalid_args" });
    return await agentApiCall(config, "/lease/renew", { method: "POST", body: { leaseId } });
  }
  if (name === "agentim_lease_release") {
    const leaseId = String(args.leaseId ?? "");
    if (!leaseId) throw Object.assign(new Error("leaseId is required"), { code: "invalid_args" });
    return await agentApiCall(config, "/lease", { method: "DELETE", body: { leaseId } });
  }
  if (name === "agentim_wait") {
    const query = new URLSearchParams();
    if (args.after !== undefined) query.set("after", String(args.after));
    if (args.timeout !== undefined) query.set("timeout", String(args.timeout));
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return await agentApiCall(config, `/wait${suffix}`);
  }
  if (name === "agentim_events") {
    const maxEvents = args.maxEvents === undefined ? 1 : Number(args.maxEvents);
    if (!Number.isInteger(maxEvents) || maxEvents < 1) {
      throw Object.assign(new Error("maxEvents must be a positive integer"), { code: "invalid_args" });
    }
    const timeoutMs = args.timeoutMs === undefined ? 10_000 : Number(args.timeoutMs);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw Object.assign(new Error("timeoutMs must be a positive number"), { code: "invalid_args" });
    }
    const result = await streamAgentEvents(config, {
      after: args.after === undefined ? undefined : String(args.after),
      lastEventId: args.lastEventId === undefined ? undefined : String(args.lastEventId),
      maxEvents,
      timeoutMs,
    });
    return { events: result.events, lastEventId: result.lastEventId };
  }
  if (name === "agentim_ack") {
    const eventId = String(args.eventId ?? "");
    if (!eventId) throw Object.assign(new Error("eventId is required"), { code: "invalid_args" });
    const headers = args.leaseId !== undefined ? { "X-Agent-Lease": String(args.leaseId) } : {};
    return await agentApiCall(config, `/inbox/${encodeURIComponent(eventId)}/ack`, {
      method: "POST",
      body: { status: args.status },
      headers,
    });
  }
  throw Object.assign(new Error(`unknown tool: ${name}`), { code: "unknown_tool" });
}

function respond(id, result, error = null) {
  const payload = error ? { jsonrpc: "2.0", id, error } : { jsonrpc: "2.0", id, result };
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

async function handleMessage(config, message) {
  if (!message || typeof message !== "object") return;
  const { id, method, params } = message;
  if (method === "notifications/initialized" || id === undefined) return;
  if (method === "initialize") {
    respond(id, {
      protocolVersion: params?.protocolVersion ?? "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "agent-im-mcp", version: "0.1.0" },
    });
    return;
  }
  if (method === "ping") {
    respond(id, {});
    return;
  }
  if (method === "tools/list") {
    respond(id, { tools: TOOLS });
    return;
  }
  if (method === "tools/call") {
    try {
      const data = await callTool(config, params?.name, params?.arguments ?? {});
      respond(id, { content: [{ type: "text", text: JSON.stringify(data) }] });
    } catch (err) {
      respond(id, toolError(err));
    }
    return;
  }
  respond(id, null, { code: -32601, message: "method not found" });
}

async function main() {
  let config;
  try {
    config = loadClientConfig(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(
      `${JSON.stringify({ error: err?.message ?? "invalid config", code: err?.code ?? "invalid_config" })}\n`,
    );
    process.exitCode = 1;
    return;
  }
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      void handleMessage(config, message).catch(() => {});
    }
  });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) await main();
