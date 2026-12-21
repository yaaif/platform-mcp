import { z } from "zod";
import { installTlsDispatcher } from "../client/tls.js";
import { copyScenario, recoverScenarioCreation, ScenarioCopyUnverified, ScenarioCreationUnconfirmed, validateScenarioCopy } from "../lib/scenarioCopy.js";
import { copySkill, SkillCopyInterrupted } from "../lib/skillCopy.js";
import { copyAmbientWorkflow, WorkflowCopyUnverified } from "../lib/ambientCopy.js";
import { copyMcpServer, McpServerCopyUnverified } from "../lib/mcpServerCopy.js";
import { AgentCopyUnverified, copyAgent } from "../lib/agentCopy.js";
import { copyCatalog, prepareCatalogCopy, reconcileCatalogScenarios } from "../lib/catalogCopy.js";
import { createProfileBundle, importProfileBundle } from "../lib/profileBundle.js";
import { applyProfileToConfig, PlatformLockedError } from "../platform/profiles.js";
import { createRuntime } from "../runtime.js";
import { registerCheckedTool } from "./toolRegistry.js";
import { fail, ok } from "./helpers.js";
import { pinnedRequestOptions, reviewedScopeSchema } from "./ctx.js";
import { ApiClient } from "../client/http.js";
import { clientToolCall } from "./opencodeRouters.js";
async function scopedCopyRuntime(ctx, profile) {
    const locked = ctx.profiles.lockedProfile;
    if (locked && profile.trim().toLowerCase() !== locked.id)
        throw new PlatformLockedError(locked, profile);
    const runtime = await createRuntime(ctx.cfg.client, profile);
    const { expectedContext } = await pinnedRequestOptions(runtime);
    runtime.api = new ApiClient(runtime.cfg, runtime.auth, expectedContext);
    return { runtime, tenant: expectedContext.tenant };
}
async function recoveryDestination(ctx, profile) {
    if (ctx.cfg.activeProfileId !== profile.trim().toLowerCase())
        return scopedCopyRuntime(ctx, profile);
    const { expectedContext } = await pinnedRequestOptions(ctx);
    return { runtime: { cfg: ctx.cfg, api: new ApiClient(ctx.cfg, ctx.auth, expectedContext) }, tenant: expectedContext.tenant };
}
async function copyRuntimes(ctx, args) {
    const locked = ctx.profiles.lockedProfile;
    if (locked)
        for (const profile of [args.source_profile_id, args.destination_profile_id]) {
            if (profile.trim().toLowerCase() !== locked.id)
                throw new PlatformLockedError(locked, profile);
        }
    const { runtime: source, tenant: sourceTenantId } = await scopedCopyRuntime(ctx, args.source_profile_id);
    const { runtime: destination, tenant: destinationTenantId } = await scopedCopyRuntime(ctx, args.destination_profile_id);
    return { source, destination, sourceTenantId, destinationTenantId };
}
function catalogSelection(args) {
    return {
        mcpServers: args.mcp_servers, skills: args.skills, agents: args.agents, ambientAgents: args.ambient_agents,
        skipFailed: args.skip_failed, skillReviews: args.skill_reviews, skillCreationIds: args.skill_creation_ids, mcpServerReviews: args.mcp_server_reviews, agentReviews: args.agent_reviews, ambientReviews: args.ambient_reviews, workflows: args.workflows, scenarios: args.scenarios, resumeFrom: args.resume_from, scenarioReviews: args.scenario_reviews, scenarioRevisions: args.scenario_revisions,
        refreshUnattemptedScenarios: args.refresh_unattempted_scenarios, scenarioCreationIds: args.scenario_creation_ids,
        dryRun: args.dry_run ?? true, confirm: args.confirm,
    };
}
const fileTriggerTargets = z.record(z.string(), z.string().trim().min(1).nullable()).optional().describe("Map file trigger rule keys to destination origin agent IDs. For an ambiguous legacy rule, null explicitly preserves its text filter.");
const callerAgentIds = z.record(z.string(), z.string().trim().min(1)).optional().describe("Map each permitted source caller to a reviewed destination agent ID.");
const operationId = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/);
const workflowOperationIds = z.record(z.string(), operationId).optional();
const childWorkflowIds = z.record(z.string(), z.string().trim().min(1)).optional().describe("Map source child workflow IDs to reviewed destination workflow IDs. A catalog copy also resolves children selected in the same batch.");
const ambientReview = z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/));
const reviewDigest = z.string().regex(/^[a-f0-9]{64}$/);
const scenarioReview = z.object({ source: reviewDigest, destination: reviewDigest, draft: reviewDigest, draft_projection: reviewDigest.optional() }).strict();
const scenarioReviews = z.record(z.string(), scenarioReview).optional().describe("Scenario ID to reviewed scope and draft digests from preview.");
const skillReviews = z.record(z.string(), ambientReview).optional().describe("Pass skill_reviews from the catalog preview for new skill copies.");
const mcpServerReviews = z.record(z.string(), ambientReview).optional().describe("Pass mcp_server_reviews from the catalog preview when applying MCP servers.");
const agentReviews = z.record(z.string(), ambientReview).optional().describe("Pass agent_reviews from the catalog preview for ordinary agents.");
const ambientReviews = z.record(z.string(), ambientReview).optional().describe("Pass ambient_reviews from the catalog preview when applying ambient agents or workflows.");
const receiptResource = z.object({ kind: z.string().min(1), id: z.string().min(1) });
const receiptFailure = receiptResource.extend({
    outcome: z.string(), detail: z.string(), resume_token: z.string().min(1).optional(), creation_operation_id: z.guid().optional(), destination_id: z.string().optional(), operation_id: z.string().optional(),
}).passthrough();
const receiptHeaders = z.array(z.object({ header_name: z.string(), credential_key: z.string(), value_prefix: z.string().optional() })).optional();
const catalogReceipt = z.object({
    source_profile_id: z.string(), destination_profile_id: z.string(),
    source_tenant_id: z.string(), destination_tenant_id: z.string(),
    source_origin: z.string().optional(), destination_origin: z.string().optional(),
    file_trigger_targets: fileTriggerTargets,
    workflow_operation_ids: workflowOperationIds,
    skill_creation_ids: z.record(z.string(), z.guid()).optional(),
    skill_reviews: skillReviews, mcp_server_reviews: mcpServerReviews,
    agent_reviews: agentReviews,
    ambient_reviews: ambientReviews,
    scenario_reviews: scenarioReviews,
    scenario_revisions: z.record(z.string(), z.number().int().safe().positive()).optional(),
    scenario_creation_ids: z.record(z.string(), z.uuid().toLowerCase()).optional(),
    failed_resource: receiptFailure.optional(), unresolved: z.array(receiptFailure).optional(),
    skipped: z.array(receiptFailure).optional(), unattempted: z.array(receiptResource).optional(),
    applied: z.array(z.object({ kind: z.string(), id: z.string().min(1), destination_id: z.string().min(1),
        headers_to_rebind: receiptHeaders, result: z.object({ headers_to_rebind: receiptHeaders }).optional(),
    }).transform(({ result, ...entry }) => ({ ...entry, headers_to_rebind: entry.headers_to_rebind ?? result?.headers_to_rebind }))),
});
export function registerMigrationTools(server, ctx) {
    server.registerTool("yaaif_platform_clone", {
        description: "Clone a server profile's endpoint/TLS configuration without copying its session or tokens. The destination must not already exist.",
        inputSchema: {
            source_profile_id: z.string(),
            destination_profile_id: z.string(),
            label: z.string().optional(),
            activate: z.boolean().optional(),
        },
    }, async ({ source_profile_id, destination_profile_id, label, activate }) => {
        try {
            const profile = await ctx.profiles.cloneCustom(source_profile_id, destination_profile_id, label);
            if (activate) {
                await ctx.profiles.setActive(profile.id);
                applyProfileToConfig(ctx.cfg, profile);
                await ctx.auth.useProfile(profile.id);
                installTlsDispatcher(ctx.cfg);
            }
            return ok(`Cloned profile ${source_profile_id} to ${destination_profile_id}; destination login is separate.`, {
                profile,
                activated: Boolean(activate),
                session_copied: false,
            });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    registerCheckedTool(server, "yaaif_scenario_copy", {
        description: "Copy a Scenario as a new draft between two server profiles. Previews references to rebind and evidence excluded from the released design. Slots start planned and requirements start open. Dry-run by default; conflicts never overwrite.",
        inputSchema: {
            source_profile_id: z.string(),
            destination_profile_id: z.string(),
            spec_id: z.string(),
            revision: z.number().int().safe().positive().optional().describe("Required on apply. Pass the revision from the preview."),
            expected_review: scenarioReview.optional().describe("Pass the Scenario review from preview on apply."),
            new_slug: z.string().optional(),
            verify_destination_id: z.string().trim().min(1).optional().describe("Use the recorded destination ID to verify an existing copy without writing."),
            creation_operation_id: z.uuid().toLowerCase().optional().describe("Pass the creation operation ID from preview on apply."),
            recover_creation_id: z.uuid().toLowerCase().optional().describe("Verify the original creation after a lost response without writing."),
            destination_slug: z.string().trim().min(1).optional().describe("Use the exact preview slug to bind apply and enable destination-only recovery."),
            expected_scope: reviewedScopeSchema.optional(),
            dry_run: z.boolean().optional(),
            confirm: z.boolean().optional(),
        },
    }, args => validateScenarioCopy(args.dry_run ?? true, args.revision, args.confirm) ??
        (args.recover_creation_id && (!args.revision || !args.expected_review || args.creation_operation_id || args.verify_destination_id || args.dry_run === false)
            ? "Recover with the original revision and expected_review in dry-run mode. Use one recovery selector."
            : args.dry_run === false && !args.expected_review ? "Pass expected_review from the Scenario preview." : undefined), async (args) => {
        try {
            if (args.expected_scope)
                await pinnedRequestOptions(ctx, args.expected_scope);
            if (args.destination_slug && args.recover_creation_id && args.expected_review) {
                const { runtime, tenant } = await recoveryDestination(ctx, args.destination_profile_id);
                const result = await recoverScenarioCreation(runtime, tenant, args.destination_slug, args.recover_creation_id, args.expected_review);
                const { destination_slug, recover_creation_id, ...original } = args;
                const message = result.draft_verified ? "Verified the original Scenario draft from the destination." :
                    result.draft_state === "changed" ? "The original Scenario is present and its draft differs from the review." :
                        result.draft_state === "missing" ? "The original Scenario has been deleted." :
                            "Found the creation receipt. The draft contents remain unverified.";
                return ok(message, {
                    ...result, ...(!result.draft_verified && result.draft_state !== "missing" && { verify_draft: clientToolCall(ctx.cfg.client.id, "yaaif_scenario_copy", { ...original, verify_destination_id: result.destination_id, dry_run: false, confirm: true }) }),
                });
            }
            const runtimes = await copyRuntimes(ctx, args);
            const result = await copyScenario({
                ...runtimes, expectedReview: args.expected_review,
                specId: args.spec_id,
                revision: args.revision,
                newSlug: args.new_slug,
                expectedSlug: args.destination_slug,
                verifyDestinationId: args.verify_destination_id,
                creationOperationId: args.creation_operation_id,
                recoverCreationId: args.recover_creation_id,
                dryRun: args.dry_run ?? true,
                confirm: args.confirm,
            });
            return ok(args.recover_creation_id ? "Verified the Scenario created by the original operation."
                : result.dry_run ? "Scenario copy preview ready; no destination writes were made." : "Verified the copied Scenario draft.", result);
        }
        catch (e) {
            if (e instanceof ScenarioCreationUnconfirmed) {
                const { creation_operation_id, verify_destination_id, confirm, ...reviewed } = args;
                return fail(e.message, { outcome: "unknown", creation_operation_id: e.operationId, receipt_state: e.receiptState,
                    next_calls: [clientToolCall(ctx.cfg.client.id, "yaaif_scenario_copy", { ...reviewed, ...(e.slug && { destination_slug: e.slug }), recover_creation_id: e.operationId, dry_run: true })] });
            }
            if (e instanceof ScenarioCopyUnverified)
                return fail(e.message, {
                    outcome: "unverified", destination_id: e.destinationId, revision: args.revision, differing_fields: e.differingFields,
                });
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_catalog_reconcile", {
        description: "Verify outstanding Scenario copies from the destination alone and return the updated catalog resume receipt.",
        annotations: { readOnlyHint: true },
        inputSchema: {
            resume_from: catalogReceipt,
            scenarios: z.array(z.string().trim().min(1)).min(1).max(100),
            expected_scope: reviewedScopeSchema.optional(),
        },
    }, async ({ resume_from, scenarios, expected_scope }) => {
        try {
            if (expected_scope)
                await pinnedRequestOptions(ctx, expected_scope);
            const { runtime, tenant } = await recoveryDestination(ctx, resume_from.destination_profile_id);
            const result = await reconcileCatalogScenarios(resume_from, runtime, tenant, scenarios);
            return ok(result.verified.length ? "Verified the original Scenario copies and updated the catalog receipt."
                : "No Scenario copies could be confirmed from the destination.", result);
        }
        catch (error) {
            return fail(String(error));
        }
    });
    registerCheckedTool(server, "yaaif_catalog_copy", {
        description: "Preview and copy selected catalog resources in dependency order: MCP servers, skills, agents, ambient agents, workflows, then Scenarios. Aborts on any destination conflict and never copies sessions, credentials or bindings.",
        inputSchema: {
            source_profile_id: z.string(),
            destination_profile_id: z.string(),
            resume_from: catalogReceipt.optional().describe("Receipt from a previous catalog copy. Confirmed resources and header rebinding instructions carry forward."),
            workflow_operation_ids: workflowOperationIds,
            skip_failed: z.array(z.string()).optional().describe("Explicitly skip outstanding failures by kind:id when resuming."),
            mcp_servers: z.array(z.string()).optional(),
            skills: z.array(z.string()).optional(),
            agents: z.array(z.string()).optional(),
            ambient_agents: z.array(z.string()).optional(),
            workflows: z.array(z.string()).optional(),
            scenarios: z.array(z.string()).optional(),
            refresh_unattempted_scenarios: z.array(z.string()).optional().describe("In a resume preview, re-review these selected Scenario IDs from the receipt’s unattempted entries."),
            scenario_reviews: scenarioReviews,
            scenario_revisions: z.record(z.string(), z.number().int().safe().positive()).optional().describe("Pass the preview's Scenario ID to revision map on apply. Resume receipts retain it."),
            scenario_creation_ids: z.record(z.string(), z.uuid().toLowerCase()).optional().describe("Pass the preview's Scenario creation IDs on apply for lost-response recovery."),
            skill_creation_ids: z.record(z.string(), z.guid()).optional().describe("Reuse the skill creation IDs from preview."),
            skill_reviews: skillReviews, mcp_server_reviews: mcpServerReviews,
            agent_reviews: agentReviews,
            ambient_reviews: ambientReviews,
            workflow_agent_id: z.string().optional(),
            ambient_agent_id: z.string().optional(),
            file_trigger_targets: fileTriggerTargets,
            caller_agent_ids: callerAgentIds,
            child_workflow_ids: childWorkflowIds,
            dry_run: z.boolean().optional(),
            confirm: z.boolean().optional(),
        },
    }, args => {
        if (args.resume_from && (args.resume_from.source_profile_id !== args.source_profile_id.trim().toLowerCase() ||
            args.resume_from.destination_profile_id !== args.destination_profile_id.trim().toLowerCase()))
            return "The catalog receipt belongs to a different profile.";
        try {
            prepareCatalogCopy(catalogSelection(args));
        }
        catch (error) {
            return String(error);
        }
    }, async (args) => {
        try {
            const { source, destination, sourceTenantId, destinationTenantId } = await copyRuntimes(ctx, args);
            const result = await copyCatalog({
                source, destination, sourceTenantId, destinationTenantId, ...catalogSelection(args),
                workflowOperationIds: args.workflow_operation_ids,
                workflowAgentId: args.workflow_agent_id,
                ambientAgentId: args.ambient_agent_id,
                fileTriggerTargets: args.file_trigger_targets,
                callerAgentIds: args.caller_agent_ids,
                childWorkflowIds: args.child_workflow_ids,
            });
            if ("incomplete" in result && result.incomplete) {
                const next_calls = (result.unresolved ?? []).flatMap(item => {
                    const revision = result.scenario_revisions[item.id];
                    const expected_review = result.scenario_reviews[item.id];
                    return item.kind === "scenario" && item.outcome === "unknown" && item.creation_operation_id && item.destination_slug && revision && expected_review
                        ? [clientToolCall(ctx.cfg.client.id, "yaaif_scenario_copy", {
                                source_profile_id: args.source_profile_id, destination_profile_id: args.destination_profile_id,
                                spec_id: item.id, revision, expected_review, destination_slug: item.destination_slug,
                                recover_creation_id: item.creation_operation_id, dry_run: true,
                            })] : [];
                });
                return fail("Catalog copy is incomplete. Review unresolved failures and unattempted resources before resuming.", { ...result, next_calls });
            }
            return ok(result.dry_run ? "Catalog copy preview ready; no destination writes were made." : result.skipped.length ? "Catalog copy finished with explicitly skipped resources." : "Catalog resources copied in dependency order.", result);
        }
        catch (e) {
            return fail(String(e));
        }
    });
    registerCheckedTool(server, "yaaif_agent_copy", {
        description: "Copy an agent definition between profiles with prompt, description and type. Excludes skill mappings, Scenario bindings and activation state; creates the destination disabled for review. Dry-run by default; confirm required.",
        inputSchema: {
            source_profile_id: z.string(),
            destination_profile_id: z.string(),
            agent_id: z.string(),
            expected_review: ambientReview.optional(),
            new_name: z.string().optional(),
            dry_run: z.boolean().optional(),
            confirm: z.boolean().optional(),
        },
    }, args => args.dry_run === false && (!args.confirm || !args.expected_review)
        ? "Pass expected_review from the agent preview and confirm=true to apply." : undefined, async (args) => {
        try {
            const runtimes = await copyRuntimes(ctx, args);
            const result = await copyAgent({
                ...runtimes, expectedReview: args.expected_review,
                agentId: args.agent_id,
                newName: args.new_name,
                dryRun: args.dry_run ?? true,
                confirm: args.confirm,
            });
            return ok(result.dry_run ? "Agent copy preview ready; no destination writes were made." : "Agent definition copied disabled for review.", result);
        }
        catch (e) {
            return fail(String(e), e instanceof AgentCopyUnverified ? { destination_id: e.destinationId, outcome: "unverified" } : undefined);
        }
    });
    registerCheckedTool(server, "yaaif_mcp_server_copy", {
        description: "Copy an external MCP server connection without credentials. The preview and receipt list headers_to_rebind. Configure these on the destination after choosing its credentials.",
        inputSchema: {
            source_profile_id: z.string(),
            destination_profile_id: z.string(),
            server_id: z.string(),
            new_name: z.string().optional(),
            expected_review: ambientReview.optional(),
            verify_destination_id: z.string().trim().min(1).optional().describe("Read back the destination ID from an unverified receipt without creating a server."),
            new_endpoint: z.string().optional(),
            dry_run: z.boolean().optional(),
            confirm: z.boolean().optional(),
        },
    }, args => args.dry_run === false && (!args.confirm || !args.expected_review)
        ? "Pass expected_review from the MCP server preview and confirm=true to apply." : undefined, async (args) => {
        try {
            const runtimes = await copyRuntimes(ctx, args);
            const result = await copyMcpServer({
                ...runtimes, expectedReview: args.expected_review, verifyDestinationId: args.verify_destination_id,
                serverId: args.server_id,
                newName: args.new_name,
                newEndpoint: args.new_endpoint,
                dryRun: args.dry_run ?? true,
                confirm: args.confirm,
            });
            const summary = result.dry_run ? "MCP server copy preview ready." :
                args.verify_destination_id ? "Verified the recorded destination MCP server." : "MCP server connection copied without credentials.";
            return ok(summary, result);
        }
        catch (e) {
            return fail(String(e), e instanceof McpServerCopyUnverified
                ? { destination_id: e.destinationId, outcome: "unverified", differing_fields: e.differingFields } : undefined);
        }
    });
    registerCheckedTool(server, "yaaif_ambient_workflow_copy", {
        description: "Copy an ambient workflow between server profiles with graph sanitization. Requires an existing destination ambient agent, strips server IDs/credentials/approval strategy/scenario bindings, and verifies the copied data classification on the disabled destination workflow. Dry-run by default; confirm required.",
        inputSchema: {
            source_profile_id: z.string(),
            destination_profile_id: z.string(),
            workflow_id: z.string(),
            operation_id: operationId.optional().describe("Use the same operation ID for recovery."),
            expected_review: ambientReview.optional().describe("Pass the review field from the workflow preview on apply."),
            new_name: z.string().optional(),
            ambient_agent_id: z.string().optional(),
            file_trigger_targets: fileTriggerTargets,
            caller_agent_ids: callerAgentIds,
            child_workflow_ids: childWorkflowIds,
            dry_run: z.boolean().optional(),
            confirm: z.boolean().optional(),
        },
    }, args => args.dry_run === false && (!args.expected_review || !args.confirm)
        ? "Pass expected_review from the workflow preview and confirm=true to apply." : undefined, async (args) => {
        try {
            const runtimes = await copyRuntimes(ctx, args);
            const result = await copyAmbientWorkflow({
                ...runtimes,
                operationId: args.operation_id, expectedReview: args.expected_review,
                workflowId: args.workflow_id,
                newName: args.new_name,
                ambientAgentId: args.ambient_agent_id,
                fileTriggerTargets: args.file_trigger_targets,
                callerAgentIds: args.caller_agent_ids,
                childWorkflowIds: args.child_workflow_ids,
                dryRun: args.dry_run ?? true,
                confirm: args.confirm,
            });
            return ok(result.dry_run ? "Ambient workflow copy preview ready; no destination writes were made." : "Ambient workflow copied disabled for review.", result);
        }
        catch (e) {
            return fail(String(e), e instanceof WorkflowCopyUnverified ? e.receipt : undefined);
        }
    });
    registerCheckedTool(server, "yaaif_skill_copy", {
        description: "Copy a complete skill pack between server profiles with a new or existing id. Previews files, excludes credential/private-key material, avoids agent mappings and Scenario bindings, and refuses destination conflicts. Dry-run by default; confirm required to write.",
        inputSchema: {
            source_profile_id: z.string(),
            destination_profile_id: z.string(),
            skill_id: z.string(),
            new_skill_id: z.string().optional(),
            expected_review: ambientReview.optional(),
            creation_operation_id: z.guid().optional().describe("Reuse the creation operation ID from preview when applying."),
            recover_creation_id: z.guid().optional().describe("Recover the original staging receipt after a lost create response."),
            resume_token: z.string().regex(/^(?:(?:v2:)?[0-9a-f]{64}|v3:[0-9a-f]{64}:[0-9a-f]{64})$/).optional(),
            dry_run: z.boolean().optional(), expected_scope: reviewedScopeSchema.optional(),
            confirm: z.boolean().optional(),
        },
    }, args => {
        if ([args.creation_operation_id, args.recover_creation_id, args.resume_token].filter(Boolean).length > 1)
            return "Use one creation operation ID or resume token.";
        if (args.dry_run !== false)
            return;
        if (!args.confirm || (!args.expected_review && !args.resume_token && !args.recover_creation_id)) {
            return "Confirm with expected_review from the skill preview or resume_token from the staged copy.";
        }
        if (args.resume_token && !args.resume_token.includes(":") && !args.expected_review) {
            return "Preview the legacy skill resume and pass its expected_review before applying.";
        }
    }, async (args) => {
        try {
            if (args.expected_scope)
                await pinnedRequestOptions(ctx, args.expected_scope);
            const runtimes = await copyRuntimes(ctx, args);
            const result = await copySkill({
                ...runtimes, expectedReview: args.expected_review,
                skillId: args.skill_id,
                newSkillId: args.new_skill_id,
                resumeToken: args.resume_token, recoverCreationId: args.recover_creation_id, creationOperationId: args.creation_operation_id,
                dryRun: args.dry_run ?? true,
                confirm: args.confirm,
            });
            return ok(result.dry_run ? "Skill copy preview ready; no destination writes were made." : "Skill pack copied.", result);
        }
        catch (e) {
            return fail(String(e), e instanceof SkillCopyInterrupted ? e.receipt : undefined);
        }
    });
    server.registerTool("yaaif_platform_bundle_export", {
        description: "Export all server profiles and optional active profile as a portable configuration bundle. Sessions, tokens and secret contents are excluded.",
        inputSchema: {},
    }, async () => {
        try {
            const profiles = await ctx.profiles.listAll();
            const active = await ctx.profiles.getActive();
            const bundle = createProfileBundle(profiles, active?.profile_id);
            return ok("Exported profile configuration bundle without sessions.", { document: bundle });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_platform_bundle_import", {
        description: "Preview or import a profile configuration bundle without overwriting existing profiles or copying sessions. Requires confirm=true and dry_run=false to write.",
        inputSchema: {
            document: z.record(z.string(), z.unknown()),
            activate: z.string().optional(),
            dry_run: z.boolean().optional(),
            confirm: z.boolean().optional(),
        },
    }, async ({ document, activate, dry_run, confirm }) => {
        try {
            const result = await importProfileBundle(ctx.profiles, document, { activate, dryRun: dry_run ?? true, confirm });
            if (activate && !(dry_run ?? true)) {
                const profile = await ctx.profiles.get(activate);
                if (profile) {
                    applyProfileToConfig(ctx.cfg, profile);
                    await ctx.auth.useProfile(profile.id);
                    installTlsDispatcher(ctx.cfg);
                }
            }
            return ok(dry_run ?? true ? "Profile import preview ready; no profiles changed." : "Profile bundle imported without sessions.", result);
        }
        catch (e) {
            return fail(String(e));
        }
    });
}
