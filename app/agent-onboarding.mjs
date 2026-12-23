// Agent onboarding: install role skills into the agent home, generate the
// onboarding manifest/checklist, and inject a first-run reminder into the
// system prompt until an operator marks the agent onboarded.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";
import {
  ROLE_TEMPLATE_VERSION,
  getTemplate,
  readRoleSkill,
  templateKnowledgePacks,
  templateSkills,
} from "./role-templates.mjs";
import { mergeRoleTemplates, roleKnowledgePacksForAgent, roleSkillsForAgent } from "./composite-roles.mjs";

export const ONBOARDING_VERSION = 1;
const ONBOARDING_FILE = "onboarding.json";
const ONBOARDING_CHECKLIST = "ONBOARDING.md";

function templateFor(agent) {
  return getTemplate(agent?.templateId) ?? getTemplate(agent?.role) ?? getTemplate("generic");
}

export function templateOnboardingManifest(agent, template = templateFor(agent)) {
  const composite = agent ? mergeRoleTemplates(agent) : null;
  return {
    version: ONBOARDING_VERSION,
    templateId: template.id,
    templateVersion: ROLE_TEMPLATE_VERSION,
    knowledgePacks: composite ? roleKnowledgePacksForAgent(agent) : templateKnowledgePacks(template),
    skills: composite ? roleSkillsForAgent(agent) : templateSkills(template),
  };
}

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function sameArray(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);
}

function readFileOrNull(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function readOnboarding(home) {
  try {
    return JSON.parse(readFileOrNull(join(home, ONBOARDING_FILE)) ?? "null");
  } catch {
    return null;
  }
}

function defaultAgentsMd(agent, template) {
  return `# Agent 工作约定（初始化生成）

角色：${template.name}（${template.id}）
使命：${template.mission}

- 遵循系统提示中的角色卡、核心知识包（协作、隐私与安全、质量与检视）和角色知识包。
- 已安装技能位于本目录的 \`skills/<id>/SKILL.md\`，请按需读取执行。
- 工作区：只在自己的工作空间内工作；每个任务在自己的工作空间下创建/使用独立 git worktree 与任务分支，不直接改 main checkout、不共用 worktree；任务完成/PR 合并后及时清理自己的 worktree 与已合并分支。
- 团队/部署专属策略（分支/PR 流程、环境、测试命令与端口等）放在本文件或 \`knowledge/\`，不要写进通用角色知识包。
- 不把密钥、token、个人路径、内部主机名/IP 或未脱敏日志写入文档、消息或提交。
- 初始化清单见 \`ONBOARDING.md\`；初始化状态见 \`${ONBOARDING_FILE}\`。
`;
}

function checklistMd(agent, template, record) {
  const skills = (record.installedSkills ?? []).map((s) => `\`${s.id}\`（\`${s.path}\`）`).join("、") || "无";
  const missing = record.missingSkills?.length
    ? `\n- 缺失技能：${record.missingSkills.join("、")}（请通知管理员）`
    : "";
  return `# Onboarding — ${agent.displayName || agent.name}

- 角色模板：${template.name}（${template.id}）
- 模板版本：${record.templateVersion}
- 状态：${record.status}
- 已安装技能：${skills}${missing}

## 初始化清单

- [ ] 阅读角色卡、核心知识包（协作 / 隐私与安全 / 质量与检视）
- [ ] 确认技能文件存在且可读取
- [ ] 检查工作目录、可用工具和权限范围符合角色
- [ ] 确认自己的工作空间 / 每任务独立 worktree 用法（不改 main checkout、不共用 worktree；任务完成后及时清理自己的 worktree）
- [ ] 阅读团队/部署策略（如存在：本目录 AGENTS.md、knowledge/ 或项目文档）
- [ ] 向管理员简要回报：角色、已安装技能、环境/工具检查结果

完成后由管理员在 Agent 设置中点击「标记初始化完成」。更新角色模板后可重新初始化。
`;
}

/**
 * Idempotently install/refresh onboarding artifacts for an agent.
 * Returns the onboarding record to store on the agent (agent.onboarding).
 */
export function ensureAgentOnboarding(
  agent,
  { home = agent?.agentHome, reason = "sync", now = new Date() } = {},
) {
  if (!agent || !home) return null;
  const template = templateFor(agent);
  const manifest = templateOnboardingManifest(agent, template);
  const previous = readOnboarding(home);
  mkdirSync(join(home, "skills"), { recursive: true });
  const installedSkills = [];
  const missingSkills = [];
  let skillsChanged = false;
  for (const skillId of manifest.skills) {
    const content = readRoleSkill(skillId);
    if (!content) {
      missingSkills.push(skillId);
      continue;
    }
    const skillDir = join(home, "skills", skillId);
    mkdirSync(skillDir, { recursive: true });
    const target = join(skillDir, "SKILL.md");
    const existing = readFileOrNull(target);
    if (existing !== content) {
      writeFileAtomic(target, content);
      skillsChanged = true;
    }
    installedSkills.push({
      id: skillId,
      path: `skills/${skillId}/SKILL.md`,
      sha256: sha256(content).slice(0, 16),
    });
  }
  const agentsPath = join(home, "AGENTS.md");
  if (!existsSync(agentsPath)) {
    writeFileAtomic(agentsPath, defaultAgentsMd(agent, template));
    skillsChanged = true;
  }
  const sameManifest =
    previous &&
    previous.templateId === manifest.templateId &&
    previous.templateVersion === manifest.templateVersion &&
    sameArray(previous.knowledgePacks, manifest.knowledgePacks) &&
    sameArray(previous.skills, manifest.skills) &&
    sameArray(
      (previous.installedSkills ?? []).map((s) => s.id),
      installedSkills.map((s) => s.id),
    );
  const canKeepCompleted =
    previous?.status === "completed" && sameManifest && !skillsChanged && !missingSkills.length;
  const status = canKeepCompleted ? "completed" : "pending";
  const unchanged =
    sameManifest &&
    !skillsChanged &&
    previous?.status === status &&
    sameArray(previous?.missingSkills ?? [], missingSkills) &&
    JSON.stringify(previous?.installedSkills ?? []) === JSON.stringify(installedSkills);
  const record = {
    ...manifest,
    status,
    installedSkills,
    missingSkills,
    reason,
    updatedAt: unchanged && previous?.updatedAt ? previous.updatedAt : now.toISOString(),
    ...(canKeepCompleted && previous.completedAt ? { completedAt: previous.completedAt } : {}),
  };
  if (!unchanged) {
    writeFileAtomic(join(home, ONBOARDING_FILE), JSON.stringify(record, null, 2) + "\n");
    writeFileAtomic(join(home, ONBOARDING_CHECKLIST), checklistMd(agent, template, record));
  }
  return record;
}

export function completeAgentOnboarding(agent, { home = agent?.agentHome, now = new Date() } = {}) {
  const record = ensureAgentOnboarding(agent, { home, reason: "complete", now });
  if (!record) return null;
  if (record.missingSkills?.length) {
    throw Object.assign(new Error(`missing onboarding skills: ${record.missingSkills.join(", ")}`), {
      status: 400,
    });
  }
  const completed = { ...record, status: "completed", completedAt: now.toISOString() };
  writeFileAtomic(join(home, ONBOARDING_FILE), JSON.stringify(completed, null, 2) + "\n");
  const template = templateFor(agent);
  writeFileAtomic(join(home, ONBOARDING_CHECKLIST), checklistMd(agent, template, completed));
  return completed;
}

export function onboardingView(record) {
  if (!record) return null;
  return {
    status: record.status ?? "pending",
    templateId: record.templateId ?? null,
    templateVersion: record.templateVersion ?? null,
    installedSkills: (record.installedSkills ?? []).map(({ id, path, sha256 }) => ({ id, path, sha256 })),
    missingSkills: [...(record.missingSkills ?? [])],
    updatedAt: record.updatedAt ?? null,
    ...(record.completedAt ? { completedAt: record.completedAt } : {}),
  };
}

export function onboardingPrompt(agent) {
  const onboarding = agent?.onboarding;
  if (!onboarding || onboarding.status === "completed") return "";
  const template = templateFor(agent);
  const skills = (onboarding.installedSkills ?? []).map((s) => s.id).join(", ") || "无";
  return `# 初始化 / Onboarding（待完成）
角色模板：${template.name}（${template.id}），模板版本：${onboarding.templateVersion ?? ROLE_TEMPLATE_VERSION}，已安装技能：${skills}。
首次运行请完成：
1. 确认已理解角色卡、核心知识包（协作 / 隐私与安全 / 质量与检视）与角色知识包中的规则。
2. 确认 agent home 的 \`skills/<skill>/SKILL.md\` 技能文件存在且可读取；如缺失请报告管理员。
3. 检查工作目录、可用工具和权限范围；阅读本 agent 的 AGENTS.md / knowledge/ 及团队/部署策略（分支/PR/环境等不在通用角色知识包中）。
4. 在回复中简要报告初始化结果（角色、技能、环境检查）；完成后由管理员标记初始化完成。`;
}
