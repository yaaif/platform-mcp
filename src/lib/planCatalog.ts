export type PlanExpectations = {
  agent_names?: string[];
  skill_ids?: string[];
  workflow_names?: string[];
  mcp_tool_names?: string[];
  ambient_agent_names?: string[];
  /** Platform local tool names expected in skill frontmatter / plan. */
  local_tool_names?: string[];
};

export type CatalogBuckets = {
  agents: { id?: string; name?: string }[];
  skills: { id?: string; name?: string }[];
  workflows: { id?: string; name?: string }[];
  mcp_tools: { id?: string; name?: string }[];
  ambient_agents: { id?: string; name?: string }[];
  local_tools: { id?: string; name?: string }[];
};

export const planCatalogs = [
  { bucket: "agents", expectation: "agent_names", path: "agents" },
  { bucket: "skills", expectation: "skill_ids", path: "skills" },
  { bucket: "workflows", expectation: "workflow_names", path: "ambient/workflows" },
  { bucket: "mcp_tools", expectation: "mcp_tool_names", path: "mcp-tools" },
  { bucket: "ambient_agents", expectation: "ambient_agent_names", path: "ambient/agents" },
  { bucket: "local_tools", expectation: "local_tool_names", path: "local-tools" },
] as const;

export function catalogRows(value: unknown): Array<{ id: string; name: string }> {
  let rows = value;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    rows = obj.items ?? obj.names ?? obj.skills ?? obj.agents ?? obj.workflows ?? obj.tools;
  }
  if (!Array.isArray(rows)) throw new Error("Invalid catalog list response");
  return rows.map(row => {
    if (typeof row === "string") return { id: row.trim(), name: row.trim() };
    const id = String(row?.id ?? "").trim();
    const name = String(row?.name ?? id).trim();
    if (!id && !name) throw new Error("Catalog entry has no ID or name");
    return { id, name };
  });
}

export function extractCatalogBuckets(raw: Record<string, unknown>): CatalogBuckets {
  const buckets: CatalogBuckets = { agents: [], skills: [], workflows: [], mcp_tools: [], ambient_agents: [], local_tools: [] };
  for (const { bucket } of planCatalogs) {
    const key = bucket === "workflows" ? "ambient_workflows" : bucket;
    if (raw[key] !== undefined) buckets[bucket] = catalogRows(raw[key]);
  }
  return buckets;
}

export function matchesCatalogRef(row: { id?: string; name?: string }, want: string) {
  const target = want.trim().toLowerCase();
  return Boolean(target) && (row.name?.toLowerCase() === target || row.id?.toLowerCase() === target);
}

export function verifyPlanAgainstCatalog(expectations: PlanExpectations, buckets: CatalogBuckets, errors: Record<string, string> = {}) {
  const missing: Record<string, string[]> = {};
  const found: Record<string, string[]> = {};
  const unknown: Record<string, string[]> = {};
  for (const { bucket, expectation } of planCatalogs) {
    const error = errors[bucket === "workflows" ? "ambient_workflows" : bucket];
    for (const want of expectations[expectation] ?? []) {
      const matched = buckets[bucket].some(row => matchesCatalogRef(row, want));
      const group = matched ? found : error ? unknown : missing;
      (group[expectation] ??= []).push(want);
    }
  }
  const ok = !Object.keys(missing).length && !Object.keys(unknown).length;
  return { ok, found, missing, unknown, buckets };
}
