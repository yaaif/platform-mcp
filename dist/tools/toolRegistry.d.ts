import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ServerNotification, ServerRequest, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ZodRawShape } from "zod";
export type ToolConfig = {
    title?: string;
    description?: string;
    inputSchema?: ZodRawShape;
    annotations?: ToolAnnotations;
    _meta?: Record<string, unknown>;
};
export type ToolHandler = (args: Record<string, unknown>, extra: RequestHandlerExtra<ServerRequest, ServerNotification>) => CallToolResult | Promise<CallToolResult>;
export type ToolDefinition = {
    name: string;
    config: ToolConfig;
    handler: ToolHandler;
};
export declare class ToolRegistry {
    private readonly definitions;
    registerTool(name: string, config: ToolConfig, handler: ToolHandler): void;
    get(name: string): ToolDefinition | undefined;
    names(): string[];
    registerInto(server: McpServer, name: string): void;
}
export declare function captureTools(register: (server: McpServer) => void): ToolRegistry;
