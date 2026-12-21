import { randomUUID } from "node:crypto";
import { ApiHttpError } from "../client/http.js";
import { nextPageOffset, CATALOG_LIST_LIMIT_MAX, MCP_TOOLS_MAX_PAGES } from "../lib/catalogLimits.js";
import { clientToolCall } from "./opencodeRouters.js";
import { z } from "zod";
import { pinnedRequestOptions } from "./ctx.js";
import { fail, ok } from "./helpers.js";
import { FILE_EVENT_PAYLOAD_FIELDS, FILE_EVENT_TYPES, buildFileWorkflows, } from "../lib/fileWorkflow.js";
const stepSchema = z.object({
    tool_name: z.string().describe("Tool to call: a local tool (file_load_context, file_tables, …) or one of your MCP tools"),
    label: z.string().optional(),
    input: z.record(z.string(), z.string()).optional().describe("tool argument -> binding path, e.g. {\"file_id\": \"signal.payload.file_id\"}"),
    output_key: z.string().optional().describe("where the result lands, e.g. context.my_result"),
    continue_on_error: z.boolean().optional(),
});
const optionsShape = {
    name: z.string().optional().describe("Base name; each workflow is '<name>: <event>'. Default 'File intake'."),
    description: z.string().optional(),
    events: z.array(z.enum(FILE_EVENT_TYPES)).optional().describe("Default ['file.ready','file.failed']"),
    agent_id: z.string().optional().describe("Scope the rule to one chat agent (matches origin.agent_id). Not with filter_contains."),
    filter_contains: z.string().optional().describe("Case-insensitive substring of the signal payload (MIME type, file-name fragment, channel)"),
    load_content: z.boolean().optional().describe("Add a step that loads the extracted text (file_load_context) into context.file_content"),
    load_tables: z.boolean().optional().describe("Add a step that loads the structured-table overview (file_tables) into context.file_tables"),
    steps: z.array(stepSchema).optional().describe("Custom processing steps after the loaders (file.ready workflow only)"),
    reply: z.boolean().optional().describe("Reply to where the file came from (chat/Teams/Lark/email). Default true."),
    message_binding: z.string().optional().describe("Reply text binding. Default signal.payload.summary; use a context.* path to send your step's result."),
    enabled: z.boolean().optional(),
};
async function findEventWorkflow(ctx, agent, name, event, opts) {
    let offset = 0;
    try {
        for (let page = 0; page < MCP_TOOLS_MAX_PAGES; page++) {
            const query = new URLSearchParams({ ambient_agent_id: agent, q: name, limit: String(CATALOG_LIST_LIMIT_MAX), offset: String(offset) });
            const res = await ctx.api.agentJSON("GET", `/api/ambient/workflows?${query}`, undefined, opts);
            if (!Array.isArray(res.items) || res.items.some(row => !row || typeof row.name !== "string" ||
                typeof row.ambient_agent_id !== "string" || typeof row.id !== "string" || !row.id)) {
                throw new Error("Incomplete workflow list");
            }
            const named = res.items.filter(row => row.name === name && row.ambient_agent_id === agent);
            if (named.length) {
                const matches = named.filter(row => row.trigger_rules.some(rule => rule.source_type === "file" && rule.event_types.includes(event)));
                return matches.length ? { state: "present", ids: matches.map(row => row.id) }
                    : { state: "name_conflict", ids: named.map(row => row.id) };
            }
            const next = nextPageOffset(res.pagination, offset, res.items.length, CATALOG_LIST_LIMIT_MAX);
            if (next === null)
                return { state: "absent" };
            offset = next;
        }
        throw new Error("Workflow lookup page limit reached");
    }
    catch (error) {
        return { state: "unknown", detail: String(error).slice(0, 500) };
    }
}
function reference() {
    return {
        event_types: FILE_EVENT_TYPES,
        signal: { source: "file", entity_type: "file", entity_id: "<file_id>" },
        payload_fields: FILE_EVENT_PAYLOAD_FIELDS.map((field) => `signal.payload.${field}`),
        notes: [
            "Trigger rules for source 'file' match exactly; catch-all (any/*) rules never receive file events.",
            "The workflow runs as the uploader; reply_origin delivers to chat, Teams, Lark or email (sender only) and records deliver:<channel> on the file timeline.",
            "The built-in automatic chat summary is independent: turn it off per tenant if your workflow replies with its own message.",
            "Rules are per tenant: scope to one chat agent with agent_id.",
        ],
        docs: "agent-service/docs/file-workflows.md",
    };
}
/**
 * File workflows: ambient workflows triggered by file.ready / file.failed /
 * file.review_decided that read the extracted file, process it and reply to the
 * origin. The template tool is read-only; the create tool installs under an
 * existing ambient agent.
 */
export function registerFileWorkflowTools(server, ctx) {
    server.registerTool("yaaif_file_workflow_template", {
        description: "Build (without installing) ambient workflow definitions that run when an uploaded file finishes extraction " +
            "(file.ready / file.failed / file.review_decided), optionally load the extracted text/tables, run your own tool " +
            "steps and reply to where the file came from. Returns workflow create bodies plus the event/payload reference. " +
            "Install them with yaaif_file_workflow_create or yaaif_ambient_workflow_create.",
        inputSchema: optionsShape,
    }, async (args) => {
        try {
            const workflows = buildFileWorkflows(args);
            return ok(`Built ${workflows.length} file workflow(s). Nothing was installed.`, { workflows, ...reference() });
        }
        catch (e) {
            return fail(e instanceof Error ? e.message : String(e));
        }
    });
    server.registerTool("yaaif_file_workflow_create", {
        description: "Create file workflows (see yaaif_file_workflow_template) under an ambient agent: one workflow + trigger rule per event. " +
            "Use dry_run=true to preview the exact bodies. The workflows act as the uploader; the ambient agent only owns them.",
        inputSchema: {
            ambient_agent_id: z.string().describe("Ambient agent that owns the workflows (yaaif_ambient_agent_list / yaaif_ambient_agent_create)"),
            dry_run: z.boolean().optional(),
            operation_id: z.guid().optional().describe("Batch UUID. Reuse it with the same event definitions when recovering a create."),
            retry_if_absent: z.boolean().optional().describe("For recovery, check each event workflow before issuing a new create."),
            ...optionsShape,
        },
    }, async (args) => {
        const { ambient_agent_id, dry_run, retry_if_absent, operation_id, ...options } = args;
        const agentId = ambient_agent_id.trim();
        if (!agentId)
            return fail("ambient_agent_id is required");
        let workflows;
        try {
            workflows = buildFileWorkflows(options);
        }
        catch (e) {
            return fail(e instanceof Error ? e.message : String(e));
        }
        if (dry_run) {
            return ok(`Dry run: ${workflows.length} workflow(s) would be created under ${agentId}.`, { dry_run: true, workflows, ...reference() });
        }
        const batchID = operation_id ?? randomUUID();
        const creationsPath = `/api/ambient/agents/${encodeURIComponent(agentId)}/workflow-creations`;
        const created = [];
        const completed = [];
        const replayed = [];
        const failed = [];
        let opts;
        try {
            opts = { ...await pinnedRequestOptions(ctx), retryStaleSocket: false };
        }
        catch (error) {
            return fail(String(error));
        }
        for (const body of workflows) {
            const event = body.trigger_rules[0].event_types[0];
            const lookup = () => findEventWorkflow(ctx, agentId, body.name, event, opts);
            const readCall = clientToolCall(ctx.cfg.client.id, "yaaif_ambient_workflow_list", { ambient_agent_id: agentId, q: body.name });
            const creationID = `${batchID}.${event}`;
            const retry = { name: "yaaif_file_workflow_create", arguments: { ...options, ambient_agent_id: agentId, events: [event], operation_id: batchID, retry_if_absent: true } };
            let replayOnly = false;
            if (retry_if_absent) {
                const check = await lookup();
                replayOnly = Boolean(operation_id && check.state === "present");
                if (!replayOnly && check.state !== "absent") {
                    failed.push({ creation_id: creationID, name: body.name, event, error: "Review the workflow lookup before creating this event.", lookup: check, next_calls: [readCall] });
                    continue;
                }
            }
            try {
                const path = `${creationsPath}/${creationID}${body.trigger_rules[0].filter_mode ? "/file-filters" : ""}${retry_if_absent ? "?if_absent=true" : ""}`;
                const workflow = await ctx.api.agentJSON("PUT", path, body, replayOnly ? { ...opts, headers: { "If-Match": "*" } } : opts);
                if (typeof workflow?.id !== "string" || !workflow.id.trim())
                    throw new Error("Creation returned no workflow ID.");
                if (workflow.creation_replayed)
                    replayed.push({ event, workflow_id: workflow.id });
                else
                    created.push(workflow);
                completed.push({ event, workflow_id: workflow.id });
            }
            catch (error) {
                // A transport failure or upstream timeout can arrive after the service committed.
                const ambiguous = !(error instanceof ApiHttpError) || error.status >= 500 || error.status === 408;
                const conflict = error instanceof ApiHttpError && error.status === 409;
                const check = ambiguous || conflict ? await lookup() : undefined;
                failed.push({ creation_id: creationID, name: body.name, event, error: String(error).slice(0, 500), ...(check ? { lookup: check } : {}),
                    next_calls: [readCall], ...(!conflict && (!check || check.state === "absent" || check.state === "present") ? { retry_call: retry } : {}) });
            }
        }
        const summary = `Confirmed ${completed.length} of ${workflows.length} file workflow(s) under ${agentId}.`;
        if (failed.length)
            return fail(summary, { operation_id: batchID, partial_success: completed.length > 0, created, replayed, completed, failed });
        return ok(summary, { operation_id: batchID, created, replayed, completed, ...reference() });
    });
}
