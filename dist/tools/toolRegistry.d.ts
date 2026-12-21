import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ServerNotification, ServerRequest, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { z, type ZodRawShape } from "zod";
export declare class ToolInputError extends Error {
    readonly details: Record<string, unknown>;
    constructor(message: string, details: Record<string, unknown>);
}
type InputProblem = string | ToolInputError | undefined;
export type ToolConfig = {
    title?: string;
    description?: string;
    inputSchema?: ZodRawShape;
    checkInput?: (args: Record<string, unknown>) => InputProblem;
    annotations?: ToolAnnotations;
    _meta?: Record<string, unknown>;
};
export type ToolHandler = (args: Record<string, unknown>, extra: RequestHandlerExtra<ServerRequest, ServerNotification>) => CallToolResult | Promise<CallToolResult>;
export type ToolDefinition = {
    name: string;
    config: ToolConfig;
    handler: ToolHandler;
};
export type PlanCallValidator = (args: Record<string, unknown>) => {
    source_tool: string;
    may_write: boolean;
};
export declare function parseToolArguments(definition: ToolDefinition, args: Record<string, unknown>): Record<string, unknown>;
export declare function registerCheckedTool<S extends ZodRawShape>(server: McpServer, name: string, config: Omit<ToolConfig, "inputSchema" | "checkInput"> & {
    inputSchema: S;
}, check: (args: z.infer<z.ZodObject<S>>) => InputProblem, handler: (args: z.infer<z.ZodObject<S>>) => Promise<CallToolResult>): void;
export declare function planCallEffect(definition: ToolDefinition): {
    source_tool: string;
    may_write: boolean;
};
export declare class ToolRegistry {
    private readonly definitions;
    registerTool(name: string, config: ToolConfig, handler: ToolHandler): void;
    get(name: string): ToolDefinition | undefined;
    names(): string[];
    registerInto(server: McpServer, name: string, validators: Map<string, PlanCallValidator>): void;
}
export declare function captureTools(register: (server: McpServer) => void): ToolRegistry;
export {};
