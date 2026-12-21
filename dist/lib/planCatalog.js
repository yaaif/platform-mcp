export const planCatalogs = [
    { bucket: "agents", expectation: "agent_names", path: "agents" },
    { bucket: "skills", expectation: "skill_ids", path: "skills" },
    { bucket: "workflows", expectation: "workflow_names", path: "ambient/workflows" },
    { bucket: "mcp_tools", expectation: "mcp_tool_names", path: "mcp-tools" },
    { bucket: "ambient_agents", expectation: "ambient_agent_names", path: "ambient/agents" },
    { bucket: "local_tools", expectation: "local_tool_names", path: "local-tools" },
];
export function catalogRows(value) {
    let rows = value;
    if (value && typeof value === "object" && !Array.isArray(value)) {
        const obj = value;
        rows = obj.items ?? obj.names ?? obj.skills ?? obj.agents ?? obj.workflows ?? obj.tools;
    }
    if (!Array.isArray(rows))
        throw new Error("Invalid catalog list response");
    return rows.map(row => {
        if (typeof row === "string")
            return { id: row.trim(), name: row.trim() };
        const id = String(row?.id ?? "").trim();
        const name = String(row?.name ?? id).trim();
        if (!id && !name)
            throw new Error("Catalog entry has no ID or name");
        return { id, name };
    });
}
export function extractCatalogBuckets(raw) {
    const buckets = { agents: [], skills: [], workflows: [], mcp_tools: [], ambient_agents: [], local_tools: [] };
    for (const { bucket } of planCatalogs) {
        const key = bucket === "workflows" ? "ambient_workflows" : bucket;
        if (raw[key] !== undefined)
            buckets[bucket] = catalogRows(raw[key]);
    }
    return buckets;
}
export function matchesCatalogRef(row, want) {
    const target = want.trim().toLowerCase();
    return Boolean(target) && (row.name?.toLowerCase() === target || row.id?.toLowerCase() === target);
}
export function verifyPlanAgainstCatalog(expectations, buckets, errors = {}) {
    const missing = {};
    const found = {};
    const unknown = {};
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
