import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Ctx } from "./ctx.js";
export declare const optionalScenarioSlot: {
    spec_id: z.ZodOptional<z.ZodString>;
    slot_key: z.ZodOptional<z.ZodString>;
    spec_version: z.ZodOptional<z.ZodNumber>;
};
type OptionalSlot = {
    spec_id?: string;
    slot_key?: string;
    spec_version?: number;
};
export declare function validateScenarioSlot(slot: OptionalSlot, allowDeferred?: boolean): "Supply both spec_id and slot_key for deferred binding, plus spec_version to bind immediately." | "Scenario binding requires spec_id, slot_key and spec_version together." | undefined;
declare const bindingInputs: {
    spec_id: z.ZodString;
    slot_key: z.ZodString;
    spec_version: z.ZodNumber;
    entity_id: z.ZodString;
    entity_name: z.ZodString;
};
type Binding = z.infer<z.ZodObject<typeof bindingInputs>>;
/** The retry writes only the binding, with the resource kind fixed by the specialist's tool. */
export declare function registerScenarioBindingTool(server: McpServer, ctx: Ctx, name: string, kind: "approval_strategy" | "desktop_mapping"): {
    bind: ({ spec_id, slot_key, spec_version, entity_id, entity_name }: Binding) => Promise<unknown>;
    recovery: ({ spec_version, ...args }: Binding) => {
        spec_id: string;
        slot_key: string;
        attempted_spec_version: number;
        next_calls: {
            name: string;
            arguments: Record<string, unknown>;
        }[];
        retry_binding: {
            name: string;
            arguments: Record<string, unknown>;
        };
        hint: string;
    };
};
export {};
