import type { ApiClient, ApiFormFile, ApiRequestOpts } from "../client/http.js";
import { appendClampedLimit } from "./catalogLimits.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type PackageView = {
  revision?: number;
  env_template?: Record<string, string>;
  capabilities?: string[];
  timeout_seconds?: number;
  id?: string;
  tool_key?: string;
  version?: string;
  display_name?: string;
  git_commit_sha?: string;
  interpreter?: string;
  command_args?: string[];
  artifacts?: Array<{ platform?: string; entrypoint?: string; archive_format?: string; sha256?: string }>;
  [key: string]: unknown;
};

/** Fields compared by the control plane before accepting or replaying an install. */
export function packageLaunchReview(pkg: {
  env_template?: Record<string, string> | null; capabilities?: string[] | null; timeout_seconds?: number;
  interpreter?: string; command_args?: string[] | null;
}) {
  if (pkg.env_template === undefined || pkg.capabilities === undefined || !Number.isInteger(pkg.timeout_seconds)) {
    throw new Error("Review the package environment, capabilities and timeout before installing.");
  }
  return {
    expected_env_template: pkg.env_template ?? {}, expected_capabilities: pkg.capabilities ?? [],
    expected_timeout_seconds: pkg.timeout_seconds, expected_interpreter: pkg.interpreter ?? "",
    expected_command_args: pkg.command_args ?? [],
  };
}

type PackageList = {
  items?: PackageView[];
  pagination?: { has_more: boolean; next_offset: number };
};

export async function listPackages(api: ApiClient, q?: string, limit?: number, offset = 0, opts?: ApiRequestOpts): Promise<PackageList> {
  const params = new URLSearchParams();
  if (q) params.set("q", q);
  appendClampedLimit(params, limit);
  if (offset) params.set("offset", String(offset));
  const path = `/api/desktop/tool-packages${params.size ? `?${params}` : ""}`;
  return api.apiJSON<PackageList>("GET", path, undefined, opts);
}

export class PackageNotFound extends Error {}

export async function resolvePackage(api: ApiClient, packageIdOrKey: string, version?: string, opts?: ApiRequestOpts): Promise<PackageView> {
  const selector = packageIdOrKey.trim();
  if (!selector) throw new Error("package_id or tool_key is required");
  const key = selector.toLowerCase();
  let packageId = selector;
  if (!UUID_RE.test(selector)) {
    const suggestions: string[] = [];
    let match: PackageView | undefined;
    let offset = 0;
    while (true) {
      const page = await listPackages(api, selector, 200, offset, opts);
      if (!Array.isArray(page.items)) throw new Error("Invalid registry package list");
      for (const pkg of page.items) {
        const label = `${pkg.tool_key}@${pkg.version ?? "?"} (${pkg.id})`;
        if (suggestions.length < 5) suggestions.push(label);
        if (pkg.tool_key?.toLowerCase() !== key || (version && pkg.version !== version)) continue;
        if (!pkg.id) throw new Error(`Missing registry ID for ${label}`);
        if (match && pkg.id !== match.id) {
          throw new Error(`Ambiguous package ${selector}: ${match.tool_key}@${match.version} (${match.id}), ${label}. Specify package_version or a UUID.`);
        }
        match = pkg;
      }
      if (!page.pagination?.has_more) break;
      const next = page.pagination.next_offset;
      if (!Number.isInteger(next) || next <= offset) throw new Error("Invalid registry pagination");
      offset = next;
    }
    if (!match?.id) {
      const hint = suggestions.length ? `. Search matches: ${suggestions.join(", ")}` : "";
      throw new PackageNotFound(`No exact tool package for ${selector}${version ? `@${version}` : ""}${hint}`);
    }
    packageId = match.id;
  }

  const pkg = await api.apiJSON<PackageView>("GET", `/api/desktop/tool-packages/${encodeURIComponent(packageId)}`, undefined, opts);
  if (pkg.id?.toLowerCase() !== packageId.toLowerCase() ||
      (!UUID_RE.test(selector) && pkg.tool_key?.toLowerCase() !== key) ||
      (version && pkg.version !== version)) {
    throw new Error(`Registry entry no longer matches ${selector}${version ? `@${version}` : ""}. Refresh the package list.`);
  }
  return pkg;
}

export function writePackageArtifact(
  api: ApiClient, packageId: string, revision: number | undefined, version: string, previousSha256: string,
  fields: { platform: string; archive_format: string; entrypoint: string; arch?: string }, file: ApiFormFile, opts?: ApiRequestOpts,
) {
  if (!revision || !Number.isSafeInteger(revision) || revision < 1) {
    throw new Error("The registry did not return a valid saved revision. Review the package before uploading.");
  }
  const { arch, ...required } = fields;
  const uploadFields = { ...required, ...(arch && { arch }) };
  const path = `/api/desktop/tool-packages/${encodeURIComponent(packageId)}/revisions/${revision}/artifacts/${encodeURIComponent(fields.platform)}`;
  return api.apiForm("PUT", path, { ...uploadFields, previous_sha256: previousSha256, expected_package_version: version }, file,
    { ...opts, retryStaleSocket: false });
}
