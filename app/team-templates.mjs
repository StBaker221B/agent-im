// Team templates: one click creates a set of role agents and a group.

export const TEAM_TEMPLATES = {
  "software-squad": {
    id: "software-squad",
    name: "软件小队",
    description: "完整软件小队，适合多工作流；单点任务先评估 single/pair，不要默认拉满 6 人。",
    groupName: "软件小队",
    roles: ["product-manager", "business-analyst", "architect", "coder", "reviewer", "qa"],
  },
  "review-squad": {
    id: "review-squad",
    name: "方案评审小队",
    description: "架构师 + 评审 + 安全；评审方案可行性、风险和安全隐患。",
    groupName: "方案评审小队",
    roles: ["architect", "reviewer", "security"],
  },
  "research-squad": {
    id: "research-squad",
    name: "调研小队",
    description: "研究员 + 技术写作者；一个查证，一个把结论写成可读材料。",
    groupName: "调研小队",
    roles: ["researcher", "tech-writer"],
  },
  "idea-squad": {
    id: "idea-squad",
    name: "方向小队",
    description: "洞察官 + 项目领航 + 文档守护；先验证方向、拆需求、记录决策，不写代码。",
    groupName: "方向小队",
    roles: ["insight-scout", "project-lead", "doc-keeper"],
    wakePolicies: {
      "insight-scout": "mention_only",
      "project-lead": "mention_only",
      "doc-keeper": "mention_only",
    },
  },
  "delivery-squad": {
    id: "delivery-squad",
    name: "交付小队",
    description:
      "流程验证/完整交付模板（5 角色）；生产任务先按 single/pair 评估，通常 1 implementer + 1 verifier 足够，不要默认拉满。",
    groupName: "交付小队",
    roles: ["project-lead", "coder", "verifier", "committer", "doc-keeper"],
    wakePolicies: {
      "project-lead": "mention_only",
      coder: "mention_only",
      verifier: "mention_only",
      committer: "mention_only",
      "doc-keeper": "mention_only",
    },
    // coder/verifier/committer/doc-keeper share one workspace per team.
    sharedWorkspace: true,
    // project-lead 每天 09:00 自动播报进度；可在任务页修改/停用。
    digestCron: "0 9 * * *",
  },
};

export const TEAM_LIST = Object.values(TEAM_TEMPLATES);
export const TEAM_IDS = TEAM_LIST.map((t) => t.id);

export function getTeamTemplate(id) {
  return TEAM_TEMPLATES[id] ?? null;
}

export function shortRoleName(templateId) {
  const map = {
    "product-manager": "pm",
    "business-analyst": "ba",
    architect: "arch",
    coder: "coder",
    reviewer: "reviewer",
    qa: "qa",
    researcher: "researcher",
    "tech-writer": "writer",
    ops: "ops",
    security: "security",
    operations: "ops-biz",
    facilitator: "facilitator",
    generic: "agent",
    "insight-scout": "scout",
    "project-lead": "lead",
    toolsmith: "tool",
    committer: "committer",
    "doc-keeper": "doc",
    verifier: "verifier",
    "functional-verifier": "func",
  };
  return map[templateId] ?? templateId.replace(/[^a-z0-9-]/g, "-").slice(0, 20);
}

export function publicTeam(template) {
  return {
    id: template.id,
    name: template.name,
    description: template.description,
    groupName: template.groupName,
    roles: template.roles,
    digestCron: template.digestCron ?? null,
  };
}
