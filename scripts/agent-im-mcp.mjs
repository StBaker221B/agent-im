#!/usr/bin/env node
// Minimal stdio MCP server for the external-agent S1 API.
// Stateless: each tool maps 1:1 to one /api/agent/v1 endpoint.

import { pathToFileURL } from "node:url";
import { agentApiCall, loadClientConfig, streamAgentEvents } from "./agent-im-client.mjs";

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
      },
      required: ["roomId", "text"],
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
    const headers = args.idempotencyKey ? { "Idempotency-Key": String(args.idempotencyKey) } : {};
    return await agentApiCall(config, `/rooms/${encodeURIComponent(roomId)}/messages`, {
      method: "POST",
      body,
      headers,
    });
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
    return await agentApiCall(config, `/inbox/${encodeURIComponent(eventId)}/ack`, {
      method: "POST",
      body: { status: args.status },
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
