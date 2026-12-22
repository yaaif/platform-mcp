import type { ApiClient, ApiFormFile, ApiRequestOpts } from "../client/http.js";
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
    artifacts?: Array<{
        platform?: string;
        entrypoint?: string;
        archive_format?: string;
        sha256?: string;
    }>;
    [key: string]: unknown;
};
/** Fields compared by the control plane before accepting or replaying an install. */
export declare function packageLaunchReview(pkg: {
    env_template?: Record<string, string> | null;
    capabilities?: string[] | null;
    timeout_seconds?: number;
    interpreter?: string;
    command_args?: string[] | null;
}): {
    expected_env_template: Record<string, string>;
    expected_capabilities: string[];
    expected_timeout_seconds: number | undefined;
    expected_interpreter: string;
    expected_command_args: string[];
};
type PackageList = {
    items?: PackageView[];
    pagination?: {
        has_more: boolean;
        next_offset: number;
    };
};
export declare function listPackages(api: ApiClient, q?: string, limit?: number, offset?: number, opts?: ApiRequestOpts): Promise<PackageList>;
export declare class PackageNotFound extends Error {
}
export declare function resolvePackage(api: ApiClient, packageIdOrKey: string, version?: string, opts?: ApiRequestOpts): Promise<PackageView>;
export declare function writePackageArtifact(api: ApiClient, packageId: string, revision: number | undefined, version: string, previousSha256: string, fields: {
    platform: string;
    archive_format: string;
    entrypoint: string;
    arch?: string;
}, file: ApiFormFile, opts?: ApiRequestOpts): Promise<unknown>;
export {};
