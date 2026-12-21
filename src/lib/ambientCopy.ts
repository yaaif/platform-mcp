import { bindFileTriggers, differingTriggerRules, type FileTriggerTargets } from "./fileTriggerCopy.js";
import { isDeepStrictEqual } from "node:util";
import { randomBytes } from "node:crypto";
import { ambientReview, requireAmbientReview, type AmbientReviewOptions } from "./ambientCopyReview.js";
import type { Runtime } from "../runtime.js";

export type AmbientCopyOptions = AmbientReviewOptions & {
  source: Runtime;
  destination: Runtime;
  workflowId: string;
  newName?: string;
  ambientAgentId?: string;
  childWorkflowIds?: Record<string, string>;
  fileTriggerTargets?: FileTriggerTargets;
  callerAgentIds?: Record<string, string>;
  batchCallers?: ReadonlyMap<string, string | undefined>;
  operationId?: string;
  replayOnly?: boolean;
  batchWorkflows?: ReadonlyMap<string, string | undefined>;
  batchParents?: ReadonlyMap<string, string | undefined>;
  dryRun: boolean;
  confirm?: boolean;
  onCreated?: (destinationId?: string) => void;
};

type Workflow = {
  id?: string;
  ambient_agent_id?: string;
  creation_replayed?: boolean;
  name?: string;
  description?: string;
  data_classification?: string;
  enabled?: boolean;
  workflow_async_enabled?: boolean;
  workflow_async_override?: boolean;
  mode?: string;
  requires_approval?: boolean;
  mode_override?: string | null;
  requires_approval_override?: boolean | null;
  workflow_graph?: Record<string, unknown>;
  policy?: Record<string, unknown>;
  trigger_rules?: Array<Record<string, unknown>>;
};

type AmbientAgent = {
  id?: string;
  name?: string;
  mode?: string;
  requires_approval?: boolean;
};

const SERVER_IDS = new Set([
  "agent_id",
  "credential_id",
  "approval_strategy_id",
  "spec_id",
  "slot_key",
  "allowed_agent_ids",
  "allowed_child_workflow_ids",
]);

function sanitize(value: unknown, dependencies: Set<string>, key = ""): unknown {
  if (SERVER_IDS.has(key) || /token|secret|password/i.test(key)) {
    dependencies.add(key);
    return undefined;
  }
  if (key === "credential_profile") {
    dependencies.add(key);
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => sanitize(item, dependencies));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .map(([nestedKey, nestedValue]) => [nestedKey, sanitize(nestedValue, dependencies, nestedKey)])
      .filter(([, nestedValue]) => nestedValue !== undefined));
  }
  return value;
}

type ChildBinding = { path: string; source_id: string; destination_id?: string; selected_for_copy: boolean };

function mapChildWorkflows(graph: Record<string, unknown>, policy: Record<string, unknown>, resolve: (id: string, path: string) => string) {
  const nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
  for (const node of nodes) {
    const type = String(node.type).trim().toLowerCase();
    if (type !== "trigger_workflow" && type !== "for_each") continue;
    const config = node.config;
    if (type === "for_each" && String(config?.mode).trim().toLowerCase() === "sequential" && !config.child_workflow_id) continue;
    const field = type === "trigger_workflow" ? "target_workflow_id" : "child_workflow_id";
    const path = `workflow_graph.nodes[${node.id}].config.${field}`;
    const sourceId = config?.[field];
    if (typeof sourceId !== "string" || !sourceId.trim()) throw new Error(`Missing child workflow ID at ${path}.`);
    config[field] = resolve(sourceId.trim(), path);
  }
  const allowed = policy.allowed_child_workflow_ids;
  if (allowed == null) return;
  if (!Array.isArray(allowed)) throw new Error("Invalid policy.allowed_child_workflow_ids.");
  policy.allowed_child_workflow_ids = allowed.map((id, index) => {
    const path = `policy.allowed_child_workflow_ids[${index}]`;
    if (typeof id !== "string" || !id.trim()) throw new Error(`Invalid child workflow ID at ${path}.`);
    return resolve(id.trim(), path);
  });
}

// An empty Go graph can serialize either collection as null or an empty array.
function comparableGraph(graph?: Record<string, unknown>) {
  if (!graph) return graph;
  const nodes = Array.isArray(graph.nodes) ? graph.nodes.map(node => {
    // Empty config objects disappear via omitempty when all source-only keys were removed.
    if (node?.config && typeof node.config === "object" && !Array.isArray(node.config) && !Object.keys(node.config).length) {
      const {config, ...rest} = node;
      return rest;
    }
    return node;
  }) : graph.nodes ?? [];
  return {...graph, nodes, edges: graph.edges ?? []};
}

export class WorkflowCopyUnverified extends Error {
  get receipt() {
    return {operation_id: this.operationId, destination_id: this.destinationId, replayed: this.replayed,
      outcome: this.replayed && this.differingFields.length ? "destination_changed" : "unverified",
      differing_fields: this.differingFields, ...(this.triggerDifferences.length && {trigger_rule_differences: this.triggerDifferences})};
  }
  constructor(readonly operationId: string, readonly destinationId: string | undefined, cause: unknown, readonly replayed = false,
    readonly differingFields: string[] = [], readonly triggerDifferences: ReturnType<typeof differingTriggerRules> = []) {
    super(String(cause), {cause});
  }
}

export async function copyAmbientWorkflow(options: AmbientCopyOptions) {
  const { source, destination, workflowId, newName, ambientAgentId, dryRun, confirm } = options;
  const sourceView = await source.api.agentJSON<Workflow | { workflow?: Workflow }>(
    "GET",
    `/api/ambient/workflows/${encodeURIComponent(workflowId)}`,
  );
  const workflow = (sourceView as { workflow?: Workflow }).workflow ?? sourceView as Workflow;
  if (!workflow?.name) throw new Error(`ambient workflow not found: ${workflowId}`);
  const classification = workflow.data_classification;
  if (!classification || !["public", "internal", "confidential", "secret"].includes(classification)) {
    throw new Error("Cannot verify the source workflow's data classification.");
  }
  let destinationAgentId = ambientAgentId?.trim() || "";
  const sourceParent = workflow.ambient_agent_id ?? "";
  const batchParent = !destinationAgentId && options.batchParents?.has(sourceParent);
  if (batchParent) {
    destinationAgentId = options.batchParents?.get(sourceParent) ?? "";
    if (!dryRun && !destinationAgentId) throw new Error("The selected parent has no confirmed destination ID.");
  }
  if (!destinationAgentId && !batchParent) {
    const sourceAgentView = await source.api.agentJSON<AmbientAgent | { ambient_agent?: AmbientAgent }>(
      "GET",
      `/api/ambient/agents/${encodeURIComponent(workflow.ambient_agent_id ?? "")}`,
    );
    const sourceAgent = (sourceAgentView as { ambient_agent?: AmbientAgent }).ambient_agent ?? sourceAgentView as AmbientAgent;
    const destinationAgents = await destination.api.agentJSON<{ items?: AmbientAgent[] }>(
      "GET",
      `/api/ambient/agents?q=${encodeURIComponent(sourceAgent?.name ?? "")}&limit=200`,
    );
    destinationAgentId = destinationAgents.items?.find((agent) => agent.name === sourceAgent?.name)?.id ?? "";
    if (!destinationAgentId) {
      throw new Error(`destination ambient agent not found: ${sourceAgent?.name ?? workflow.ambient_agent_id}; create it first or pass --ambient-agent-id`);
    }
  }
  const name = newName?.trim() || workflow.name;
  const approvalOverride = workflow.requires_approval_override ?? null;
  const modeOverride = workflow.mode_override ?? null;
  if (modeOverride !== null && modeOverride !== "dry_run" && modeOverride !== "active") throw new Error("Invalid workflow mode override.");
  if (approvalOverride !== null && typeof approvalOverride !== "boolean") throw new Error("Invalid workflow approval override.");
  let effectiveMode = modeOverride;
  let effectiveApproval = approvalOverride;
  if (approvalOverride === null || modeOverride === null) {
    // During batch preview the new parent will preserve the source parent's approval setting.
    const parentId = destinationAgentId || sourceParent;
    const runtime = destinationAgentId ? destination : source;
    const view = await runtime.api.agentJSON<AmbientAgent | { ambient_agent: AmbientAgent }>(
      "GET", `/api/ambient/agents/${encodeURIComponent(parentId)}`);
    const parent = "ambient_agent" in view ? view.ambient_agent : view;
    if (parent.id !== parentId || typeof parent.requires_approval !== "boolean") throw new Error("Cannot verify the parent agent's approval policy.");
    effectiveApproval = approvalOverride ?? parent.requires_approval;
    if (modeOverride === null && parent.mode !== "dry_run" && parent.mode !== "active") throw new Error("Cannot verify the parent agent's execution mode.");
    effectiveMode = modeOverride ?? parent.mode!;
  }
  const existing = !destinationAgentId && batchParent ? { items: [] } : await destination.api.agentJSON<{ items?: Workflow[] }>(
    "GET",
    `/api/ambient/workflows?ambient_agent_id=${encodeURIComponent(destinationAgentId)}&limit=200`,
  );
  const conflict = Boolean((existing.items ?? []).find((item) => item.name === name));
  const dependencies = new Set<string>();
  const graph = sanitize(workflow.workflow_graph ?? {}, dependencies) as Record<string, unknown>;
  const policy = sanitize(workflow.policy ?? {}, dependencies) as Record<string, unknown>;
  if (workflow.policy?.allowed_child_workflow_ids != null) policy.allowed_child_workflow_ids = workflow.policy.allowed_child_workflow_ids;
  const review = ambientReview({
    scope: [source.cfg.activeProfileId, source.cfg.agentBaseUrl, options.sourceTenantId, destination.cfg.activeProfileId, destination.cfg.agentBaseUrl, options.destinationTenantId, workflowId],
    parent: batchParent ? {selected: sourceParent} : destinationAgentId,
    name, description: workflow.description ?? "", data_classification: classification, workflow_graph: graph, policy,
    mode: effectiveMode, mode_override: modeOverride, requires_approval: effectiveApproval, requires_approval_override: approvalOverride,
  });
  const childBindings: ChildBinding[] = [];
  const explicit = new Map(Object.entries(options.childWorkflowIds ?? {}));
  mapChildWorkflows(graph, policy, (id, path) => {
    const destinationId = explicit.get(id) ?? options.batchWorkflows?.get(id);
    childBindings.push({path, source_id: id, destination_id: destinationId, selected_for_copy: !explicit.has(id) && Boolean(options.batchWorkflows?.has(id))});
    return destinationId ?? "";
  });
  for (const id of new Set(childBindings.map(binding => binding.destination_id).filter((id): id is string => Boolean(id)))) {
    const view = await destination.api.agentJSON<Workflow | {workflow: Workflow}>("GET", `/api/ambient/workflows/${encodeURIComponent(id)}`);
    if (("workflow" in view ? view.workflow : view).id !== id) throw new Error(`Cannot verify destination child workflow ${id}.`);
  }
  const callers = policy.allowed_caller_agent_ids ?? undefined;
  if (callers !== undefined && !Array.isArray(callers)) throw new Error("Invalid policy.allowed_caller_agent_ids.");
  const explicitCallers = new Map(Object.entries(options.callerAgentIds ?? {}));
  const callerBindings = (callers ?? []).map((id: unknown, index: number) => {
    const path = `policy.allowed_caller_agent_ids[${index}]`;
    if (typeof id !== "string" || !id.trim()) throw new Error(`Invalid caller agent ID at ${path}.`);
    const sourceId = id.trim();
    const explicitId = explicitCallers.get(sourceId);
    return {path, source_id: sourceId, destination_id: explicitId ?? options.batchCallers?.get(sourceId),
      selected_for_copy: explicitId === undefined && Boolean(options.batchCallers?.has(sourceId))};
  });
  const callerIds = callerBindings.flatMap(binding => binding.destination_id ? [binding.destination_id] : []);
  const sourceTriggers = sanitize(workflow.trigger_rules ?? [], dependencies) as Array<Record<string, unknown>>;
  const {rules: triggers, bindings: fileBindings} = bindFileTriggers(workflowId, sourceTriggers, options.fileTriggerTargets, options.batchCallers);
  const fileAgentIds = fileBindings.flatMap(binding => binding.destination_id ? [binding.destination_id] : []);
  for (const id of new Set([...callerIds, ...fileAgentIds])) {
    const saved = await destination.api.agentJSON<{id: string}>("GET", `/api/agents/${encodeURIComponent(id)}`);
    if (saved?.id !== id) throw new Error(`Cannot verify destination agent ${id}.`);
  }
  if (callers !== undefined) policy.allowed_caller_agent_ids = [...new Set(callerIds)];
  Object.assign(review, ambientReview({
    trigger_rules: sourceTriggers,
    ...(fileBindings.length && {file_trigger_targets: fileBindings.map(binding => ({
      rule: binding.rule_key, keep_text: binding.keep_text, target: binding.selected_for_copy ? {selected: binding.source_filter} : binding.destination_id,
    }))}),
    ...(callerBindings.length && {caller_agent_ids: callerBindings.map(binding => ({
      source_id: binding.source_id, target: binding.selected_for_copy ? {selected: binding.source_id} : binding.destination_id,
    }))}),
    child_workflow_ids: childBindings.map(binding => ({
      path: binding.path, source_id: binding.source_id,
      target: binding.selected_for_copy ? {selected: binding.source_id} : binding.destination_id,
    })),
  }));
  // Carry a per-preview creation key through clients that only pass expected_review.
  // Legacy reviews lack a nonce. Their existing field comparison stays intact.
  if (!options.expectedReview || options.expectedReview.creation_nonce) {
    review.creation_nonce = options.expectedReview?.creation_nonce ?? randomBytes(32).toString("hex");
  }
  const operationId = options.operationId ?? "copy-" + (review.creation_nonce ?? ambientReview({workflow: review}).workflow);
  if (review.creation_nonce) Object.assign(review, ambientReview({creation_key: operationId}));
  const preview = {
    review, operation_id: operationId, file_trigger_bindings: fileBindings, caller_agent_bindings: callerBindings,
    mode: effectiveMode, mode_override: modeOverride,
    ...(batchParent && {depends_on: { kind: "ambient-agent", id: sourceParent }}),
    workflow_id: workflowId,
    name,
    ambient_agent_id: destinationAgentId,
    source_profile_id: source.cfg.activeProfileId,
    destination_profile_id: destination.cfg.activeProfileId,
    conflict,
    child_workflow_bindings: childBindings,
    dependencies: [...dependencies].sort(),
    data_classification: classification,
    disabled_for_review: true,
    workflow_async_enabled: false,
    requires_approval: effectiveApproval,
    requires_approval_override: approvalOverride,
    run_history_copied: false,
    credentials_copied: false,
  };
  if (dryRun) return { dry_run: true, ...preview };
  if (!confirm) throw new Error("review the ambient workflow copy preview first, then rerun with --yes");
  if (conflict && !options.expectedReview) throw new Error(`destination workflow already exists: ${name}; choose --new-name`);
  const missing = childBindings.filter(binding => !binding.destination_id);
  if (missing.length) throw new Error("Supply destination child workflow IDs for " + missing.map(b => `${b.path} (${b.source_id})`).join(", "));
  const missingCallers = callerBindings.filter(binding => !binding.destination_id);
  if (missingCallers.length) throw new Error("Supply destination caller agent IDs for " + missingCallers.map(b => `${b.path} (${b.source_id})`).join(", "));
  const unresolvedFileRules = fileBindings.filter(binding => !binding.keep_text && !binding.destination_id);
  if (unresolvedFileRules.length) throw new Error("Review file_trigger_targets for " + unresolvedFileRules.map(binding => binding.rule_key).join(", "));
  requireAmbientReview(review, options.expectedReview);
  const filterRoute = triggers.some(rule => rule.filter_mode) ? "/file-filters" : "";
  let createdId: string | undefined;
  let replayed = false;
  const differingFields: string[] = [];
  let triggerDifferences: ReturnType<typeof differingTriggerRules> = [];
  try {
    const created = await destination.api.agentJSON<Workflow>(
      "PUT",
      `/api/ambient/agents/${encodeURIComponent(destinationAgentId)}/workflow-creations/${encodeURIComponent(operationId)}${filterRoute}?if_absent=true`,
      {
        name,
        description: workflow.description ?? "",
        data_classification: classification,
        enabled: false,
        workflow_async_enabled: false,
        ...(modeOverride !== null && {mode: modeOverride}),
        ...(approvalOverride !== null && { requires_approval: approvalOverride }),
        workflow_graph: graph,
        policy,
        trigger_rules: triggers,
      }, { retryStaleSocket: false, ...((conflict || options.replayOnly) && {headers: {"If-Match": "*"}}) },
    );
    options.onCreated?.(created?.id);
    createdId = created?.id;
    replayed = created?.creation_replayed === true;
    if (!createdId) throw new Error("Workflow created without a destination ID. Review it before retrying.");
    const verified = await destination.api.agentJSON<Workflow | { workflow: Workflow }>("GET", `/api/ambient/workflows/${encodeURIComponent(createdId)}`);
    const saved = "workflow" in verified ? verified.workflow : verified;
    const expected = {id: createdId, enabled: false, data_classification: classification, mode: effectiveMode,
      mode_override: modeOverride, requires_approval_override: approvalOverride, requires_approval: effectiveApproval,
      workflow_async_enabled: false, workflow_async_override: false};
    for (const field of Object.keys(expected) as (keyof typeof expected)[]) {
      if ((saved[field] ?? null) !== expected[field]) differingFields.push(field);
    }
    if (!isDeepStrictEqual(comparableGraph(saved.workflow_graph), comparableGraph(graph))) differingFields.push("workflow_graph");
    triggerDifferences = differingTriggerRules(triggers, saved.trigger_rules ?? []);
    if (triggerDifferences.length) differingFields.push("trigger_rules");
    if (differingFields.length) {
      throw new Error(`Review created workflow ${createdId}. Readback differs in ${differingFields.join(", ")}.` +
        (triggerDifferences.length ? " Trigger rules differ: " + triggerDifferences.map(rule => rule.name + " (" + rule.change + ")").join(", ") + "." : "") +
        (differingFields.includes("mode") || differingFields.includes("mode_override") ? " Review the execution mode." : ""));
    }
    const savedCallers = saved.policy?.allowed_caller_agent_ids ?? undefined;
    const expectedCallers = new Set(callerIds);
    if ((savedCallers !== undefined && !Array.isArray(savedCallers)) ||
        new Set(savedCallers ?? []).size !== expectedCallers.size ||
        (savedCallers ?? []).some((id: string) => !expectedCallers.has(id))) {
      differingFields.push("policy.allowed_caller_agent_ids");
      throw new Error(`Review created workflow ${createdId}. Caller agent permissions differ from the reviewed policy.`);
    }
    const expectedChildren = new Map(childBindings.map(binding => [binding.path, binding.destination_id]));
    mapChildWorkflows(structuredClone(saved.workflow_graph ?? {}), structuredClone(saved.policy ?? {}), (id, path) => {
      if (expectedChildren.get(path) !== id) {
        differingFields.push(path);
        throw new Error(`Review created workflow ${createdId}. Child binding differs at ${path}.`);
      }
      expectedChildren.delete(path);
      return id;
    });
    if (expectedChildren.size) {
      differingFields.push(...expectedChildren.keys());
      throw new Error(`Review created workflow ${createdId}. Missing child bindings at ${differingFields.join(", ")}.`);
    }
    return { dry_run: false, ...preview, replayed, created: { id: createdId, verified } };
  } catch (error) {
    throw new WorkflowCopyUnverified(operationId, createdId, error, replayed, differingFields, triggerDifferences);
  }
}
