import type { CatalogNames } from "./catalogLimits.js";
/** Minimal SKILL.md frontmatter tool extraction (no YAML dependency). */

export function extractFrontmatterBlock(markdown: string): string {
  const m = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  return m?.[1] ?? "";
}

function parseYamlStringList(block: string, keys: string[]): string[] {
  const lines = block.split(/\r?\n/);
  const keySet = new Set(keys.map((k) => k.toLowerCase()));
  const out: string[] = [];
  let inList = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const keyMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (keyMatch) {
      const key = keyMatch[1].toLowerCase();
      const rest = keyMatch[2].trim();
      if (!keySet.has(key)) {
        inList = false;
        continue;
      }
      if (rest.startsWith("[") && rest.endsWith("]")) {
        const inner = rest.slice(1, -1);
        for (const part of inner.split(",")) {
          const v = part.trim().replace(/^['"]|['"]$/g, "");
          if (v) out.push(v);
        }
        inList = false;
        continue;
      }
      if (rest) {
        out.push(rest.replace(/^['"]|['"]$/g, ""));
        inList = false;
        continue;
      }
      inList = true;
      continue;
    }
    if (inList) {
      const item = line.match(/^\s*-\s+(.+)$/);
      if (item) {
        out.push(item[1].trim().replace(/^['"]|['"]$/g, ""));
      } else if (line.trim() === "" || /^\S/.test(line)) {
        inList = false;
      }
    }
  }
  return out;
}

/** Prefer allowed-tools, fall back to tools (platform skillspec parity). */
export function extractSkillToolsFromMarkdown(markdown: string): string[] {
  const block = extractFrontmatterBlock(markdown);
  if (!block) return [];
  const allowed = parseYamlStringList(block, ["allowed-tools", "allowed_tools"]);
  if (allowed.length) return dedupe(allowed);
  return dedupe(parseYamlStringList(block, ["tools"]));
}

export function extractSkillPromptsFromMarkdown(markdown: string): string[] {
  const block = extractFrontmatterBlock(markdown);
  if (!block) return [];
  return dedupe(parseYamlStringList(block, ["allowed-prompts", "allowed_prompts"]));
}

export function extractSkillResourcesFromMarkdown(markdown: string): string[] {
  const block = extractFrontmatterBlock(markdown);
  if (!block) return [];
  return dedupe(parseYamlStringList(block, ["allowed-resources", "allowed_resources"]));
}

export function isServerWildcardToken(token: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,126}:\*$/.test(token.trim());
}

function dedupe(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const t = item.trim();
    if (!t) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

export type ToolCheckResult = {
  ok: boolean;
  tools: string[];
  found_local: string[];
  found_mcp: string[];
  missing: string[];
  unknown: string[];
  catalog_errors: Record<string, string>;
};

export function verifyToolsAgainstCatalogs(
  tools: string[],
  local: CatalogNames, external: CatalogNames, servers: CatalogNames,
): ToolCheckResult {
  const asSet = (catalog: CatalogNames) => new Set(catalog.names.map(name => name.toLowerCase()));
  const localSet = asSet(local);
  const mcpSet = asSet(external);
  const serverSet = asSet(servers);
  const unknown: string[] = [];
  const catalog_errors: Record<string, string> = {};
  for (const [name, catalog] of Object.entries({ local, external, servers })) {
    if (catalog.error) catalog_errors[name] = catalog.error;
  }
  const found_local: string[] = [];
  const found_mcp: string[] = [];
  const missing: string[] = [];
  for (const tool of tools) {
    const key = tool.toLowerCase();
    if (isServerWildcardToken(tool)) {
      if (serverSet.has(key.slice(0, -2))) found_mcp.push(tool);
      else if (servers.error) unknown.push(tool);
      else missing.push(tool);
    } else if (localSet.has(key)) {
      found_local.push(tool);
    } else if (mcpSet.has(key)) {
      found_mcp.push(tool);
    } else if (local.error || external.error) {
      unknown.push(tool);
    } else {
      missing.push(tool);
    }
  }
  return {
    ok: missing.length === 0 && unknown.length === 0,
    unknown, catalog_errors,
    tools,
    found_local,
    found_mcp,
    missing,
  };
}
