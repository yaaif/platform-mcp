import { toJsonSchemaCompat, } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import { z } from "zod";
import { fail, ok } from "./helpers.js";
import { OPENCODE_CORE_TOOLS, OPENCODE_ROUTERS, } from "./opencodeAllowlist.js";
import { ToolInputError, parseToolArguments, planCallEffect } from "./toolRegistry.js";
const planningTools = [
    "yaaif_whoami", "yaaif_catalog_overview", "yaaif_features", "yaaif_docs_search", "yaaif_docs_page",
    "yaaif_agent_spec_list", "yaaif_agent_spec_get", "yaaif_agent_spec_files_list",
    "yaaif_skill_list", "yaaif_skill_get", "yaaif_skill_file_tree", "yaaif_skill_read_file",
    "yaaif_mcp_servers_list", "yaaif_mcp_server_get", "yaaif_mcp_source_read",
    "yaaif_mcp_deployments_list", "yaaif_mcp_deployment_status",
    "yaaif_plan_dry_run", "yaaif_plan_execution_get", "yaaif_plan_execution_list", "yaaif_plan_execution_save",
];
function matches(spec, name) {
    return Boolean(spec.names?.includes(name) ||
        spec.prefixes?.some((prefix) => name.startsWith(prefix)));
}
function actionName(spec, name) {
    const override = spec.actions?.[name];
    if (override)
        return override;
    const prefix = [...(spec.prefixes ?? [])]
        .filter((candidate) => name.startsWith(candidate))
        .sort((a, b) => b.length - a.length)[0];
    return prefix ? name.slice(prefix.length) : name;
}
/** Format a follow-up against the same registry the client can actually call. */
export function clientToolCall(client, name, args) {
    if (client === "opencode" && !OPENCODE_CORE_TOOLS.some(core => core === name)) {
        const router = OPENCODE_ROUTERS.find(spec => matches(spec, name));
        if (!router)
            throw new Error(`Unknown OpenCode follow-up tool: ${name}`);
        return { name: router.name, arguments: { action: actionName(router, name), arguments: args } };
    }
    return { name, arguments: args };
}
function operationSummary({ action, config }) {
    const firstSentence = (config.description ?? "").split(/(?<=\.)\s|\n/, 1)[0];
    const description = firstSentence.length <= 160
        ? firstSentence
        : firstSentence.slice(0, 159).replace(/\s+\S*$/, "") + "…";
    return { action, description };
}
function operationHelp(operation) {
    return {
        action: operation.action,
        source_tool: operation.name,
        description: operation.config.description,
        input_schema: toJsonSchemaCompat(z.object(operation.config.inputSchema ?? {}).strict()),
    };
}
function registerRouter(server, spec, operations, validators) {
    const byAction = new Map(operations.map((operation) => [operation.action, operation]));
    const actions = [...byAction.keys()].sort();
    const summaries = operations.map(operationSummary);
    const actionValues = ["help", ...actions];
    const inputSchema = {
        action: z.enum(actionValues), operation: z.string().optional(), query: z.string().optional(),
        arguments: z.record(z.string(), z.unknown()).optional(),
    };
    validators.set(spec.name, args => {
        const input = z.object(inputSchema).strict().parse(args);
        if (input.action === "help") {
            if (input.operation && !byAction.has(input.operation))
                throw new Error(`Unknown ${spec.name} operation: ${input.operation}`);
            return { source_tool: spec.name, may_write: false };
        }
        const selected = byAction.get(input.action);
        parseToolArguments(selected, input.arguments ?? {});
        return planCallEffect(selected);
    });
    server.registerTool(spec.name, {
        description: `${spec.description} Pass inputs in arguments. Use action=help to list actions, query to filter summaries, or operation for one input schema.`,
        inputSchema,
    }, async ({ action, operation, query, arguments: args }, extra) => {
        if (action === "help") {
            if (operation) {
                const selected = byAction.get(operation);
                if (!selected)
                    return fail(`Unknown ${spec.name} operation: ${operation}`, { actions });
                return ok(`Described ${spec.name} operation ${operation}.`, {
                    router: spec.name,
                    operation: operationHelp(selected),
                });
            }
            const term = query?.trim().toLowerCase();
            const matches = term ? summaries.filter(({ action, description }) => action.toLowerCase().includes(term) || description.toLowerCase().includes(term)) : summaries;
            return ok(`Listed ${spec.name} operations.`, {
                router: spec.name,
                operations: matches,
            });
        }
        const selected = byAction.get(action);
        if (!selected)
            return fail(`Unknown ${spec.name} action: ${action}`, { actions });
        let input;
        try {
            input = parseToolArguments(selected, args ?? {});
        }
        catch (error) {
            return fail(`Invalid arguments for ${spec.name} action=${action}.`, {
                action,
                source_tool: selected.name,
                ...(error instanceof ToolInputError && error.details),
                details: error instanceof z.ZodError ? error.issues : String(error),
                hint: `Call ${spec.name} with action=help and operation=${action} to inspect the input schema.`,
            });
        }
        return selected.handler(input, extra);
    });
}
export function registerOpenCodeTools(server, registry, validators) {
    const claimed = new Set();
    for (const name of OPENCODE_CORE_TOOLS) {
        registry.registerInto(server, name, validators);
        claimed.add(name);
    }
    for (const spec of OPENCODE_ROUTERS) {
        const operations = [];
        const usedActions = new Set();
        for (const name of registry.names()) {
            const alias = spec.aliases?.[name];
            if (!alias && (claimed.has(name) || !matches(spec, name)))
                continue;
            const definition = registry.get(name);
            const action = alias ?? actionName(spec, name);
            if (!action || usedActions.has(action)) {
                throw new Error(`ambiguous OpenCode action ${spec.name}:${action} for ${name}`);
            }
            usedActions.add(action);
            operations.push({ ...definition, action });
            claimed.add(name);
        }
        if (!operations.length)
            throw new Error(`empty OpenCode router: ${spec.name}`);
        registerRouter(server, spec, operations, validators);
    }
    const unclaimed = registry.names().filter((name) => !claimed.has(name));
    if (unclaimed.length) {
        throw new Error(`OpenCode tool routing is incomplete: ${unclaimed.join(", ")}`);
    }
    const planning = planningTools.map(name => {
        const definition = registry.get(name);
        if (!definition)
            throw new Error(`missing OpenCode planning operation: ${name}`);
        const action = name;
        if (name !== "yaaif_plan_execution_save")
            return { ...definition, action };
        return { ...definition, action, config: { ...definition.config, checkInput: (args) => {
                    const steps = z.array(z.object({
                        status: z.enum(["pending", "done", "failed", "skipped"]).optional(),
                        result_ids: z.unknown().optional(), error: z.unknown().optional(),
                    })).parse(args.steps);
                    if (steps.some(step => (step.status && step.status !== "pending") ||
                        step.result_ids !== undefined || step.error !== undefined))
                        return "Plan can save pending steps only.";
                    return definition.config.checkInput?.(args);
                } } };
    });
    registerRouter(server, { name: "yaaif_planning", description: "Inspect platform context and save a checklist of pending steps for Build." }, planning, validators);
}
