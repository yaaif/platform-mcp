import { z } from "zod";
import { fail, ok } from "./helpers.js";
import { clientToolCall } from "./opencodeRouters.js";
export const optionalScenarioSlot = {
    spec_id: z.string().trim().min(1).optional(),
    slot_key: z.string().trim().min(1).optional(),
    spec_version: z.number().int().positive().safe().optional(),
};
// Deployment creation can defer a named slot until the server is registered.
export function validateScenarioSlot(slot, allowDeferred = false) {
    const { spec_id, slot_key, spec_version } = slot;
    if (spec_id === undefined && slot_key === undefined && spec_version === undefined)
        return;
    if (spec_id?.trim() && slot_key?.trim() && (spec_version !== undefined || allowDeferred))
        return;
    return allowDeferred
        ? "Supply both spec_id and slot_key for deferred binding, plus spec_version to bind immediately."
        : "Scenario binding requires spec_id, slot_key and spec_version together.";
}
const bindingInputs = {
    spec_id: z.string().min(1), slot_key: z.string().min(1), spec_version: z.number().int().positive(),
    entity_id: z.string().min(1), entity_name: z.string(),
};
/** The retry writes only the binding, with the resource kind fixed by the specialist's tool. */
export function registerScenarioBindingTool(server, ctx, name, kind) {
    function bind({ spec_id, slot_key, spec_version, entity_id, entity_name }) {
        return ctx.api.agentJSON("POST", `/api/agent-specs/${encodeURIComponent(spec_id)}/bindings`, {
            expected_version: spec_version, slot_key, kind, entity_id, entity_name, source: "cursor_plugin",
        });
    }
    server.registerTool(name, {
        description: `Bind an existing ${kind} to a Scenario slot using the reviewed Scenario version.`,
        inputSchema: bindingInputs,
    }, async (args) => {
        try {
            return ok("Bound the resource to the Scenario slot.", { scenario_binding: await bind(args) });
        }
        catch (error) {
            return fail(String(error));
        }
    });
    function recovery({ spec_version, ...args }) {
        return {
            spec_id: args.spec_id, slot_key: args.slot_key, attempted_spec_version: spec_version,
            next_calls: [clientToolCall(ctx.cfg.client.id, "yaaif_agent_spec_get", { spec_id: args.spec_id })],
            retry_binding: clientToolCall(ctx.cfg.client.id, name, args),
            hint: "Refresh the Scenario and inspect the slot. If the binding is still needed, fill in spec_version from the reviewed Scenario before submitting retry_binding.",
        };
    }
    return { bind, recovery };
}
