import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
  CallToolResult,
  ServerNotification,
  ServerRequest,
  ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { fail } from "./helpers.js";
import { z, type ZodRawShape } from "zod";
import { parseWithCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";

export class ToolInputError extends Error {
  constructor(message: string, readonly details: Record<string, unknown>) { super(message); }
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

export type ToolHandler = (
  args: Record<string, unknown>,
  extra: RequestHandlerExtra<ServerRequest, ServerNotification>,
) => CallToolResult | Promise<CallToolResult>;

export type ToolDefinition = {
  name: string;
  config: ToolConfig;
  handler: ToolHandler;
};

export type PlanCallValidator = (args: Record<string, unknown>) => { source_tool: string; may_write: boolean };

export function parseToolArguments(definition: ToolDefinition, args: Record<string, unknown>) {
  const parsed = parseWithCompat(z.object(definition.config.inputSchema ?? {}).strict(), args) as Record<string, unknown>;
  const error = definition.config.checkInput?.(parsed);
  if (error) throw typeof error === "string" ? new Error(error) : error;
  return parsed;
}

// Keep the SDK's raw input shape available for help and use the same preflight on execution and dry-run.
export function registerCheckedTool<S extends ZodRawShape>(
  server: McpServer, name: string, config: Omit<ToolConfig, "inputSchema" | "checkInput"> & { inputSchema: S },
  check: (args: z.infer<z.ZodObject<S>>) => InputProblem,
  handler: (args: z.infer<z.ZodObject<S>>) => Promise<CallToolResult>,
) {
  const definition = { ...config, inputSchema: config.inputSchema as ZodRawShape, checkInput: check };
  server.registerTool(name, definition, async args => {
    const parsed = args as z.infer<z.ZodObject<S>>;
    const error = check(parsed);
    if (error instanceof ToolInputError) return fail(error.message, error.details);
    return error ? fail(error) : handler(parsed);
  });
}

// Unannotated operations outside the known read families are counted conservatively.
export function planCallEffect(definition: ToolDefinition) {
  const readOnly = definition.config.annotations?.readOnlyHint ?? (
    /_(get|list|status|logs|read|readiness|coverage|inspect)$/.test(definition.name) ||
    ["yaaif_whoami", "yaaif_list_tenants", "yaaif_catalog_overview", "yaaif_configure_check", "yaaif_skill_tools_check",
      "yaaif_plan_verify", "yaaif_plan_dry_run", "yaaif_features", "yaaif_telemetry_get", "yaaif_docs_search",
      "yaaif_docs_page", "yaaif_skill_file_tree", "yaaif_skill_read_file", "yaaif_local_tools_catalog_overview",
      "yaaif_ops_correlate", "yaaif_ops_analyze", "yaaif_ops_telemetry"].includes(definition.name)
  );
  return { source_tool: definition.name, may_write: !readOnly };
}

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

  registerInto(server: McpServer, name: string, validators: Map<string, PlanCallValidator>): void {
    const definition = this.get(name);
    if (!definition) throw new Error(`unknown tool: ${name}`);
    validators.set(name, args => {
      parseToolArguments(definition, args);
      return planCallEffect(definition);
    });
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
