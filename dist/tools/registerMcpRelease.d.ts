import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { type Ctx } from "./ctx.js";
/** The same group and system always give the same run, so a retry can't start a second build. */
export declare function groupRunId(group: string, platform: string): string;
export declare function registerMcpReleaseTools(server: McpServer, ctx: Ctx): void;
