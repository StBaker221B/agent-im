import test from "node:test";
import assert from "node:assert/strict";
import { agentLocationLabel, visibilityLabel } from "../../web/src/agent-meta.mjs";
import { remoteOrgAgentEntry } from "../org-directory-view.mjs";

test("agent location distinguishes local, peer nodes and remote org directory agents", () => {
  assert.equal(agentLocationLabel({ hostId: "local" }, []), "本机");
  assert.equal(agentLocationLabel({ hostId: undefined }, []), "本机");
  assert.equal(
    agentLocationLabel({ hostId: "peer:node_b" }, [{ nodeId: "node_b", name: "ubuntu-server" }]),
    "节点 ubuntu-server",
  );
  assert.equal(agentLocationLabel({ hostId: "host_abc" }, []), "host_abc");
  assert.equal(
    agentLocationLabel({ remote: true, remoteHostName: "ubuntu-server" }, []),
    "远端 · ubuntu-server",
  );
  assert.equal(agentLocationLabel({ remote: true, remoteHostId: "host_x" }, []), "远端 · host_x");
  assert.equal(agentLocationLabel({ remote: true, orgName: "lan-org" }, []), "远端 · lan-org");
  assert.equal(agentLocationLabel({ remote: true }, []), "远端");
  assert.equal(
    agentLocationLabel({ hostId: "org:host_ubuntu" }, [], [{ hostId: "host_ubuntu", name: "ubuntu-server" }]),
    "组织节点 ubuntu-server",
  );
  assert.equal(
    agentLocationLabel({ hostId: "org:host_ubuntu", hostName: "ubuntu-server" }, []),
    "组织节点 ubuntu-server",
  );
  assert.equal(agentLocationLabel({ hostId: "org:host_missing" }, []), "组织节点 host_missing");
});

test("remote org directory agents carry host/org/visibility metadata and no local hostId", () => {
  const card = {
    agentId: "@ubu-bot:ubuntu-server.agentim.lan",
    name: "ubu-bot",
    displayName: "Ubuntu Bot",
    visibility: "public",
    runtime: "script",
    homeHost: "host_ubuntu",
    ownerId: "user_x",
  };
  const entry = remoteOrgAgentEntry(card, {
    orgId: "org_1",
    orgName: "lan-org",
    hostNames: new Map([["host_ubuntu", "ubuntu-server"]]),
    ownerName: "Ubuntu Master",
  });
  assert.equal(entry.remote, true);
  assert.equal(entry.hostId, undefined);
  assert.equal(entry.status, "remote");
  assert.equal(entry.remoteHostId, "host_ubuntu");
  assert.equal(entry.remoteHostName, "ubuntu-server");
  assert.equal(entry.templateId, "generic");
  assert.equal(entry.templateName, "通用助手");
  assert.equal(entry.orgName, "lan-org");
  assert.equal(entry.visibility, "public");
  assert.equal(agentLocationLabel(entry), "远端 · ubuntu-server");
  assert.equal(visibilityLabel(entry), "公开");
  assert.equal(visibilityLabel({ visibility: "private" }), "私有");
  assert.equal(visibilityLabel({ visibility: "team" }), "团队");
  assert.equal(visibilityLabel({}), "未知");
  // Defensive: private directory cards are still labeled private if ever passed in
  assert.equal(remoteOrgAgentEntry({ ...card, visibility: "private" }, {}).visibility, "private");
  // Unknown home host falls back to the id
  assert.equal(
    remoteOrgAgentEntry({ ...card, homeHost: "host_missing" }, { hostNames: new Map() }).remoteHostName,
    "host_missing",
  );
});
