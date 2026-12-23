// Composite role templates: one agent may carry one primary role template
// plus additional role templates. The primary template owns precedence for
// tools/readOnly/role id; secondary templates contribute merged
// responsibilities, boundaries, knowledge packs and skills (deduplicated,
// primary first). All template ids must be valid built-in templates.

import {
  TEMPLATE_IDS,
  getTemplate,
  renderRoleCard,
  templateKnowledgePacks,
  templateSkills,
} from "./role-templates.mjs";

const VALID = new Set(TEMPLATE_IDS);

export function normalizeTemplateIds(primaryId, extraIds = []) {
  const out = [];
  const add = (id) => {
    const value = String(id ?? "").trim();
    if (VALID.has(value) && !out.includes(value)) out.push(value);
  };
  add(primaryId);
  for (const id of Array.isArray(extraIds) ? extraIds : []) add(id);
  if (!out.length) out.push("generic");
  return out;
}

export function agentTemplateIds(agent) {
  return normalizeTemplateIds(agent?.templateId ?? agent?.role, agent?.templateIds ?? []);
}

export function templatesForAgent(agent) {
  return agentTemplateIds(agent)
    .map((id) => getTemplate(id))
    .filter(Boolean);
}

function unique(list) {
  return [...new Set((list ?? []).filter((item) => typeof item === "string" && item.trim()))];
}

export function mergeRoleTemplates(agentOrPrimary, extraIds = null) {
  const ids = Array.isArray(agentOrPrimary)
    ? normalizeTemplateIds(agentOrPrimary[0], agentOrPrimary.slice(1))
    : extraIds
      ? normalizeTemplateIds(agentOrPrimary, extraIds)
      : agentTemplateIds(agentOrPrimary);
  const templates = ids.map((id) => getTemplate(id)).filter(Boolean);
  const primary = templates[0] ?? getTemplate("generic");
  const secondaries = templates.slice(1);
  const merged = {
    ...primary,
    id: primary.id,
    name: primary.name,
    templateIds: ids,
    templates,
    composite: templates.length > 1,
    compositeName: templates.map((item) => item.name).join(" + "),
    mission: primary.mission,
    responsibilities: unique([
      ...(primary.responsibilities ?? []),
      ...secondaries.flatMap((t) => t.responsibilities ?? []),
    ]),
    boundaries: unique([...(primary.boundaries ?? []), ...secondaries.flatMap((t) => t.boundaries ?? [])]),
    decisionRights: unique([
      ...(primary.decisionRights ?? []),
      ...secondaries.flatMap((t) => t.decisionRights ?? []),
    ]),
    knowledgePacks: unique(templates.flatMap((t) => templateKnowledgePacks(t))),
    skills: unique(templates.flatMap((t) => templateSkills(t))),
    handoff: primary.handoff,
    successCriteria: unique([
      ...(primary.successCriteria ?? []),
      ...secondaries.flatMap((t) => t.successCriteria ?? []),
    ]),
    tools: primary.tools,
    readOnly: Boolean(primary.readOnly),
    defaultWakePolicy: primary.defaultWakePolicy,
  };
  return merged;
}

export function renderCompositeRoleCard(agentOrPrimary, extraIds = null) {
  const merged = mergeRoleTemplates(agentOrPrimary, extraIds);
  const templates = merged.templates ?? [];
  if (!templates.length) return "";
  const primary = templates[0];
  const secondaries = templates.slice(1);
  if (!secondaries.length) return renderRoleCard(primary);
  const parts = [];
  const primaryCard = renderRoleCard(primary);
  parts.push(
    [
      `角色组合：${templates.map((item) => item.name).join(" + ")}`,
      `主角色：${primary.name}（冲突时主角色优先：工具/只读/决策权以主角色为准；附加角色补充职责、边界与知识包）`,
    ].join("\n"),
  );
  if (primaryCard) parts.push(primaryCard);
  for (const template of secondaries) {
    const lines = [
      `## 附加角色：${template.name}（${template.id}）`,
      `使命：${template.mission}`,
      "职责：",
      ...(template.responsibilities ?? []).map((item) => `- ${item}`),
      ...((template.boundaries ?? []).length
        ? ["边界：", ...template.boundaries.map((item) => `- ${item}`)]
        : []),
      ...((template.decisionRights ?? []).length ? [`决策权：${template.decisionRights.join("；")}`] : []),
      ...(template.thinkingStyle ? [`思维方式：${template.thinkingStyle}`] : []),
      ...(template.communicationStyle ? [`沟通方式：${template.communicationStyle}`] : []),
      ...(template.handoff?.about
        ? []
        : template.handoff
          ? [
              `交接：需要时找 ${template.handoff.ask ?? "对应角色"}；完成标准：${template.handoff.done ?? "职责内闭环"}`,
            ]
          : []),
      ...((template.successCriteria ?? []).length
        ? [`成功标准：${template.successCriteria.join("；")}`]
        : []),
      `附加知识包：${unique(template.knowledgePacks ?? []).join("、") || "无"}`,
    ];
    parts.push(lines.join("\n"));
  }
  return parts.join("\n\n");
}

export function roleKnowledgePacksForAgent(agent) {
  const merged = mergeRoleTemplates(agent);
  return unique(merged.knowledgePacks?.length ? merged.knowledgePacks : ["generic"]);
}

export function roleSkillsForAgent(agent) {
  return mergeRoleTemplates(agent).skills ?? [];
}
