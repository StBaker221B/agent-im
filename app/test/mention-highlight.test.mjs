import test from "node:test";
import assert from "node:assert/strict";
import { messageMentionsViewer, viewerMentionIds } from "../../web/src/lib/mention-view.mjs";

const jack = { id: "@jack:wdpc00066.agentim.lan", matrixId: "@jack:wdpc00066.agentim.lan" };
const ubuntu = { id: "@ubuntu:ubuntu-server.agentim.lan", matrixId: "@ubuntu:ubuntu-server.agentim.lan" };

test("mention highlight is viewer-specific for Windows @jack and Ubuntu @ubuntu perspectives", () => {
  const messageFromUbuntu = {
    id: "$m1",
    sender: ubuntu.id,
    mentions: [jack.id],
    text: "@jack please check",
  };
  assert.equal(messageMentionsViewer(messageFromUbuntu, jack), true);
  assert.equal(messageMentionsViewer(messageFromUbuntu, ubuntu), false);

  const messageFromJack = {
    id: "$m2",
    sender: jack.id,
    mentions: [ubuntu.id],
    text: "@ubuntu ping",
  };
  assert.equal(messageMentionsViewer(messageFromJack, ubuntu), true);
  assert.equal(messageMentionsViewer(messageFromJack, jack), false);

  const both = {
    id: "$m3",
    sender: "@other:remote.test",
    mentions: [jack.id, ubuntu.id],
    text: "@jack @ubuntu hi",
  };
  assert.equal(messageMentionsViewer(both, jack), true);
  assert.equal(messageMentionsViewer(both, ubuntu), true);

  const allMention = {
    id: "$m4",
    sender: "@other:remote.test",
    mentions: [jack.id, ubuntu.id],
    text: "@all status",
  };
  assert.equal(messageMentionsViewer(allMention, jack), true);
  assert.equal(messageMentionsViewer(allMention, ubuntu), true);
});

test("own messages and messages mentioning only others are not highlighted", () => {
  const own = { id: "$own", sender: jack.id, mentions: [jack.id], text: "@all hi" };
  assert.equal(messageMentionsViewer(own, jack), false);
  const others = { id: "$others", sender: ubuntu.id, mentions: [ubuntu.id], text: "@ubuntu hi" };
  assert.equal(messageMentionsViewer(others, jack), false);
  assert.equal(messageMentionsViewer({ id: "$empty", sender: ubuntu.id }, jack), false);
  assert.equal(
    messageMentionsViewer({ id: "$redacted", sender: ubuntu.id, mentions: [jack.id], redacted: true }, jack),
    false,
  );
});

test("viewerMentionIds includes id and matrixId aliases", () => {
  assert.deepEqual(viewerMentionIds({ id: "u1", matrixId: "@u1:host" }), ["u1", "@u1:host"]);
  assert.deepEqual(viewerMentionIds(null), []);
});
