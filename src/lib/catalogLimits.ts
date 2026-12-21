/** Agent-service list endpoints reject limit outside 1–200. */

export const CATALOG_LIST_LIMIT_MAX = 200;
export const MCP_TOOLS_PAGE_LIMIT = CATALOG_LIST_LIMIT_MAX;
export const MCP_TOOLS_MAX_PAGES = 50;

export function clampCatalogLimit(limit: number | undefined, fallback: number): number {
  const base = typeof limit === "number" && Number.isFinite(limit) && limit > 0
    ? Math.floor(limit)
    : fallback;
  const safeFallback = Math.min(Math.max(Math.floor(fallback) || 1, 1), CATALOG_LIST_LIMIT_MAX);
  return Math.min(Math.max(base, 1), CATALOG_LIST_LIMIT_MAX) || safeFallback;
}

/** Set `limit` on a querystring only when the caller provided a positive value, capped at 200. */
export function appendClampedLimit(params: URLSearchParams, limit: number | undefined): void {
  if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) return;
  params.set("limit", String(clampCatalogLimit(limit, 20)));
}

export type McpToolsPage = {
  items?: Array<{ name?: string; server_name?: string; id?: string }>;
  pagination?: PageInfo;
};

export type CatalogNames = { names: string[]; error?: string };

export async function readMcpCatalog(
  catalog: "tools" | "servers", getJSON: (path: string) => Promise<McpToolsPage>,
): Promise<CatalogNames> {
  const names: string[] = [];
  const base = catalog === "servers" ? "/api/mcp-tools/servers" : "/api/mcp-tools";
  try {
    let offset = 0;
    for (let page = 0; page < MCP_TOOLS_MAX_PAGES; page++) {
      const res = await getJSON(`${base}?limit=${MCP_TOOLS_PAGE_LIMIT}&offset=${offset}`);
      if (!Array.isArray(res.items)) throw new Error("Missing catalog items");
      for (const row of res.items) {
        const name = (catalog === "servers" ? row.server_name : row.name)?.trim();
        if (!name) throw new Error("Missing catalog name");
        names.push(name);
        if (catalog === "servers") {
          names.push(name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""));
          if (row.id) names.push(row.id);
        }
      }
      const next = nextPageOffset(res.pagination, offset, res.items.length, MCP_TOOLS_PAGE_LIMIT);
      if (next === null) return { names };
      offset = next;
    }
    throw new Error("Catalog page limit reached");
  } catch (error) { return { names, error: String(error) }; }
}

export type PageInfo = { has_more?: boolean; next_offset?: number };

/** Return the next offset, or null when all rows have been read. */
export function nextPageOffset(page: PageInfo | undefined, offset: number, count: number, limit: number): number | null {
  if (page?.has_more === false || (!page && count < limit)) return null;
  if (page?.has_more !== true) throw new Error("Pagination information is missing");
  const next = page.next_offset ?? offset + count;
  if (!count || next !== offset + count) throw new Error("Invalid pagination offset");
  return next;
}
