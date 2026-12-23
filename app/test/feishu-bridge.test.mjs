import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createFeishuBridge, parseFeishuEvent } from "../../scripts/feishu-bridge.mjs";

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
