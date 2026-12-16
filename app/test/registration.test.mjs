import test from "node:test";
import assert from "node:assert/strict";
import { inviteCodeMatches, registrationConfig } from "../registration.mjs";

test("registration mode defaults to open and supports invite/closed", () => {
  assert.equal(registrationConfig({}).mode, "open");
  assert.deepEqual(
    registrationConfig({ AGENT_IM_REGISTRATION: "invite", AGENT_IM_REGISTRATION_CODE: "s3cret" }),
    { mode: "invite", requiresInvite: true, codeConfigured: true },
  );
  assert.equal(registrationConfig({ AGENT_IM_REGISTRATION: "off" }).mode, "closed");
  assert.equal(registrationConfig({ AGENT_IM_REGISTRATION: "INVITE" }).mode, "invite");
});

test("invite code comparison rejects empty, wrong and different-length codes", () => {
  assert.equal(inviteCodeMatches("s3cret", "s3cret"), true);
  assert.equal(inviteCodeMatches("s3cret", "S3CRET"), false);
  assert.equal(inviteCodeMatches("", "s3cret"), false);
  assert.equal(inviteCodeMatches("short", "longer"), false);
  assert.equal(inviteCodeMatches("anything", ""), false);
});
