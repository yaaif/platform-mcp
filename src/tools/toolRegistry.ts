import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
  CallToolResult,
  ServerNotification,
  ServerRequest,
  ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ZodRawShape } from "zod";

export type ToolConfig = {
  title?: string;
  description?: string;
  inputSchema?: ZodRawShape;
  annotations?: ToolAnnotations;
  _meta?: Record<string, unknown>;
};

export type ToolHandler = (
  args: Record<string, unknown>,
  extra: RequestHandlerExtra<ServerRequest, ServerNotification>,
) => CallToolResult | Promise<CallToolResult>;

export type ToolDefinition = {
  name: string;
  config: ToolConfig;
  handler: ToolHandler;
};

export class ToolRegistry {
  private readonly definitions = new Map<string, ToolDefinition>();

  registerTool(name: string, config: ToolConfig, handler: ToolHandler): void {
    if (this.definitions.has(name)) throw new Error(`duplicate tool registration: ${name}`);
    this.definitions.set(name, { name, config, handler });
  }

  get(name: string): ToolDefinition | undefined {
    return this.definitions.get(name);
  }

  names(): string[] {
    return [...this.definitions.keys()];
  }

  registerInto(server: McpServer, name: string): void {
    const definition = this.get(name);
    if (!definition) throw new Error(`unknown tool: ${name}`);
    server.registerTool(
      definition.name,
      definition.config as never,
      definition.handler as never,
    );
  }
}

export function captureTools(
  register: (server: McpServer) => void,
): ToolRegistry {
  const registry = new ToolRegistry();
  register(registry as unknown as McpServer);
  return registry;
}
