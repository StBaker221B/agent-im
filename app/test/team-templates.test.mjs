import test from "node:test";
import assert from "node:assert/strict";
import { TEAM_TEMPLATES, shortRoleName } from "../team-templates.mjs";
import { getTemplate } from "../role-templates.mjs";

test("idea-squad and delivery-squad reference existing role templates", () => {
  for (const id of ["idea-squad", "delivery-squad"]) {
    const team = TEAM_TEMPLATES[id];
    assert.ok(team, id);
    for (const role of team.roles) {
      assert.ok(getTemplate(role), `${id}: unknown role ${role}`);
    }
  }
});

test("delivery-squad includes committer, doc-keeper, a digest cron, and wake policies", () => {
  const team = TEAM_TEMPLATES["delivery-squad"];
  assert.ok(team.roles.includes("committer"));
  assert.ok(team.roles.includes("doc-keeper"));
  assert.equal(team.digestCron, "0 9 * * *");
  assert.equal(team.sharedWorkspace, true);
  assert.equal(team.wakePolicies["project-lead"], "mention_only");
  assert.equal(team.wakePolicies.coder, "mention_only");
  assert.equal(team.wakePolicies.committer, "mention_only");
});

test("shortRoleName covers the new team roles", () => {
  assert.equal(shortRoleName("project-lead"), "lead");
  assert.equal(shortRoleName("insight-scout"), "scout");
  assert.equal(shortRoleName("doc-keeper"), "doc");
  assert.equal(shortRoleName("verifier"), "verifier");
  assert.equal(shortRoleName("committer"), "committer");
});
