type TriggerRule = Record<string, unknown>;
export type FileTriggerTargets = Record<string, string | null>;

type FileTriggerBinding = {
  rule_key: string;
  source_filter: string;
  legacy: boolean;
  destination_id?: string;
  selected_for_copy: boolean;
  keep_text: boolean;
};

// Keys identify individual rules so two old rules with identical text may be reviewed separately.
export function bindFileTriggers(workflowId: string, source: TriggerRule[], targets: FileTriggerTargets = {},
  agents?: ReadonlyMap<string, string | undefined>) {
  const bindings: FileTriggerBinding[] = [];
  const rules = source.map((rule, index) => {
    if (rule.source_type !== "file") return rule;
    const mode = rule.filter_mode ?? "";
    if (!["", "text", "origin_agent_id"].includes(String(mode))) throw new Error("Unsupported file trigger filter mode: " + mode);
    const filter = String(rule.filter_contains ?? "").trim();
    if (mode === "text" || (!mode && !filter)) return rule;
    if (!filter) throw new Error("An agent-scoped file rule has an empty origin agent ID.");
    const key = String(rule.id || workflowId + "#" + index);
    const explicit = Object.hasOwn(targets, key);
    const keepText = explicit && targets[key] === null;
    if (keepText && mode) throw new Error("An agent-scoped file rule requires a destination agent: " + key);
    const selected = !explicit && mode === "origin_agent_id" && Boolean(agents?.has(filter));
    const destinationId = explicit ? targets[key] ?? undefined : selected ? agents?.get(filter) : undefined;
    bindings.push({rule_key: key, source_filter: filter, legacy: !mode, keep_text: keepText,
      destination_id: destinationId, selected_for_copy: selected});
    return {...rule, filter_mode: keepText ? "text" : "origin_agent_id", filter_contains: keepText ? filter : destinationId};
  });
  return {rules, bindings};
}

// Destination IDs and row order may change. Keep duplicate rules and all matching and execution settings.
function rulesByName(rules: TriggerRule[]) {
  const byName = new Map<string, string[]>();
  for (const [index, rule] of rules.entries()) {
    const name = String(rule.name ?? "").trim() || `Rule ${index + 1}`;
    const signature = JSON.stringify([
      rule.source_type, rule.enabled ?? true, [...((rule.event_types as string[] | undefined) ?? [])].sort(),
      [...((rule.entity_types as string[] | undefined) ?? [])].sort(), rule.filter_mode ?? "",
      rule.filter_mode === "origin_agent_id" ? rule.filter_contains : String(rule.filter_contains ?? "").trim().toLowerCase(),
      rule.dedupe_window_seconds ?? 300, rule.cooldown_seconds ?? 300, rule.minimum_confidence ?? 0.5,
      rule.require_approval_override ?? null,
    ]);
    const entries = byName.get(name) ?? [];
    entries.push(signature);
    byName.set(name, entries);
  }
  return byName;
}

export function differingTriggerRules(expected: TriggerRule[], actual: TriggerRule[]) {
  const before = rulesByName(expected);
  const after = rulesByName(actual);
  const differences: {name: string; change: "missing" | "extra" | "changed"}[] = [];
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    const reviewed = before.get(name) ?? [];
    const saved = after.get(name) ?? [];
    if (reviewed.length > saved.length) differences.push({name, change: "missing"});
    else if (reviewed.length < saved.length) differences.push({name, change: "extra"});
    else if (JSON.stringify(reviewed.sort()) !== JSON.stringify(saved.sort())) differences.push({name, change: "changed"});
  }
  return differences;
}
