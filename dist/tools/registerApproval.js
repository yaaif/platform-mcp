import { registerCheckedTool } from "./toolRegistry.js";
import { ApiHttpError } from "../client/http.js";
import { z } from "zod";
import { pinnedRequestOptions, reviewedScopeSchema } from "./ctx.js";
import { clientToolCall } from "./opencodeRouters.js";
import { optionalScenarioSlot, registerScenarioBindingTool, validateScenarioSlot } from "./scenarioBinding.js";
import { fail, ok } from "./helpers.js";
import { appendClampedLimit } from "../lib/catalogLimits.js";
const publishedVersion = z.number().int().nonnegative().safe();
const draftRevision = z.string().regex(/^[a-f0-9]{64}$/);
const strategyVersion = z.number().int().positive().safe();
function defaultStrategyDefinition(objectType, approverEmail) {
    return {
        object_type: objectType,
        conditions: [],
        stages: [
            {
                stage_order: 1,
                name: "Approve",
                mode: "sequential",
                allow_delegate: false,
                sla_hours: 24,
                nodes: [
                    {
                        node_order: 1,
                        name: "Primary approver",
                        approver_source_type: "user",
                        approver_source_ref: approverEmail,
                        completion_rule: "any",
                        allow_delegate: false,
                        sla_hours: 24,
                    },
                ],
            },
        ],
    };
}
export function registerApprovalTools(server, ctx) {
    const binding = registerScenarioBindingTool(server, ctx, "yaaif_approval_strategy_bind_scenario", "approval_strategy");
    server.registerTool("yaaif_approval_strategies_list", {
        description: "List approval strategies (approval-service).",
        inputSchema: {
            limit: z.number().optional(), expected_scope: reviewedScopeSchema.optional(),
            offset: z.number().optional(),
        },
    }, async ({ limit, offset, expected_scope }) => {
        const params = new URLSearchParams();
        appendClampedLimit(params, limit);
        if (offset)
            params.set("offset", String(offset));
        const path = `/api/approval/strategies${params.size ? `?${params}` : ""}`;
        try {
            return ok("Listed approval strategies.", {
                result: await ctx.api.approvalJSON("GET", path, undefined, expected_scope && await pinnedRequestOptions(ctx, expected_scope)),
            });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_approval_strategy_get", {
        description: "Get one approval strategy by id.",
        inputSchema: { strategy_id: z.string(), expected_scope: reviewedScopeSchema.optional() },
    }, async ({ strategy_id, expected_scope }) => {
        try {
            return ok("Fetched approval strategy.", {
                strategy: await ctx.api.approvalJSON("GET", `/api/approval/strategies/${encodeURIComponent(strategy_id)}`, undefined, expected_scope && await pinnedRequestOptions(ctx, expected_scope)),
            });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    registerCheckedTool(server, "yaaif_approval_strategy_create", {
        description: "Create an approval strategy (draft). Optionally publish version 1. Use for ambient Linear+approval graphs.",
        inputSchema: {
            name: z.string(),
            object_type: z.string().optional(),
            description: z.string().optional(),
            priority: z.number().optional(),
            approver_email: z.string().optional(),
            definition: z.record(z.string(), z.unknown()).optional(),
            publish: z.boolean().optional(),
            ...optionalScenarioSlot,
        },
    }, args => validateScenarioSlot(args) ?? (args.definition || args.approver_email?.trim() ? undefined : "approver_email is required when definition is omitted"), async (args) => {
        const objectType = (args.object_type || "WORKFLOW_PAUSE").toUpperCase();
        let definition = args.definition;
        if (!definition) {
            const email = (args.approver_email || "").trim();
            definition = defaultStrategyDefinition(objectType, email);
        }
        const body = {
            name: args.name,
            object_type: objectType,
            description: args.description ?? "",
            priority: args.priority ?? 100,
            definition,
        };
        function unconfirmedCreate(detail) {
            return fail("Strategy creation is unconfirmed. Inspect matching drafts before publishing or binding.", {
                outcome: "unknown", failed_step: "create", strategy_name: args.name, object_type: objectType, detail,
                next_calls: [clientToolCall(ctx.cfg.client.id, "yaaif_approval_strategies_list", {})],
            });
        }
        try {
            const created = await ctx.api.approvalJSON("POST", "/api/approval/strategies", body, { retryStaleSocket: false });
            const strategyId = created?.strategy?.id;
            const { spec_id, slot_key, spec_version } = args;
            if (!strategyId?.trim())
                return unconfirmedCreate("The response did not identify the new draft.");
            const slot = strategyId && spec_id && slot_key && spec_version
                ? { spec_id, slot_key, spec_version, entity_id: strategyId, entity_name: args.name }
                : undefined;
            const completed_steps = ["create"];
            let published;
            if (args.publish && strategyId) {
                const revision = draftRevision.safeParse(created.versions?.find(row => row.version === 1)?.draft_revision);
                if (!revision.success)
                    return fail("Strategy created. Read and review the draft revision before publishing.", {
                        completed_steps, failed_step: "publish", approval_strategy_id: strategyId,
                        next_calls: [clientToolCall(ctx.cfg.client.id, "yaaif_approval_strategy_get", { strategy_id: strategyId })],
                        ...(slot && { after_publish: binding.recovery(slot) }),
                    });
                try {
                    published = await ctx.api.approvalJSON("POST", `/api/approval/strategies/${encodeURIComponent(strategyId)}/versions/1/publish-reviewed-draft`, { expected_published_version: 0, expected_draft_revision: revision.data }, { retryStaleSocket: false });
                    completed_steps.push("publish");
                }
                catch (error) {
                    return fail(`Strategy created. Publishing did not finish: ${String(error)}`, {
                        ...(error instanceof ApiHttpError && { code: error.code, current_published_version: error.currentPublishedVersion }),
                        completed_steps, failed_step: "publish", approval_strategy_id: strategyId, version: 1,
                        next_calls: [clientToolCall(ctx.cfg.client.id, "yaaif_approval_strategy_get", { strategy_id: strategyId })],
                        retry_publish: clientToolCall(ctx.cfg.client.id, "yaaif_approval_strategy_publish", { strategy_id: strategyId, version: 1, expected_published_version: 0, expected_draft_revision: revision.data }),
                        hint: "Check the draft and its revision. If the definition changed, review it before issuing a new publish call.",
                        ...(slot ? { after_publish: binding.recovery(slot) } : {}),
                    });
                }
            }
            let scenario_binding;
            if (slot) {
                try {
                    scenario_binding = await binding.bind(slot);
                }
                catch (error) {
                    return fail(`Strategy ${args.publish ? "created and published" : "created"}. Scenario binding did not finish: ${String(error)}`, {
                        completed_steps, failed_step: "scenario_binding", approval_strategy_id: strategyId, ...binding.recovery(slot),
                    });
                }
            }
            return ok(`Created approval strategy ${args.name}.`, {
                created,
                published,
                approval_strategy_id: strategyId,
                ...(scenario_binding ? { scenario_binding } : {}),
            });
        }
        catch (error) {
            if (error instanceof ApiHttpError && error.status < 500 && error.status !== 408)
                return fail(String(error));
            return unconfirmedCreate(String(error).slice(0, 300));
        }
    });
    server.registerTool("yaaif_approval_strategy_update", {
        description: "Update the name, description or priority of an existing approval strategy.",
        inputSchema: {
            strategy_id: z.string().trim().min(1), name: z.string().trim().min(1).optional(),
            description: z.string().optional(), priority: z.number().int().safe().optional(),
        },
    }, async ({ strategy_id, ...changes }) => {
        if (!Object.values(changes).some(value => value !== undefined))
            return fail("Supply name, description or priority to update.");
        try {
            const strategy = await ctx.api.approvalJSON("PUT", `/api/approval/strategies/${encodeURIComponent(strategy_id)}`, changes);
            return ok("Updated approval strategy metadata.", { strategy_id, strategy });
        }
        catch (error) {
            return fail(String(error));
        }
    });
    server.registerTool("yaaif_approval_strategy_version_create", {
        description: "Create a draft version of an existing approval strategy. Supply a full definition, or copy base_version (latest by default). Review the returned draft before publishing its version.",
        inputSchema: {
            strategy_id: z.string().trim().min(1), base_version: strategyVersion.optional(),
            definition: z.record(z.string(), z.unknown()).optional(),
        },
    }, async ({ strategy_id, ...input }) => {
        try {
            const draft = await ctx.api.approvalJSON("POST", `/api/approval/strategies/${encodeURIComponent(strategy_id)}/versions`, input, { retryStaleSocket: false });
            const version = strategyVersion.safeParse(draft?.version);
            if (!version.success) {
                return fail("Draft created, but its version was missing or invalid. Inspect the strategy to identify the new draft.", {
                    strategy_id, completed_steps: ["create_version"], failed_step: "read_version",
                    next_calls: [clientToolCall(ctx.cfg.client.id, "yaaif_approval_strategy_get", { strategy_id })],
                });
            }
            const revision = draftRevision.safeParse(draft.draft_revision);
            const baseline = publishedVersion.safeParse(draft.published_version_at_creation);
            return ok(`Created approval strategy draft version ${version.data}.`, {
                strategy_id, version: version.data, draft,
                ...(baseline.success && revision.success
                    ? { publish_call: clientToolCall(ctx.cfg.client.id, "yaaif_approval_strategy_publish", { strategy_id, version: version.data, expected_published_version: baseline.data, expected_draft_revision: revision.data }) }
                    : { next_calls: [clientToolCall(ctx.cfg.client.id, "yaaif_approval_strategy_get", { strategy_id })] }),
            });
        }
        catch (error) {
            if (error instanceof ApiHttpError && error.status < 500 && error.status !== 408)
                return fail(String(error));
            return fail("Draft creation is unconfirmed. Inspect the strategy versions before taking further action.", {
                outcome: "unknown", strategy_id, detail: String(error).slice(0, 300),
                next_calls: [clientToolCall(ctx.cfg.client.id, "yaaif_approval_strategy_get", { strategy_id })],
            });
        }
    });
    server.registerTool("yaaif_approval_strategy_publish", {
        description: "Publish an approval strategy version (required before ambient graphs resolve it).",
        inputSchema: {
            strategy_id: z.string(),
            expected_draft_revision: draftRevision.describe("draft_revision of the reviewed definition."),
            expected_published_version: publishedVersion.describe("Published version observed at review. Use zero if no version is published."),
            version: strategyVersion.optional().describe("Reviewed version to publish. Defaults to 1 for initial strategies."),
        },
    }, async ({ strategy_id, version, expected_published_version, expected_draft_revision }) => {
        const ver = version ?? 1;
        try {
            return ok(`Published strategy ${strategy_id} v${ver}.`, {
                result: await ctx.api.approvalJSON("POST", `/api/approval/strategies/${encodeURIComponent(strategy_id)}/versions/${ver}/publish-reviewed-draft`, { expected_published_version, expected_draft_revision }, { retryStaleSocket: false }),
            });
        }
        catch (error) {
            return fail(String(error), { strategy_id, version: ver,
                ...(error instanceof ApiHttpError && { code: error.code, current_published_version: error.currentPublishedVersion }),
                next_calls: [clientToolCall(ctx.cfg.client.id, "yaaif_approval_strategy_get", { strategy_id })] });
        }
    });
}
