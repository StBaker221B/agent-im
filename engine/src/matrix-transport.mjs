// Minimal Matrix client-server API transport for one participant.
// One instance per Matrix account (agent). Syncs joined rooms, normalizes
// m.room.message events, and sends threaded/mention-bearing messages.
// No external deps; uses global fetch (Node >= 22).

import { MatrixSendOutbox } from "./matrix-outbox.mjs";
import {
  buildControlMetadata,
  classifySenderKind,
  parseControlMetadata,
} from "../../app/system-identity.mjs";

const API = "/_matrix/client/v3";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isOutboxRetryable(err) {
  if (err instanceof MatrixError) return err.status === 408 || err.status === 429 || err.status >= 500;
  return true;
}

export class MatrixError extends Error {
  constructor(status, body, method, path) {
    super(`matrix ${method} ${path}: ${status} ${body?.errcode ?? ""} ${body?.error ?? ""}`.trim());
    this.name = "MatrixError";
    this.status = status;
    this.errcode = body?.errcode;
    this.body = body;
  }
}

export class MatrixClient {
  constructor({
    homeserver,
    userId,
    accessToken,
    kinds = new Map(),
    fetchImpl = globalThis.fetch,
    requestTimeoutMs = 30_000,
    log = () => {},
    outboxPath = null,
    outboxRetryMinMs = 250,
    outboxRetryMaxMs = 5000,
    outboxMaxEntries = 500,
  }) {
    if (!homeserver) throw new Error("matrix: homeserver required");
    if (!userId) throw new Error("matrix: userId required");
    if (!accessToken) throw new Error("matrix: accessToken required");
    this.homeserver = homeserver.replace(/\/+$/, "");
    this.userId = userId;
    this.accessToken = accessToken;
    this.kinds = kinds;
    this.fetch = fetchImpl;
    this.requestTimeoutMs = requestTimeoutMs;
    this.log = log;
    this.txnSeq = 0;
    this.outbox = null;
    if (outboxPath) {
      this.outbox = new MatrixSendOutbox({
        path: outboxPath,
        log,
        retryMinMs: outboxRetryMinMs,
        retryMaxMs: outboxRetryMaxMs,
        maxEntries: outboxMaxEntries,
        sendEntry: (entry) => this.#sendOutboxEntry(entry),
      });
      this.outbox.start();
    }
  }

  async #request(method, path, { query, body, timeoutMs, retries = 2 } = {}) {
    const url = new URL(this.homeserver + (path.startsWith("/_matrix") ? path : API + path));
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs ?? this.requestTimeoutMs);
      try {
        const res = await this.fetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${this.accessToken}`,
            "Content-Type": "application/json",
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
        });
        const text = await res.text();
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }
        if (res.ok) return json ?? {};
        if (res.status === 429 && attempt < retries) {
          await sleep(json?.retry_after_ms ?? 1000);
          lastError = new MatrixError(res.status, json, method, path);
          continue;
        }
        if (res.status >= 500 && attempt < retries) {
          await sleep(500 * (attempt + 1));
          lastError = new MatrixError(res.status, json, method, path);
          continue;
        }
        throw new MatrixError(res.status, json, method, path);
      } catch (err) {
        if (err instanceof MatrixError) throw err;
        lastError = err;
        if (attempt < retries) {
          await sleep(500 * (attempt + 1));
          continue;
        }
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError;
  }

  async whoami() {
    return this.#request("GET", "/account/whoami");
  }

  async resolveAlias(alias) {
    const res = await this.#request("GET", `/directory/room/${encodeURIComponent(alias)}`);
    return res.room_id;
  }

  async joinRoom(roomIdOrAlias) {
    const res = await this.#request("POST", `/join/${encodeURIComponent(roomIdOrAlias)}`, { body: {} });
    return res.room_id;
  }

  async members(roomId) {
    const res = await this.#request("GET", `/rooms/${encodeURIComponent(roomId)}/joined_members`);
    return Object.keys(res.joined ?? {});
  }

  async joinedRooms() {
    const res = await this.#request("GET", "/joined_rooms");
    return Array.isArray(res.joined_rooms) ? res.joined_rooms : [];
  }

  async roomName(roomId) {
    try {
      const res = await this.#request("GET", `/rooms/${encodeURIComponent(roomId)}/state/m.room.name`);
      return typeof res?.name === "string" && res.name.trim() ? res.name.trim() : null;
    } catch {
      return null;
    }
  }

  async sync(since, { timeoutMs = 30_000 } = {}) {
    const query = {
      timeout: timeoutMs,
      filter: JSON.stringify({ room: { timeline: { limit: 50 } } }),
    };
    if (since) query.since = since;
    const res = await this.#request("GET", "/sync", { query, timeoutMs: timeoutMs + 10_000 });
    const events = [];
    const rooms = [];
    for (const [roomId, data] of Object.entries(res.rooms?.join ?? {})) {
      rooms.push(roomId);
      for (const ev of data.timeline?.events ?? []) {
        const norm = this.#normalize(roomId, ev);
        if (norm) events.push(norm);
      }
    }
    const invites = [];
    for (const [roomId, data] of Object.entries(res.rooms?.invite ?? {})) {
      const events = data.invite_state?.events ?? [];
      const member = events.find(
        (ev) =>
          ev.type === "m.room.member" &&
          ev.content?.membership === "invite" &&
          (ev.state_key === this.userId || !ev.state_key),
      );
      invites.push({ roomId, sender: member?.sender ?? null });
    }
    const presence = (res.presence?.events ?? [])
      .filter((ev) => ev.type === "m.presence" && ev.sender)
      .map((ev) => ({
        type: "presence",
        userId: ev.sender,
        presence: ev.content?.presence ?? "offline",
        lastActiveAgo: ev.content?.last_active_ago ?? null,
        currentlyActive: Boolean(ev.content?.currently_active),
        updatedAt: Date.now(),
      }));
    return { events, nextToken: res.next_batch, rooms, presence, invites };
  }

  async getMessagesPage(roomId, { limit = 50, from } = {}) {
    const query = { dir: "b", limit };
    if (from) query.from = from;
    const res = await this.#request("GET", `/rooms/${encodeURIComponent(roomId)}/messages`, { query });
    const out = [];
    for (const ev of [...(res.chunk ?? [])].reverse()) {
      const norm = this.#normalize(roomId, ev);
      if (norm) out.push(norm);
    }
    return { messages: out, start: res.start ?? null, end: res.end ?? null };
  }

  async getMessages(roomId, options = {}) {
    return (await this.getMessagesPage(roomId, options)).messages;
  }

  /** Matrix full-text search. Returns normalized messages + next_batch cursor. */
  async search({
    term,
    limit = 50,
    nextBatch = null,
    rooms = null,
    senders = null,
    orderBy = null,
    eventTypes = null,
  } = {}) {
    const limitValue = Math.min(100, Math.max(1, Number(limit) || 50));
    const types =
      Array.isArray(eventTypes) && eventTypes.length ? eventTypes.map(String) : ["m.room.message"];
    const filter = { limit: limitValue };
    if (Array.isArray(rooms) && rooms.length) filter.rooms = rooms.map(String);
    if (Array.isArray(senders) && senders.length) filter.senders = senders.map(String);
    const roomEvents = {
      search_term: String(term ?? ""),
      event_types: types,
      filter,
    };
    if (orderBy) roomEvents.order_by = String(orderBy);
    const body = {
      search_categories: {
        room_events: roomEvents,
      },
    };
    // Tuwunel ignores query ?limit=; the page size must be in filter.limit.
    const query = {};
    if (nextBatch) query.next_batch = nextBatch;
    const res = await this.#request("POST", "/search", { query, body });
    const category = res.search_categories?.room_events ?? {};
    const events = [];
    for (const item of category.results ?? []) {
      const event = item?.result;
      if (!event?.room_id) continue;
      const norm = this.#normalize(event.room_id, event);
      if (norm) events.push(norm);
    }
    return {
      events,
      count: Number(category.count) || 0,
      nextBatch: category.next_batch ?? null,
    };
  }

  async getThread(roomId, rootId, { limit = 100, from } = {}) {
    const query = { dir: "b", limit };
    if (from) query.from = from;
    try {
      const res = await this.#request(
        "GET",
        `/rooms/${encodeURIComponent(roomId)}/relations/${encodeURIComponent(rootId)}/m.thread`,
        { query },
      );
      const messages = [];
      for (const ev of [...(res.chunk ?? [])].reverse()) {
        const norm = this.#normalize(roomId, ev);
        if (norm) messages.push(norm);
      }
      return { messages, next: res.next_batch ?? res.end ?? null };
    } catch (err) {
      if (!(err instanceof MatrixError) || ![404, 400].includes(err.status)) throw err;
      // Tuwunel 2.0 does not expose /relations; scan recent room history instead.
      const hits = [];
      let cursor = from ?? null;
      for (let page = 0; page < 5; page++) {
        const res = await this.getMessagesPage(roomId, { limit: 200, from: cursor });
        for (const message of res.messages) {
          if (message.text && message.threadId === rootId) hits.push(message);
        }
        if (hits.length >= limit || !res.end) break;
        cursor = res.end;
      }
      hits.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
      return { messages: hits.slice(-limit), next: null };
    }
  }

  async getEvent(roomId, eventId) {
    const ev = await this.#request(
      "GET",
      `/rooms/${encodeURIComponent(roomId)}/event/${encodeURIComponent(eventId)}`,
    );
    return this.#normalize(roomId, ev);
  }

  async sendReaction(roomId, eventId, key) {
    const txnId = this.#nextTxnId();
    await this.#request(
      "PUT",
      `/rooms/${encodeURIComponent(roomId)}/send/m.reaction/${encodeURIComponent(txnId)}`,
      {
        body: {
          "m.relates_to": {
            rel_type: "m.annotation",
            event_id: eventId,
            key: String(key ?? "👍").slice(0, 16),
          },
        },
      },
    );
    return txnId;
  }

  async edit(roomId, eventId, text, { mentions = [] } = {}) {
    const txnId = this.#nextTxnId();
    const mentionsField = mentions?.length ? { "m.mentions": { user_ids: mentions } } : {};
    const content = {
      msgtype: "m.text",
      body: `* ${text}`,
      "m.new_content": { msgtype: "m.text", body: text, ...mentionsField },
      "m.relates_to": { rel_type: "m.replace", event_id: eventId },
    };
    if (mentions?.length) content["m.mentions"] = { user_ids: mentions };
    const res = await this.#request(
      "PUT",
      `/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${encodeURIComponent(txnId)}`,
      { body: content },
    );
    return { eventId: res.event_id, txnId };
  }

  async redact(roomId, eventId, reason = "") {
    const txnId = this.#nextTxnId();
    await this.#request(
      "PUT",
      `/rooms/${encodeURIComponent(roomId)}/redact/${encodeURIComponent(eventId)}/${encodeURIComponent(txnId)}`,
      { body: { reason } },
    );
    return txnId;
  }

  async send(roomId, payload = {}) {
    const txnId = payload.txnId ?? this.#nextTxnId();
    const content = {
      msgtype: payload.msgtype ?? "m.text",
      body: payload.text ?? payload.filename ?? "",
    };
    if (payload.url) content.url = payload.url;
    if (payload.info) content.info = payload.info;
    if (payload.mentions?.length) content["m.mentions"] = { user_ids: payload.mentions };
    if (payload.intent && payload.intent !== "chat") content["com.agentim.intent"] = payload.intent;
    if (payload.proposalId) content["com.agentim.proposal_id"] = payload.proposalId;
    if (payload.taskId) content["com.agentim.task_id"] = payload.taskId;
    if (payload.taskOwner) content["com.agentim.task_owner"] = payload.taskOwner;
    if (payload.artifact) content["com.agentim.artifact"] = payload.artifact;
    if (payload.tool) content["com.agentim.tool"] = payload.tool;
    if (payload.room) content["com.agentim.room"] = payload.room;
    if (payload.options?.length) content["com.agentim.options"] = payload.options;
    if (payload.question) content["com.agentim.question"] = payload.question;
    if (payload.turnId) content["com.agentim.turn_id"] = payload.turnId;
    if (payload.schemaVersion) content["com.agentim.schema"] = payload.schemaVersion;
    if (payload.correlationId) content["com.agentim.correlation_id"] = payload.correlationId;
    if (payload.automation) content["com.agentim.automation"] = payload.automation;
    const metadata = buildControlMetadata({
      systemEvent: payload.systemEvent,
      event: payload.event,
      actor: payload.actor,
    });
    if (metadata.systemEvent) content["com.agentim.system_event"] = metadata.systemEvent;
    if (metadata.actor) content["com.agentim.actor"] = metadata.actor;
    if (payload.threadId && payload.threadId !== "main") {
      content["m.relates_to"] = { rel_type: "m.thread", event_id: payload.threadId };
      if (payload.replyTo) content["m.relates_to"]["m.in_reply_to"] = { event_id: payload.replyTo };
    } else if (payload.replyTo) {
      content["m.relates_to"] = { "m.in_reply_to": { event_id: payload.replyTo } };
    }
    try {
      const res = await this.#request(
        "PUT",
        `/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${encodeURIComponent(txnId)}`,
        {
          body: content,
          ...(this.outbox ? { retries: 0 } : {}),
        },
      );
      return { eventId: res.event_id, txnId };
    } catch (err) {
      if (!this.outbox || !isOutboxRetryable(err)) throw err;
      this.outbox.enqueue({ txnId, roomId, content });
      this.log(`outbox queued txn=${txnId}`);
      return { eventId: `$pending-${txnId}`, txnId, queued: true };
    }
  }

  async setTyping(roomId, typing) {
    await this.#request(
      "PUT",
      `/rooms/${encodeURIComponent(roomId)}/typing/${encodeURIComponent(this.userId)}`,
      { body: { typing: Boolean(typing), timeout: 30_000 } },
    ).catch((err) => this.log(`typing failed: ${err.message}`));
  }

  async sendReadReceipt(roomId, eventId) {
    if (!roomId || !eventId) return null;
    return this.#request(
      "POST",
      `/rooms/${encodeURIComponent(roomId)}/receipt/m.read/${encodeURIComponent(eventId)}`,
      { body: {} },
    ).catch((err) => this.log(`read receipt failed: ${err.message}`));
  }

  async setPresence(presence = "online") {
    const value = ["online", "offline", "unavailable"].includes(presence) ? presence : "online";
    return this.#request("PUT", `/presence/${encodeURIComponent(this.userId)}/status`, {
      body: { presence: value },
    }).catch((err) => this.log(`presence failed: ${err.message}`));
  }

  /** Upload raw bytes to the media repo; returns an mxc:// URI. */
  async uploadMedia(bytes, { contentType = "application/octet-stream", filename = "file" } = {}) {
    const url = new URL(`${this.homeserver}/_matrix/media/v3/upload`);
    url.searchParams.set("filename", filename);
    const res = await this.fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        "Content-Type": contentType,
      },
      body: bytes,
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) throw new MatrixError(res.status, json, "POST", "/media/v3/upload");
    if (!json?.content_uri) throw new Error("media upload returned no content_uri");
    return json.content_uri;
  }

  /** Authenticated media download (Tuwunel requires the v1 endpoint). */
  async downloadMedia(serverName, mediaId) {
    const url = `${this.homeserver}/_matrix/client/v1/media/download/${encodeURIComponent(serverName)}/${encodeURIComponent(mediaId)}`;
    const res = await this.fetch(url, { headers: { Authorization: `Bearer ${this.accessToken}` } });
    if (!res.ok) {
      const json = await res.json().catch(() => null);
      throw new MatrixError(res.status, json, "GET", "/media/download");
    }
    return {
      contentType: res.headers.get("content-type") ?? "application/octet-stream",
      body: Buffer.from(await res.arrayBuffer()),
    };
  }

  #nextTxnId() {
    this.txnSeq += 1;
    return `agentim-${this.userId.replace(/[^a-zA-Z0-9._=-]/g, "_")}-${Date.now()}-${this.txnSeq}`;
  }

  async #sendOutboxEntry(entry) {
    const res = await this.#request(
      "PUT",
      `/rooms/${encodeURIComponent(entry.roomId)}/send/m.room.message/${encodeURIComponent(entry.txnId)}`,
      { body: entry.content, retries: 0 },
    );
    if (!res?.event_id) {
      throw Object.assign(new Error("matrix send returned no event id"), {
        code: "invalid_response",
      });
    }
    return res.event_id;
  }

  #normalize(roomId, ev) {
    const senderKindFor = (sender) => classifySenderKind({ senderId: sender, kinds: this.kinds });
    if (ev?.type === "m.reaction") {
      const rel = ev.content?.["m.relates_to"];
      if (rel?.rel_type !== "m.annotation" || !rel.event_id || !rel.key) return null;
      return {
        kind: "reaction",
        id: ev.event_id,
        roomId,
        sender: ev.sender,
        senderKind: senderKindFor(ev.sender),
        targetId: rel.event_id,
        key: String(rel.key).slice(0, 16),
        createdAt: ev.origin_server_ts ?? Date.now(),
      };
    }
    if (ev?.type === "m.room.redaction") {
      const targetId = ev.redacts ?? ev.content?.redacts;
      if (!targetId) return null;
      return {
        kind: "redaction",
        id: ev.event_id,
        roomId,
        sender: ev.sender,
        senderKind: senderKindFor(ev.sender),
        targetId,
        createdAt: ev.origin_server_ts ?? Date.now(),
      };
    }
    if (!ev || ev.type !== "m.room.message") return null;
    const content = ev.content ?? {};
    const senderKind = senderKindFor(ev.sender);
    if (ev.unsigned?.redacted_because) {
      // Redacted events lose content.msgtype; keep a placeholder so clients can
      // still render a "message recalled" tombstone.
      return {
        id: ev.event_id,
        roomId,
        threadId: "main",
        sender: ev.sender,
        senderKind,
        msgtype: "m.text",
        text: "",
        redacted: true,
        url: null,
        fileInfo: null,
        intent: "chat",
        mentions: [],
        replyTo: undefined,
        createdAt: ev.origin_server_ts ?? Date.now(),
        raw: ev,
      };
    }
    const allowed = new Set(["m.text", "m.notice", "m.image", "m.file", "m.audio", "m.video"]);
    if (!allowed.has(content.msgtype)) return null;
    const rel = content["m.relates_to"];
    if (rel?.rel_type === "m.replace" && rel.event_id && content["m.new_content"]) {
      const next = content["m.new_content"];
      return {
        kind: "edit",
        id: ev.event_id,
        roomId,
        targetId: rel.event_id,
        sender: ev.sender,
        text: next.body ?? "",
        msgtype: next.msgtype ?? "m.text",
        mentions: next["m.mentions"]?.user_ids ?? [],
        createdAt: ev.origin_server_ts ?? Date.now(),
      };
    }
    let threadId = "main";
    let replyTo;
    if (rel?.rel_type === "m.thread") {
      threadId = rel.event_id;
      replyTo = rel["m.in_reply_to"]?.event_id;
    } else if (rel?.["m.in_reply_to"]?.event_id) {
      replyTo = rel["m.in_reply_to"].event_id;
    }
    const redacted = Boolean(ev.unsigned?.redacted_because);
    const metadata = parseControlMetadata(content, { senderKind });
    if (senderKind === "unknown") {
      // Reserved localpart that is not on the signed allowlist: keep only
      // display text, explicit mentions and thread display metadata.
      return {
        id: ev.event_id,
        roomId,
        threadId,
        sender: ev.sender,
        senderKind,
        msgtype: content.msgtype,
        text: redacted ? "" : (content.body ?? ""),
        redacted,
        url: content.url ?? null,
        fileInfo: content.info ?? null,
        intent: "chat",
        mentions: content["m.mentions"]?.user_ids ?? [],
        replyTo,
        proposalId: undefined,
        taskId: undefined,
        taskOwner: undefined,
        artifact: undefined,
        tool: null,
        room: null,
        options: null,
        question: null,
        turnId: null,
        schemaVersion: null,
        correlationId: null,
        automation: null,
        systemEvent: null,
        actor: null,
        createdAt: ev.origin_server_ts ?? Date.now(),
        raw: ev,
      };
    }
    return {
      id: ev.event_id,
      roomId,
      threadId,
      sender: ev.sender,
      senderKind,
      msgtype: content.msgtype,
      text: redacted ? "" : (content.body ?? ""),
      redacted,
      url: content.url ?? null,
      fileInfo: content.info ?? null,
      intent: content["com.agentim.intent"] ?? "chat",
      mentions: content["m.mentions"]?.user_ids ?? [],
      replyTo,
      proposalId: content["com.agentim.proposal_id"],
      taskId: content["com.agentim.task_id"],
      taskOwner: content["com.agentim.task_owner"],
      artifact: content["com.agentim.artifact"],
      tool: content["com.agentim.tool"] ?? null,
      room: content["com.agentim.room"] ?? null,
      options: content["com.agentim.options"] ?? null,
      question: content["com.agentim.question"] ?? null,
      turnId: content["com.agentim.turn_id"] ?? null,
      schemaVersion: content["com.agentim.schema"] ?? null,
      correlationId: content["com.agentim.correlation_id"] ?? null,
      automation: content["com.agentim.automation"] ?? null,
      ...(senderKind === "system"
        ? { systemEvent: metadata.systemEvent, actor: metadata.actor }
        : { systemEvent: null, actor: null }),
      createdAt: ev.origin_server_ts ?? Date.now(),
      raw: ev,
    };
  }
}
