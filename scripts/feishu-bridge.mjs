#!/usr/bin/env node
// Minimal Feishu <-> Agent IM bridge (R-EXT-FEISHU-01).
//
// Inbound: Feishu event callback (POST /feishu/events) maps chat_id -> Agent IM
// room and posts the text through the external-agent API (Idempotency-Key =
// feishu message_id). Outbound: polls mapped Agent IM rooms and posts new
// non-bridge messages back to the matching Feishu chat via im/v1/messages.
//
// Env:
//   AGENT_IM_URL, AGENT_IM_AGENT_TOKEN (external bridge agent token)
//   FEISHU_APP_ID, FEISHU_APP_SECRET, FEISHU_VERIFICATION_TOKEN (optional)
//   FEISHU_ROOM_MAP (JSON file: { "<chat_id>": "<room_id>" }) or
//   FEISHU_DEFAULT_ROOM_ID + FEISHU_DEFAULT_CHAT_ID
//   FEISHU_AGENT_MENTION (optional prefix, e.g. "@claude-general ")
//   FEISHU_BRIDGE_PORT (default 8797), FEISHU_API_BASE (default https://open.feishu.cn)

import { createDecipheriv, createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";

export function decryptFeishuEncrypted(encrypt, encryptKey) {
  if (!encrypt || !encryptKey) throw new Error("encrypt key is required");
  const key = createHash("sha256").update(String(encryptKey)).digest();
  const raw = Buffer.from(String(encrypt), "base64");
  const iv = key.subarray(0, 16);
  const decipher = createDecipheriv("aes-256-cbc", key, iv);
  decipher.setAutoPadding(true);
  const plain = Buffer.concat([decipher.update(raw), decipher.final()]).toString("utf8");
  return JSON.parse(plain);
}

export function verifyFeishuSignature({ timestamp, nonce, encryptKey, body, signature }) {
  if (!encryptKey) return true;
  if (!timestamp || !nonce || !signature) return false;
  const expected = createHash("sha256")
    .update(`${timestamp}${nonce}${encryptKey}${body ?? ""}`)
    .digest("hex");
  return expected === String(signature).toLowerCase();
}

function parsePostContent(content) {
  const source = content && typeof content === "object" ? content : {};
  const lang = source.zh_cn || source.en_us || source.ja_jp || Object.values(source)[0] || {};
  const parts = [];
  if (lang.title) parts.push(String(lang.title));
  const rows = Array.isArray(lang.content) ? lang.content : [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    let line = "";
    for (const node of row) {
      if (!node || typeof node !== "object") continue;
      if (node.tag === "at") line += `@${node.user_name || node.user_id || "user"}`;
      else if (node.tag === "a") line += `${node.text || ""}${node.href ? ` (${node.href})` : ""}`;
      else line += String(node.text ?? node.image_key ?? "");
    }
    if (line.trim()) parts.push(line.trim());
  }
  return parts.join("\n").trim();
}

export function parseFeishuEvent(payload) {
  if (!payload || typeof payload !== "object") return null;
  if (payload.challenge !== undefined) return { type: "challenge", challenge: payload.challenge };
  const header = payload.header && typeof payload.header === "object" ? payload.header : {};
  const eventType = header.event_type || payload.type || "";
  const event = payload.event && typeof payload.event === "object" ? payload.event : payload;
  const message = event.message && typeof event.message === "object" ? event.message : null;
  if (!message || (eventType && eventType !== "im.message.receive_v1")) {
    return { type: "ignored", reason: "unsupported_event", eventType };
  }
  const sender = event.sender && typeof event.sender === "object" ? event.sender : {};
  if (sender.sender_type === "app" || sender.sender_type === "bot") {
    return { type: "ignored", reason: "self_bot" };
  }
  const chatId = String(message.chat_id ?? "").trim();
  const messageId = String(message.message_id ?? "").trim();
  if (!chatId || !messageId) return { type: "ignored", reason: "missing_ids" };
  const messageType = String(message.message_type ?? "text");
  let content = {};
  try {
    content = JSON.parse(String(message.content ?? "{}"));
  } catch {
    content = {};
  }
  const mentions = Array.isArray(message.mentions)
    ? message.mentions.map((m) => String(m?.name ?? m?.id?.open_id ?? "")).filter(Boolean)
    : [];
  let text = "";
  let attachment = null;
  if (messageType === "text") {
    text = String(content.text ?? "").trim();
  } else if (messageType === "post") {
    text = parsePostContent(content);
  } else if (["image", "file", "audio", "media"].includes(messageType)) {
    const key = content.image_key || content.file_key || "";
    if (!key) return { type: "ignored", reason: "missing_file_key", chatId, messageId };
    const filename = content.file_name || (messageType === "image" ? "image" : `${messageType}.bin`);
    text = `[${messageType}] ${filename}`.trim();
    attachment = {
      type: messageType,
      fileKey: String(key),
      filename: String(filename),
      resourceType: messageType === "image" ? "image" : "file",
    };
  } else {
    return { type: "ignored", reason: "unsupported_message_type", chatId, messageId, messageType };
  }
  if (!text) return { type: "ignored", reason: "empty_text", chatId, messageId };
  return {
    type: "message",
    chatId,
    messageId,
    text,
    messageType,
    attachment,
    chatType: String(message.chat_type ?? ""),
    threadId: String(message.thread_id ?? ""),
    rootId: String(message.root_id ?? ""),
    mentions,
    senderId: String(sender.sender_id?.open_id ?? sender.sender_id?.user_id ?? ""),
  };
}

function loadRoomMap(env = process.env) {
  const map = {};
  const file = String(env.FEISHU_ROOM_MAP ?? "").trim();
  if (file && existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) Object.assign(map, parsed);
    } catch {
      // ignore malformed map; fall back to defaults
    }
  }
  if (env.FEISHU_DEFAULT_CHAT_ID && env.FEISHU_DEFAULT_ROOM_ID) {
    map[String(env.FEISHU_DEFAULT_CHAT_ID)] = String(env.FEISHU_DEFAULT_ROOM_ID);
  }
  return map;
}

async function agentCall(base, token, path, { method = "GET", body, headers = {} } = {}) {
  const res = await fetch(`${base}/api/agent/v1${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw Object.assign(new Error(data?.error || `agent API HTTP ${res.status}`), {
      status: res.status,
      code: data?.code,
    });
  }
  return data;
}

async function feishuTenantToken(apiBase, appId, appSecret, cache) {
  if (cache.token && Date.now() < cache.expiresAt - 60_000) return cache.token;
  const res = await fetch(`${apiBase}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.tenant_access_token) {
    throw new Error(`feishu tenant token failed: ${data?.msg || res.status}`);
  }
  cache.token = data.tenant_access_token;
  cache.expiresAt = Date.now() + (Number(data.expire) || 7200) * 1000;
  return cache.token;
}

async function feishuSendText({ apiBase, appId, appSecret, tokenCache, chatId, text }) {
  const token = await feishuTenantToken(apiBase, appId, appSecret, tokenCache);
  const res = await fetch(`${apiBase}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ receive_id: chatId, msg_type: "text", content: JSON.stringify({ text }) }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || (data?.code !== undefined && data.code !== 0)) {
    throw new Error(`feishu send failed: ${data?.msg || res.status}`);
  }
  return data;
}

async function feishuDownloadResource({
  apiBase,
  appId,
  appSecret,
  tokenCache,
  messageId,
  fileKey,
  resourceType,
}) {
  const token = await feishuTenantToken(apiBase, appId, appSecret, tokenCache);
  const res = await fetch(
    `${apiBase}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}?type=${resourceType === "image" ? "image" : "file"}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!res.ok) throw new Error(`feishu resource download failed: ${res.status}`);
  const contentType = res.headers.get("content-type") || "application/octet-stream";
  const bytes = Buffer.from(await res.arrayBuffer());
  return { bytes, contentType };
}

function splitOutboundText(text, max = 2800) {
  const value = String(text ?? "");
  const chunks = [];
  for (let i = 0; i < value.length; i += max) chunks.push(value.slice(i, i + max));
  return chunks.length ? chunks : [""];
}

export function createFeishuBridge(options = {}) {
  const env = options.env || process.env;
  const agentUrl = String(options.agentUrl || env.AGENT_IM_URL || "").replace(/\/+$/, "");
  const agentToken = String(options.agentToken || env.AGENT_IM_AGENT_TOKEN || "").trim();
  const appId = String(options.appId || env.FEISHU_APP_ID || "").trim();
  const appSecret = String(options.appSecret || env.FEISHU_APP_SECRET || "").trim();
  const apiBase = String(options.apiBase || env.FEISHU_API_BASE || "https://open.feishu.cn").replace(
    /\/+$/,
    "",
  );
  const verificationToken = String(options.verificationToken || env.FEISHU_VERIFICATION_TOKEN || "").trim();
  const encryptKey = String(options.encryptKey || env.FEISHU_ENCRYPT_KEY || "").trim();
  const requireMention = /^(1|true|yes|on)$/i.test(
    String(options.requireMention ?? env.FEISHU_REQUIRE_MENTION ?? "false"),
  );
  const mentionPrefix = String(options.mentionPrefix ?? env.FEISHU_AGENT_MENTION ?? "");
  const roomMap = options.roomMap || loadRoomMap(env);
  const roomToChat = new Map();
  for (const [chatId, roomId] of Object.entries(roomMap)) {
    if (chatId && roomId) roomToChat.set(String(roomId), String(chatId));
  }
  const tokenCache = { token: null, expiresAt: 0 };
  const seenInbound = new Set();
  const lastOutbound = new Map();
  let bridgeAgentId = null;
  const log = options.log || ((message) => process.stdout.write(`[feishu-bridge] ${message}\n`));
  if (!agentUrl || !agentToken) throw new Error("AGENT_IM_URL and AGENT_IM_AGENT_TOKEN are required");

  async function handleEvent(payload) {
    let eventPayload = payload;
    if (payload && typeof payload === "object" && typeof payload.encrypt === "string") {
      if (!encryptKey) return { ok: false, error: "encrypt_key_missing" };
      try {
        eventPayload = decryptFeishuEncrypted(payload.encrypt, encryptKey);
      } catch {
        return { ok: false, error: "decrypt_failed" };
      }
    }
    const parsed = parseFeishuEvent(eventPayload);
    if (!parsed) return { ok: true };
    if (parsed.type === "challenge") return { challenge: parsed.challenge };
    if (parsed.type !== "message") return { ok: true, ignored: parsed.reason };
    const provided = eventPayload?.header?.token || eventPayload?.token || "";
    if (verificationToken && provided && provided !== verificationToken)
      return { ok: false, error: "invalid_token" };
    if (requireMention && parsed.chatType && parsed.chatType !== "p2p" && !parsed.mentions.length) {
      return { ok: true, ignored: "require_mention", chatId: parsed.chatId };
    }
    if (seenInbound.has(parsed.messageId)) return { ok: true, duplicate: true };
    seenInbound.add(parsed.messageId);
    if (seenInbound.size > 2000) seenInbound.delete(seenInbound.values().next().value);
    const roomId = roomMap[parsed.chatId] || roomMap["*"];
    if (!roomId) return { ok: true, ignored: "no_room_mapping", chatId: parsed.chatId };
    if (parsed.attachment && appId && appSecret) {
      try {
        const file = await feishuDownloadResource({
          apiBase,
          appId,
          appSecret,
          tokenCache,
          messageId: parsed.messageId,
          fileKey: parsed.attachment.fileKey,
          resourceType: parsed.attachment.resourceType,
        });
        await agentCall(agentUrl, agentToken, `/rooms/${encodeURIComponent(roomId)}/media`, {
          method: "POST",
          body: {
            filename: parsed.attachment.filename,
            contentType: file.contentType,
            data: file.bytes.toString("base64"),
            text: `${mentionPrefix}[${parsed.attachment.type}] ${parsed.attachment.filename}`.trim(),
            threadId: "main",
          },
          headers: { "Idempotency-Key": `feishu-${parsed.messageId}` },
        });
        log(`inbound media chat=${parsed.chatId} room=${roomId} message=${parsed.messageId}`);
        return { ok: true, forwarded: true, roomId, media: true };
      } catch (err) {
        log(`inbound media failed message=${parsed.messageId}: ${err.message}`);
      }
    }
    const text = `${mentionPrefix}${parsed.text}`.trim();
    const threadId = parsed.threadId || "main";
    await agentCall(agentUrl, agentToken, `/rooms/${encodeURIComponent(roomId)}/messages`, {
      method: "POST",
      body: { text, threadId },
      headers: { "Idempotency-Key": `feishu-${parsed.messageId}` },
    });
    log(`inbound chat=${parsed.chatId} room=${roomId} message=${parsed.messageId}`);
    return { ok: true, forwarded: true, roomId };
  }

  async function pollOnce() {
    if (!appId || !appSecret) return;
    if (!bridgeAgentId) {
      const who = await agentCall(agentUrl, agentToken, "/whoami");
      bridgeAgentId = who?.agent?.id ?? null;
    }
    for (const [roomId, chatId] of roomToChat.entries()) {
      let data;
      try {
        data = await agentCall(
          agentUrl,
          agentToken,
          `/rooms/${encodeURIComponent(roomId)}/messages?limit=20`,
        );
      } catch (err) {
        log(`poll room=${roomId} failed: ${err.message}`);
        continue;
      }
      const messages = Array.isArray(data?.messages) ? data.messages : [];
      const last = lastOutbound.get(roomId);
      let newestKey = last ?? null;
      for (const msg of messages) {
        if (!msg?.id || msg.redacted) continue;
        if (msg.sender === bridgeAgentId) continue;
        if (last && [msg.id, `${msg.createdAt}:${msg.id}`].includes(last)) continue;
        if (!last && options.skipBacklog !== false) {
          // First poll seeds watermarks without replaying old history.
          newestKey = msg.id;
          continue;
        }
        if (msg.id === newestKey) continue;
        try {
          const sender = String(msg.sender ?? "")
            .replace(/^@/, "")
            .split(":")[0];
          const outbound = `[${sender}] ${String(msg.text ?? "").slice(0, 3000)}`;
          for (const chunk of splitOutboundText(outbound)) {
            await feishuSendText({
              apiBase,
              appId,
              appSecret,
              tokenCache,
              chatId,
              text: chunk,
            });
          }
          log(`outbound room=${roomId} chat=${chatId} message=${msg.id}`);
        } catch (err) {
          log(`outbound room=${roomId} failed: ${err.message}`);
        }
        newestKey = msg.id;
      }
      if (newestKey) lastOutbound.set(roomId, newestKey);
    }
  }

  const server = createServer((req, res) => {
    const send = (status, payload) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    if (req.method === "GET" && req.url === "/health") return send(200, { ok: true });
    if (req.method !== "POST" || !req.url.startsWith("/feishu/events"))
      return send(404, { error: "not_found" });
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", async () => {
      let payload;
      try {
        payload = raw ? JSON.parse(raw) : {};
      } catch {
        return send(400, { error: "invalid_json" });
      }
      if (encryptKey) {
        const sigOk = verifyFeishuSignature({
          timestamp: req.headers["x-lark-request-timestamp"],
          nonce: req.headers["x-lark-request-nonce"],
          encryptKey,
          body: raw,
          signature: req.headers["x-lark-signature"],
        });
        if (!sigOk) return send(403, { ok: false, error: "invalid_signature" });
      }
      try {
        const result = await handleEvent(payload);
        return send(result.ok ? 200 : 403, result);
      } catch (err) {
        log(`event failed: ${err.message}`);
        return send(502, { ok: false, error: err.message });
      }
    });
  });

  return {
    server,
    handleEvent,
    pollOnce,
    listen: (port) => new Promise((resolve) => server.listen(port, "127.0.0.1", resolve)),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const isMain = process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("scripts/feishu-bridge.mjs");
if (isMain) {
  const bridge = createFeishuBridge();
  const port = Number(process.env.FEISHU_BRIDGE_PORT || 8797);
  await bridge.listen(port);
  process.stdout.write(`[feishu-bridge] listening 127.0.0.1:${port}\n`);
  const pollMs = Math.max(500, Number(process.env.FEISHU_BRIDGE_POLL_MS || 2000));
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await bridge.pollOnce();
    } catch (err) {
      process.stderr.write(`[feishu-bridge] poll error: ${err.message}\n`);
    } finally {
      busy = false;
    }
  }, pollMs);
  const shutdown = async () => {
    clearInterval(timer);
    await bridge.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
