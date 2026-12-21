import type { FileTriggerTargets } from "./fileTriggerCopy.js";
import { requireAmbientReview, type AmbientReview } from "./ambientCopyReview.js";
import { ApiHttpError } from "../client/http.js";
import type { Runtime } from "../runtime.js";
import { copyAgent } from "./agentCopy.js";
import { AmbientAgentCopyUnverified, copyAmbientAgent } from "./ambientAgentCopy.js";
import { copyAmbientWorkflow, WorkflowCopyUnverified } from "./ambientCopy.js";
import { copyMcpServer, McpServerCopyUnverified } from "./mcpServerCopy.js";
import { copyScenario, recoverScenarioCreation, ScenarioCopyUnverified, ScenarioCreationUnconfirmed } from "./scenarioCopy.js";
import { copySkill, SkillCopyInterrupted } from "./skillCopy.js";

export type CatalogResources = {
  mcpServers?: string[];
  skills?: string[];
  agents?: string[];
  ambientAgents?: string[];
  workflows?: string[];
  scenarios?: string[];
};

type HeaderToRebind = { header_name: string; credential_key: string; value_prefix?: string };
type CatalogEntry = {kind: string; id: string; destination_id?: string; headers_to_rebind?: HeaderToRebind[]};

type Resource = {kind: string; id: string};
type FailedResource = Resource & {outcome: string; detail: string; resume_token?: string; creation_operation_id?: string; destination_id?: string; operation_id?: string; destination_slug?: string};
const resourceKey = (row: Resource) => row.kind + ":" + row.id;

export type CatalogReceipt = {
  source_profile_id: string;
  destination_profile_id: string;
  source_tenant_id: string;
  destination_tenant_id: string;
  source_origin?: string;
  destination_origin?: string;
  file_trigger_targets?: FileTriggerTargets;
  workflow_operation_ids?: Record<string, string>;
  skill_reviews?: Record<string, AmbientReview>;
  skill_creation_ids?: Record<string, string>;
  mcp_server_reviews?: Record<string, AmbientReview>;
  agent_reviews?: Record<string, AmbientReview>;
  ambient_reviews?: Record<string, AmbientReview>;
  scenario_reviews?: Record<string, AmbientReview>;
  scenario_revisions?: Record<string, number>;
  scenario_creation_ids?: Record<string, string>;
  applied: CatalogEntry[];
  failed_resource?: FailedResource;
  unresolved?: FailedResource[];
  skipped?: FailedResource[];
  unattempted?: Resource[];
};

export type CatalogCopyOptions = CatalogResources & {
  source: Runtime;
  destination: Runtime;
  sourceTenantId?: string;
  destinationTenantId?: string;
  resumeFrom?: CatalogReceipt;
  skipFailed?: string[];
  skillReviews?: Record<string, AmbientReview>;
  skillCreationIds?: Record<string, string>;
  mcpServerReviews?: Record<string, AmbientReview>;
  agentReviews?: Record<string, AmbientReview>;
  ambientReviews?: Record<string, AmbientReview>;
  scenarioReviews?: Record<string, AmbientReview>;
  scenarioRevisions?: Record<string, number>;
  scenarioCreationIds?: Record<string, string>;
  refreshUnattemptedScenarios?: string[];
  workflowOperationIds?: Record<string, string>;
  fileTriggerTargets?: FileTriggerTargets;
  callerAgentIds?: Record<string, string>;
  childWorkflowIds?: Record<string, string>;
  workflowAgentId?: string;
  ambientAgentId?: string;
  dryRun: boolean;
  confirm?: boolean;
};

export function prepareCatalogCopy(options: CatalogResources & Pick<CatalogCopyOptions, "skipFailed" | "skillReviews" | "mcpServerReviews" | "agentReviews" | "ambientReviews" | "scenarioReviews" | "scenarioRevisions" | "refreshUnattemptedScenarios" | "resumeFrom" | "dryRun" | "confirm">) {
  const resources: Array<{ kind: string; id: string }> = [
    ...(options.mcpServers ?? []).map((id) => ({ kind: "mcp-server", id })),
    ...(options.skills ?? []).map((id) => ({ kind: "skill", id })),
    ...(options.agents ?? []).map((id) => ({ kind: "agent", id })),
    ...(options.ambientAgents ?? []).map((id) => ({ kind: "ambient-agent", id })),
    ...(options.workflows ?? []).map((id) => ({ kind: "workflow", id })),
    ...(options.scenarios ?? []).map((id) => ({ kind: "scenario", id })),
  ];
  if (!resources.length && !options.skipFailed?.length) throw new Error("select at least one resource to copy");
  if (resources.length > 100) throw new Error("catalog copy is limited to 100 resources");
  const selected = new Set<string>();
  for (const resource of resources) {
    resource.id = resource.id.trim();
    if (!resource.id) throw new Error(`A selected ${resource.kind} has an empty ID.`);
    const key = resource.kind + ":" + resource.id;
    if (selected.has(key)) throw new Error(`Duplicate catalog selection: ${key}`);
    selected.add(key);
  }
  const previous = options.resumeFrom;
  const unresolved = new Map((previous?.unresolved ?? []).map(row => [resourceKey(row), row]));
  if (previous?.failed_resource) unresolved.set(resourceKey(previous.failed_resource), previous.failed_resource);
  const skipped = new Map((previous?.skipped ?? []).map(row => [resourceKey(row), row]));
  for (const key of options.skipFailed ?? []) {
    const failure = unresolved.get(key);
    if (skipped.has(key)) continue;
    if (!failure) throw new Error("Only an outstanding catalog failure can be skipped: " + key);
    unresolved.delete(key);
    skipped.set(key, failure);
  }
  const remaining = resources.filter(row => !skipped.has(resourceKey(row)));
  const refresh = new Set(options.refreshUnattemptedScenarios?.map(id => id.trim()));
  for (const id of refresh) {
    const key = "scenario:" + id;
    if (!options.dryRun || !previous || !selected.has(key) || !previous.unattempted?.some(row => resourceKey(row) === key) ||
        previous.applied.some(row => resourceKey(row) === key) || unresolved.has(key) || skipped.has(key)) {
      throw new Error("Only selected, unattempted Scenarios can be re-reviewed in a catalog resume preview: " + id);
    }
  }
  const revisions = new Map(Object.entries(previous?.scenario_revisions ?? {}));
  for (const id of refresh) revisions.delete(id);
  for (const [id, revision] of Object.entries(options.scenarioRevisions ?? {})) {
    if (revisions.has(id) && revisions.get(id) !== revision) throw new Error(`Scenario ${id} revision differs from the resume receipt.`);
    revisions.set(id, revision);
  }
  const scenarioReviews = {...previous?.scenario_reviews, ...options.scenarioReviews};
  for (const [id, review] of Object.entries(previous?.scenario_reviews ?? {})) {
    if (!refresh.has(id) && options.scenarioReviews?.[id]) requireAmbientReview(options.scenarioReviews[id], review, "Scenario receipt");
  }
  for (const id of refresh) delete scenarioReviews[id];
  const reviews = {...previous?.ambient_reviews, ...options.ambientReviews};
  const skillReviews = {...previous?.skill_reviews, ...options.skillReviews};
  const mcpServerReviews = {...previous?.mcp_server_reviews, ...options.mcpServerReviews};
  const agentReviews = {...previous?.agent_reviews, ...options.agentReviews};
  for (const {kind, id} of remaining) {
    if (kind === "mcp-server" && !options.dryRun && !mcpServerReviews[id] && !previous?.applied.some(row => row.kind === kind && row.id === id)) {
      throw new Error("Pass mcp_server_reviews from the catalog preview for MCP server " + id);
    }
    if (kind === "skill" && !options.dryRun && !skillReviews[id] && !unresolved.get("skill:" + id)?.resume_token && !unresolved.get("skill:" + id)?.creation_operation_id &&
        !previous?.applied.some(row => row.kind === kind && row.id === id)) {
      throw new Error("Pass skill_reviews from the catalog preview for skill " + id);
    }
    if (kind === "agent" && !options.dryRun && !agentReviews[id] && !previous?.applied.some(row => row.kind === kind && row.id === id)) {
      throw new Error("Pass agent_reviews from the catalog preview for agent " + id);
    }
    if (!options.dryRun && (kind === "ambient-agent" || kind === "workflow") && !reviews[kind + ":" + id] &&
        !previous?.applied.some(row => row.kind === kind && row.id === id)) {
      throw new Error(`Pass ambient_reviews from the catalog preview for ${kind} ${id}.`);
    }
    if (kind === "scenario" && !options.dryRun && !revisions.has(id)) {
      throw new Error(`Pass scenario_revisions from the catalog preview for Scenario ${id}.`);
    }
    if (kind === "scenario" && !options.dryRun && !scenarioReviews[id] && !previous?.applied.some(row => row.kind === kind && row.id === id)) {
      throw new Error("Pass scenario_reviews from the catalog preview for Scenario " + id);
    }
  }
  if (!options.dryRun && !options.confirm) throw new Error("review the catalog copy preview first, then rerun with --yes");
  return {resources: remaining, skillReviews, mcpServerReviews, agentReviews, scenarioReviews, revisions, refresh, unresolved, skipped: [...skipped.values()]};
}

export async function reconcileCatalogScenarios(receipt: CatalogReceipt, destination: Pick<Runtime, "cfg" | "api">,
  tenant: string, selected: string[]) {
  const origin = `${destination.cfg.apiBaseUrl}|${destination.cfg.agentBaseUrl}`;
  if (receipt.destination_profile_id !== destination.cfg.activeProfileId || receipt.destination_tenant_id !== tenant ||
      receipt.destination_origin !== origin) {
    throw new Error("Select the original destination profile, installation, and tenant from the catalog receipt.");
  }
  const unresolved = new Map((receipt.unresolved ?? []).map(row => [resourceKey(row), row]));
  if (receipt.failed_resource) {
    const key = resourceKey(receipt.failed_resource);
    const previous = unresolved.get(key);
    if (previous && (previous.creation_operation_id !== receipt.failed_resource.creation_operation_id ||
        previous.destination_id !== receipt.failed_resource.destination_id)) {
      throw new Error("The catalog receipt contains conflicting recovery records for " + key);
    }
    unresolved.set(key, receipt.failed_resource);
  }
  const applied = new Map(receipt.applied.map(row => [resourceKey(row), row]));
  const requested = new Set(selected);
  if (requested.size !== selected.length) throw new Error("Select each outstanding Scenario once.");
  const candidates = selected.map(id => {
    const key = "scenario:" + id;
    const failure = unresolved.get(key);
    const operation = receipt.scenario_creation_ids?.[id];
    const review = receipt.scenario_reviews?.[id];
    if (!failure?.destination_slug || !operation || failure.creation_operation_id !== operation || !review ||
        applied.has(key) || receipt.skipped?.some(row => resourceKey(row) === key) ||
        receipt.unattempted?.some(row => resourceKey(row) === key)) {
      throw new Error("Select a previously attempted Scenario with its original review and creation receipt: " + id);
    }
    return {id, key, failure, slug: failure.destination_slug, operation, review};
  });
  const verified: CatalogEntry[] = [];
  const checks: Array<{id: string; draft_state: string; destination_id?: string; detail?: string}> = [];
  for (const {id, key, failure, slug, operation, review} of candidates) {
    try {
      const result = await recoverScenarioCreation(destination, tenant, slug, operation, review);
      if (failure.destination_id && failure.destination_id !== result.destination_id) {
        throw new Error("The original operation and catalog receipt record different destination IDs.");
      }
      checks.push({id, draft_state: result.draft_state, destination_id: result.destination_id});
      if (result.draft_verified) {
        const entry = {kind: "scenario", id, destination_id: result.destination_id};
        verified.push(entry);
        applied.set(key, entry);
        unresolved.delete(key);
      }
    } catch (error) {
      checks.push({id, draft_state: "unknown", detail: String(error).slice(0, 500)});
    }
  }
  const remaining = [...unresolved.values()];
  const failed_resource = receipt.failed_resource && unresolved.get(resourceKey(receipt.failed_resource));
  return {verified, checks, incomplete: remaining.length > 0 || Boolean(receipt.unattempted?.length),
    resume_from: {...receipt, applied: [...applied.values()], failed_resource, unresolved: remaining}};
}

export async function copyCatalog(options: CatalogCopyOptions) {
  const { source, destination, dryRun, confirm, resumeFrom: previous } = options;
  const selection = prepareCatalogCopy(options);
  let resources = selection.resources;
  const {revisions, skillReviews, mcpServerReviews, agentReviews, scenarioReviews, refresh} = selection;
  const scenarioCreationIds = {...previous?.scenario_creation_ids, ...options.scenarioCreationIds};
  for (const [id, operation] of Object.entries(previous?.scenario_creation_ids ?? {})) {
    if (!refresh.has(id) && scenarioCreationIds[id] !== operation) throw new Error("Scenario creation ID differs from the resume receipt: " + id);
  }
  for (const id of refresh) delete scenarioCreationIds[id];
  const reviews = {...previous?.ambient_reviews, ...options.ambientReviews};
  const fileTriggerTargets = {...previous?.file_trigger_targets, ...options.fileTriggerTargets};
  const skillCreationIds = {...previous?.skill_creation_ids, ...options.skillCreationIds};
  for (const [id, operation] of Object.entries(previous?.skill_creation_ids ?? {})) {
    if (skillCreationIds[id] !== operation) throw new Error("Skill creation ID differs from the resume receipt: " + id);
  }
  const operations = {...previous?.workflow_operation_ids, ...options.workflowOperationIds};
  for (const [id, op] of Object.entries(previous?.workflow_operation_ids ?? {})) {
    if (operations[id] !== op) throw new Error("Workflow operation ID differs from the resume receipt: " + id);
  }
  const workflowAgents = new Map<string, string | undefined>();
  const ambientAgents = new Map<string, string | undefined>();
  const workflows = new Map<string, string | undefined>();
  for (const { kind, id } of resources) {
    if (kind === "workflow") workflows.set(id, undefined);
    if (kind === "agent") workflowAgents.set(id, undefined);
    if (kind === "ambient-agent") ambientAgents.set(id, undefined);
  }
  const scope = {
    source_profile_id: source.cfg.activeProfileId, destination_profile_id: destination.cfg.activeProfileId,
    source_tenant_id: options.sourceTenantId, destination_tenant_id: options.destinationTenantId,
  };
  const origins = {
    source_origin: `${source.cfg.apiBaseUrl}|${source.cfg.agentBaseUrl}`,
    destination_origin: `${destination.cfg.apiBaseUrl}|${destination.cfg.agentBaseUrl}`,
  };
  const {unresolved, skipped} = selection;
  const unattempted = new Map((previous?.unattempted ?? []).map(row => [resourceKey(row), row]));
  const history: CatalogEntry[] = [];
  const confirmed = new Set<string>();
  if (previous) {
    if (!scope.source_tenant_id || !scope.destination_tenant_id ||
        Object.entries(scope).some(([key, value]) => previous[key as keyof typeof scope] !== value)) {
      throw new Error("The catalog receipt belongs to a different profile or tenant.");
    }
    if ((previous.source_origin !== undefined && previous.source_origin !== origins.source_origin) ||
        (previous.destination_origin !== undefined && previous.destination_origin !== origins.destination_origin)) {
      throw new Error("The catalog receipt belongs to different platform endpoints.");
    }
    for (const row of previous.applied) {
      const key = row.kind + ":" + row.id;
      if (confirmed.has(key) || !row.destination_id) throw new Error(`Duplicate or unconfirmed catalog receipt entry: ${key}`);
      if (unresolved.has(key)) throw new Error("A receipt lists the same resource as failed and applied: " + key);
      unattempted.delete(key);
      confirmed.add(key);
      history.push({kind: row.kind, id: row.id, destination_id: row.destination_id, ...(row.headers_to_rebind && {headers_to_rebind: row.headers_to_rebind})});
      if (row.kind === "workflow") workflows.set(row.id, row.destination_id);
      if (row.kind !== "agent" && row.kind !== "ambient-agent") continue;
      const isAgent = row.kind === "agent";
      const map = isAgent ? workflowAgents : ambientAgents;
      const endpoint = isAgent ? "/api/agents/" : "/api/ambient/agents/";
      const saved = await destination.api.agentJSON<{id?: string; ambient_agent?: {id?: string}}>("GET", endpoint + encodeURIComponent(row.destination_id));
      if ((saved.ambient_agent ?? saved).id !== row.destination_id) throw new Error("The receipt parent no longer matches the destination.");
      map.set(row.id, row.destination_id);
    }
    resources = resources.filter(resource => !confirmed.has(resource.kind + ":" + resource.id));
  }
  function copy(resource: typeof resources[number], previewOnly: boolean, onCreated?: (id?: string) => void, replayOnly = false) {
    const params = { source, destination, sourceTenantId: scope.source_tenant_id, destinationTenantId: scope.destination_tenant_id,
      expectedReview: reviews[resource.kind + ":" + resource.id], dryRun: previewOnly, confirm: !previewOnly && confirm, onCreated };
    switch (resource.kind) {
      case "mcp-server": return copyMcpServer({ ...params, serverId: resource.id, expectedReview: mcpServerReviews[resource.id], verifyDestinationId: unresolved.get(resourceKey(resource))?.destination_id });
      case "skill": {
        const receipt = unresolved.get(resourceKey(resource));
        if (receipt?.destination_id && (receipt.destination_id !== resource.id || !receipt.resume_token)) {
          throw new Error("Review the staged skill and its original receipt before resuming: " + resource.id);
        }
        return copySkill({ ...params, skillId: resource.id, expectedReview: skillReviews[resource.id], resumeToken: receipt?.resume_token, recoverCreationId: receipt?.creation_operation_id,
          creationOperationId: receipt?.resume_token || receipt?.creation_operation_id ? undefined : skillCreationIds[resource.id] });
      }
      case "agent": return copyAgent({ ...params, agentId: resource.id, expectedReview: agentReviews[resource.id], verifyDestinationId: unresolved.get(resourceKey(resource))?.destination_id });
      case "ambient-agent": return copyAmbientAgent({ ...params, ambientAgentId: resource.id, verifyDestinationId: unresolved.get(resourceKey(resource))?.destination_id, workflowAgentId: options.workflowAgentId, batchParents: workflowAgents });
      case "workflow": return copyAmbientWorkflow({ ...params, workflowId: resource.id, replayOnly, operationId: operations[resource.id],
        fileTriggerTargets, batchCallers: workflowAgents, callerAgentIds: options.callerAgentIds, ambientAgentId: options.ambientAgentId, batchParents: ambientAgents, childWorkflowIds: options.childWorkflowIds, batchWorkflows: workflows });
      case "scenario": {
        const failure = unresolved.get(resourceKey(resource));
        const verifyDestinationId = failure?.destination_id;
        const recoverCreationId = verifyDestinationId ? undefined : failure?.creation_operation_id;
        if (recoverCreationId && scenarioCreationIds[resource.id] !== recoverCreationId) {
          throw new Error("Scenario creation ID differs from the unresolved receipt: " + resource.id);
        }
        return copyScenario({...params, specId: resource.id, expectedReview: scenarioReviews[resource.id],
          revision: revisions.get(resource.id), verifyDestinationId,
          creationOperationId: scenarioCreationIds[resource.id],
          recoverCreationId: previewOnly ? undefined : recoverCreationId,
          previewRecovery: previewOnly && Boolean(recoverCreationId)});
      }
      default: throw new Error(`Unknown catalog resource kind: ${resource.kind}`);
    }
  }
  const previews: Array<Record<string, unknown>> = [];
  const workflowPrerequisites = new Map<string, string[]>();
  const missingChildren: string[] = [];
  const missingCallers: string[] = [];
  const unresolvedFileRules: string[] = [];
  for (const resource of resources) {
    const result = await copy(resource, true);
    if ("revision" in result && resource.kind === "scenario") revisions.set(resource.id, result.revision);
    if (resource.kind === "scenario" && "review" in result) {
      if (!dryRun || (previous?.scenario_reviews?.[resource.id] && !refresh.has(resource.id))) requireAmbientReview(result.review, scenarioReviews[resource.id], "Scenario");
      scenarioReviews[resource.id] = result.review;
      if ("creation_operation_id" in result && typeof result.creation_operation_id === "string") {
        scenarioCreationIds[resource.id] = result.creation_operation_id;
      }
    } else if (resource.kind === "mcp-server" && "review" in result) {
      if (!dryRun) requireAmbientReview(result.review, mcpServerReviews[resource.id], "MCP server");
      mcpServerReviews[resource.id] = result.review;
    } else if (resource.kind === "skill" && "review" in result) {
      if (!dryRun && (("requires_scope_review" in result && result.requires_scope_review) || skillReviews[resource.id] || (!unresolved.get(resourceKey(resource))?.resume_token && !unresolved.get(resourceKey(resource))?.creation_operation_id))) {
        requireAmbientReview(result.review, skillReviews[resource.id], "Skill");
      }
      skillReviews[resource.id] = result.review;
      if ("creation_operation_id" in result && typeof result.creation_operation_id === "string") {
        skillCreationIds[resource.id] = result.creation_operation_id;
      }
    } else if (resource.kind === "agent" && "review" in result) {
      if (!dryRun) requireAmbientReview(result.review, agentReviews[resource.id], "Agent");
      agentReviews[resource.id] = result.review;
    } else if ("review" in result) {
      const key = resource.kind + ":" + resource.id;
      if (!dryRun) requireAmbientReview(result.review, reviews[key]);
      reviews[key] = result.review;
    }
    if ("child_workflow_bindings" in result) {
      operations[resource.id] = result.operation_id;
      for (const binding of result.file_trigger_bindings) {
        if (!binding.keep_text && !binding.destination_id && !binding.selected_for_copy) unresolvedFileRules.push(binding.rule_key);
      }
      for (const b of result.caller_agent_bindings) {
        if (!b.destination_id && !b.selected_for_copy) missingCallers.push(`${resource.id}: ${b.path} (${b.source_id})`);
      }
      workflowPrerequisites.set(resource.id, result.child_workflow_bindings
        .filter(b => !b.destination_id && b.selected_for_copy).map(b => b.source_id));
      for (const b of result.child_workflow_bindings) {
        if (!b.destination_id && !b.selected_for_copy) missingChildren.push(`${resource.id}: ${b.path} (${b.source_id})`);
      }
    }
    previews.push(result);
  }
  const serverNames = new Set<string>();
  const serverEndpoints = new Set<string>();
  const conflicts = previews.flatMap((preview) => {
    const direct = preview.conflict === true && (dryRun || !("operation_id" in preview)) ? [String(preview.name ?? preview.new_skill_id ?? preview.slug ?? preview.server_id ?? preview.workflow_id ?? preview.ambient_agent_id ?? preview.agent_id ?? "resource")] : [];
    if (typeof preview.server_id === "string" && typeof preview.name === "string" && typeof preview.endpoint === "string") {
      if (serverNames.has(preview.name)) direct.push("Selected MCP servers share a destination name: " + preview.name);
      if (serverEndpoints.has(preview.endpoint)) direct.push("Selected MCP servers share a destination endpoint: " + preview.endpoint);
      serverNames.add(preview.name);
      serverEndpoints.add(preview.endpoint);
    }
    const conflictsField = Array.isArray(preview.conflicts) ? preview.conflicts.map(String) : [];
    return [...direct, ...conflictsField];
  });
  conflicts.push(...unresolvedFileRules.map(key => "Review file_trigger_targets for " + key));
  conflicts.push(...missingCallers.map(path => "Missing destination caller agent at " + path));
  conflicts.push(...missingChildren.map(path => "Missing destination child workflow at " + path));
  // Keep independent resources in selection order, copying children before callers.
  const pending = resources.map((resource, index) => ({resource, preview: previews[index]}));
  const ordered: typeof pending = [];
  const scheduled = new Set<string>();
  while (pending.length) {
    const next = pending.findIndex(({resource}) => resource.kind !== "workflow" ||
      (workflowPrerequisites.get(resource.id) ?? []).every(id => scheduled.has(id)));
    if (next < 0) {
      conflicts.push("Cyclic child workflow mappings: " + pending.map(({resource}) => resource.id).join(", "));
      ordered.push(...pending);
      break;
    }
    const [item] = pending.splice(next, 1);
    ordered.push(item);
    if (item.resource.kind === "workflow") scheduled.add(item.resource.id);
  }
  resources = ordered.map(item => item.resource);
  const preview = {
    skipped,
    dry_run: true,
    ...scope, ...origins,
    resource_count: resources.length,
    ...(refresh.size && {refreshed_scenarios: [...refresh]}),
    resources: ordered.map(item => item.preview),
    file_trigger_targets: fileTriggerTargets, skill_reviews: skillReviews, skill_creation_ids: skillCreationIds, mcp_server_reviews: mcpServerReviews, agent_reviews: agentReviews, ambient_reviews: reviews, workflow_operation_ids: operations,
    scenario_reviews: scenarioReviews, scenario_revisions: Object.fromEntries(revisions), scenario_creation_ids: scenarioCreationIds,
    conflicts,
    dependency_order: ["mcp-server", "skill", "agent", "ambient-agent", "workflow", "scenario"],
    sessions_copied: false,
    credentials_copied: false,
  };
  if (dryRun) return {...preview, applied: history, unresolved: [...unresolved.values()], unattempted: [...unattempted.values()]};
  if (conflicts.length) throw new Error(`catalog copy has destination conflicts: ${[...new Set(conflicts)].join(", ")}`);
  type CopyResult = Awaited<ReturnType<typeof copy>>;
  const applied: Array<CatalogEntry & {result: CopyResult}> = [];
  for (const resource of resources) unattempted.set(resourceKey(resource), resource);

  function recordSuccess(resource: Resource, destinationId: string, result: CopyResult) {
    const key = resourceKey(resource);
    confirmed.add(key);
    unresolved.delete(key);
    unattempted.delete(key);
    if (resource.kind === "agent") workflowAgents.set(resource.id, destinationId);
    if (resource.kind === "ambient-agent") ambientAgents.set(resource.id, destinationId);
    if (resource.kind === "workflow") workflows.set(resource.id, destinationId);
    applied.push({...resource, destination_id: destinationId, result,
      ...("headers_to_rebind" in result && {headers_to_rebind: result.headers_to_rebind})});
  }

  function interrupted(resource: Resource, error: unknown, destinationId?: string, created = false) {
    const key = resourceKey(resource);
    unattempted.delete(key);
    const apiError = error instanceof WorkflowCopyUnverified ? error.cause : error;
    const conflict = apiError instanceof ApiHttpError && apiError.status === 409;
    const failure = {...unresolved.get(key), ...resource, destination_id: destinationId,
      outcome: created || destinationId ? "created" : conflict ? "conflict" : "unconfirmed",
      detail: String(error).slice(0, 500),
      ...(error instanceof WorkflowCopyUnverified && {operation_id: error.operationId}),
      ...(error instanceof WorkflowCopyUnverified && error.destinationId && error.receipt),
      ...((error instanceof McpServerCopyUnverified || error instanceof AmbientAgentCopyUnverified || error instanceof ScenarioCopyUnverified) && {outcome: "unverified", differing_fields: error.differingFields}),
      ...(error instanceof ScenarioCreationUnconfirmed && {outcome: "unknown", creation_operation_id: error.operationId, destination_slug: error.slug}),
      ...(error instanceof SkillCopyInterrupted && error.receipt)};
    if (failure.resume_token) delete failure.creation_operation_id;
    unresolved.set(key, failure);
    return {
      dry_run: false, ...scope, ...origins, skipped, incomplete: true,
      file_trigger_targets: fileTriggerTargets, skill_reviews: skillReviews, skill_creation_ids: skillCreationIds, mcp_server_reviews: mcpServerReviews, agent_reviews: agentReviews, ambient_reviews: reviews, workflow_operation_ids: operations, scenario_reviews: scenarioReviews, scenario_revisions: preview.scenario_revisions, scenario_creation_ids: scenarioCreationIds,
      partial_success: Boolean(history.length || applied.length || created || destinationId),
      applied: [...history, ...applied.map(({result, ...entry}) => entry)],
      failed_resource: failure, unresolved: [...unresolved.values()], unattempted: [...unattempted.values()],
    };
  }

  // Reconcile name collisions before the first write, in child-first order.
  // A replay-only request cannot create or adopt an unrelated same-name workflow.
  for (const {resource, preview: item} of ordered) {
    if (resource.kind !== "workflow" || !item.conflict) continue;
    try {
      const result = await copy(resource, false, undefined, true);
      if (!("created" in result) || !result.created?.id) throw new Error("Workflow replay returned no destination ID.");
      recordSuccess(resource, result.created.id, result);
    } catch (error) {
      return interrupted(resource, error, error instanceof WorkflowCopyUnverified ? error.destinationId : undefined);
    }
  }
  for (const resource of resources) {
    const key = resourceKey(resource);
    if (confirmed.has(key)) continue;
    let created = false;
    let destinationId = unresolved.get(key)?.destination_id;
    try {
      const result = await copy(resource, false, id => { created = true; destinationId = id; });
      if (!destinationId) throw new Error("Review the destination. Creation returned no confirmed ID.");
      recordSuccess(resource, destinationId, result);
    } catch (error) {
      return interrupted(resource, error, destinationId, created);
    }
  }
  return { ...preview, dry_run: false, applied: [...history, ...applied], incomplete: unresolved.size > 0 || unattempted.size > 0,
    ...(unresolved.size > 0 && {failed_resource: unresolved.values().next().value}),
    unresolved: [...unresolved.values()], unattempted: [...unattempted.values()] };
}
