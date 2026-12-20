#!/usr/bin/env node
// Thin CLI for the external-agent S1 API (/api/agent/v1).
// Token comes from AGENT_IM_AGENT_TOKEN or a 0600 --config JSON file; it is
// never accepted in argv and never printed.

import { readFileSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";

function fail(code, error) {
  const payload = JSON.stringify({ error: error || code, code });
  process.stderr.write(`${payload}\n`);
  process.exitCode = 1;
}

export function loadClientConfig(argv = []) {
  let configPath = null;
  const args = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--config") {
      configPath = argv[index + 1] ?? null;
      index += 1;
      if (!configPath) throw Object.assign(new Error("--config requires a path"), { code: "invalid_config" });
    } else {
      args.push(arg);
    }
  }
  let fileConfig = {};
  if (configPath) {
    if (process.platform !== "win32") {
      const mode = statSync(configPath).mode & 0o777;
      if (mode & 0o077) {
        throw Object.assign(new Error("config file must be 0600"), { code: "insecure_config" });
      }
    }
    try {
      fileConfig = JSON.parse(readFileSync(configPath, "utf8"));
    } catch {
      throw Object.assign(new Error("cannot read config file"), { code: "invalid_config" });
    }
  }
  const url = String(process.env.AGENT_IM_URL ?? fileConfig?.url ?? "")
    .trim()
    .replace(/\/+$/, "");
  const token = String(process.env.AGENT_IM_AGENT_TOKEN ?? fileConfig?.token ?? "").trim();
  if (!url) throw Object.assign(new Error("AGENT_IM_URL is required"), { code: "missing_url" });
  if (!token) {
    throw Object.assign(new Error("AGENT_IM_AGENT_TOKEN or --config token is required"), {
      code: "missing_token",
    });
  }
  return { url, token, args };
}

export async function agentApiCall(config, path, { method = "GET", body, headers = {} } = {}) {
  const finalHeaders = {
    Authorization: `Bearer ${config.token}`,
    ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    ...headers,
  };
  let res;
  try {
    res = await fetch(`${config.url}/api/agent/v1${path}`, {
      method,
      headers: finalHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    throw Object.assign(new Error(err?.message || "request failed"), { code: "network_error" });
  }
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: "invalid JSON response", code: "invalid_response" };
  }
  if (!res.ok) {
    const payload = data && typeof data === "object" ? data : { error: text || "request failed" };
    throw Object.assign(new Error(payload.error || `HTTP ${res.status}`), {
      code: payload.code || `http_${res.status}`,
      payload,
    });
  }
  return data;
}

export async function streamAgentEvents(
  config,
  { after, lastEventId, maxEvents = 0, timeoutMs = 0, onEvent } = {},
) {
  const query = new URLSearchParams();
  if (after !== undefined) query.set("after", after);
  const suffix = query.toString() ? `?${query.toString()}` : "";
  const headers = { Authorization: `Bearer ${config.token}`, Accept: "text/event-stream" };
  if (lastEventId !== undefined) headers["Last-Event-ID"] = lastEventId;
  const controller = new AbortController();
  let timedOut = false;
  let timer = null;
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer.unref?.();
  }
  const events = [];
  let inboxCount = 0;
  let lastId = null;
  const emit = (evt) => {
    events.push(evt);
    if (evt.event === "inbox") {
      inboxCount += 1;
      if (typeof evt.id === "string") lastId = evt.id;
    }
    onEvent?.(evt);
  };
  const parseBlock = (block) => {
    let type = "message";
    let id;
    let hasFields = false;
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (!line || line.startsWith(":")) continue;
      const idx = line.indexOf(":");
      const field = idx === -1 ? line : line.slice(0, idx);
      let value = idx === -1 ? "" : line.slice(idx + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") {
        type = value;
        hasFields = true;
      } else if (field === "id") {
        id = value;
        hasFields = true;
      } else if (field === "data") {
        dataLines.push(value);
        hasFields = true;
      }
    }
    if (!hasFields) return null;
    if (!id && type === "message" && dataLines.length === 0) return null;
    const raw = dataLines.join("\n");
    let data = raw;
    if (raw) {
      try {
        data = JSON.parse(raw);
      } catch {
        data = raw;
      }
    } else {
      data = null;
    }
    return { ...(id !== undefined ? { id } : {}), event: type, data };
  };
  try {
    let res;
    try {
      res = await fetch(`${config.url}/api/agent/v1/events${suffix}`, { headers, signal: controller.signal });
    } catch (err) {
      if (timedOut) return { events, lastEventId: lastId, timedOut: true };
      throw Object.assign(new Error(err?.message || "request failed"), { code: "network_error" });
    }
    if (!res.ok) {
      const text = await res.text();
      let payload;
      try {
        payload = text ? JSON.parse(text) : null;
      } catch {
        payload = null;
      }
      const data = payload && typeof payload === "object" ? payload : { error: text || "request failed" };
      throw Object.assign(new Error(data.error || `HTTP ${res.status}`), {
        code: data.code || `http_${res.status}`,
        payload: data,
      });
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let done = false;
    while (!done) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch (err) {
        if (timedOut || controller.signal.aborted) break;
        throw Object.assign(new Error(err?.message || "stream failed"), { code: "network_error" });
      }
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      while (!done) {
        const match = /\r?\n\r?\n/.exec(buffer);
        if (!match) break;
        const block = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const evt = parseBlock(block);
        if (!evt) continue;
        emit(evt);
        if (maxEvents > 0 && inboxCount >= maxEvents) {
          done = true;
          controller.abort();
          try {
            await reader.cancel();
          } catch {
            // closed
          }
          break;
        }
      }
    }
    return { events, lastEventId: lastId, timedOut };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function parseFlagArgs(args, { values = [], flags = [] } = {}) {
  const out = {};
  const positional = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg.startsWith("--")) {
      const name = arg.slice(2);
      if (flags.includes(name)) {
        out[name] = true;
      } else if (values.includes(name)) {
        const value = args[index + 1];
        if (value === undefined) {
          throw Object.assign(new Error(`missing value for --${name}`), { code: "invalid_args" });
        }
        out[name] = value;
        index += 1;
      } else {
        throw Object.assign(new Error(`unknown option --${name}`), { code: "invalid_args" });
      }
    } else {
      positional.push(arg);
    }
  }
  return { out, positional };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

export async function runCli(argv = process.argv.slice(2)) {
  let config;
  try {
    const loaded = loadClientConfig(argv);
    config = loaded;
    const [command, ...rest] = loaded.args;
    if (!command) throw Object.assign(new Error("missing command"), { code: "invalid_args" });
    if (command === "whoami") {
      return await agentApiCall(config, "/whoami");
    }
    if (command === "rooms") {
      return await agentApiCall(config, "/rooms");
    }
    if (command === "read") {
      const { out, positional } = parseFlagArgs(rest, { values: ["after", "limit"] });
      const roomId = positional[0];
      if (!roomId) throw Object.assign(new Error("read requires <roomId>"), { code: "invalid_args" });
      const query = new URLSearchParams();
      if (out.after !== undefined) query.set("after", out.after);
      if (out.limit !== undefined) query.set("limit", out.limit);
      const suffix = query.toString() ? `?${query.toString()}` : "";
      return await agentApiCall(config, `/rooms/${encodeURIComponent(roomId)}/messages${suffix}`);
    }
    if (command === "send") {
      const { out, positional } = parseFlagArgs(rest, {
        values: ["text", "thread", "reply-to", "task-id", "idempotency-key"],
        flags: ["stdin"],
      });
      const roomId = positional[0];
      if (!roomId) throw Object.assign(new Error("send requires <roomId>"), { code: "invalid_args" });
      if (out.stdin && out.text !== undefined) {
        throw Object.assign(new Error("use either --text or --stdin"), { code: "invalid_args" });
      }
      if (!out.stdin && out.text === undefined) {
        throw Object.assign(new Error("send requires --text or --stdin"), { code: "invalid_args" });
      }
      const text = out.stdin ? await readStdin() : out.text;
      const body = { text };
      if (out.thread !== undefined) body.threadId = out.thread;
      if (out["reply-to"] !== undefined) body.replyTo = out["reply-to"];
      if (out["task-id"] !== undefined) body.taskId = out["task-id"];
      const headers = out["idempotency-key"] ? { "Idempotency-Key": out["idempotency-key"] } : {};
      return await agentApiCall(config, `/rooms/${encodeURIComponent(roomId)}/messages`, {
        method: "POST",
        body,
        headers,
      });
    }
    if (command === "wait") {
      const { out } = parseFlagArgs(rest, { values: ["after", "timeout"] });
      const query = new URLSearchParams();
      if (out.after !== undefined) query.set("after", out.after);
      if (out.timeout !== undefined) query.set("timeout", out.timeout);
      const suffix = query.toString() ? `?${query.toString()}` : "";
      return await agentApiCall(config, `/wait${suffix}`);
    }
    if (command === "events") {
      const { out } = parseFlagArgs(rest, {
        values: ["after", "last-event-id", "max-events", "timeout"],
      });
      let maxEvents = 0;
      if (out["max-events"] !== undefined) {
        const parsed = Number(out["max-events"]);
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw Object.assign(new Error("--max-events must be a positive integer"), { code: "invalid_args" });
        }
        maxEvents = parsed;
      }
      let timeoutMs = 0;
      if (out.timeout !== undefined) {
        const seconds = Number(out.timeout);
        if (!Number.isFinite(seconds) || seconds < 0) {
          throw Object.assign(new Error("--timeout must be a non-negative number of seconds"), {
            code: "invalid_args",
          });
        }
        timeoutMs = seconds * 1000;
      }
      await streamAgentEvents(config, {
        after: out.after,
        lastEventId: out["last-event-id"],
        maxEvents,
        timeoutMs,
        onEvent: (evt) => process.stdout.write(`${JSON.stringify(evt)}\n`),
      });
      return null;
    }
    if (command === "ack") {
      const { out, positional } = parseFlagArgs(rest, { values: ["status"] });
      const eventId = positional[0];
      if (!eventId) throw Object.assign(new Error("ack requires <eventId>"), { code: "invalid_args" });
      if (!["read", "processed", "skipped"].includes(out.status)) {
        throw Object.assign(new Error("ack requires --status read|processed|skipped"), {
          code: "invalid_args",
        });
      }
      return await agentApiCall(config, `/inbox/${encodeURIComponent(eventId)}/ack`, {
        method: "POST",
        body: { status: out.status },
      });
    }
    throw Object.assign(new Error(`unknown command: ${command}`), { code: "invalid_args" });
  } catch (err) {
    if (err?.payload) throw err;
    fail(err?.code ?? "invalid_args", err?.message ?? "request failed");
    return null;
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    const result = await runCli();
    if (result !== null) process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (err) {
    const payload = err?.payload ?? { error: err?.message ?? "request failed", code: err?.code ?? "error" };
    fail(payload.code ?? "error", payload.error ?? err?.message ?? "request failed");
  }
}
