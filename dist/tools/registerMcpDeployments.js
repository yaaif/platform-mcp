import { randomUUID } from "node:crypto";
import { registerCheckedTool } from "./toolRegistry.js";
import { z } from "zod";
import { ApiContextChangedError, ApiHttpError } from "../client/http.js";
import { pinnedRequestOptions, reviewedScope, reviewedScopeSchema } from "./ctx.js";
import { clientToolCall } from "./opencodeRouters.js";
import { fail, ok } from "./helpers.js";
import { appendClampedLimit } from "../lib/catalogLimits.js";
import { deploymentLogsPath, observesCurrentResource, registrationAttemptState, registrationState } from "../lib/mcpDeployments.js";
import { optionalScenarioSlot, validateScenarioSlot } from "./scenarioBinding.js";
const credentialKey = z.string().optional().transform(value => value || "api_key");
const deploymentFields = {
    image_pull_policy: z.enum(["Always", "IfNotPresent", "Never"]).optional(),
    container_port: z.number().int().min(1).max(65535).optional(),
    mcp_path: z.string().optional(),
    health_path: z.string().max(512).optional(),
    transport_type: z.enum(["STREAMABLE_HTTP", "SSE"]).optional(),
    exposure: z.object({
        type: z.enum(["ClusterIP", "NodePort"]).optional(),
        node_port: z.union([z.literal(0), z.number().int().min(30000).max(32767)]).optional(),
        host: z.string().optional(),
    }).strict().optional(),
    volume_mounts: z.array(z.object({
        claim_name: z.string().min(1), mount_path: z.string().min(1), sub_path: z.string().optional(),
    }).strict()).max(1).optional(),
    run_as_root: z.boolean().optional(),
    env: z.record(z.string(), z.string()).optional(),
    secret_env: z.array(z.object({ env_name: z.string(), credential_id: z.string(), credential_key: credentialKey })).optional(),
    client_secret_headers: z.array(z.object({ header_name: z.string(), credential_id: z.string(), credential_key: credentialKey })).optional(),
    auto_register: z.boolean().optional(),
    auto_import_tools: z.boolean().optional(),
    registry_credential_id: z.string().optional(),
    source_git_remote_url: z.string().optional(),
    source_git_credential_id: z.string().optional(),
};
function bindDeployment(ctx, slot, serverId, name, request) {
    return ctx.api.agentJSON("POST", `/api/agent-specs/${encodeURIComponent(slot.spec_id)}/bindings`, {
        expected_version: slot.spec_version, slot_key: slot.slot_key, kind: "mcp_server",
        entity_id: serverId, entity_name: name, source: "cursor_plugin",
    }, { ...request, retryStaleSocket: false });
}
function deploymentCall(ctx, action, args) {
    return clientToolCall(ctx.cfg.client.id, `yaaif_mcp_deployment_${action}`, args);
}
function deploymentFollowUps(ctx, deploymentId, actions, expected_scope, definitionRevision) {
    if (!deploymentId)
        return { next_steps: ["Look up the created deployment ID before continuing."] };
    const rollout = (action) => action === "deploy" || action === "redeploy";
    const available = definitionRevision ? actions : actions.filter(action => !rollout(action));
    if (!available.length)
        available.push("status");
    return {
        next_steps: available.map(action => ctx.cfg.client.id === "opencode"
            ? `Call yaaif_deployments with action=${action}.`
            : `Call yaaif_mcp_deployment_${action}.`),
        next_calls: available.map(action => deploymentCall(ctx, action, { deployment_id: deploymentId,
            ...(expected_scope && { expected_scope }), ...(rollout(action) && { expected_definition_revision: definitionRevision }) })),
    };
}
function incompleteBinding(ctx, completed, deployment, slot, error, expected_scope, registration_operation_id) {
    const serverId = deployment.external_mcp_server_id;
    return fail(`Deployment ${completed} succeeded. Scenario binding did not finish: ${String(error)}`, {
        completed_step: completed,
        failed_step: "scenario_binding",
        deployment_id: deployment.id,
        external_mcp_server_id: serverId,
        spec_id: slot.spec_id,
        slot_key: slot.slot_key,
        attempted_spec_version: slot.spec_version, expected_scope,
        ...(serverId && deployment.id ? {
            next_calls: [{ name: "yaaif_agent_spec_get", arguments: { spec_id: slot.spec_id, expected_scope } }],
            retry_binding: deploymentCall(ctx, "bind_scenario", {
                deployment_id: deployment.id, server_id: serverId, spec_id: slot.spec_id, slot_key: slot.slot_key, expected_scope,
                ...(registration_operation_id && { registration_operation_id }),
            }),
            hint: "Read the current Scenario and check the slot. If the binding is still needed, fill in spec_version from the refreshed Scenario before submitting retry_binding.",
        } : {
            deployment,
            ...deploymentFollowUps(ctx, deployment.id, ["status"], expected_scope),
            hint: "Check deployment status for the registered server ID before binding the Scenario.",
        }),
    });
}
const operationId = z.uuid().toLowerCase();
const definitionRevision = z.iso.datetime({ offset: true });
const deploymentAttempt = z.object({ action: z.enum(["deploy", "register", "redeploy"]), operation_id: operationId }).strict();
export function deploymentAttemptCheck(ctx, deployment_id, expected_scope, attempt) {
    return deploymentCall(ctx, "status", { deployment_id, expected_scope, attempt });
}
function deploymentRequestFailure(ctx, action, deploymentId, error, operation_id, check, scope, scenario_binding) {
    if (error instanceof ApiHttpError && error.code === "deployment_definition_changed") {
        return fail("The deployment definition changed. Review its current status before requesting another rollout.", {
            code: error.code, outcome: "rejected", deployment_id: deploymentId, operation_id,
            next_calls: [deploymentCall(ctx, "status", { deployment_id: deploymentId, expected_scope: scope })],
        });
    }
    if (error instanceof ApiContextChangedError || (error instanceof ApiHttpError && error.status < 500 && error.status !== 408))
        return fail(String(error));
    return fail(`The ${action} outcome is unknown. Check deployment status before retrying.`, {
        outcome: "unknown", action, deployment_id: deploymentId, operation_id, next_calls: [check],
        ...(scenario_binding && { scenario_binding }),
    });
}
/**
 * MCPServer deployment lifecycle and runtime inspection.
 */
export function registerMcpDeploymentTools(server, ctx) {
    server.registerTool("yaaif_deployment_settings_get", {
        description: "Read tenant deployment-service settings and Kubernetes policy.",
        inputSchema: {},
    }, async () => {
        try {
            return ok("Fetched deployment settings.", {
                settings: await ctx.api.apiJSON("GET", "/api/deployment-settings"),
            });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_deployment_settings_status", {
        description: "Preflight deployment-service database, Kubernetes controller, and upstream API health.",
        inputSchema: {},
    }, async () => {
        try {
            return ok("Fetched deployment settings status.", {
                status: await ctx.api.apiJSON("GET", "/api/deployment-settings/status"),
            });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_mcp_deployment_create_status", {
        description: "Check the original deployment draft creation by operation ID.",
        inputSchema: { operation_id: operationId, expected_scope: reviewedScopeSchema.optional() },
    }, async ({ operation_id, expected_scope }) => {
        try {
            const request = await pinnedRequestOptions(ctx, expected_scope);
            const receipt = await ctx.api.apiJSON("GET", `/api/mcp-deployments/creation-operations/${operation_id}`, undefined, request);
            if (receipt?.operation_id !== operation_id || !receipt.deployment_id || !["draft", "changed", "missing"].includes(receipt.draft_state)) {
                return fail("The deployment draft receipt does not match the requested operation.", { operation_id, outcome: "unknown" });
            }
            const scope = reviewedScope(request.expectedContext);
            return ok("Found the deployment draft creation receipt.", { ...receipt, outcome: "recorded", expected_scope: scope,
                ...(receipt.draft_state === "draft" && receipt.definition_revision && {
                    deploy_call: deploymentCall(ctx, "deploy", { deployment_id: receipt.deployment_id, expected_scope: scope,
                        expected_definition_revision: receipt.definition_revision })
                }) });
        }
        catch (error) {
            const unrecorded = error instanceof ApiHttpError && error.status === 404 && /deployment creation operation/i.test(error.message);
            return fail(unrecorded ? "No deployment draft receipt was recorded. The create outcome is unconfirmed." : String(error), { operation_id, outcome: "unknown", ...(unrecorded && { receipt_state: "not_recorded" }) });
        }
    });
    registerCheckedTool(server, "yaaif_mcp_deployment_create", {
        description: "Create a draft MCPServer deployment from an existing image. Use STREAMABLE_HTTP or SSE.",
        inputSchema: {
            name: z.string(),
            image: z.string(),
            operation_id: operationId.optional(),
            expected_scope: reviewedScopeSchema.optional(),
            ...deploymentFields,
            ...optionalScenarioSlot,
        },
    }, args => validateScenarioSlot(args, true), async ({ spec_id, slot_key, spec_version, operation_id = randomUUID(), expected_scope, ...body }) => {
        let request;
        try {
            request = await pinnedRequestOptions(ctx, expected_scope);
        }
        catch (error) {
            return fail(String(error));
        }
        const scope = reviewedScope(request.expectedContext);
        const check = deploymentCall(ctx, "create_status", { operation_id, expected_scope: scope });
        let deployment;
        try {
            deployment = await ctx.api.apiJSON("POST", "/api/mcp-deployments", { ...body, operation_id }, { ...request, retryStaleSocket: false });
            if (!deployment?.id)
                throw new Error("The create response did not identify the deployment draft.");
        }
        catch (error) {
            if (error instanceof ApiContextChangedError || (error instanceof ApiHttpError &&
                (error.code === "deployment_creation_definition_mismatch" || (error.status < 500 && ![408, 409].includes(error.status))))) {
                return fail(String(error));
            }
            return fail("The deployment draft creation is unconfirmed. Check the original operation before retrying.", {
                operation_id, outcome: "unknown", expected_scope: scope, next_calls: [check],
                ...(spec_id && { scenario_binding: { pending: true, spec_id, slot_key, spec_version, expected_scope: scope } }),
            });
        }
        let scenario_binding;
        if (spec_id && slot_key) {
            if (spec_version && deployment.external_mcp_server_id && registrationState(deployment) === "registered") {
                const slot = { spec_id, slot_key, spec_version };
                try {
                    scenario_binding = await bindDeployment(ctx, slot, deployment.external_mcp_server_id, body.name, request);
                }
                catch (error) {
                    return incompleteBinding(ctx, "create", deployment, slot, error, scope);
                }
            }
            else {
                scenario_binding = {
                    pending: true, spec_id, slot_key, spec_version, expected_scope,
                    reason: "Pass this Scenario context when registering the deployment.",
                };
            }
        }
        return ok(`Created Kubernetes MCPServer deployment ${body.name}.`, {
            deployment, operation_id,
            creation_status_call: check,
            ...(scenario_binding ? { scenario_binding } : {}),
            ...deploymentFollowUps(ctx, deployment.id, ["deploy", "status", "k8s_status", "logs"], scope, deployment.definition_revision),
        });
    });
    registerCheckedTool(server, "yaaif_mcp_deployment_update", {
        description: "Update the supplied Kubernetes MCPServer fields. Use the returned redeploy call for rollout.",
        inputSchema: {
            deployment_id: z.string(),
            expected_scope: reviewedScopeSchema.optional(),
            name: z.string().min(1).optional(),
            image: z.string().min(1).optional(),
            ...deploymentFields,
            clear_registry_credential_id: z.boolean().optional(),
            clear_source_git_remote_url: z.boolean().optional(),
            clear_source_git_credential_id: z.boolean().optional(),
        },
    }, ({ deployment_id, expected_scope, clear_registry_credential_id, clear_source_git_remote_url, clear_source_git_credential_id, ...fields }) => {
        if (clear_registry_credential_id && fields.registry_credential_id !== undefined)
            return "Choose either registry_credential_id or clear_registry_credential_id.";
        if (clear_source_git_remote_url && fields.source_git_remote_url !== undefined)
            return "Choose either source_git_remote_url or clear_source_git_remote_url.";
        if (clear_source_git_credential_id && fields.source_git_credential_id !== undefined)
            return "Choose either source_git_credential_id or clear_source_git_credential_id.";
        if (!Object.keys(fields).length && !clear_registry_credential_id && !clear_source_git_remote_url && !clear_source_git_credential_id) {
            return "Supply at least one deployment field to update.";
        }
    }, async ({ deployment_id, expected_scope, clear_registry_credential_id, clear_source_git_remote_url, clear_source_git_credential_id, ...body }) => {
        try {
            const request = await pinnedRequestOptions(ctx, expected_scope);
            if (clear_registry_credential_id)
                body.registry_credential_id = "";
            if (clear_source_git_remote_url)
                body.source_git_remote_url = "";
            if (clear_source_git_credential_id)
                body.source_git_credential_id = "";
            const deployment = await ctx.api.apiJSON("PUT", `/api/mcp-deployments/${encodeURIComponent(deployment_id)}`, body, request);
            return ok("Updated MCP deployment.", {
                deployment,
                ...deploymentFollowUps(ctx, deployment_id, ["redeploy"], reviewedScope(request.expectedContext), deployment.definition_revision),
            });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    for (const action of ["deploy", "redeploy"]) {
        server.registerTool(`yaaif_mcp_deployment_${action}`, {
            description: `Request ${action} for a YAAIF MCPServer and return a check for this exact attempt. Pass the reviewed definition revision from create, update, or status.`,
            inputSchema: { deployment_id: z.string(), expected_scope: reviewedScopeSchema.optional(), operation_id: operationId.optional(),
                expected_definition_revision: definitionRevision.optional() },
        }, async ({ deployment_id, expected_scope, operation_id = randomUUID(), expected_definition_revision }) => {
            let request;
            const path = `/api/mcp-deployments/${encodeURIComponent(deployment_id)}`;
            try {
                request = await pinnedRequestOptions(ctx, expected_scope);
                if (expected_definition_revision) {
                    // Older servers ignore unknown rollout fields. Require an advertised revision
                    // before dispatching a guarded request. The write itself checks under lock.
                    const deployment = await ctx.api.apiJSON("GET", path, undefined, request);
                    if (deployment?.id !== deployment_id || !deployment.definition_revision) {
                        return fail("The server does not provide a definition revision for this deployment.");
                    }
                }
            }
            catch (error) {
                return fail(String(error));
            }
            const scope = reviewedScope(request.expectedContext);
            const check = deploymentAttemptCheck(ctx, deployment_id, scope, { action, operation_id });
            try {
                const deployment = await ctx.api.apiJSON("POST", path + "/" + action, { operation_id, ...(expected_definition_revision && { expected_definition_revision }) }, { ...request, retryStaleSocket: false });
                if (deployment?.id !== deployment_id)
                    throw new Error("The rollout response did not identify the requested deployment.");
                return ok(`Requested ${action}. Check the rollout for this attempt.`, { deployment, operation_id, next_calls: [check] });
            }
            catch (error) {
                return deploymentRequestFailure(ctx, action, deployment_id, error, operation_id, check, scope);
            }
        });
    }
    server.registerTool("yaaif_mcp_deployment_stop", {
        description: "Suspend the workload for a YAAIF MCPServer deployment.",
        inputSchema: { deployment_id: z.string() },
    }, async ({ deployment_id }) => {
        try {
            return ok("Stop requested.", {
                deployment: await ctx.api.apiJSON("POST", `/api/mcp-deployments/${encodeURIComponent(deployment_id)}/stop`, {}),
            });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_mcp_deployment_delete", {
        description: "Delete an MCP deployment. cascade_agent=true (default) also removes the linked agent-service MCP server/tools.",
        inputSchema: {
            deployment_id: z.string(),
            cascade_agent: z.boolean().optional(),
            expected_scope: reviewedScopeSchema.optional(),
        },
    }, async ({ deployment_id, cascade_agent, expected_scope }) => {
        const cascade = cascade_agent !== false;
        const params = new URLSearchParams({ cascade_agent: cascade ? "true" : "false" });
        try {
            await ctx.api.apiJSON("DELETE", `/api/mcp-deployments/${encodeURIComponent(deployment_id)}?${params}`, undefined, expected_scope && await pinnedRequestOptions(ctx, expected_scope));
            return ok(`Deleted MCP deployment ${deployment_id}.`, {
                deployment_id,
                cascade_agent: cascade,
            });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    registerCheckedTool(server, "yaaif_mcp_deployment_register", {
        description: "Register a deployed MCP server into the agent-service tool catalog.",
        inputSchema: { deployment_id: z.string(), ...optionalScenarioSlot, expected_scope: reviewedScopeSchema.optional(), operation_id: operationId.optional() },
    }, args => validateScenarioSlot(args), async ({ deployment_id, spec_id, slot_key, spec_version, expected_scope, operation_id = randomUUID() }) => {
        let request;
        try {
            request = await pinnedRequestOptions(ctx, expected_scope);
        }
        catch (error) {
            return fail(String(error));
        }
        const scope = reviewedScope(request.expectedContext);
        const check = deploymentAttemptCheck(ctx, deployment_id, scope, { action: "register", operation_id });
        const pendingBinding = spec_id && { pending: true, spec_id, slot_key, spec_version, expected_scope: scope, registration_operation_id: operation_id };
        try {
            const deployment = await ctx.api.apiJSON("POST", `/api/mcp-deployments/${encodeURIComponent(deployment_id)}/register`, { operation_id }, { ...request, retryStaleSocket: false });
            if (deployment?.id !== deployment_id)
                throw new Error("The response did not identify the requested deployment.");
            const registration_state = registrationAttemptState(deployment, operation_id);
            if (registration_state !== "registered") {
                const receipt = {
                    deployment, deployment_id, operation_id, registration_state, next_calls: [check],
                    ...(pendingBinding && { scenario_binding: pendingBinding }),
                };
                return registration_state === "failed" ? fail("The controller reported a registration failure.", receipt)
                    : ok("Registration requested. Check status for controller confirmation.", receipt);
            }
            let scenario_binding;
            if (spec_id && slot_key && spec_version) {
                const slot = { spec_id, slot_key, spec_version };
                const receipt = { ...deployment, id: deployment.id || deployment_id };
                try {
                    scenario_binding = await bindDeployment(ctx, slot, deployment.external_mcp_server_id, deployment.name || deployment_id, request);
                }
                catch (error) {
                    return incompleteBinding(ctx, "register", receipt, slot, error, scope, operation_id);
                }
            }
            return ok("Registered MCP deployment into catalog.", {
                deployment, operation_id, registration_state, next_calls: [check],
                ...(scenario_binding ? { scenario_binding } : {}),
            });
        }
        catch (e) {
            return deploymentRequestFailure(ctx, "register", deployment_id, e, operation_id, check, scope, pendingBinding);
        }
    });
    server.registerTool("yaaif_mcp_deployment_bind_scenario", {
        description: "Bind an already registered deployment to a Scenario slot using the reviewed Scenario version.",
        inputSchema: {
            deployment_id: z.string().min(1), server_id: z.string().min(1), spec_id: z.string().min(1),
            slot_key: z.string().min(1), spec_version: z.number().int().positive(), expected_scope: reviewedScopeSchema.optional(),
            registration_operation_id: operationId.optional(),
        },
    }, async ({ deployment_id, server_id, expected_scope, registration_operation_id, ...slot }) => {
        try {
            const request = await pinnedRequestOptions(ctx, expected_scope);
            const deployment = await ctx.api.apiJSON("GET", `/api/mcp-deployments/${encodeURIComponent(deployment_id)}`, undefined, request);
            if (deployment.id !== deployment_id)
                return fail("The deployment lookup returned a different ID.");
            const registration_state = registration_operation_id ? registrationAttemptState(deployment, registration_operation_id) : registrationState(deployment);
            if (registration_state !== "registered") {
                const scope = reviewedScope(request.expectedContext);
                return fail("The current deployment registration is unconfirmed. Check status before binding.", {
                    deployment_id, registration_state, ...(registration_operation_id
                        ? { next_calls: [deploymentAttemptCheck(ctx, deployment_id, scope, { action: "register", operation_id: registration_operation_id })] }
                        : deploymentFollowUps(ctx, deployment_id, ["status"], scope)),
                });
            }
            if (deployment.external_mcp_server_id !== server_id) {
                return fail("The deployment's registered server changed. Check its status before binding.");
            }
            return ok("Bound the registered server to the Scenario slot.", {
                scenario_binding: await bindDeployment(ctx, slot, server_id, deployment.name || deployment_id, request),
            });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_mcp_deployment_status", {
        description: "Get the phase, endpoint, resource generation, and controller conditions of a YAAIF MCPServer.",
        inputSchema: { deployment_id: z.string(), expected_source_commit: z.string().regex(/^[a-f0-9]{40}$/).optional(), expected_deployment_name: z.string().optional(), after_generation: z.number().int().nonnegative().safe().optional(), expected_scope: reviewedScopeSchema.optional(), attempt: deploymentAttempt.optional() },
    }, async ({ deployment_id, expected_source_commit, expected_deployment_name, after_generation, expected_scope, attempt }) => {
        try {
            const query = attempt ? `?operation_id=${encodeURIComponent(attempt.operation_id)}` : "";
            const request = await pinnedRequestOptions(ctx, expected_scope);
            const deployment = await ctx.api.apiJSON("GET", `/api/mcp-deployments/${encodeURIComponent(deployment_id)}${query}`, undefined, request);
            if ((after_generation !== undefined || attempt) && deployment.id !== deployment_id)
                return fail("The rollout lookup returned a different deployment.");
            const status = deployment.status;
            // The service keeps the top-level phase pending until the controller observes this generation.
            const rollout_ready = deployment.phase === "running" && !!status &&
                status.replicas > 0 && status.ready_replicas === status.replicas;
            const receipt = { deployment, rollout_ready, registration_state: registrationState(deployment) };
            const saved = deployment.operation_attempt;
            if (attempt && saved && (saved.operation_id !== attempt.operation_id ||
                (saved.state !== "not_recorded" && saved.action !== attempt.action))) {
                return fail("The recorded deployment operation does not match the requested action and ID.");
            }
            if (attempt && attempt.action !== "register") {
                const current = saved ? saved.state === "current" && saved.generation === deployment.resource?.generation
                    : attempt.action === "redeploy" && deployment.resource?.redeploy_operation_id === attempt.operation_id;
                const confirmed = current && observesCurrentResource(deployment) && rollout_ready && deployment.desired_state === "running";
                const state = saved?.state === "superseded" ? "superseded" : confirmed ? "confirmed" : "unconfirmed";
                const message = state === "superseded" ? "A later deployment change superseded this attempt."
                    : confirmed ? `Verified this ${attempt.action} is running.` : `This ${attempt.action} is unconfirmed.`;
                if (expected_source_commit && attempt.action === "deploy") {
                    const expected = { deployment_id, expected_source_commit, expected_deployment_name };
                    if ((expected_deployment_name && deployment.name !== expected_deployment_name) || deployment.managed_source_commit !== expected_source_commit) {
                        return fail("The target or its saved commit differs from the reviewed promotion.", { ...receipt, ...attempt, ...expected,
                            release_state: state === "superseded" ? state : "unconfirmed" });
                    }
                    const release_state = state === "superseded" ? state
                        : confirmed && deployment.running_source_commit === expected_source_commit ? "confirmed" : "pending";
                    return ok(message, { ...receipt, ...attempt, ...expected, release_state });
                }
                return ok(message, { ...receipt, ...attempt, [`${attempt.action}_state`]: state });
            }
            if (attempt?.action === "register") {
                const registration_state = saved?.state === "superseded" ? "superseded"
                    : saved && (saved.state !== "current" || saved.generation !== deployment.resource?.generation) ? "pending"
                        : registrationAttemptState(deployment, attempt.operation_id);
                const result = { ...receipt, ...attempt, registration_state };
                return registration_state === "failed" ? fail("The controller reported a failure for this registration attempt.", result)
                    : ok(registration_state === "registered" ? "Verified this registration attempt." : "This registration is unconfirmed.", result);
            }
            if (after_generation !== undefined) {
                const generation = deployment.resource?.generation ?? 0;
                const observed = generation > after_generation && status?.observed_generation === generation;
                const confirmed = observed && deployment.desired_state === "running" && rollout_ready &&
                    deployment.resource?.exists !== false && !deployment.resource?.deleting_at;
                return ok(confirmed ? "Verified a newer deployment generation is running." : "A newer running generation is not yet confirmed.", { ...receipt, previous_generation: after_generation, deploy_state: confirmed ? "confirmed" : "unconfirmed" });
            }
            if (expected_source_commit) {
                const expected = { deployment_id, expected_source_commit, expected_deployment_name };
                if (deployment.id !== deployment_id || (expected_deployment_name && deployment.name !== expected_deployment_name) ||
                    deployment.managed_source_commit !== expected_source_commit) {
                    return fail("The release target or its saved commit differs from the reviewed promotion.", { ...receipt, ...expected, release_state: "unconfirmed" });
                }
                const confirmed = rollout_ready && deployment.running_source_commit === expected_source_commit;
                return ok(confirmed ? "Verified the released commit is running." : "The released commit is not yet confirmed running.", { ...receipt, ...expected, release_state: confirmed ? "confirmed" : "pending" });
            }
            return ok("Fetched MCP deployment.", { ...receipt, ...(deployment.id === deployment_id && deployment.definition_revision && {
                    ...deploymentFollowUps(ctx, deployment_id, [deployment.desired_state === "running" ? "redeploy" : "deploy"], reviewedScope(request.expectedContext), deployment.definition_revision),
                }) });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_mcp_deployment_logs", {
        description: "Fetch MCPServer container logs.",
        inputSchema: { deployment_id: z.string(), tail: z.number().optional(), expected_scope: reviewedScopeSchema.optional() },
    }, async ({ deployment_id, tail, expected_scope }) => {
        try {
            const path = deploymentLogsPath(deployment_id, tail);
            const { text, truncated } = await ctx.api.apiText(path, 64 * 1024, expected_scope && await pinnedRequestOptions(ctx, expected_scope));
            return ok(truncated ? "Fetched the first 64 KiB of deployment logs." : "Fetched MCP deployment logs.", {
                logs: text, truncated, source: "k8s",
            });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_mcp_deployment_k8s_status", {
        description: "Read Kubernetes deployment and pod status with recent events, newest first.",
        inputSchema: {
            deployment_id: z.string(),
            expected_scope: reviewedScopeSchema.optional(),
            event_limit: z.number().int().min(1).max(50).optional().describe("Number of recent Kubernetes events (default 20)."),
        },
    }, async ({ deployment_id, event_limit = 20, expected_scope }) => {
        let request;
        try {
            request = await pinnedRequestOptions(ctx, expected_scope);
        }
        catch (error) {
            return fail(String(error));
        }
        const base = `/api/mcp-deployments/${encodeURIComponent(deployment_id)}`;
        let runtime = {};
        const errors = {};
        try {
            runtime = await ctx.api.apiJSON("GET", `${base}/pods`, undefined, request);
        }
        catch (error) {
            if (!(error instanceof ApiHttpError) || error.status !== 404)
                return fail(String(error));
            const loadLegacy = async (key) => {
                try {
                    runtime[key] = await ctx.api.apiJSON("GET", `${base}/k8s/${key}`, undefined, request);
                }
                catch (e) {
                    errors[key] = String(e);
                }
            };
            await Promise.all([loadLegacy("pod"), loadLegacy("deployment")]);
            if (!Object.keys(runtime).length) {
                return fail(`Kubernetes status unavailable (is DEPLOYMENT_KUBERNETES_ENABLED set?). ${Object.values(errors).join("; ")}`);
            }
        }
        try {
            const result = await ctx.api.apiJSON("GET", `${base}/events?limit=${event_limit}`, undefined, request);
            if (!Array.isArray(result.items))
                throw new Error("Invalid Kubernetes events response");
            runtime.events = result.items.slice(0, event_limit).map((event) => event.message && event.message.length > 1024
                ? { ...event, message: event.message.slice(0, 1024) + "…", message_truncated: true }
                : event);
        }
        catch (error) {
            errors.events = {
                message: String(error).slice(0, 300),
                ...(error instanceof ApiHttpError ? { http_status: error.status } : {}),
            };
        }
        if (Object.keys(errors).length) {
            return ok("Fetched partial Kubernetes deployment status.", { ...runtime, errors });
        }
        return ok("Fetched Kubernetes deployment status.", runtime);
    });
    server.registerTool("yaaif_mcp_deployments_list", {
        description: "List MCP deployments (api-server / deployment-service).",
        inputSchema: { q: z.string().optional(), limit: z.number().optional() },
    }, async ({ q, limit }) => {
        const params = new URLSearchParams();
        if (q)
            params.set("q", q);
        appendClampedLimit(params, limit);
        const path = `/api/mcp-deployments${params.size ? `?${params}` : ""}`;
        try {
            return ok("Listed MCP deployments.", { result: await ctx.api.apiJSON("GET", path) });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    // The platform resolves the Git credential for the OpenCode workspace.
    if (ctx.cfg.client.id === "opencode") {
        server.registerTool("yaaif_mcp_source_pull", {
            description: "Clone or update an MCP server in the OpenCode workspace. Uses tenant MCP Git settings for managed projects or the server's Git mapping for other projects. Never returns the Git credential.",
            inputSchema: { server_id: z.string() },
        }, async ({ server_id }) => syncMCPSource(ctx, server_id, "pull"));
        server.registerTool("yaaif_mcp_source_push", {
            description: "Push the current branch of an MCP server's OpenCode project to its git remote using the mapped Git PAT. Never returns the token. Image build and redeploy stay separate.",
            inputSchema: { server_id: z.string() },
        }, async ({ server_id }) => syncMCPSource(ctx, server_id, "push"));
    }
}
async function syncMCPSource(ctx, serverID, action) {
    try {
        const result = await ctx.api.apiJSON("POST", "/api/opencode/source-git", {
            server_id: serverID,
            action,
        }, action === "pull" ? { timeoutMs: 190_000, retryStaleSocket: false } : undefined);
        const message = typeof result.message === "string" && result.message ? result.message : `Source git ${action} finished.`;
        return ok(message, { result });
    }
    catch (e) {
        return fail(String(e));
    }
}
