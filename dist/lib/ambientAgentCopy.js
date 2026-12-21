import { isDeepStrictEqual } from "node:util";
import { ambientReview, requireAmbientReview } from "./ambientCopyReview.js";
export class AmbientAgentCopyUnverified extends Error {
    destinationId;
    differingFields;
    constructor(destinationId, message, differingFields = []) {
        super(message);
        this.destinationId = destinationId;
        this.differingFields = differingFields;
    }
}
function sanitizePolicy(value) {
    if (Array.isArray(value))
        return value.map(sanitizePolicy);
    if (value && typeof value === "object") {
        return Object.fromEntries(Object.entries(value)
            .filter(([key]) => !/credential_id|token|secret|password|spec_id|slot_key/i.test(key))
            .map(([key, nested]) => [key, sanitizePolicy(nested)]));
    }
    return value;
}
export async function copyAmbientAgent(options) {
    const { source, destination, ambientAgentId, workflowAgentId, dryRun, confirm } = options;
    const sourceView = await source.api.agentJSON("GET", `/api/ambient/agents/${encodeURIComponent(ambientAgentId)}`);
    const agent = sourceView.ambient_agent ?? sourceView;
    if (!agent.name)
        throw new Error(`ambient agent not found: ${ambientAgentId}`);
    if (typeof agent.requires_approval !== "boolean")
        throw new Error("Cannot verify the source ambient agent's approval policy.");
    const budgets = {
        max_runs_per_hour: agent.max_runs_per_hour,
        max_tokens_per_day: agent.max_tokens_per_day,
        max_tokens_per_run: agent.max_tokens_per_run,
    };
    for (const [key, value] of Object.entries(budgets)) {
        if (!Number.isSafeInteger(value) || value < 0)
            throw new Error(`Cannot verify source ambient agent budget ${key}.`);
    }
    let destinationWorkflowAgentId = workflowAgentId?.trim() || "";
    const sourceParent = agent.agent_id ?? "";
    const batchParent = !destinationWorkflowAgentId && options.batchParents?.has(sourceParent);
    if (batchParent) {
        destinationWorkflowAgentId = options.batchParents?.get(sourceParent) ?? "";
        if (!dryRun && !destinationWorkflowAgentId)
            throw new Error("The selected parent has no confirmed destination ID.");
    }
    if (!destinationWorkflowAgentId && !batchParent) {
        const sourceWorkflowAgent = await source.api.agentJSON("GET", `/api/agents/${encodeURIComponent(agent.agent_id ?? "")}`);
        const destinationAgents = await destination.api.agentJSON("GET", `/api/agents?q=${encodeURIComponent(sourceWorkflowAgent.name ?? "")}&limit=200`);
        destinationWorkflowAgentId = destinationAgents.items?.find((item) => item.name === sourceWorkflowAgent.name)?.id ?? "";
        if (!destinationWorkflowAgentId)
            throw new Error(`destination workflow agent not found: ${sourceWorkflowAgent.name ?? agent.agent_id}; copy it first or pass --workflow-agent-id`);
    }
    const existing = options.verifyDestinationId ? { items: [] } : await destination.api.agentJSON("GET", `/api/ambient/agents?q=${encodeURIComponent(agent.name)}&limit=200`);
    const conflict = Boolean((existing.items ?? []).find((item) => item.name === agent.name));
    if (agent.mode !== "active" && agent.mode !== "dry_run")
        throw new Error("Cannot verify the source ambient agent's mode.");
    const policy = sanitizePolicy(agent.policy ?? {});
    const review = ambientReview({
        scope: [source.cfg.activeProfileId, source.cfg.agentBaseUrl, options.sourceTenantId, destination.cfg.activeProfileId, destination.cfg.agentBaseUrl, options.destinationTenantId, ambientAgentId],
        parent: batchParent ? { selected: sourceParent } : destinationWorkflowAgentId,
        name: agent.name, description: agent.description ?? "", mode: agent.mode, requires_approval: agent.requires_approval,
        policy, ...budgets,
    });
    const preview = {
        review,
        mode: agent.mode,
        ...(batchParent && { depends_on: { kind: "agent", id: sourceParent } }),
        ambient_agent_id: ambientAgentId,
        name: agent.name,
        workflow_agent_id: destinationWorkflowAgentId,
        source_profile_id: source.cfg.activeProfileId,
        destination_profile_id: destination.cfg.activeProfileId,
        conflict,
        enabled_for_review: false,
        workflow_async_enabled: false,
        requires_approval: agent.requires_approval,
        ...budgets,
        triggers_copied: false,
        credentials_copied: false,
    };
    if (dryRun)
        return { dry_run: true, ...preview };
    if (!confirm)
        throw new Error("review the ambient agent copy preview first, then rerun with --yes");
    if (conflict)
        throw new Error(`destination ambient agent already exists: ${agent.name}; copy with a different name is not supported for this resource`);
    requireAmbientReview(review, options.expectedReview);
    const definition = {
        agent_id: destinationWorkflowAgentId,
        name: agent.name,
        description: agent.description ?? "",
        mode: agent.mode,
        enabled: false,
        workflow_async_enabled: false,
        requires_approval: agent.requires_approval,
        ...budgets,
        policy,
    };
    let destinationId = options.verifyDestinationId;
    if (!destinationId) {
        const created = await destination.api.agentJSON("POST", "/api/ambient/agents", definition, { retryStaleSocket: false });
        destinationId = created?.id?.trim();
        options.onCreated?.(destinationId);
        if (!destinationId)
            throw new AmbientAgentCopyUnverified(undefined, "Ambient agent creation returned no ID. Inspect the destination before retrying.");
    }
    let verified;
    try {
        verified = await destination.api.agentJSON("GET", `/api/ambient/agents/${encodeURIComponent(destinationId)}`);
        if (!verified)
            throw new Error("Missing destination agent");
    }
    catch {
        throw new AmbientAgentCopyUnverified(destinationId, "Could not read back the recorded destination ambient agent.");
    }
    const saved = "ambient_agent" in verified ? verified.ambient_agent : verified;
    const expected = { ...definition, id: destinationId, workflow_async_override: false };
    const observed = { ...saved, policy: saved?.policy ?? {}, description: saved?.description ?? "" };
    const differingFields = Object.keys(expected)
        .filter(field => !isDeepStrictEqual(expected[field], observed[field]));
    if (differingFields.length)
        throw new AmbientAgentCopyUnverified(destinationId, "Destination ambient agent readback differs in " + differingFields.join(", ") + ".", differingFields);
    return { dry_run: false, ...preview, verified_existing: Boolean(options.verifyDestinationId), created: { id: destinationId, verified } };
}
