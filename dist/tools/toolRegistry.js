import { fail } from "./helpers.js";
import { z } from "zod";
import { parseWithCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
export class ToolInputError extends Error {
    details;
    constructor(message, details) {
        super(message);
        this.details = details;
    }
}
export function parseToolArguments(definition, args) {
    const parsed = parseWithCompat(z.object(definition.config.inputSchema ?? {}).strict(), args);
    const error = definition.config.checkInput?.(parsed);
    if (error)
        throw typeof error === "string" ? new Error(error) : error;
    return parsed;
}
// Keep the SDK's raw input shape available for help and use the same preflight on execution and dry-run.
export function registerCheckedTool(server, name, config, check, handler) {
    const definition = { ...config, inputSchema: config.inputSchema, checkInput: check };
    server.registerTool(name, definition, async (args) => {
        const parsed = args;
        const error = check(parsed);
        if (error instanceof ToolInputError)
            return fail(error.message, error.details);
        return error ? fail(error) : handler(parsed);
    });
}
// Unannotated operations outside the known read families are counted conservatively.
export function planCallEffect(definition) {
    const readOnly = definition.config.annotations?.readOnlyHint ?? (/_(get|list|status|logs|read|readiness|coverage|inspect)$/.test(definition.name) ||
        ["yaaif_whoami", "yaaif_list_tenants", "yaaif_catalog_overview", "yaaif_configure_check", "yaaif_skill_tools_check",
            "yaaif_plan_verify", "yaaif_plan_dry_run", "yaaif_features", "yaaif_telemetry_get", "yaaif_docs_search",
            "yaaif_docs_page", "yaaif_skill_file_tree", "yaaif_skill_read_file", "yaaif_local_tools_catalog_overview",
            "yaaif_ops_correlate", "yaaif_ops_analyze", "yaaif_ops_telemetry"].includes(definition.name));
    return { source_tool: definition.name, may_write: !readOnly };
}
export class ToolRegistry {
    definitions = new Map();
    registerTool(name, config, handler) {
        if (this.definitions.has(name))
            throw new Error(`duplicate tool registration: ${name}`);
        this.definitions.set(name, { name, config, handler });
    }
    get(name) {
        return this.definitions.get(name);
    }
    names() {
        return [...this.definitions.keys()];
    }
    registerInto(server, name, validators) {
        const definition = this.get(name);
        if (!definition)
            throw new Error(`unknown tool: ${name}`);
        validators.set(name, args => {
            parseToolArguments(definition, args);
            return planCallEffect(definition);
        });
        server.registerTool(definition.name, definition.config, definition.handler);
    }
}
export function captureTools(register) {
    const registry = new ToolRegistry();
    register(registry);
    return registry;
}
