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
    agents: {
        id?: string;
        name?: string;
    }[];
    skills: {
        id?: string;
        name?: string;
    }[];
    workflows: {
        id?: string;
        name?: string;
    }[];
    mcp_tools: {
        id?: string;
        name?: string;
    }[];
    ambient_agents: {
        id?: string;
        name?: string;
    }[];
    local_tools: {
        id?: string;
        name?: string;
    }[];
};
export declare const planCatalogs: readonly [{
    readonly bucket: "agents";
    readonly expectation: "agent_names";
    readonly path: "agents";
}, {
    readonly bucket: "skills";
    readonly expectation: "skill_ids";
    readonly path: "skills";
}, {
    readonly bucket: "workflows";
    readonly expectation: "workflow_names";
    readonly path: "ambient/workflows";
}, {
    readonly bucket: "mcp_tools";
    readonly expectation: "mcp_tool_names";
    readonly path: "mcp-tools";
}, {
    readonly bucket: "ambient_agents";
    readonly expectation: "ambient_agent_names";
    readonly path: "ambient/agents";
}, {
    readonly bucket: "local_tools";
    readonly expectation: "local_tool_names";
    readonly path: "local-tools";
}];
export declare function catalogRows(value: unknown): Array<{
    id: string;
    name: string;
}>;
export declare function extractCatalogBuckets(raw: Record<string, unknown>): CatalogBuckets;
export declare function matchesCatalogRef(row: {
    id?: string;
    name?: string;
}, want: string): boolean;
export declare function verifyPlanAgainstCatalog(expectations: PlanExpectations, buckets: CatalogBuckets, errors?: Record<string, string>): {
    ok: boolean;
    found: Record<string, string[]>;
    missing: Record<string, string[]>;
    unknown: Record<string, string[]>;
    buckets: CatalogBuckets;
};
