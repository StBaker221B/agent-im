// Build a deployment seed with no test agents, rooms, users, tasks or audit data.
// Keeps only the configured human/admin identity and its referenced secrets.
//
//   node scripts/build-clean-data.mjs --source app/data --out dist/clean-data

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Store } from "../app/store.mjs";
import { FileSecretStore } from "../app/secrets.mjs";
import { AuthStore } from "../app/auth.mjs";
import { TaskStore } from "../app/tasks.mjs";
import { GoalStore } from "../app/goals.mjs";
import { AutomationStore } from "../app/automations.mjs";
import { AutomationRunStore } from "../app/automation-runner.mjs";
import { TurnStore } from "../app/turns.mjs";
import { ApprovalStore } from "../app/approvals.mjs";
import { HostStore } from "../app/hosts.mjs";
import { IssueStore } from "../app/issues.mjs";
import { ArtifactStore } from "../app/artifacts.mjs";
import { MediaIndex } from "../app/media-index.mjs";

const args = process.argv.slice(2);
const value = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};
const source = resolve(value("source", "app/data"));
const out = resolve(value("out", "dist/clean-data"));

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

if (!existsSync(join(source, "state.json"))) throw new Error("source state.json not found");
if (existsSync(out) && !args.includes("--force")) {
  throw new Error(`output exists: ${out}; use --force to replace`);
}
mkdirSync(out, { recursive: true });

const state = readJson(join(source, "state.json"), null);
const auth = readJson(join(source, "auth.json"), { version: 1, users: [], sessions: [] });
const secrets = readJson(join(source, "secrets.json"), { version: 1, secrets: {} });
if (!state?.human) throw new Error("source state has no human");

const adminUsers = (auth.users ?? []).filter((user) => user.role === "admin");
if (!adminUsers.length) throw new Error("source auth has no admin user");
const adminIds = new Set(adminUsers.map((user) => user.id));

// Seed state: keep the human/service identity and policy, remove every test
// agent/room/team/workspace reference and test operator target.
state.agents = [];
state.rooms = [];
state.teams = [];
state.workspaces = [];
if (state.policy?.operator) {
  state.policy.operator.roomId = null;
  state.policy.operator.webhookUrl = null;
  state.policy.operator.email = null;
}
writeFileSync(join(out, "state.json"), JSON.stringify(state, null, 2) + "\n");

writeFileSync(
  join(out, "auth.json"),
  JSON.stringify(
    {
      version: auth.version ?? 1,
      users: adminUsers,
      sessions: [],
    },
    null,
    2,
  ) + "\n",
);

const keepSecretKeys = new Set(Object.values(state.human.secrets ?? {}));
if (state.registrationTokenRef) keepSecretKeys.add(state.registrationTokenRef);
const cleanSecrets = {};
for (const [key, value] of Object.entries(secrets.secrets ?? {})) {
  if (keepSecretKeys.has(key)) cleanSecrets[key] = value;
}
writeFileSync(
  join(out, "secrets.json"),
  JSON.stringify({ version: secrets.version ?? 1, secrets: cleanSecrets }, null, 2) + "\n",
);

// Empty but valid stores; constructors create the right schema.
new TaskStore(join(out, "tasks.json"));
new GoalStore(join(out, "goals.json"));
new AutomationStore(join(out, "automations.json"));
new AutomationRunStore(join(out, "automation-runs.json"));
new TurnStore(join(out, "turns.json"));
new ApprovalStore({ path: join(out, "approvals.json") });
new HostStore({ path: join(out, "hosts.json") });
new IssueStore({ path: join(out, "issues.json") });
new ArtifactStore({ path: join(out, "artifacts.json") });
new MediaIndex({ path: join(out, "media-index.json") });
writeFileSync(
  join(out, "gateway-state.json"),
  JSON.stringify({ since: {}, lastTs: 0, processed: [] }, null, 2) + "\n",
);

for (const dir of ["agents", "teams", "media", "backups"]) {
  mkdirSync(join(out, dir), { recursive: true });
}

// Validate the seed can be loaded without any test agents/rooms/users.
const validated = new Store({
  dataDir: out,
  secretStore: new FileSecretStore({ path: join(out, "secrets.json") }),
});
const authCheck = new AuthStore({ dataDir: out });
if (validated.agents.length !== 0 || validated.rooms.length !== 0) {
  throw new Error("clean seed validation failed: agents/rooms not empty");
}
if (authCheck.listUsers().length !== adminIds.size) {
  throw new Error("clean seed validation failed: unexpected auth users");
}
console.log(`clean data: ${out}`);
console.log(
  `human=${state.human.name} admins=${adminUsers.map((user) => user.username).join(",")} agents=0 rooms=0 users=${authCheck.listUsers().length}`,
);
console.log("No test agent/user tokens were copied.");
