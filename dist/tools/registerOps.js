import { clientToolCall } from "./opencodeRouters.js";
import { z } from "zod";
import { pinnedRequestOptions } from "./ctx.js";
import { ApiContextChangedError, ApiHttpError } from "../client/http.js";
import { fail, ok } from "./helpers.js";
import { appendClampedLimit } from "../lib/catalogLimits.js";
function approvalWriteFailure(ctx, taskId, step, error, claimed = false) {
    let outcome = "unknown";
    if (error instanceof ApiContextChangedError)
        outcome = "not_submitted";
    else if (error instanceof ApiHttpError && error.status >= 400 && error.status < 500 && error.status !== 408)
        outcome = "rejected";
    const message = step === "claim" ? "The claim was not confirmed. No decision was submitted." :
        claimed ? "The claim succeeded. Check the task for the decision outcome." : "Check the task for the decision outcome.";
    return fail(message, {
        task_id: taskId, failed_step: step, outcome, ...(claimed && { partial_success: true }), detail: String(error).slice(0, 300),
        next_calls: [clientToolCall(ctx.cfg.client.id, "yaaif_approval_task_status", { task_id: taskId })],
    });
}
export function registerOpsTools(server, ctx) {
    const decisionBody = {
        note: z.string().optional(),
        decided_by: z.string().optional(),
    };
    server.registerTool("yaaif_ambient_run_pause", {
        description: "Pause an ambient run (agent-service).",
        inputSchema: { run_id: z.string() },
    }, async ({ run_id }) => {
        try {
            return ok(`Paused run ${run_id}.`, {
                run: await ctx.api.agentJSON("POST", `/api/ambient/runs/${encodeURIComponent(run_id)}/pause`),
            });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_ambient_run_resume", {
        description: "Resume a paused ambient run.",
        inputSchema: { run_id: z.string() },
    }, async ({ run_id }) => {
        try {
            return ok(`Resumed run ${run_id}.`, {
                run: await ctx.api.agentJSON("POST", `/api/ambient/runs/${encodeURIComponent(run_id)}/resume`),
            });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_ambient_run_approve", {
        description: "Approve an ambient run gate (agent-service). If managed by approval-service, use yaaif_approval_task_decide instead.",
        inputSchema: { run_id: z.string(), ...decisionBody },
    }, async ({ run_id, note, decided_by }) => {
        try {
            return ok(`Approved run ${run_id}.`, {
                run: await ctx.api.agentJSON("POST", `/api/ambient/runs/${encodeURIComponent(run_id)}/approve`, { note, decided_by }),
            });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_ambient_run_reject", {
        description: "Reject an ambient run gate (agent-service).",
        inputSchema: { run_id: z.string(), ...decisionBody },
    }, async ({ run_id, note, decided_by }) => {
        try {
            return ok(`Rejected run ${run_id}.`, {
                run: await ctx.api.agentJSON("POST", `/api/ambient/runs/${encodeURIComponent(run_id)}/reject`, { note, decided_by }),
            });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_ambient_run_stop", {
        description: "Stop an ambient run.",
        inputSchema: { run_id: z.string(), ...decisionBody },
    }, async ({ run_id, note, decided_by }) => {
        try {
            return ok(`Stopped run ${run_id}.`, {
                run: await ctx.api.agentJSON("POST", `/api/ambient/runs/${encodeURIComponent(run_id)}/stop`, { note, decided_by }),
            });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_approval_inbox_list", {
        description: "List approval inbox tasks (approval-service).",
        inputSchema: {
            status_scope: z.string().optional(),
            limit: z.number().optional(),
            offset: z.number().optional(),
        },
    }, async ({ status_scope, limit, offset }) => {
        const params = new URLSearchParams();
        if (status_scope)
            params.set("status_scope", status_scope);
        appendClampedLimit(params, limit);
        if (offset)
            params.set("offset", String(offset));
        const path = `/api/approval/inbox/tasks${params.size ? `?${params}` : ""}`;
        try {
            return ok("Listed approval inbox tasks.", {
                result: await ctx.api.approvalJSON("GET", path),
            });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_approval_task_claim", {
        description: "Claim an approval inbox task.",
        inputSchema: { task_id: z.string() },
    }, async ({ task_id }) => {
        try {
            return ok(`Claimed task ${task_id}.`, {
                result: await ctx.api.approvalJSON("POST", `/api/approval/tasks/${encodeURIComponent(task_id)}/claim`, undefined, { retryStaleSocket: false }),
            });
        }
        catch (e) {
            return approvalWriteFailure(ctx, task_id, "claim", e);
        }
    });
    server.registerTool("yaaif_approval_task_status", {
        description: "Read the current status of one approval task visible in the caller's inbox, including historical tasks.",
        annotations: { readOnlyHint: true },
        inputSchema: { task_id: z.string().min(1) },
    }, async ({ task_id }) => {
        try {
            const params = new URLSearchParams({ ids: task_id, status_scope: "all" });
            const page = await ctx.api.approvalJSON("GET", `/api/approval/inbox/tasks?${params}`);
            const task = page.items.find(item => item.id === task_id);
            return task ? ok(`Approval task is ${task.status}.`, { task })
                : fail("Task is absent from the visible inbox. Its decision status is unknown.", { task_id });
        }
        catch (error) {
            return fail(String(error));
        }
    });
    server.registerTool("yaaif_approval_task_decide", {
        description: "Decide an approval task (approve|reject|request_clarification|send_back).",
        inputSchema: {
            task_id: z.string(),
            decision: z.string().trim().toLowerCase().pipe(z.enum(["approve", "reject", "request_clarification", "send_back"])),
            selection: z.string().optional().describe("The user-selected value requested by this approval task."),
            comment: z.string().optional(),
            channel: z.string().optional(),
            idempotency_key: z.string().optional(),
            claim_first: z.boolean().optional().describe("Require a successful claim before submitting the decision."),
        },
    }, async ({ task_id, decision, selection, comment, channel, idempotency_key, claim_first }) => {
        let claimed = false;
        let request;
        try {
            request = { ...await pinnedRequestOptions(ctx), retryStaleSocket: false };
        }
        catch (error) {
            return fail(String(error));
        }
        try {
            if (claim_first) {
                try {
                    await ctx.api.approvalJSON("POST", `/api/approval/tasks/${encodeURIComponent(task_id)}/claim`, undefined, request);
                    claimed = true;
                }
                catch (error) {
                    return approvalWriteFailure(ctx, task_id, "claim", error);
                }
            }
            let accepted = false;
            const result = await ctx.api.approvalJSON("POST", `/api/approval/tasks/${encodeURIComponent(task_id)}/decide`, { decision, ...(selection !== undefined ? { selection } : {}), comment, channel: channel || "admin", idempotency_key }, { ...request, onResponse: response => { accepted = response.status === 202; } });
            if (accepted || result?.code === "approval_input_verifying" || result?.status === "accepted") {
                return ok("Decision submitted. Check the task status before reporting an outcome.", {
                    pending: true, task_id, result,
                    next_calls: [clientToolCall(ctx.cfg.client.id, "yaaif_approval_task_status", { task_id })],
                });
            }
            return ok(`Decision ${decision} on task ${task_id}.`, { result });
        }
        catch (error) {
            return approvalWriteFailure(ctx, task_id, "decide", error, claimed);
        }
    });
}
