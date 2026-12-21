import { registerCheckedTool, ToolInputError } from "./toolRegistry.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { pinnedRequestOptions } from "./ctx.js";
import { fail, ok } from "./helpers.js";
import { appendClampedLimit } from "../lib/catalogLimits.js";
import { ApiHttpError } from "../client/http.js";
import { clientToolCall } from "./opencodeRouters.js";
const headerMapping = z.object({
    header_name: z.string(),
    credential_id: z.string().trim().min(1),
    credential_key: z.string().optional(),
    value_prefix: z.string().optional(),
});
const bindingSchema = z.object({
    binding_name: z.string(),
    credential_kind: z.string().optional(),
    field_map: z.record(z.string(), z.string()),
    header_value_prefix: z.string().optional(),
});
const argInjectionSchema = z.object({
    version: z.number().int().default(1),
    bindings: z.array(z.object({
        binding: z.string(),
        inject: z.record(z.string(), z.record(z.string(), z.string())),
    })),
});
/** Credential views never carry values; keep only metadata in tool output. */
function credentialSummary(view) {
    if (!view)
        return undefined;
    const { id, scope, kind, display_name, key_names, status, current_version } = view;
    return { id, scope, kind, display_name, key_names, status, current_version };
}
function toolArgs(tool) {
    let schema = tool.input_schema;
    if (typeof schema === "string") {
        try {
            schema = JSON.parse(schema);
        }
        catch {
            schema = {};
        }
    }
    const properties = schema?.properties ?? {};
    return new Set(Object.keys(properties));
}
/** Apply one argument map to every server tool that declares those arguments. */
export function injectAcrossTools(tools, args) {
    const inject = {};
    for (const tool of tools) {
        const name = (tool.name ?? "").trim();
        if (!name)
            continue;
        const present = toolArgs(tool);
        const map = Object.fromEntries(Object.entries(args).filter(([arg]) => present.has(arg)));
        if (Object.keys(map).length)
            inject[name] = map;
    }
    return inject;
}
export function registerCredentialTools(server, ctx) {
    server.registerTool("yaaif_credential_list", {
        description: "List tenant credentials (metadata and key names only; values are never returned).",
        inputSchema: { kind: z.string().optional(), q: z.string().optional(), limit: z.number().optional() },
    }, async ({ kind, q, limit }) => {
        const params = new URLSearchParams();
        if (kind)
            params.set("kind", kind);
        if (q)
            params.set("q", q);
        appendClampedLimit(params, limit);
        const query = params.toString();
        try {
            const result = await ctx.api.apiJSON("GET", `/api/credentials${query ? `?${query}` : ""}`);
            return ok("Listed credentials.", { items: (result?.items ?? []).map(credentialSummary) });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_credential_create", {
        description: "Create a credential in the platform secret store (admin create defaults to scope tenant_wide). Values are write-only: the result returns key names, never values. Bind it to an MCP server with yaaif_mcp_credential_profile_upsert and yaaif_mcp_credential_mapping_upsert.",
        inputSchema: {
            kind: z.string(),
            display_name: z.string(),
            values: z.record(z.string(), z.string()),
            scope: z.enum(["tenant_wide", "personal"]).optional(),
            owner_user_id: z.string().optional(),
        },
    }, async ({ kind, display_name, values, scope, owner_user_id }) => {
        if (!Object.entries(values).some(([key, value]) => key.trim() && value.trim())) {
            return fail("Supply credential values when dispatching the create operation.");
        }
        try {
            const created = await ctx.api.apiJSON("POST", "/api/credentials", { kind, display_name, values, scope: scope ?? "tenant_wide", ...(owner_user_id ? { owner_user_id } : {}) }, { headers: { "Idempotency-Key": `mcp-credential-create:${randomUUID()}` } });
            return ok(`Created credential ${display_name}.`, { credential: credentialSummary(created) });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_mcp_server_create", {
        description: "Register an external MCP server (STREAMABLE_HTTP or SSE) in the tenant catalog. header_mappings fill HTTP headers from tenant credentials (for example an mcp-http credential's token into X-MCP-Service-Key), so no secret is stored on the server record. Creating the same endpoint again returns the existing server. Then call yaaif_mcp_server_refresh to discover its tools.",
        inputSchema: {
            name: z.string(),
            endpoint: z.string(),
            description: z.string().optional(),
            transport_type: z.enum(["STREAMABLE_HTTP", "SSE"]).optional(),
            header_mappings: z.array(headerMapping).optional(),
            timeout_seconds: z.number().int().optional(),
        },
    }, async (args) => {
        try {
            const created = await ctx.api.agentJSON("POST", "/api/mcp-tools/servers", {
                name: args.name,
                description: args.description ?? "",
                endpoint: args.endpoint,
                transport_type: args.transport_type ?? "STREAMABLE_HTTP",
                ...(args.header_mappings ? { header_mappings: args.header_mappings } : {}),
                ...(args.timeout_seconds ? { timeout_seconds: args.timeout_seconds } : {}),
            });
            const { id, name, endpoint, transport_type, header_mappings } = created ?? {};
            return ok(`Registered MCP server ${name ?? args.name}.`, { server: { id, name, endpoint, transport_type, header_mappings } });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_mcp_server_set_header_mappings", {
        description: "Replace the reviewed default profile's HTTP header mappings. Read server_get with include_credential_profiles to review its name, revision and audience. For a server without a profile use default and revision 0.",
        inputSchema: { server_id: z.guid(), profile_name: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}$/),
            expected_revision: z.number().int().safe().nonnegative(), header_mappings: z.array(headerMapping).min(1) },
    }, async ({ server_id, profile_name, expected_revision, header_mappings }) => {
        const refresh = clientToolCall(ctx.cfg.client.id, "yaaif_mcp_server_get", { server_id, include_credential_profiles: true });
        try {
            const request = await pinnedRequestOptions(ctx);
            const base = `/api/mcp-tools/servers/${encodeURIComponent(server_id)}`;
            const saved = await ctx.api.agentJSON("PUT", `${base}/credential-profiles/${encodeURIComponent(profile_name)}/header-mappings`, { header_mappings }, { ...request, headers: { "If-Match": String(expected_revision) }, retryStaleSocket: false });
            if (saved?.mcp_server_id !== server_id || saved.profile_name !== profile_name || saved.revision !== expected_revision + 1) {
                return fail("Review the destination profile to confirm the header mappings.", { next_calls: [refresh] });
            }
            const explicit = header_mappings.filter(mapping => mapping.value_prefix);
            if (explicit.length) {
                const server = await ctx.api.agentJSON("GET", base, undefined, request);
                if (server?.id !== server_id || !explicit.every(mapping => server.header_mappings?.some(saved => (!mapping.header_name.trim() || saved.header_name.toLowerCase() === mapping.header_name.trim().toLowerCase()) &&
                    saved.credential_id === mapping.credential_id && saved.credential_key === (mapping.credential_key?.trim() || "token") &&
                    saved.value_prefix === mapping.value_prefix))) {
                    return fail("Review the saved header mappings. Their explicit prefixes could not be verified.", { server_id, profile_name, next_calls: [refresh] });
                }
            }
            return ok("Saved the destination header mappings.", { server_id, profile_name, revision: saved.revision, credential_audience: saved.credential_audience });
        }
        catch (error) {
            return fail(String(error), { server_id, profile_name, ...(error instanceof ApiHttpError && { code: error.code, current_mappings: error.currentMappings, current_revision: error.currentRevision }), next_calls: [refresh] });
        }
    });
    server.registerTool("yaaif_mcp_credential_profiles_list", {
        description: "List credential profiles (connections) on an MCP server: slots, field maps, argument injection and revision.",
        inputSchema: { server_id: z.string() },
    }, async ({ server_id }) => {
        try {
            return ok("Listed credential profiles.", {
                result: await ctx.api.agentJSON("GET", `/api/mcp-tools/servers/${encodeURIComponent(server_id)}/credential-profiles`),
            });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_mcp_credential_profile_upsert", {
        description: "Create or update a credential profile on an MCP server. Use expected_revision=0 to create (default). For updates pass the revision from credential_profiles_list. credential_bindings define slots and field maps. arg_injection maps logical fields to tool arguments. inject_all_tools applies the mapping to every tool that declares those arguments.",
        inputSchema: {
            server_id: z.string(),
            profile_name: z.string(),
            credential_bindings: z.array(bindingSchema),
            arg_injection: argInjectionSchema.optional(),
            inject_all_tools: z.object({ binding: z.string(), args: z.record(z.string(), z.string()) }).optional(),
            is_default: z.boolean().optional(),
            credential_audience: z.enum(["shared", "personal_ok", "personal_required"]).optional(),
            expected_revision: z.number().int().nonnegative().optional(),
        },
    }, async (args) => {
        const base = `/api/mcp-tools/servers/${encodeURIComponent(args.server_id)}`;
        try {
            const injection = { version: 1, bindings: [...(args.arg_injection?.bindings ?? [])] };
            if (args.inject_all_tools) {
                const view = await ctx.api.agentJSON("GET", base);
                const inject = injectAcrossTools(view?.server?.tools ?? view?.tools ?? [], args.inject_all_tools.args);
                if (!Object.keys(inject).length) {
                    return fail("inject_all_tools matched no tool arguments on this server");
                }
                injection.bindings.push({ binding: args.inject_all_tools.binding, inject });
            }
            const profile = await ctx.api.agentJSON("PUT", `${base}/credential-profiles/${encodeURIComponent(args.profile_name)}`, {
                profile_name: args.profile_name,
                credential_bindings: args.credential_bindings,
                arg_injection: injection,
                ...(args.is_default !== undefined ? { is_default: args.is_default } : {}),
                ...(args.credential_audience ? { credential_audience: args.credential_audience } : {}),
            }, { headers: { "If-Match": String(args.expected_revision ?? 0) }, retryStaleSocket: false });
            const toolCount = injection.bindings.reduce((n, b) => n + Object.keys(b.inject).length, 0);
            return ok(`Saved credential profile ${args.profile_name} (${toolCount} tool injection(s)).`, { profile });
        }
        catch (e) {
            if (e instanceof ApiHttpError && e.status === 409 && e.code === "profile_revision_conflict") {
                return fail("The credential profile changed. Review the profile before updating it.", {
                    code: e.code, profile_name: args.profile_name,
                    next_calls: [clientToolCall(ctx.cfg.client.id, "yaaif_mcp_credential_profiles_list", { server_id: args.server_id })],
                });
            }
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_mcp_credential_mappings_list", {
        description: "List credential mappings (which credential fills each profile slot, by scope) for an MCP server.",
        inputSchema: { server_id: z.string() },
    }, async ({ server_id }) => {
        try {
            return ok("Listed credential mappings.", {
                result: await ctx.api.agentJSON("GET", `/api/mcp-tools/servers/${encodeURIComponent(server_id)}/credential-mappings`),
            });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    const refreshProfile = (server_id) => clientToolCall(ctx.cfg.client.id, "yaaif_mcp_server_get", { server_id, include_credential_profiles: true, include_credential_mappings: true });
    registerCheckedTool(server, "yaaif_mcp_credential_mapping_upsert", {
        description: "Map a credential to a profile slot on an MCP server. Empty skill_id and principal_id is the tenant default (needs a tenant_wide credential; used by ambient tool calls). Set skill_id for a skill mapping, principal_id for a personal mapping.",
        inputSchema: {
            server_id: z.string(),
            profile_name: z.string(),
            slot_name: z.string(),
            expected_revision: z.number().int().safe().positive().optional().describe("Reviewed profile revision, required for tenant-default writes."),
            credential_id: z.string(),
            skill_id: z.string().optional(),
            principal_id: z.string().optional(),
        },
    }, args => !args.skill_id?.trim() && !args.principal_id?.trim() && args.expected_revision === undefined
        ? new ToolInputError("Read the server profile and pass expected_revision for its tenant-default mapping.", { next_calls: [refreshProfile(args.server_id)] })
        : undefined, async ({ server_id, profile_name, slot_name, credential_id, skill_id, principal_id, expected_revision }) => {
        const tenantDefault = !skill_id?.trim() && !principal_id?.trim();
        const refresh = refreshProfile(server_id);
        try {
            const mapping = await ctx.api.agentJSON("PUT", `/api/mcp-tools/servers/${encodeURIComponent(server_id)}/credential-mappings`, { profile_name, slot_name, credential_id, skill_id: skill_id ?? "", principal_id: principal_id ?? "" }, { ...(tenantDefault && { headers: { "If-Match": String(expected_revision) } }), retryStaleSocket: false });
            return ok(`Mapped credential to ${profile_name}/${slot_name}.`, { mapping });
        }
        catch (error) {
            return fail(String(error), { ...(error instanceof ApiHttpError && { code: error.code, current_mappings: error.currentMappings, current_revision: error.currentRevision }), next_calls: [refresh] });
        }
    });
}
