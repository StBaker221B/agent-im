// Task fixture metadata for the benchmark runner.

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export function loadTaskConfig(root) {
  const file = join(resolve(root), "task.json");
  if (!existsSync(file)) throw new Error(`task.json not found: ${file}`);
  const config = JSON.parse(readFileSync(file, "utf8"));
  if (!config.testFile) throw new Error("task.testFile required");
  if (!config.goal) throw new Error("task.goal required");
  if (!config.constraints) throw new Error("task.constraints required");
  if (!existsSync(join(resolve(root), config.testFile))) {
    throw new Error(`task.testFile not found: ${config.testFile}`);
  }
  return config;
}

export function promptForTask(config, workspace, armId) {
  const hint = config.armHints?.[armId] ?? "";
  return [
    `这是一个自动化 benchmark 仓库 ${workspace}。`,
    `任务：${config.goal}`,
    config.constraints,
    hint,
    "人类不会中途介入。",
  ]
    .filter(Boolean)
    .join(" ");
}
