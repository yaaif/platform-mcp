import { parseWithCompat, toJsonSchemaCompat, } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import { z } from "zod";
import { fail, ok } from "./helpers.js";
import { OPENCODE_CORE_TOOLS, OPENCODE_ROUTERS, } from "./opencodeAllowlist.js";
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
function operationHelp(operation) {
    return {
        action: operation.action,
        source_tool: operation.name,
        description: operation.config.description,
        input_schema: toJsonSchemaCompat(z.object(operation.config.inputSchema ?? {})),
    };
}
function registerRouter(server, spec, operations) {
    const byAction = new Map(operations.map((operation) => [operation.action, operation]));
    const actions = [...byAction.keys()].sort();
    const actionValues = ["help", ...actions];
    server.registerTool(spec.name, {
        description: `${spec.description} Pass the selected operation as action and its inputs in arguments. Use action=help, optionally with operation, to discover operations and their JSON schemas. Actions: ${actions.join(", ")}.`,
        inputSchema: {
            action: z.enum(actionValues),
            operation: z.string().optional(),
            arguments: z.record(z.unknown()).optional(),
        },
    }, async ({ action, operation, arguments: args }, extra) => {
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
            return ok(`Listed ${spec.name} operations.`, {
                router: spec.name,
                operations: operations.map(operationHelp),
            });
        }
        const selected = byAction.get(action);
        if (!selected)
            return fail(`Unknown ${spec.name} action: ${action}`, { actions });
        let input;
        try {
            input = parseWithCompat(z.object(selected.config.inputSchema ?? {}), args ?? {});
        }
        catch (error) {
            return fail(`Invalid arguments for ${spec.name} action=${action}.`, {
                action,
                source_tool: selected.name,
                details: error instanceof z.ZodError ? error.issues : String(error),
                hint: `Call ${spec.name} with action=help and operation=${action} to inspect the input schema.`,
            });
        }
        return selected.handler(input, extra);
    });
}
export function registerOpenCodeTools(server, registry) {
    const claimed = new Set();
    for (const name of OPENCODE_CORE_TOOLS) {
        registry.registerInto(server, name);
        claimed.add(name);
    }
    for (const spec of OPENCODE_ROUTERS) {
        const operations = [];
        const usedActions = new Set();
        for (const name of registry.names()) {
            if (claimed.has(name) || !matches(spec, name))
                continue;
            const definition = registry.get(name);
            const action = actionName(spec, name);
            if (!action || usedActions.has(action)) {
                throw new Error(`ambiguous OpenCode action ${spec.name}:${action} for ${name}`);
            }
            usedActions.add(action);
            operations.push({ ...definition, action });
            claimed.add(name);
        }
        if (!operations.length)
            throw new Error(`empty OpenCode router: ${spec.name}`);
        registerRouter(server, spec, operations);
    }
    const unclaimed = registry.names().filter((name) => !claimed.has(name));
    if (unclaimed.length) {
        throw new Error(`OpenCode tool routing is incomplete: ${unclaimed.join(", ")}`);
    }
}
