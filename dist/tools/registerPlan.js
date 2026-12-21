import { planValidationArguments, safePlanCall } from "../lib/planInputs.js";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { pinnedRequestOptions, reviewedScope } from "./ctx.js";
import { registerCheckedTool } from "./toolRegistry.js";
import { fail, ok } from "./helpers.js";
import { clientToolCall } from "./opencodeRouters.js";
import { clampCatalogLimit, nextPageOffset, MCP_TOOLS_MAX_PAGES } from "../lib/catalogLimits.js";
import { catalogRows, extractCatalogBuckets, matchesCatalogRef, planCatalogs, verifyPlanAgainstCatalog } from "../lib/planCatalog.js";
const recoveryReadTools = new Set([
    "yaaif_agent_spec_get", "yaaif_user_get", "yaaif_mcp_deployment_status", "yaaif_mcp_deployment_create_status", "yaaif_mcp_source_test_install_status", "yaaif_mcp_source_build_status",
    "yaaif_mcp_source_test_package_status", "yaaif_mcp_source_create_status", "yaaif_mcp_source_merge_status", "yaaif_user_invite_status",
    "yaaif_api_key_get", "yaaif_api_key_list", "yaaif_approval_strategy_get", "yaaif_approval_strategies_list",
    "yaaif_agent_spec_file_read", "yaaif_desktop_tool_package_run_history", "yaaif_desktop_tool_package_worker_status",
]);
const recoveryID = z.string().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/);
const recoveryIDs = z.partialRecord(z.enum([
    "operation_id", "creation_operation_id", "run_id", "worker_run_id", "worker_id", "deployment_id", "package_id",
    "scenario_id", "spec_id", "user_id", "server_id", "strategy_id", "file_id", "key_id", "credential_id", "task_id", "approval_id", "build_id", "invitation_id",
]), recoveryID);
const recoveryCall = z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()) }).strict();
const recoveryFields = {
    recovery_calls: z.array(recoveryCall).max(10).optional().describe("Read-only status calls for this operation."),
    recovery_ids: recoveryIDs.optional().describe("Nonsecret operation and resource IDs for reconciliation."),
};
function prepareRecoveryCall(ctx, call, scope) {
    const name = ctx.cfg.client.id === "opencode" ? call.name.replace(/^YAA_F_/, "") : call.name;
    const validation = ctx.planValidators?.get(name);
    const sanitized = { tool: name, arguments: call.arguments };
    if (!validation || safePlanCall(sanitized) !== sanitized)
        throw new Error("Recovery calls must use registered tools and contain no credential values.");
    try {
        const effect = validation(call.arguments);
        const routed = effect.source_tool !== name;
        const args = (routed ? call.arguments.arguments : call.arguments);
        const skillPreview = effect.source_tool === "yaaif_skill_copy" && args?.dry_run === true && !!args.recover_creation_id;
        const scenarioRecovery = effect.source_tool === "yaaif_scenario_copy" && args?.dry_run === true && !!args.recover_creation_id;
        if (!skillPreview && !scenarioRecovery && (effect.may_write || !recoveryReadTools.has(effect.source_tool)))
            throw new Error();
        const prior = args.expected_scope;
        if (prior && (prior.profile !== scope.profile || prior.origin !== scope.origin || prior.tenant !== scope.tenant))
            throw new Error();
        const bound = { ...args, expected_scope: scope };
        const arguments_ = routed ? { ...call.arguments, arguments: bound } : bound;
        validation(arguments_);
        return { name, arguments: arguments_ };
    }
    catch {
        throw new Error("Use a supported read-only recovery call for this installation and tenant.");
    }
}
function prepareRecovery(ctx, scope, calls, ids) {
    const candidate = { tool: "", result_ids: ids };
    if (safePlanCall(candidate) !== candidate)
        throw new Error("Recovery IDs cannot contain credential values.");
    return {
        ...(calls?.length && { recovery_calls: calls.map(call => prepareRecoveryCall(ctx, call, scope)) }),
        ...(Object.keys(ids ?? {}).length && { recovery_ids: ids }),
    };
}
const operationInputs = {
    yaaif_mcp_source_create: "operation_id",
    yaaif_mcp_source_rebuild_test: "run_id",
    yaaif_mcp_source_merge: "change_id",
    yaaif_mcp_source_deploy: "operation_id",
    yaaif_mcp_deployment_create: "operation_id",
    yaaif_mcp_deployment_deploy: "operation_id",
    yaaif_mcp_deployment_redeploy: "operation_id",
    yaaif_mcp_deployment_register: "operation_id",
    yaaif_user_invite: "operation_id",
    yaaif_desktop_tool_package_install: "operation_id",
    yaaif_desktop_tool_package_upgrade: "operation_id",
    yaaif_desktop_tool_package_uninstall: "operation_id",
    yaaif_scenario_copy: "creation_operation_id",
    yaaif_skill_copy: "creation_operation_id",
};
function claimRecoveryCall(ctx, source, original, id, scope) {
    const deploymentAction = source.match(/^yaaif_mcp_deployment_(deploy|redeploy|register)$/)?.[1];
    const client = ctx.cfg.client.id;
    if (deploymentAction) {
        return clientToolCall(client, "yaaif_mcp_deployment_status", {
            deployment_id: original.deployment_id, expected_scope: scope, attempt: { action: deploymentAction, operation_id: id },
        });
    }
    if (source === "yaaif_mcp_deployment_create" || source === "yaaif_user_invite") {
        const status = source === "yaaif_user_invite" ? "yaaif_user_invite_status" : "yaaif_mcp_deployment_create_status";
        return clientToolCall(client, status, { operation_id: id, expected_scope: scope });
    }
    if (source === "yaaif_mcp_source_create") {
        return clientToolCall(client, "yaaif_mcp_source_create_status", { operation_id: id, expected_scope: scope });
    }
    if (source === "yaaif_mcp_source_merge") {
        return clientToolCall(client, "yaaif_mcp_source_merge_status", {
            source_id: original.source_id, change_id: id, commit: original.commit, review_number: original.review_number, expected_scope: scope,
        });
    }
    if (source === "yaaif_mcp_source_rebuild_test" || source === "yaaif_mcp_source_deploy") {
        const build = source === "yaaif_mcp_source_rebuild_test";
        return clientToolCall(client, "yaaif_mcp_source_build_status", {
            run_id: build ? id : original.run_id, expected_commit: build ? original.commit : original.expected_commit, expected_scope: scope,
            ...(build && { expected_source_id: original.source_id }),
            ...(!build && { promotion_operation_id: id,
                ...(typeof original.deployment_id === "string" && { expected_release_id: original.deployment_id }),
                ...(typeof original.deployment_name === "string" && { expected_release_name: original.deployment_name }),
            }),
        });
    }
    if (source === "yaaif_scenario_copy" || source === "yaaif_skill_copy") {
        const { creation_operation_id, confirm, ...reviewed } = original;
        if (source === "yaaif_scenario_copy" && !reviewed.destination_slug) {
            throw new Error("Pass destination_slug from the Scenario copy preview before claiming its create step.");
        }
        return clientToolCall(client, source, { ...reviewed, expected_scope: scope, recover_creation_id: id, dry_run: true });
    }
}
function validatePlanStep(ctx, step) {
    if (step.kind === "manual") {
        if (step.arguments !== undefined || step.required_inputs?.length)
            throw new Error(`Manual step ${step.id} cannot contain tool inputs.`);
        return;
    }
    // Older descriptive checkpoints contained only a label in the tool field.
    if (!step.kind && step.arguments === undefined && !step.required_inputs?.length)
        return;
    const name = ctx.cfg.client?.id === "opencode" ? step.tool.replace(/^YAA_F_/, "") : step.tool;
    const validation = ctx.planValidators?.get(name);
    if (!validation)
        throw new Error(`Step ${step.id} uses an unavailable tool: ${name}.`);
    try {
        return { name, validation, effect: validation(planValidationArguments(step)) };
    }
    catch (error) {
        throw new Error(`Invalid executable step ${step.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
}
function claimDispatch(ctx, step, scope, recovery) {
    const reviewed = validatePlanStep(ctx, step);
    if (!reviewed)
        return;
    const { name, validation, effect } = reviewed;
    const arguments_ = step.arguments ?? {};
    const routed = effect.source_tool !== name;
    const original = (routed ? arguments_.arguments ?? {} : arguments_);
    const key = operationInputs[effect.source_tool];
    const writes = effect.may_write && original.dry_run !== true;
    const newCreation = original.dry_run === false && !original.recover_creation_id && !original.verify_destination_id && !original.resume_token;
    const deferred = step.required_inputs?.length ? { required_inputs: step.required_inputs } : {};
    if (!key || !writes || (key === "creation_operation_id" && !newCreation)) {
        return { name, arguments: arguments_, ...deferred };
    }
    const priorScope = original.expected_scope;
    if (priorScope && !isDeepStrictEqual(priorScope, scope))
        throw new Error("The reviewed dispatch belongs to a different installation or tenant.");
    const known = recovery.recovery_ids?.[key];
    if (known && original[key] !== undefined && original[key] !== known) {
        throw new Error(`The reviewed dispatch and recovery disagree on ${key}.`);
    }
    const id = z.uuid().toLowerCase().parse(original[key] ?? known ?? randomUUID());
    const bound = { ...original, [key]: id, expected_scope: scope };
    const dispatch = { name, arguments: routed ? { ...arguments_, arguments: bound } : bound, ...deferred };
    validation(planValidationArguments({ ...step, arguments: dispatch.arguments }));
    recovery.recovery_ids = { ...recovery.recovery_ids, [key]: id };
    const call = claimRecoveryCall(ctx, effect.source_tool, bound, id, scope);
    if (call) {
        const prepared = prepareRecoveryCall(ctx, call, scope);
        const calls = recovery.recovery_calls ?? [];
        if (!calls.some(existing => isDeepStrictEqual(existing, prepared))) {
            if (calls.length >= 10)
                throw new Error("At most 10 distinct recovery calls can be stored for one step.");
            recovery.recovery_calls = [prepared, ...calls];
        }
    }
    return dispatch;
}
async function verifyReconciliation(ctx, step, scope, status, extra) {
    if (!ctx.readPlanRecovery || !step.recovery_calls?.length)
        return;
    const executable = validatePlanStep(ctx, step);
    if (!executable)
        return;
    const source = executable.effect.source_tool;
    const key = operationInputs[source];
    const id = key && step.recovery_ids?.[key];
    if (!id)
        return;
    const original = executable.effect.source_tool === executable.name ? step.arguments : step.arguments?.arguments;
    const call = claimRecoveryCall(ctx, source, { ...original, [key]: id }, id, scope);
    if (!call)
        return;
    const prepared = prepareRecoveryCall(ctx, call, scope);
    if (!step.recovery_calls.some(saved => isDeepStrictEqual(saved, prepared))) {
        throw new Error("The original scoped recovery call is missing. Review this checkpoint before reconciling it.");
    }
    const validator = ctx.planValidators?.get(prepared.name);
    const recoverySource = validator?.(prepared.arguments).source_tool;
    if (!recoverySource)
        throw new Error("The original recovery tool is unavailable.");
    const args = recoverySource === prepared.name ? prepared.arguments : prepared.arguments.arguments;
    const result = await ctx.readPlanRecovery(recoverySource, args, extra);
    const receipt = result.structuredContent ?? {};
    let state;
    let complete = false;
    let retry = false;
    if (recoverySource === "yaaif_mcp_deployment_status") {
        const attempt = args.attempt;
        const recorded = receipt.deployment?.operation_attempt;
        if (recorded?.operation_id === id) {
            state = receipt[`${attempt.action === "register" ? "registration" : attempt.action}_state`];
            complete = state === "confirmed" || state === "registered";
            retry = recorded.state === "not_recorded" || recorded.state === "accepted";
        }
    }
    else if (recoverySource === "yaaif_mcp_source_build_status") {
        if (source === "yaaif_mcp_source_rebuild_test" && receipt.run_id === id) {
            state = receipt.build_state;
            complete = ["queued", "building", "rolling_out", "ready", "artifact_ready"].includes(String(state));
            retry = !result.isError && state === "not_recorded";
        }
        else if (source === "yaaif_mcp_source_deploy" && receipt.promotion_operation_id === id) {
            state = receipt.promotion_state;
            retry = !result.isError && state === "not_recorded";
            const promotion = receipt.promotion;
            if (!result.isError && state === "saved" && promotion?.operation_id === id && promotion.deployment_id && promotion.commit) {
                const rollout = await ctx.readPlanRecovery("yaaif_mcp_deployment_status", {
                    deployment_id: promotion.deployment_id, expected_scope: scope, expected_source_commit: promotion.commit,
                    ...(promotion.deployment_name && { expected_deployment_name: promotion.deployment_name }),
                    attempt: { action: "deploy", operation_id: id },
                }, extra);
                const deployment = rollout.structuredContent?.deployment;
                if (!rollout.isError && deployment?.operation_attempt?.operation_id === id) {
                    state = rollout.structuredContent?.release_state;
                    complete = state === "confirmed";
                    retry = deployment.operation_attempt.state === "accepted";
                }
            }
        }
    }
    else if (receipt[key] === id) {
        switch (recoverySource) {
            case "yaaif_mcp_source_create_status":
                state = receipt.creation_state;
                complete = state === "active";
                retry = state === "missing";
                break;
            case "yaaif_mcp_source_merge_status":
                state = receipt.merge_state;
                complete = state === "confirmed";
                retry = state === "open";
                break;
            case "yaaif_mcp_deployment_create_status":
                state = receipt.draft_state ?? receipt.receipt_state;
                complete = state === "draft";
                retry = state === "not_recorded";
                break;
            case "yaaif_user_invite_status":
                state = receipt.state;
                complete = state === "email_accepted";
                // A new email after any saved attempt uses the explicit resend workflow.
                retry = state === "unrecorded";
                break;
            case "yaaif_scenario_copy":
                state = receipt.draft_state ?? receipt.receipt_state;
                complete = receipt.draft_verified === true;
                retry = state === "not_recorded";
                break;
            case "yaaif_skill_copy":
                state = receipt.outcome;
                retry = !result.isError && typeof receipt.resume_token === "string";
                break;
        }
    }
    if (status === "done" ? result.isError || !complete : !retry) {
        throw new Error(`The original operation receipt (${String(state ?? "unverified")}) does not support marking this step ${status}.`);
    }
}
const scenarioReadiness = z.object({
    version: z.number().int().positive(),
    blockers: z.array(z.object({ code: z.string(), requirement_key: z.string().optional() }).passthrough()),
}).passthrough();
function readinessHalt(readiness) {
    if (readiness.blockers.some(blocker => blocker.code === "sync_conflicts")) {
        return { code: "sync_conflicts", message: "Resolve Scenario sync conflicts via preview/apply before resuming." };
    }
    const failures = readiness.blockers.filter(blocker => blocker.code === "verification_failed");
    if (failures.length) {
        const keys = failures.map(blocker => blocker.requirement_key || "a requirement");
        return { code: "verification_failed", message: `Record passing verification for ${keys.join(", ")} before resuming.` };
    }
}
async function loadCatalogSnapshot(ctx, expected = {}, q, limit, request) {
    const pageSize = clampCatalogLimit(limit, 100);
    const buckets = extractCatalogBuckets({});
    const errors = {};
    await Promise.all(planCatalogs.map(async ({ bucket, expectation, path }) => {
        const wants = expected[expectation] ?? [];
        const unresolved = new Set(wants);
        const params = new URLSearchParams({ limit: String(pageSize) });
        if (bucket === "local_tools")
            params.set("names_only", "true");
        if (q && !wants.length)
            params.set("q", q);
        let offset = 0;
        try {
            for (let page = 0; page < MCP_TOOLS_MAX_PAGES; page++) {
                if (offset)
                    params.set("offset", String(offset));
                const response = await ctx.api.agentJSON("GET", `/api/${path}?${params}`, undefined, request);
                const rows = catalogRows(response);
                // Keep the initial snapshot and additional matches without returning entire tenant catalogs.
                for (const row of rows) {
                    const matches = [...unresolved].filter(want => matchesCatalogRef(row, want));
                    if (!offset || matches.length)
                        buckets[bucket].push(row);
                    for (const want of matches)
                        unresolved.delete(want);
                }
                if (!unresolved.size)
                    return;
                const info = bucket === "local_tools" && typeof response.total === "number"
                    ? { has_more: offset + rows.length < response.total } : response.pagination;
                const next = nextPageOffset(info, offset, rows.length, pageSize);
                if (next === null)
                    return;
                offset = next;
            }
            throw new Error("Catalog page limit reached");
        }
        catch (error) {
            errors[bucket === "workflows" ? "ambient_workflows" : bucket] = String(error).slice(0, 300);
        }
    }));
    return { buckets, errors };
}
export function registerPlanTools(server, ctx) {
    async function planContext() {
        const activeProfile = ctx.cfg.activeProfileId;
        const origin = `${ctx.cfg.apiBaseUrl}|${ctx.cfg.agentBaseUrl}`;
        const session = await ctx.auth.session();
        if (!ctx.cfg.apiBaseUrl || !ctx.cfg.agentBaseUrl || origin !== `${ctx.cfg.apiBaseUrl}|${ctx.cfg.agentBaseUrl}` ||
            activeProfile !== ctx.cfg.activeProfileId || (activeProfile && session?.profile_id && activeProfile !== session.profile_id)) {
            throw new Error("Active plan profile changed. Retry with the selected profile.");
        }
        const profile = activeProfile || session?.profile_id || "default";
        const tenant = (session?.tenant_id || ctx.cfg.defaultTenantId || "").trim();
        return {
            scope: { profile_id: profile, tenant_id: tenant, platform_origin: origin },
            legacyScope: { profile_id: profile, tenant_id: tenant },
            request: { expectedContext: { profile, tenant, subject: session?.subject ?? "", origin } },
        };
    }
    registerCheckedTool(server, "yaaif_plan_verify", {
        description: "Diff expected plan components (agent/skill/workflow/MCP/local-tool names) against the live tenant catalog.",
        inputSchema: {
            agent_names: z.array(z.string()).optional(),
            skill_ids: z.array(z.string()).optional(),
            workflow_names: z.array(z.string()).optional(),
            mcp_tool_names: z.array(z.string()).optional(),
            ambient_agent_names: z.array(z.string()).optional(),
            local_tool_names: z.array(z.string()).optional(),
            spec_id: z.string().optional(),
            spec_version: z.number().int().positive().optional(),
            q: z.string().optional(),
            limit: z.number().optional(),
        },
    }, ({ spec_id, spec_version }) => spec_version !== undefined && !spec_id?.trim()
        ? "spec_id is required with spec_version" : undefined, async (args) => {
        try {
            const request = await pinnedRequestOptions(ctx);
            const { buckets, errors } = await loadCatalogSnapshot(ctx, args, args.q, args.limit, request);
            const result = verifyPlanAgainstCatalog(args, buckets, errors);
            let coverage;
            let status = result.ok ? "passed" : Object.keys(result.unknown).length ? "incomplete" : "missing";
            if (args.spec_id) {
                try {
                    const raw = await ctx.api.agentJSON("GET", `/api/agent-specs/${encodeURIComponent(args.spec_id)}/coverage`, undefined, request);
                    coverage = z.object({ spec_id: z.string().min(1), slug: z.string(), version: z.number().int().positive().optional(),
                        slot_count: z.number().int().nonnegative() }).passthrough().parse(raw);
                    if (args.spec_id !== coverage.spec_id && args.spec_id !== coverage.slug)
                        throw new Error("Unexpected Scenario in coverage response");
                    if (args.spec_version !== undefined) {
                        if (coverage.version === undefined)
                            status = "incomplete";
                        else if (coverage.version !== args.spec_version)
                            status = "stale";
                    }
                }
                catch (error) {
                    coverage = { error: String(error).slice(0, 300) };
                    status = "incomplete";
                }
            }
            const passed = status === "passed";
            void ctx.telemetry.increment(passed ? "plan_verify_ok" : "plan_verify_fail");
            const data = { ...result, ok: passed, status, catalog_errors: errors, spec_coverage: coverage,
                reviewed_version: args.spec_version, observed_version: coverage && "version" in coverage ? coverage.version : undefined };
            if (status === "stale")
                return fail("The Scenario changed since review. Review the current version before proceeding.", data);
            if (status === "incomplete")
                return fail("Plan verification is incomplete. Inspect unknown references, catalog errors, and Scenario coverage.", data);
            return ok(passed ? "Plan verification passed." : "Plan verification found missing components.", data);
        }
        catch (e) {
            void ctx.telemetry.increment("plan_verify_fail");
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_plan_dry_run", {
        description: "Validate intended tool calls for this client without executing them. Count operations that may write. Optionally verify catalog references.",
        inputSchema: {
            actions: z.array(z.object({
                tool: z.string(),
                arguments: z.record(z.string(), z.unknown()).optional(),
                note: z.string().optional(),
                required_inputs: z.array(z.string()).optional().describe("Deferred write-only input paths from the previous dry-run."),
            })),
            verify_catalog: z.boolean().optional(),
            expected: z.object({
                agent_names: z.array(z.string()).optional(),
                skill_ids: z.array(z.string()).optional(),
                workflow_names: z.array(z.string()).optional(),
                mcp_tool_names: z.array(z.string()).optional(),
                ambient_agent_names: z.array(z.string()).optional(),
                local_tool_names: z.array(z.string()).optional(),
            }).optional(),
        },
    }, async ({ actions, verify_catalog, expected }) => {
        const safeActions = actions.map(safePlanCall);
        const checks = actions.map((step, index) => {
            const name = ctx.cfg.client.id === "opencode" ? step.tool.replace(/^YAA_F_/, "") : step.tool;
            try {
                const validate = ctx.planValidators?.get(name);
                if (!validate)
                    throw new Error(`Unknown tool for this client: ${step.tool}`);
                return { index, tool: step.tool, ...validate(planValidationArguments(step)), valid: true };
            }
            catch (error) {
                return { index, tool: step.tool, valid: false, error: safeActions[index] !== step ? "Invalid arguments. Review the input schema and supply write-only fields at dispatch." : String(error).slice(0, 1000) };
            }
        });
        const out = {
            dry_run: true, action_count: actions.length, actions: safeActions, checks,
            mutating_action_count: checks.filter(check => "may_write" in check && check.may_write).length,
        };
        if (checks.some(check => !check.valid))
            return fail("Plan contains invalid tool calls.", out);
        if (verify_catalog || expected) {
            try {
                const { buckets, errors } = await loadCatalogSnapshot(ctx, expected);
                out.catalog_errors = errors;
                out.catalog_snapshot_summary = {
                    agents: buckets.agents.length,
                    skills: buckets.skills.length,
                    workflows: buckets.workflows.length,
                    mcp_tools: buckets.mcp_tools.length,
                    ambient_agents: buckets.ambient_agents.length,
                    local_tools: buckets.local_tools.length,
                };
                if (expected) {
                    out.precheck = verifyPlanAgainstCatalog(expected, buckets, errors);
                }
            }
            catch (e) {
                out.catalog_verify_error = String(e);
            }
        }
        return ok(`Dry-run prepared ${actions.length} action(s); nothing was mutated.`, out);
    });
    server.registerTool("yaaif_plan_execution_save", {
        description: "Save a checklist. Write-only arguments are omitted and listed in required_inputs for fresh input at dispatch. Replaying the same plan preserves progress. To replace the checkpoint, read its revision and pass expected_revision.",
        inputSchema: {
            slug: z.string(),
            expected_revision: z.number().int().nonnegative().safe().optional(),
            plan_path: z.string().optional(),
            spec_id: z.string().optional(),
            spec_version: z.number().int().positive().optional(),
            steps: z.array(z.object({
                id: z.string().refine(id => id.trim().length > 0, "Step ID must be nonempty"),
                tool: z.string(),
                kind: z.enum(["tool", "manual"]).optional(),
                arguments: z.record(z.string(), z.unknown()).optional(),
                required_inputs: z.array(z.string()).optional(),
                note: z.string().optional(),
                status: z.enum(["pending", "done", "failed", "skipped"]).optional(),
                result_ids: z.record(z.string(), z.string()).optional(),
                error: z.string().optional(),
            })).refine(steps => new Set(steps.map(step => step.id)).size === steps.length, "Step IDs must be unique"),
        },
    }, async ({ slug, plan_path, spec_id, spec_version, steps, expected_revision }) => {
        const { scope } = await planContext();
        const now = new Date().toISOString();
        const normalized = steps.map((s) => ({
            id: s.id,
            tool: s.tool,
            kind: s.kind,
            arguments: s.arguments,
            required_inputs: s.required_inputs,
            note: s.note,
            status: s.status || "pending",
            result_ids: s.result_ids,
            error: s.error,
            updated_at: now,
        }));
        try {
            const saved = await ctx.plans.save({
                slug, plan_path, spec_id, spec_version, steps: normalized, created_at: now, updated_at: now,
            }, scope, expected_revision);
            return ok(`Saved plan execution ${slug}.`, { execution: saved, resume: ctx.plans.resumeHint(saved) });
        }
        catch (error) {
            return fail(String(error));
        }
    });
    server.registerTool("yaaif_plan_execution_get", {
        description: "Load a saved plan execution by slug.",
        inputSchema: { slug: z.string() },
    }, async ({ slug }) => {
        const { scope, legacyScope } = await planContext();
        const exec = await ctx.plans.get(slug, scope);
        if (!exec) {
            const legacy = await ctx.plans.get(slug, legacyScope);
            if (!legacy)
                return fail(`plan execution not found: ${slug}`);
            return ok("Review the legacy checklist and its intended platform before adopting it.", {
                legacy_execution: legacy, reviewed_scope: scope, expected_revision: legacy.revision, requires_origin_review: true,
            });
        }
        return ok(`Loaded plan execution ${slug}.`, { execution: exec, resume: ctx.plans.resumeHint(exec) });
    });
    server.registerTool("yaaif_plan_execution_list", {
        description: "List saved plan executions.",
        inputSchema: {},
    }, async () => {
        const { scope, legacyScope } = await planContext();
        return ok("Listed plan executions.", { items: await ctx.plans.list(scope), legacy_items: await ctx.plans.list(legacyScope) });
    });
    server.registerTool("yaaif_plan_execution_adopt", {
        description: "Bind a legacy checklist to the installation reviewed with execution_get. Preserve its step receipts and progress.",
        inputSchema: {
            slug: z.string(), expected_revision: z.number().int().nonnegative().safe(),
            reviewed_scope: z.object({ profile_id: z.string(), tenant_id: z.string(), platform_origin: z.string().min(1) }),
        },
    }, async ({ slug, expected_revision, reviewed_scope }) => {
        const { scope } = await planContext();
        if (scope.profile_id !== reviewed_scope.profile_id || scope.tenant_id !== reviewed_scope.tenant_id ||
            scope.platform_origin !== reviewed_scope.platform_origin)
            return fail("The reviewed platform scope changed. Review the legacy checklist again.");
        try {
            const execution = await ctx.plans.adoptLegacy(slug, scope, expected_revision);
            return ok("Bound the legacy checklist to the reviewed platform. Resume to refresh its readiness.", { execution });
        }
        catch (error) {
            return fail(String(error));
        }
    });
    server.registerTool("yaaif_plan_execution_claim_step", {
        description: "Claim the next eligible step and save any known recovery calls and IDs before dispatch. Keep the returned claim token and revision.",
        inputSchema: {
            slug: z.string(), step_id: z.string(), expected_step_revision: z.number().int().nonnegative().safe(),
            expected_spec_version: z.number().int().positive().optional().describe("For a Scenario-linked plan, pass the version from the reviewed resume step."),
            ...recoveryFields,
            available_tools: z.array(z.string().min(1)).max(500).optional().describe("Tools available in the current agent, for a dispatch and recovery permission check."),
        },
    }, async ({ slug, step_id, expected_step_revision, expected_spec_version, recovery_calls, recovery_ids, available_tools }) => {
        const { scope, request } = await planContext();
        const token = randomUUID();
        try {
            const recovery = prepareRecovery(ctx, reviewedScope(request.expectedContext), recovery_calls, recovery_ids);
            const reviewed = await ctx.plans.get(slug, scope);
            if (!reviewed)
                return fail(`Plan execution not found: ${slug}`);
            if (reviewed.spec_id) {
                const path = `/api/agent-specs/${encodeURIComponent(reviewed.spec_id)}/readiness`;
                const readiness = scenarioReadiness.parse(await ctx.api.agentJSON("GET", path, undefined, request));
                const halt = readinessHalt(readiness);
                if (halt)
                    return fail(halt.message, { safety_halt: halt, readiness });
                if (expected_spec_version !== readiness.version || reviewed.spec_version !== readiness.version) {
                    return fail("Scenario version changed or was not reviewed. Resume again before claiming.", { readiness, expected_spec_version });
                }
            }
            const saved = await ctx.plans.modify(slug, scope, exec => {
                if (exec?.spec_id !== reviewed.spec_id || exec?.spec_version !== reviewed.spec_version) {
                    throw new Error("The saved Scenario changed during the claim. Resume again.");
                }
                const step = exec?.steps.find(s => s.id === step_id);
                if (!exec || !step)
                    throw new Error(`Step not found: ${step_id}`);
                if (step.status !== "pending" && step.status !== "failed")
                    throw new Error(`Step is already ${step.status}. Reload the checkpoint before acting.`);
                if ((step.revision ?? exec.definition_revision ?? 0) !== expected_step_revision)
                    throw new Error("Step revision changed. Resume again.");
                const { next_step, in_flight, reconciliation_required } = ctx.plans.resumeHint(exec);
                if (reconciliation_required.length)
                    throw new Error("Reconcile the operation with an unknown outcome before claiming another step.");
                if (in_flight.length)
                    throw new Error("A step is in flight. Reconcile or complete it before claiming another.");
                if (next_step?.id !== step_id)
                    throw new Error(`Claim the next step from resume: ${next_step?.id}.`);
                for (const [key, id] of Object.entries(step.recovery_ids ?? {})) {
                    if (recovery.recovery_ids?.[key] && recovery.recovery_ids[key] !== id) {
                        throw new Error(`Recovery ID ${key} differs from the original claim.`);
                    }
                }
                const previousCalls = step.recovery_calls ?? [];
                const calls = [...previousCalls, ...(recovery.recovery_calls ?? []).filter(call => !previousCalls.some(saved => isDeepStrictEqual(saved, call)))];
                if (calls.length > 10)
                    throw new Error("At most 10 distinct recovery calls can be stored for one step.");
                const originalRecovery = {
                    recovery_calls: calls.length ? calls : undefined,
                    recovery_ids: step.recovery_ids || recovery.recovery_ids ? { ...step.recovery_ids, ...recovery.recovery_ids } : undefined,
                };
                const dispatch_call = claimDispatch(ctx, step, reviewedScope(request.expectedContext), originalRecovery);
                if (available_tools) {
                    const normalize = (name) => ctx.cfg.client.id === "opencode" ? name.replace(/^YAA_F_/, "") : name;
                    const visible = new Set(available_tools.map(normalize));
                    const needed = [...(dispatch_call ? [dispatch_call.name] : []), ...(originalRecovery.recovery_calls ?? []).map(call => call.name)];
                    const missing = [...new Set(needed.map(normalize))].filter(name => !visible.has(name));
                    if (missing.length)
                        throw new Error("This agent cannot dispatch or recover the step. Required tools: " + missing.join(", "));
                }
                const claimed = { ...step, ...originalRecovery, dispatch_call, status: "claimed", revision: (exec.revision ?? 0) + 1,
                    updated_at: new Date().toISOString(), claim_hash: createHash("sha256").update(token).digest("hex") };
                return { ...exec, steps: exec.steps.map(s => s === step ? claimed : s) };
            });
            const claimed = saved.steps.find(step => step.id === step_id);
            return ok("Claimed the step for execution.", { step_id, claim_token: token, expected_step_revision: saved.revision,
                ...(claimed?.dispatch_call && { dispatch_call: claimed.dispatch_call, expected_scope: reviewedScope(request.expectedContext) }),
                ...(claimed?.recovery_ids && { recovery_ids: claimed.recovery_ids }),
                ...(claimed?.recovery_calls && { recovery_calls: claimed.recovery_calls }),
            });
        }
        catch (error) {
            return fail(String(error));
        }
    });
    server.registerTool("yaaif_plan_execution_update_step", {
        description: "Record a step result. Use reconciliation_required for an unknown outcome and review the operation before retrying.",
        inputSchema: {
            slug: z.string(),
            step_id: z.string(),
            claim_token: z.guid().optional(),
            reconciliation_note: z.string().trim().min(1).optional().describe("For an abandoned claim, record the verified outcome before completing or reopening the step."),
            expected_step_revision: z.number().int().nonnegative().safe().optional().describe("Use the revision from resume.remaining for the step you executed."),
            status: z.enum(["pending", "done", "failed", "skipped", "reconciliation_required"]),
            result_ids: z.record(z.string(), z.string()).optional(),
            error: z.string().optional(),
            ...recoveryFields,
        },
    }, async ({ slug, step_id, status, result_ids, error, expected_step_revision, claim_token, reconciliation_note, recovery_calls, recovery_ids }, extra) => {
        const { scope, request } = await planContext();
        try {
            const receiptScope = reviewedScope(request.expectedContext);
            const recovery = prepareRecovery(ctx, receiptScope, recovery_calls, recovery_ids);
            if (reconciliation_note && (status === "pending" || status === "failed" || status === "done")) {
                const execution = await ctx.plans.get(slug, scope);
                const step = execution?.steps.find(item => item.id === step_id);
                if (step && (step.status === "reconciliation_required" || step.status === "claimed") &&
                    (step.revision ?? execution?.definition_revision ?? 0) === (expected_step_revision ?? 0)) {
                    await verifyReconciliation(ctx, step, receiptScope, status === "done" ? "done" : "pending", extra);
                }
            }
            const saved = await ctx.plans.modify(slug, scope, exec => {
                if (!exec)
                    throw new Error(`plan execution not found: ${slug}`);
                const index = exec.steps.findIndex(step => step.id === step_id);
                if (index < 0)
                    throw new Error(`step not found: ${step_id}`);
                const steps = [...exec.steps];
                const step = steps[index];
                const revision = step.revision ?? exec.definition_revision ?? 0;
                if ((expected_step_revision ?? 0) !== revision) {
                    throw new Error("Step revision changed or is required. Reload the execution and reconcile the original result before updating.");
                }
                let nextStatus = status;
                if (step.status === "reconciliation_required") {
                    if (!reconciliation_note || claim_token || status === "reconciliation_required") {
                        throw new Error("Record the verified outcome in a reconciliation note before reopening or completing this step.");
                    }
                }
                else if (step.status === "claimed") {
                    const owns = claim_token && createHash("sha256").update(claim_token).digest("hex") === step.claim_hash;
                    if (!owns && !reconciliation_note)
                        throw new Error("Supply the claim token or reconcile the operation and record its verified outcome.");
                    if (status === "pending" && !reconciliation_note)
                        throw new Error("Reopening a claim requires a reconciliation note.");
                    if (status === "failed" && !reconciliation_note)
                        nextStatus = "reconciliation_required";
                }
                else if (claim_token || reconciliation_note || status === "reconciliation_required")
                    throw new Error("This step has no active claim.");
                const needsRecovery = nextStatus === "reconciliation_required";
                if (!needsRecovery && (recovery.recovery_calls || recovery.recovery_ids)) {
                    throw new Error("Recovery data belongs on steps with an unknown outcome.");
                }
                const calls = [...(step.recovery_calls ?? [])];
                for (const call of recovery.recovery_calls ?? []) {
                    if (!calls.some(saved => isDeepStrictEqual(saved, call)))
                        calls.push(call);
                }
                if (calls.length > 10)
                    throw new Error("At most 10 distinct recovery calls can be stored for one step.");
                for (const [key, value] of Object.entries(recovery.recovery_ids ?? {})) {
                    if (step.recovery_ids?.[key] && step.recovery_ids[key] !== value) {
                        throw new Error(`Recovery ID ${key} differs from the original claim.`);
                    }
                }
                const ids = { ...step.recovery_ids, ...recovery.recovery_ids };
                const retainReceipt = needsRecovery || nextStatus === "pending" || nextStatus === "failed";
                steps[index] = {
                    ...step, claim_hash: undefined, dispatch_call: undefined, reconciliation_note: reconciliation_note ?? step.reconciliation_note,
                    revision: (exec.revision ?? 0) + 1, status: nextStatus, result_ids: result_ids ?? step.result_ids, error,
                    recovery_calls: retainReceipt && calls.length ? calls : undefined,
                    recovery_ids: retainReceipt && Object.keys(ids).length ? ids : undefined,
                    updated_at: new Date().toISOString(),
                };
                return { ...exec, steps };
            });
            return ok(`Updated step ${step_id} → ${saved.steps.find(step => step.id === step_id)?.status}.`, { execution: saved, resume: ctx.plans.resumeHint(saved) });
        }
        catch (error) {
            return fail(String(error));
        }
    });
    server.registerTool("yaaif_plan_execution_resume", {
        description: "Refresh Scenario readiness/version before returning the next pending step. Halt for unresolved sync conflicts or failed verification evidence rather than repeating mutations.",
        inputSchema: { slug: z.string() },
    }, async ({ slug }) => {
        const { scope, request } = await planContext();
        let exec = await ctx.plans.get(slug, scope);
        if (!exec)
            return fail(`plan execution not found: ${slug}`);
        let readiness;
        if (exec.spec_id) {
            try {
                const path = `/api/agent-specs/${encodeURIComponent(exec.spec_id)}/readiness`;
                readiness = scenarioReadiness.parse(await ctx.api.agentJSON("GET", path, undefined, request));
                const { spec_id } = exec;
                const refreshedVersion = readiness.version;
                exec = await ctx.plans.modify(slug, scope, latest => {
                    if (!latest || latest.spec_id !== spec_id ||
                        (latest.spec_version ?? 0) > refreshedVersion) {
                        throw new Error("The saved Scenario changed during the readiness check. Resume again.");
                    }
                    return latest.spec_version === refreshedVersion ? latest : { ...latest, spec_version: refreshedVersion };
                });
                const safety_halt = readinessHalt(readiness);
                if (safety_halt)
                    return fail(safety_halt.message, { execution: exec, resume: ctx.plans.resumeHint(exec), readiness, safety_halt });
            }
            catch (e) {
                return fail(`Unable to refresh Scenario readiness before resume: ${String(e)}`);
            }
        }
        const resume = ctx.plans.resumeHint(exec);
        return ok(resume.complete
            ? `Plan execution ${slug} is complete.`
            : resume.in_flight.length ? "A step is claimed. Check its outcome before resuming."
                : resume.reconciliation_required.length ? "A step needs reconciliation. Verify its outcome before resuming."
                    : `Resume ${slug} at step ${resume.next_step?.id} (${resume.next_step?.tool}).`, { execution: exec, resume, readiness });
    });
}
