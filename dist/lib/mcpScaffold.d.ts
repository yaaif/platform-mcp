export type McpKind = "server" | "desktop";
export type McpLanguage = "go" | "python";
export type ScaffoldInput = {
    name: string;
    kind: McpKind;
    language?: McpLanguage;
    destination: string;
    /** The destination is a project checkout, so it can already exist. */
    checkout?: boolean;
    /** Used by tests in place of the public template repository. */
    repository?: string;
};
export declare function scaffoldName(raw: string, kind: McpKind): string;
export declare function scaffoldMcp(input: ScaffoldInput): Promise<{
    note?: string | undefined;
    checks: string[];
    start: string;
    container_port?: number | undefined;
    mcp_path?: string | undefined;
    name: string;
    kind: McpKind;
    language: McpLanguage;
    template: string;
    template_commit: string;
}>;
