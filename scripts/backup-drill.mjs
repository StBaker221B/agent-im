// Non-destructive backup/restore drill: create a backup archive, extract it
// into a temp directory, load the stores, and verify counts. Never touches
// app/data and never starts the app.
//
//   node scripts/backup-drill.mjs

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Store } from "../app/store.mjs";
import { FileSecretStore } from "../app/secrets.mjs";
import { AuthStore } from "../app/auth.mjs";
import { TaskStore } from "../app/tasks.mjs";
import { TurnStore } from "../app/turns.mjs";
import { ApprovalStore } from "../app/approvals.mjs";
import { HostStore } from "../app/hosts.mjs";
import { IssueStore } from "../app/issues.mjs";
import { ArtifactStore } from "../app/artifacts.mjs";
import { MediaIndex } from "../app/media-index.mjs";

const root = resolve(import.meta.dirname, "..");
const backupScript = join(root, "scripts", "backup-data.ps1");
const temp = mkdtempSync(join(tmpdir(), "agentim-backup-drill-"));
const backups = join(temp, "backups");
const restored = join(temp, "restored");
const ps = (script) =>
  execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
const json = (name) => JSON.parse(readFileSync(join(restored, name), "utf8"));

try {
  ps(
    `New-Item -ItemType Directory -Force -Path '${backups.replaceAll("'", "''")}' | Out-Null; ` +
      `& '${backupScript.replaceAll("'", "''")}' -OutDir '${backups.replaceAll("'", "''")}'`,
  );
  const archives = readdirSync(backups).filter((name) => name.endsWith(".zip"));
  if (archives.length !== 1) throw new Error(`expected one backup archive, got ${archives.length}`);
  ps(
    `Expand-Archive -Path '${join(backups, archives[0]).replaceAll("'", "''")}' ` +
      `-DestinationPath '${restored.replaceAll("'", "''")}' -Force`,
  );

  for (const name of ["state.json", "auth.json", "secrets.json"]) {
    if (!existsSync(join(restored, name))) throw new Error(`restored archive is missing ${name}`);
  }

  const store = new Store({
    dataDir: restored,
    secretStore: new FileSecretStore({ path: join(restored, "secrets.json") }),
  });
  const auth = new AuthStore({ dataDir: restored });
  const tasks = new TaskStore(join(restored, "tasks.json"));
  const turns = new TurnStore(join(restored, "turns.json"));
  new ApprovalStore({ path: join(restored, "approvals.json") });
  new HostStore({ path: join(restored, "hosts.json") });
  new IssueStore({ path: join(restored, "issues.json") });
  new ArtifactStore({ path: join(restored, "artifacts.json") });
  new MediaIndex({ path: join(restored, "media-index.json") });
  json("state.json");
  json("secrets.json");

  if (!store.human?.id) throw new Error("restored store has no human identity");
  console.log(`backup drill: PASS archive=${archives[0]}`);
  console.log(
    `agents=${store.agents.length} rooms=${store.rooms.length} users=${auth.listUsers().length} tasks=${tasks.list().length} turns=${turns.list().length}`,
  );
} finally {
  rmSync(temp, { recursive: true, force: true });
}
