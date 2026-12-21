import { ambientReview, requireAmbientReview, type AmbientReviewOptions } from "./ambientCopyReview.js";
import type { Runtime } from "../runtime.js";

export type AgentCopyOptions = AmbientReviewOptions & {
  source: Runtime;
  destination: Runtime;
  agentId: string;
  newName?: string;
  dryRun: boolean;
  confirm?: boolean;
  verifyDestinationId?: string;
  onCreated?: (destinationId?: string) => void;
};

type AgentDefinition = {
  id?: string;
  name?: string;
  description?: string;
  goal_prompt?: string;
  agent_type?: string;
  skill_ids?: string[];
  enabled?: boolean;
};

export class AgentCopyUnverified extends Error {
  constructor(readonly destinationId: string | undefined, detail: string) {
    super(destinationId ? `Review created agent ${destinationId}. ${detail}` : detail);
  }
}

export async function copyAgent(options: AgentCopyOptions) {
  const { source, destination, agentId, newName, dryRun, confirm } = options;
  const agent = await source.api.agentJSON<AgentDefinition>(
    "GET",
    `/api/agents/${encodeURIComponent(agentId)}`,
  );
  if (!agent.name) throw new Error(`agent not found: ${agentId}`);
  const name = newName?.trim() || agent.name;
  const existing = await destination.api.agentJSON<{ items?: AgentDefinition[] }>(
    "GET",
    `/api/agents?q=${encodeURIComponent(name)}&limit=200`,
  );
  const conflict = !options.verifyDestinationId && Boolean((existing.items ?? []).find((item) => item.name === name));
  const definition = {
    name, description: agent.description ?? "", goal_prompt: agent.goal_prompt ?? "", agent_type: agent.agent_type ?? "chat",
    enabled: false, skill_ids: [],
  };
  const review = ambientReview({
    scope: [source.cfg.activeProfileId, source.cfg.agentBaseUrl, options.sourceTenantId,
      destination.cfg.activeProfileId, destination.cfg.agentBaseUrl, options.destinationTenantId, agentId],
    ...definition, source_name: agent.name, required_skill_ids: [...(agent.skill_ids ?? [])].sort(),
  });
  const preview = {
    review, source_name: agent.name, description: definition.description, goal_prompt: definition.goal_prompt,
    agent_id: agentId,
    name,
    agent_type: agent.agent_type ?? "chat",
    source_profile_id: source.cfg.activeProfileId,
    destination_profile_id: destination.cfg.activeProfileId,
    conflict,
    required_skill_ids: agent.skill_ids ?? [],
    skill_mappings_copied: false,
    scenario_bindings_copied: false,
    enabled_for_review: false,
  };
  if (dryRun) return { dry_run: true, ...preview };
  if (!confirm) throw new Error("review the agent copy preview first, then rerun with --yes");
  if (conflict) throw new Error(`destination agent already exists: ${name}; choose --new-name`);
  requireAmbientReview(review, options.expectedReview, "Agent");
  let createdId = options.verifyDestinationId;
  if (!createdId) {
    const created = await destination.api.agentJSON<AgentDefinition>("POST", "/api/agents", definition, {retryStaleSocket: false});
    createdId = typeof created?.id === "string" ? created.id.trim() : undefined;
    options.onCreated?.(createdId);
    if (!createdId) throw new AgentCopyUnverified(undefined, "Agent creation returned no ID. Inspect the destination before retrying.");
  }
  let saved: AgentDefinition;
  try {
    saved = await destination.api.agentJSON<AgentDefinition>("GET", `/api/agents/${encodeURIComponent(createdId)}`);
  } catch (error) {
    throw new AgentCopyUnverified(createdId, String(error));
  }
  const differences = [];
  if (saved?.id !== createdId) differences.push("id");
  for (const field of ["name", "description", "goal_prompt", "agent_type"] as const) {
    if ((saved?.[field] ?? "") !== definition[field]) differences.push(field);
  }
  if (saved?.enabled !== false) differences.push("enabled");
  if (!Array.isArray(saved?.skill_ids) || saved.skill_ids.length) differences.push("skill_ids");
  if (differences.length) throw new AgentCopyUnverified(createdId, "Readback differs in " + differences.join(", ") + ".");
  return { dry_run: false, ...preview, created: { id: createdId, verified: saved } };
}
