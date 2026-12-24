// Live preview of primary + additional role templates (mirrors server merge order).
export function mergeRolePreview(templates = [], templateIds = []) {
  const ordered = [];
  for (const id of templateIds) {
    const found = (templates ?? []).find((t) => t.id === id);
    if (found && !ordered.some((item) => item.id === found.id)) ordered.push(found);
  }
  if (!ordered.length && templates?.length) ordered.push(templates[0]);
  const primary = ordered[0] ?? null;
  const uniq = (items) => [
    ...new Set((items ?? []).map((item) => String(item ?? "").trim()).filter(Boolean)),
  ];
  return {
    ordered,
    primary,
    names: ordered.map((t) => t.name).filter(Boolean),
    displayName: ordered
      .map((t) => t.name)
      .filter(Boolean)
      .join(" + "),
    missions: ordered.map((t) => t.mission).filter(Boolean),
    responsibilities: uniq(ordered.flatMap((t) => t.responsibilities ?? [])),
    boundaries: uniq(ordered.flatMap((t) => t.boundaries ?? [])),
    decisionRights: uniq(ordered.flatMap((t) => t.decisionRights ?? [])),
    knowledgePacks: uniq(ordered.flatMap((t) => t.knowledgePacks ?? [])),
    tools: primary?.tools?.allow ?? [],
  };
}
