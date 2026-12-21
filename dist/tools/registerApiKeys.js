import { randomUUID } from "node:crypto";
import { ApiHttpError } from "../client/http.js";
import { z } from "zod";
import { pinnedRequestOptions, reviewedScopeSchema, reviewedScope } from "./ctx.js";
import { clientToolCall } from "./opencodeRouters.js";
import { fail, ok } from "./helpers.js";
import { deploymentAttemptCheck } from "./registerMcpDeployments.js";
/** Env injected into MCP pods as process-level fallback (matches api-server / pkg/mcpplatformkey). */
export const PLATFORM_API_KEY_ENV = "YAAIF_MCP_PLATFORM_API_KEY";
/** Preferred binding header (avoids clobbering MCP inbound Authorization). */
export const PLATFORM_API_KEY_HEADER = "X-YAAIF-Platform-Key";
const KNOWN_SCOPES = [
    "context_store:read",
    "context_store:write",
    "approvals:read",
    "local_tools:list",
    "local_tools:call",
    "ambient:read",
    "ambient:trigger",
    "skills:read",
    "files:read",
    "files:write",
    "files:share",
];
const allowlistsSchema = z
    .object({
    allowed_mcp_server_ids: z.array(z.string()).optional(),
    allowed_context_plugins: z.array(z.string()).optional(),
    allowed_workflow_ids: z.array(z.string()).optional(),
    allowed_agent_ids: z.array(z.string()).optional(),
})
    .optional();
const revealPlaintext = z.boolean().optional().describe("Include the one-time secret only when explicitly requested for use outside platform credential binding.");
function keyReceipt({ key, binding_hints, plaintext_key }, reveal = false) {
    return { key, binding_hints, ...(reveal ? { plaintext_key } : {}) };
}
/**
 * Tenant API keys (ymp-…) for downstream callers (primarily MCP servers) hitting
 * YAAIF platform APIs. Managed via api-server /api/mcp-platform-keys.
 * Never use platform S2S, desktop connection keys, or AI-gateway keys for this.
 */
export function registerApiKeyTools(server, ctx) {
    function keyWriteFailure(error, target) {
        if (error instanceof ApiHttpError && error.status < 500 && error.status !== 408) {
            return fail(String(error));
        }
        const check = "key_id" in target
            ? clientToolCall(ctx.cfg.client.id, "yaaif_api_key_get", { key_id: target.key_id })
            : clientToolCall(ctx.cfg.client.id, "yaaif_api_key_list", {});
        return fail("The key operation could not be confirmed. Inspect key metadata before taking further action.", {
            outcome: "unknown", ...target, next_calls: [check],
        });
    }
    server.registerTool("yaaif_api_key_list", {
        description: "List tenant API keys (scoped ymp- credentials for MCP/downstream → platform APIs). Returns known scopes vocabulary.",
        inputSchema: { expected_scope: reviewedScopeSchema.optional() },
    }, async ({ expected_scope }) => {
        try {
            return ok("Listed API keys.", {
                result: await ctx.api.apiJSON("GET", "/api/mcp-platform-keys", undefined, expected_scope && await pinnedRequestOptions(ctx, expected_scope)),
                known_scopes: KNOWN_SCOPES,
            });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_api_key_get", {
        description: "Get one tenant API key by id (metadata only; plaintext is never retrievable).",
        inputSchema: { key_id: z.string(), expected_scope: reviewedScopeSchema.optional() },
    }, async ({ key_id, expected_scope }) => {
        try {
            return ok("Fetched API key.", {
                key: await ctx.api.apiJSON("GET", `/api/mcp-platform-keys/${encodeURIComponent(key_id)}`, undefined, expected_scope && await pinnedRequestOptions(ctx, expected_scope)),
            });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_api_key_create", {
        description: "Create a scoped API key for MCP/downstream platform access. Bind via yaaif_api_key_bind_deployment or skill field_map; do not inject platform S2S into MCP pods. Prefer least-privilege scopes (e.g. context_store:read/write).",
        inputSchema: {
            name: z.string(),
            scopes: z.array(z.string()).min(1),
            allowlists: allowlistsSchema,
            reveal_plaintext: revealPlaintext,
        },
    }, async ({ name, scopes, allowlists, reveal_plaintext }) => {
        try {
            const body = { name, scopes };
            if (allowlists)
                body.allowlists = allowlists;
            const result = await ctx.api.apiJSON("POST", "/api/mcp-platform-keys", body, { retryStaleSocket: false });
            return ok(`Created API key ${name}.`, {
                result: keyReceipt(result, reveal_plaintext),
                next_steps: [
                    "Prefer yaaif_api_key_bind_deployment with the credential_id from binding_hints",
                    "Or skill/tool field_map: api_key → headers.X-YAAIF-Platform-Key",
                    "Redeploy MCP after secret_env bind so the pod receives YAAIF_MCP_PLATFORM_API_KEY",
                ],
            });
        }
        catch (e) {
            return keyWriteFailure(e, { name });
        }
    });
    server.registerTool("yaaif_api_key_update", {
        description: "Update API key name, scopes, allowlists, or enabled flag.",
        inputSchema: {
            key_id: z.string(),
            name: z.string().optional(),
            scopes: z.array(z.string()).optional(),
            allowlists: allowlistsSchema,
            enabled: z.boolean().optional(),
            clear_expiry: z.boolean().optional(),
        },
    }, async (args) => {
        const body = {};
        if (args.name !== undefined)
            body.name = args.name;
        if (args.scopes !== undefined)
            body.scopes = args.scopes;
        if (args.allowlists !== undefined)
            body.allowlists = args.allowlists;
        if (args.enabled !== undefined)
            body.enabled = args.enabled;
        if (args.clear_expiry)
            body.clear_expiry = true;
        try {
            return ok("Updated API key.", {
                key: await ctx.api.apiJSON("PATCH", `/api/mcp-platform-keys/${encodeURIComponent(args.key_id)}`, body),
            });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_api_key_rotate", {
        description: "Rotate an API key. Keeps the same Credentials credential_id (bindings stay valid). The previous hash remains valid for a short grace window.",
        inputSchema: { key_id: z.string(), reveal_plaintext: revealPlaintext },
    }, async ({ key_id, reveal_plaintext }) => {
        try {
            const result = await ctx.api.apiJSON("POST", `/api/mcp-platform-keys/${encodeURIComponent(key_id)}/rotate`, {}, { retryStaleSocket: false });
            return ok("Rotated API key.", { result: keyReceipt(result, reveal_plaintext) });
        }
        catch (e) {
            return keyWriteFailure(e, { key_id });
        }
    });
    server.registerTool("yaaif_api_key_delete", {
        description: "Delete (revoke) an API key and its linked Credentials record when present.",
        inputSchema: { key_id: z.string() },
    }, async ({ key_id }) => {
        try {
            await ctx.api.apiJSON("DELETE", `/api/mcp-platform-keys/${encodeURIComponent(key_id)}`);
            return ok(`Deleted API key ${key_id}.`, { key_id });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_api_key_bind_deployment", {
        description: "Bind an API key Credentials record to an MCP deployment secret_env as YAAIF_MCP_PLATFORM_API_KEY (process fallback for ambient/desktop). Optionally redeploy so the pod picks up the env. Prefer this over putting platform S2S into MCP pods.",
        inputSchema: {
            credential_id: z.string(),
            deployment_id: z.string(),
            env_name: z.string().trim().min(1).optional(),
            redeploy: z.boolean().optional(),
        },
    }, async ({ credential_id, deployment_id, env_name, redeploy }) => {
        const envName = (env_name ?? PLATFORM_API_KEY_ENV).trim();
        if (!envName)
            return fail("env_name must be nonempty");
        const credId = credential_id.trim();
        if (!credId)
            return fail("credential_id is required");
        try {
            const request = await pinnedRequestOptions(ctx);
            const reviewed = { deployment_id, expected_scope: reviewedScope(request.expectedContext) };
            const mapping = {
                env_name: envName,
                credential_id: credId,
                credential_key: "api_key",
            };
            let updated;
            try {
                updated = await ctx.api.apiJSON("PUT", `/api/mcp-deployments/${encodeURIComponent(deployment_id)}/secret-env-binding`, mapping, { ...request, retryStaleSocket: false });
            }
            catch (error) {
                if (!(error instanceof ApiHttpError) || error.code !== "binding_saved_apply_failed")
                    throw error;
                return fail("The binding was saved. Check deployment status before recovering the rollout.", {
                    code: error.code, partial_success: true, completed_steps: ["bind"], failed_step: "apply",
                    deployment_id, binding: mapping,
                    next_calls: [clientToolCall(ctx.cfg.client.id, "yaaif_mcp_deployment_status", reviewed)],
                });
            }
            let redeployResult;
            let next_calls;
            if (redeploy) {
                const operation_id = randomUUID();
                next_calls = [deploymentAttemptCheck(ctx, deployment_id, reviewed.expected_scope, { action: "redeploy", operation_id })];
                try {
                    redeployResult = await ctx.api.apiJSON("POST", `/api/mcp-deployments/${encodeURIComponent(deployment_id)}/redeploy`, { operation_id, ...(updated.definition_revision && { expected_definition_revision: updated.definition_revision }) }, { ...request, retryStaleSocket: false });
                }
                catch (e) {
                    const rejected = e instanceof ApiHttpError && e.status < 500 && e.status !== 408;
                    return fail("The credential binding was saved. Check deployment status before retrying the rollout.", {
                        partial_success: true, completed_steps: ["bind"], failed_step: "redeploy", deployment_id,
                        outcome: rejected ? "rejected" : "unknown",
                        operation_id, next_calls: rejected ? [clientToolCall(ctx.cfg.client.id, "yaaif_mcp_deployment_status", reviewed)] : next_calls,
                        ...(rejected && { retry_redeploy: clientToolCall(ctx.cfg.client.id, "yaaif_mcp_deployment_redeploy", { ...reviewed, expected_definition_revision: updated.definition_revision }) }),
                        deployment: updated,
                        binding: mapping,
                        field_map_hint: {
                            api_key: `headers.${PLATFORM_API_KEY_HEADER}`,
                        },
                        redeploy_error: String(e).slice(0, 500),
                    });
                }
            }
            return ok(`Bound ${envName} ← Credentials ${credId} on deployment ${updated.name || deployment_id}.`, {
                deployment: updated,
                binding: mapping,
                field_map_hint: {
                    api_key: `headers.${PLATFORM_API_KEY_HEADER}`,
                },
                redeployed: Boolean(redeploy),
                redeploy_result: redeployResult,
                ...(next_calls && { next_calls }),
                note: redeploy
                    ? undefined
                    : "Call yaaif_mcp_deployment_deploy / redeploy so the pod receives the env.",
            });
        }
        catch (e) {
            return fail(String(e));
        }
    });
}
