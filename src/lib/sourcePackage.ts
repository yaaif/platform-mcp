import { z } from "zod";
import type { ApiClient, ApiRequestOpts } from "../client/http.js";
import { parseEnvExample } from "./toolPackageInspect.js";

const manifestSchema = z.object({
  tool_key: z.string().trim().min(1),
  version: z.string().trim().min(1),
  display_name: z.string().optional(),
  description: z.string().optional(),
  interpreter: z.string().optional(),
  command_args: z.array(z.string()).optional(),
  env_template: z.record(z.string(), z.string()).optional(),
  capabilities: z.array(z.string()).optional(),
  timeout_seconds: z.number().int().positive().optional(),
});

export type SourcePackage = ReturnType<typeof launchFrom>;

const cleaned = (values: string[]) => values.map(value => value.trim()).filter(Boolean);

function launchFrom(manifest: z.infer<typeof manifestSchema>, example: string) {
  return {
    tool_key: manifest.tool_key.toLowerCase(), version: manifest.version,
    display_name: (manifest.display_name ?? manifest.tool_key).trim(), description: (manifest.description ?? "").trim(),
    interpreter: (manifest.interpreter ?? "").trim(), command_args: cleaned(manifest.command_args ?? []),
    env_template: { ...parseEnvExample(example), ...manifest.env_template },
    capabilities: cleaned(manifest.capabilities ?? ["mcp"]), timeout_seconds: manifest.timeout_seconds ?? 60,
  };
}

/** Reads a desktop project's launch settings from the exact commit that was built. */
export async function readSourcePackage(
  api: ApiClient, build: { source_id?: string; change_id?: string; commit: string }, opts: ApiRequestOpts,
): Promise<SourcePackage> {
  const read = async (query: Record<string, string>) => api.apiJSON<{ files?: Array<{ path: string }>; content_base64?: string }>("GET",
    `/api/mcp-sources/${encodeURIComponent(build.source_id ?? "")}?${new URLSearchParams({
      revision: build.commit, ...(build.change_id && { change_id: build.change_id }), ...query,
    })}`, undefined, opts);
  const files = new Set((await read({ view: "files" })).files?.map(file => file.path));
  const text = async (file: string) => files.has(file)
    ? Buffer.from((await read({ view: "file", file })).content_base64 ?? "", "base64").toString("utf8") : "";
  const [raw, example] = await Promise.all([text("yaaif-tool-package.json"), text(".env.example")]);
  if (!raw) throw new Error("The built commit has no yaaif-tool-package.json. Add it to the project, push it, and build again.");
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error("yaaif-tool-package.json is not valid JSON. Fix it, push it, and build again."); }
  const manifest = manifestSchema.safeParse(value);
  if (!manifest.success) {
    const [issue] = manifest.error.issues;
    throw new Error(`yaaif-tool-package.json is not valid: ${issue.path.join(".") || "file"}: ${issue.message}. Fix it, push it, and build again.`);
  }
  return launchFrom(manifest.data, example);
}

/** Applies chosen values. Settings that are blank in the project and were not decided are returned by name. */
export function withSettings(template: Record<string, string>, settings: Record<string, string> = {}) {
  return {
    env_template: { ...template, ...settings },
    undecided: Object.keys(template).filter(key => template[key] === "" && settings[key] === undefined),
  };
}
