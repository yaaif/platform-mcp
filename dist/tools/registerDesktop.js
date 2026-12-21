import { createHash } from "node:crypto";
import { registerCheckedTool } from "./toolRegistry.js";
import { z } from "zod";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { pinnedRequestOptions } from "./ctx.js";
import { ApiHttpError } from "../client/http.js";
import { optionalScenarioSlot, registerScenarioBindingTool, validateScenarioSlot } from "./scenarioBinding.js";
import { fail, ok } from "./helpers.js";
import { appendClampedLimit } from "../lib/catalogLimits.js";
const agentToolList = z.object({
    tools: z.array(z.object({ name: z.string(), description: z.string().optional() })),
    nextCursor: z.string().optional(),
});
function matchesAgentTool(tool, originalName) {
    // The agent MCP endpoint sanitizes names and adds a suffix on collisions.
    const base = originalName.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^[_-]+|[_-]+$/g, "") || "tool";
    const baseName = base.slice(0, 64).replace(/[_-]+$/g, "");
    if (tool.name === originalName && originalName === baseName)
        return true;
    const originalLine = `Original YAA\\F tool name: ${originalName}.`;
    if (!tool.description?.endsWith(originalLine))
        return false;
    if (tool.name === baseName)
        return true;
    const hash = createHash("sha256").update(originalName).digest("hex").slice(0, 8);
    const collision = tool.name.match(/_([0-9a-f]{8})(?:_([2-9]|[1-9]\d))?$/);
    if (collision?.[1] !== hash)
        return false;
    const suffix = collision[0];
    const prefix = base.slice(0, 64 - suffix.length).replace(/[_-]+$/g, "") || "tool";
    return tool.name === prefix + suffix;
}
export function registerDesktopTools(server, ctx) {
    const revision = z.number().int().nonnegative().safe().describe("Use result.mapping.revision from skill_mappings_list for this skill, including a cleared mapping.");
    async function replaceMapping(skill, workers, expected) {
        const request = await pinnedRequestOptions(ctx);
        return ctx.api.controlPlaneJSON("PUT", `/api/desktop/skill-mappings-reviewed/${encodeURIComponent(skill)}`, { worker_ids: workers, expected_revision: expected }, { ...request, retryStaleSocket: false });
    }
    function mappingFailure(error) {
        if (error instanceof ApiHttpError && error.code === "mapping_conflict") {
            return fail("Worker mapping changed. Review its current worker IDs and revision.", { code: error.code, mapping: error.currentMapping });
        }
        return fail(String(error));
    }
    const binding = registerScenarioBindingTool(server, ctx, "yaaif_desktop_skill_mapping_bind_scenario", "desktop_mapping");
    server.registerTool("yaaif_desktop_workers_list", {
        description: "List desktop workers in the tenant (control-plane).",
        inputSchema: { q: z.string().optional(), limit: z.number().optional() },
    }, async ({ q, limit }) => {
        const params = new URLSearchParams();
        if (q)
            params.set("q", q);
        appendClampedLimit(params, limit);
        const path = `/api/desktop/workers${params.size ? `?${params}` : ""}`;
        try {
            return ok("Listed desktop workers.", {
                result: await ctx.api.controlPlaneJSON("GET", path),
            });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_desktop_mcp_tool_call", {
        description: "Call an installed desktop MCP tool. Returns the live output and, when available, the actual worker receipt and verified preview archive digest.",
        inputSchema: {
            server_id: z.string().uuid(),
            tool_name: z.string().trim().min(1),
            arguments: z.record(z.string(), z.unknown()).optional(),
        },
    }, async ({ server_id, tool_name, arguments: args }, { signal }) => {
        const receipt = { server_id, tool_name };
        const preflightFailure = (message) => fail(message, { ...receipt, outcome: "not_dispatched" });
        try {
            const request = await pinnedRequestOptions(ctx);
            const tenant = request.expectedContext.tenant;
            receipt.tenant_id = tenant;
            const grant = await ctx.api.apiJSON("POST", "/api/users/me/active-tenant", { tenant_id: tenant, remember: false }, { ...request, retryStaleSocket: false });
            if (grant.tenant_id !== tenant || !grant.tenant_context)
                return preflightFailure("The platform did not authorize the selected tenant.");
            const scoped = { ...request, headers: { "X-YAAIF-Tenant-Context": grant.tenant_context } };
            const catalog = await ctx.api.apiJSON("GET", `/api/mcp-tools/servers/${server_id}`, undefined, scoped);
            if (catalog.id !== server_id || catalog.transport_type !== "COMMAND" || !catalog.desktop_workers?.length) {
                return preflightFailure("The catalog server has no desktop command MCP binding.");
            }
            receipt.candidate_worker_ids = catalog.desktop_workers.map(worker => worker.worker_id);
            const configured = catalog.tools?.find(tool => tool.remote_tool_name === tool_name && tool.enabled);
            if (!configured?.name)
                return preflightFailure("The requested tool is not enabled on this desktop MCP server.");
            const client = await ctx.api.connectAgentMCP({ ...scoped, timeoutMs: 75_000 }, signal);
            try {
                const matches = new Set();
                const cursors = new Set();
                let cursor;
                do {
                    const page = await client.request({ method: "tools/list", params: cursor ? { cursor } : undefined }, agentToolList, { signal });
                    for (const tool of page.tools) {
                        if (matchesAgentTool(tool, configured.name))
                            matches.add(tool.name);
                    }
                    cursor = page.nextCursor;
                    if (cursor && cursors.has(cursor))
                        return preflightFailure("The agent MCP catalog returned a duplicate page.");
                    if (cursor)
                        cursors.add(cursor);
                } while (cursor);
                if (matches.size !== 1)
                    return preflightFailure("The agent MCP session did not advertise one matching desktop tool.");
                const [name] = matches;
                receipt.resolved_name = name;
                if (signal.aborted)
                    return preflightFailure("The call was cancelled before dispatch.");
                try {
                    const result = await client.callTool({ name, arguments: args ?? {} }, CallToolResultSchema, { timeout: 75_000, signal });
                    const parsed = CallToolResultSchema.parse(result);
                    const metadata = z.object({ metadata: z.object({ desktop_worker_receipt: z.object({
                                worker_run_id: z.string().uuid(), worker_id: z.string().trim().min(1),
                                archive_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
                            }) }) }).safeParse(parsed.structuredContent);
                    if (parsed.isError || !metadata.success)
                        return parsed;
                    const workerReceipt = { ...metadata.data.metadata.desktop_worker_receipt, tool_name };
                    // OpenCode exposes text blocks to its agent. Keep the original tool
                    // output in place and surface the platform receipt in its own block.
                    return { ...parsed, structuredContent: { ...parsed.structuredContent, worker_receipt: workerReceipt },
                        content: [...parsed.content, { type: "text", text: JSON.stringify({ worker_receipt: workerReceipt }) }] };
                }
                catch {
                    return fail("The live call was attempted but its result could not be confirmed. Check the tool's effect on the worker or target system before retrying.", { ...receipt, outcome: "unknown" });
                }
            }
            finally {
                await client.close().catch(() => { });
            }
        }
        catch (error) {
            return preflightFailure(String(error));
        }
    });
    server.registerTool("yaaif_desktop_skill_mappings_list", {
        description: "List desktop worker↔skill mappings (control-plane).",
        inputSchema: { skill_id: z.string().optional() },
    }, async ({ skill_id }) => {
        const params = new URLSearchParams();
        if (skill_id)
            params.set("skill_id", skill_id);
        const path = `/api/desktop/skill-mappings${params.size ? `?${params}` : ""}`;
        try {
            return ok("Listed desktop skill mappings.", {
                result: await ctx.api.controlPlaneJSON("GET", path),
            });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    registerCheckedTool(server, "yaaif_desktop_skill_mapping_set", {
        description: "Replace worker ids mapped to a desktop skill (control-plane PUT). Optionally trace this external dependency to a Scenario slot; attach evidence/attestation before activation.",
        inputSchema: {
            skill_id: z.string(),
            worker_ids: z.array(z.string().trim().min(1)).describe("Worker IDs to keep. An empty array clears the reviewed mapping."),
            expected_revision: revision,
            ...optionalScenarioSlot,
        },
    }, args => validateScenarioSlot(args), async ({ skill_id, worker_ids, expected_revision, spec_id, slot_key, spec_version }) => {
        try {
            const mapping = await replaceMapping(skill_id, worker_ids, expected_revision);
            let scenario_binding;
            if (spec_id && slot_key && spec_version) {
                const slot = { spec_id, slot_key, spec_version, entity_id: skill_id, entity_name: skill_id };
                try {
                    scenario_binding = await binding.bind(slot);
                }
                catch (error) {
                    return fail(`Worker mapping saved. Scenario binding did not finish: ${String(error)}`, {
                        completed_steps: ["skill_mapping_set"], failed_step: "scenario_binding",
                        skill_id, worker_ids: mapping.worker_ids, mapping, ...binding.recovery(slot),
                    });
                }
            }
            return ok(`Mapped skill ${skill_id} to ${mapping.worker_ids.length} worker(s).`, { mapping, ...(scenario_binding ? { scenario_binding } : {}) });
        }
        catch (e) {
            return mappingFailure(e);
        }
    });
    server.registerTool("yaaif_desktop_skill_mapping_delete", {
        description: "Delete desktop worker↔skill mapping for a skill id.",
        inputSchema: { skill_id: z.string(), expected_revision: revision },
    }, async ({ skill_id, expected_revision }) => {
        try {
            const mapping = await replaceMapping(skill_id, [], expected_revision);
            return ok(`Deleted desktop skill mapping for ${skill_id}.`, { skill_id, deleted: true, mapping });
        }
        catch (e) {
            return mappingFailure(e);
        }
    });
}
