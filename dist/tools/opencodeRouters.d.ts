import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { type PlanCallValidator, type ToolRegistry } from "./toolRegistry.js";
import type { ClientId } from "../config.js";
/** Format a follow-up against the same registry the client can actually call. */
export declare function clientToolCall(client: ClientId, name: string, args: Record<string, unknown>): {
    name: string;
    arguments: Record<string, unknown>;
};
export declare function registerOpenCodeTools(server: McpServer, registry: ToolRegistry, validators: Map<string, PlanCallValidator>): void;
