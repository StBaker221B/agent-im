import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  createFeishuBridge,
  decryptFeishuEncrypted,
  parseFeishuEvent,
  verifyFeishuSignature,
} from "../../scripts/feishu-bridge.mjs";
import { createCipheriv, createHash } from "node:crypto";

test("parseFeishuEvent handles challenge, text message, and ignores bots/non-text", () => {
  assert.deepEqual(parseFeishuEvent({ challenge: "abc" }), { type: "challenge", challenge: "abc" });
  const msg = parseFeishuEvent({
    header: { event_type: "im.message.receive_v1" },
    event: {
      sender: { sender_type: "user", sender_id: { open_id: "ou_1" } },
      message: {
        chat_id: "oc_1",
        message_id: "om_1",
        message_type: "text",
        content: JSON.stringify({ text: "hello agent" }),
      },
    },
  });
  assert.equal(msg.type, "message");
  assert.equal(msg.chatId, "oc_1");
  assert.equal(msg.text, "hello agent");
  assert.equal(msg.messageId, "om_1");
  assert.equal(
    parseFeishuEvent({
      header: { event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_type: "app" },
        message: { chat_id: "c", message_id: "m", message_type: "text", content: "{}" },
      },
    }).reason,
    "self_bot",
  );
});

test("feishu bridge forwards inbound events and polls outbound replies", async () => {
  const agentPosts = [];
  const feishuSent = [];
  let roomMessages = [{ id: "$old", sender: "@human:test", text: "old", createdAt: 1 }];
  const agentServer = createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const send = (status, payload) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (u.pathname === "/api/agent/v1/whoami") return send(200, { agent: { id: "@bridge:test" } });
      if (u.pathname.endsWith("/messages") && req.method === "POST") {
        agentPosts.push(JSON.parse(raw));
        return send(200, { eventId: "$inbound" });
      }
      if (u.pathname.endsWith("/messages") && req.method === "GET")
        return send(200, { messages: roomMessages });
      return send(404, { error: "not_found", path: u.pathname });
    });
  });
  const feishuServer = createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const send = (status, payload) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (u.pathname === "/open-apis/auth/v3/tenant_access_token/internal") {
        return send(200, { tenant_access_token: "t-token", expire: 7200 });
      }
      if (u.pathname === "/open-apis/im/v1/messages") {
        feishuSent.push(JSON.parse(raw));
        return send(200, { code: 0, data: { message_id: "om_reply" } });
      }
      return send(404, {});
    });
  });
  await new Promise((r) => agentServer.listen(0, "127.0.0.1", r));
  await new Promise((r) => feishuServer.listen(0, "127.0.0.1", r));
  const bridge = createFeishuBridge({
    env: {
      AGENT_IM_URL: `http://127.0.0.1:${agentServer.address().port}`,
      AGENT_IM_AGENT_TOKEN: "aim_agt_test",
      FEISHU_APP_ID: "cli_test",
      FEISHU_APP_SECRET: "secret",
      FEISHU_API_BASE: `http://127.0.0.1:${feishuServer.address().port}`,
      FEISHU_VERIFICATION_TOKEN: "verify-token",
      FEISHU_DEFAULT_CHAT_ID: "oc_chat",
      FEISHU_DEFAULT_ROOM_ID: "!r:test",
      FEISHU_AGENT_MENTION: "@claude-general ",
    },
    log: () => {},
  });
  try {
    const payload = {
      header: { event_type: "im.message.receive_v1", token: "verify-token" },
      event: {
        sender: { sender_type: "user", sender_id: { open_id: "ou_1" } },
        message: {
          chat_id: "oc_chat",
          message_id: "om_1",
          message_type: "text",
          content: JSON.stringify({ text: "please check" }),
        },
      },
    };
    const result = await bridge.handleEvent(payload);
    assert.equal(result.forwarded, true);
    assert.equal(agentPosts.length, 1);
    assert.equal(agentPosts[0].text, "@claude-general please check");
    assert.equal((await bridge.handleEvent(payload)).duplicate, true);
    assert.equal(agentPosts.length, 1);
    const badToken = await bridge.handleEvent({ ...payload, header: { ...payload.header, token: "bad" } });
    assert.equal(badToken.ok, false);

    await bridge.pollOnce(); // seed baseline (old history skipped)
    assert.equal(feishuSent.length, 0);
    roomMessages = [
      ...roomMessages,
      { id: "$new", sender: "@claude-general:test", text: "done", createdAt: 2 },
      { id: "$own", sender: "@bridge:test", text: "bridge own", createdAt: 3 },
    ];
    await bridge.pollOnce();
    assert.equal(feishuSent.length, 1);
    assert.equal(feishuSent[0].receive_id, "oc_chat");
    assert.match(feishuSent[0].content, /done/);
  } finally {
    await bridge.close();
    agentServer.close();
    feishuServer.close();
  }
});

test("parseFeishuEvent supports post rich text, attachments and mentions", () => {
  const post = parseFeishuEvent({
    header: { event_type: "im.message.receive_v1" },
    event: {
      sender: { sender_type: "user", sender_id: { open_id: "ou_2" } },
      message: {
        chat_id: "oc_2",
        message_id: "om_2",
        message_type: "post",
        chat_type: "group",
        content: JSON.stringify({
          zh_cn: {
            title: "标题",
            content: [
              [
                { tag: "text", text: "hello " },
                { tag: "at", user_id: "ou_bot", user_name: "Hermes" },
                { tag: "a", text: "doc", href: "https://x" },
              ],
            ],
          },
        }),
      },
    },
  });
  assert.equal(post.type, "message");
  assert.equal(post.messageType, "post");
  assert.match(post.text, /标题/);
  assert.match(post.text, /@Hermes/);
  assert.match(post.text, /doc \(https:\/\/x\)/);
  const img = parseFeishuEvent({
    header: { event_type: "im.message.receive_v1" },
    event: {
      sender: { sender_type: "user", sender_id: { open_id: "ou_2" } },
      message: {
        chat_id: "oc_2",
        message_id: "om_3",
        message_type: "image",
        content: JSON.stringify({ image_key: "img_1" }),
      },
    },
  });
  assert.equal(img.attachment.fileKey, "img_1");
  assert.equal(img.attachment.resourceType, "image");
});

test("Feishu webhook encryption/signature helpers and require-mention gating", async () => {
  const key = "test-encrypt-key";
  const plain = {
    header: { event_type: "im.message.receive_v1" },
    event: {
      sender: { sender_type: "user" },
      message: {
        chat_id: "c",
        message_id: "m",
        message_type: "text",
        content: JSON.stringify({ text: "hidden" }),
      },
    },
  };
  const k = createHash("sha256").update(key).digest();
  const cipher = createCipheriv("aes-256-cbc", k, k.subarray(0, 16));
  const encrypt = Buffer.concat([cipher.update(JSON.stringify(plain)), cipher.final()]).toString("base64");
  assert.equal(decryptFeishuEncrypted(encrypt, key).event.message.chat_id, "c");
  const body = JSON.stringify({ encrypt });
  const sig = createHash("sha256").update(`1700nonce${key}${body}`).digest("hex");
  assert.equal(
    verifyFeishuSignature({ timestamp: "1700", nonce: "nonce", encryptKey: key, body, signature: sig }),
    true,
  );
  assert.equal(
    verifyFeishuSignature({ timestamp: "1700", nonce: "nonce", encryptKey: key, body, signature: "bad" }),
    false,
  );

  let posted = 0;
  const agent = createServer((req, res) => {
    if (req.url.endsWith("/messages")) {
      posted += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ eventId: "$e" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => agent.listen(0, "127.0.0.1", r));
  const bridge = createFeishuBridge({
    env: {
      AGENT_IM_URL: `http://127.0.0.1:${agent.address().port}`,
      AGENT_IM_AGENT_TOKEN: "aim_agt_test",
      FEISHU_DEFAULT_CHAT_ID: "oc_group",
      FEISHU_DEFAULT_ROOM_ID: "!r:test",
      FEISHU_REQUIRE_MENTION: "true",
      FEISHU_ENCRYPT_KEY: key,
    },
    log: () => {},
  });
  try {
    const skip = await bridge.handleEvent({
      header: { event_type: "im.message.receive_v1", token: "" },
      event: {
        sender: { sender_type: "user" },
        message: {
          chat_id: "oc_group",
          message_id: "om_g1",
          message_type: "text",
          chat_type: "group",
          mentions: [],
          content: JSON.stringify({ text: "no mention" }),
        },
      },
    });
    assert.equal(skip.ignored, "require_mention");
    assert.equal(posted, 0);
    const forwarded = await bridge.handleEvent({
      header: { event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_type: "user" },
        message: {
          chat_id: "oc_group",
          message_id: "om_g2",
          message_type: "text",
          chat_type: "group",
          mentions: [{ name: "Hermes" }],
          content: JSON.stringify({ text: "@Hermes hi" }),
        },
      },
    });
    assert.equal(forwarded.forwarded, true);
    assert.equal(posted, 1);
  } finally {
    await bridge.close();
    agent.close();
  }
});
