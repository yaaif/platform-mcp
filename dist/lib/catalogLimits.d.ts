/** Agent-service list endpoints reject limit outside 1–200. */
export declare const CATALOG_LIST_LIMIT_MAX = 200;
export declare const MCP_TOOLS_PAGE_LIMIT = 200;
export declare const MCP_TOOLS_MAX_PAGES = 50;
export declare function clampCatalogLimit(limit: number | undefined, fallback: number): number;
/** Set `limit` on a querystring only when the caller provided a positive value, capped at 200. */
export declare function appendClampedLimit(params: URLSearchParams, limit: number | undefined): void;
export type McpToolsPage = {
    items?: Array<{
        name?: string;
        server_name?: string;
        id?: string;
    }>;
    pagination?: PageInfo;
};
export type CatalogNames = {
    names: string[];
    error?: string;
};
export declare function readMcpCatalog(catalog: "tools" | "servers", getJSON: (path: string) => Promise<McpToolsPage>): Promise<CatalogNames>;
export type PageInfo = {
    has_more?: boolean;
    next_offset?: number;
};
/** Return the next offset, or null when all rows have been read. */
export declare function nextPageOffset(page: PageInfo | undefined, offset: number, count: number, limit: number): number | null;
