import { createHash } from "node:crypto";
import { z } from "zod";
import { ApiHttpError } from "../client/http.js";
import { PackageNotFound, resolvePackage, writePackageArtifact } from "../lib/packageRegistry.js";
import { readSourcePackage, withSettings } from "../lib/sourcePackage.js";
import { clientToolCall } from "./opencodeRouters.js";
import { pinnedRequestOptions, reviewedScope, reviewedScopeSchema } from "./ctx.js";
import { fail, ok } from "./helpers.js";
const uuid = z.guid();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const buildPath = (id) => `/api/mcp-source-builds/${encodeURIComponent(id)}`;
const maxArchive = 40 << 20;
const releaseFields = {
    source_id: uuid,
    run_ids: z.array(uuid).min(1).max(3).describe("One finished build per operating system, all from the same merged commit."),
    settings: z.record(z.string(), z.string()).optional()
        .describe("Default settings for every worker that installs this version. Overrides .env.example. Never pass a secret."),
};
/** The same group and system always give the same run, so a retry can't start a second build. */
export function groupRunId(group, platform) {
    const hex = createHash("sha256").update(`yaaif-mcp-build:${group.toLowerCase()}:${platform}`).digest("hex");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
class ReleaseRefused extends Error {
    details;
    constructor(message, details = {}) {
        super(message);
        this.details = details;
    }
}
function sameLaunch(pkg, launch, commit) {
    const settings = (env = {}) => JSON.stringify(Object.entries(env).sort(([a], [b]) => a < b ? -1 : 1));
    return pkg.git_commit_sha === commit && (pkg.interpreter ?? "") === launch.interpreter &&
        JSON.stringify(pkg.command_args ?? []) === JSON.stringify(launch.command_args) &&
        settings(pkg.env_template ?? {}) === settings(launch.env_template);
}
export function registerMcpReleaseTools(server, ctx) {
    async function review({ source_id, run_ids, settings }, opts) {
        const builds = await Promise.all([...new Set(run_ids)].map(async (id) => {
            const run = await ctx.api.apiJSON("GET", `${buildPath(id)}?view=summary`, undefined, opts);
            if (run.id !== id || run.source_id !== source_id)
                throw new ReleaseRefused(`Build ${id} belongs to another project.`);
            if (run.runtime !== "stdio")
                throw new ReleaseRefused("Only desktop tools are released as packages. Use source_deploy for a server.");
            if (run.state !== "artifact_ready")
                throw new ReleaseRefused(`The ${run.platform} build is ${run.state}. Wait for artifact_ready, or build it again.`, { run_id: id });
            if (run.change_id)
                throw new ReleaseRefused("This build comes from a review branch. Merge the review, then build the merge commit without change_id.", { run_id: id });
            return run;
        }));
        builds.sort((a, b) => a.platform < b.platform ? -1 : 1);
        const [first] = builds;
        if (builds.some(run => run.commit !== first.commit)) {
            throw new ReleaseRefused("The builds come from different commits. Build every operating system from the same merged commit.", { commits: Object.fromEntries(builds.map(run => [run.platform, run.commit])) });
        }
        if (new Set(builds.map(run => run.platform)).size !== builds.length)
            throw new ReleaseRefused("Pass only one build per operating system.");
        const source = await readSourcePackage(ctx.api, first, opts);
        const { env_template, undecided } = withSettings(source.env_template, settings);
        const launch = { ...source, env_template };
        let existing;
        try {
            existing = await resolvePackage(ctx.api, launch.tool_key, launch.version, opts);
        }
        catch (error) {
            if (!(error instanceof PackageNotFound))
                throw error;
        }
        if (existing) {
            const saved = existing;
            const conflicts = builds.some(run => {
                const current = saved.artifacts?.find(item => item.platform === run.platform);
                return current && current.sha256 !== run.artifact_sha256;
            });
            if (conflicts || !sameLaunch(saved, launch, first.commit)) {
                throw new ReleaseRefused(`${launch.tool_key} ${launch.version} is already published with other content. Raise the version in yaaif-tool-package.json and in __init__.py, then push, merge and build again.`, { code: "version_published", package_id: saved.id, published_commit: saved.git_commit_sha });
            }
        }
        const release_hash = createHash("sha256").update(JSON.stringify([source_id, first.commit, launch,
            builds.map(run => [run.id, run.platform, run.artifact_sha256, run.entrypoint, run.archive_format])])).digest("hex");
        return { builds, launch, existing, release_hash, undecided };
    }
    const describe = ({ builds, launch, existing, release_hash, undecided }) => ({
        release_hash, commit: builds[0].commit, ...launch,
        platforms: builds.map(run => ({ platform: run.platform, run_id: run.id, sha256: run.artifact_sha256,
            published: Boolean(existing?.artifacts?.some(item => item.platform === run.platform)) })),
        ...(existing && { package_id: existing.id }),
        ...(undecided.length && { settings_without_default: undecided }),
    });
    const refused = (error) => fail(error instanceof ReleaseRefused ? error.message : String(error), { outcome: "not_dispatched", ...(error instanceof ReleaseRefused && error.details) });
    server.registerTool("yaaif_mcp_source_build_all", {
        description: "Queue one desktop build per operating system from the same pushed commit. Repeat the same call to retry systems that were refused; accepted builds are not started twice. A tenant can run four builds at once.",
        inputSchema: {
            source_id: uuid, commit: z.string().regex(/^[a-f0-9]{40}$/), change_id: uuid.optional().describe("Only for a review branch. Omit it for a release."),
            group_id: uuid.describe("A new UUID for this set of builds. Reuse it when retrying."),
            platforms: z.array(z.enum(["windows", "macos", "linux"])).min(1).max(3), expected_scope: reviewedScopeSchema,
        },
    }, async ({ source_id, group_id, platforms, expected_scope, ...input }) => {
        let opts;
        try {
            opts = await pinnedRequestOptions(ctx, expected_scope);
        }
        catch (error) {
            return refused(error);
        }
        const scope = reviewedScope(opts.expectedContext);
        const builds = [];
        for (const platform of new Set(platforms)) {
            const run_id = groupRunId(group_id, platform);
            try {
                const run = await ctx.api.apiJSON("POST", `/api/mcp-sources/${encodeURIComponent(source_id)}/builds`, { ...input, run_id, platform }, { ...opts, retryStaleSocket: false });
                const accepted = run.id === run_id && run.commit === input.commit;
                builds.push({ platform, run_id, outcome: accepted ? "accepted" : "unknown", ...(accepted && { state: run.state }) });
            }
            catch (error) {
                const rejected = error instanceof ApiHttpError && error.status < 500 && error.status !== 408;
                builds.push({ platform, run_id, outcome: rejected ? "rejected" : "unknown", reason: String(error) });
            }
        }
        const missing = builds.filter(build => build.outcome !== "accepted");
        const receipt = { source_id, group_id, commit: input.commit, builds, expected_scope: scope,
            next_calls: builds.filter(build => build.outcome !== "rejected").map(build => clientToolCall(ctx.cfg.client.id, "yaaif_mcp_source_build_status", { run_id: build.run_id, expected_commit: input.commit, expected_source_id: source_id, expected_scope: scope })) };
        if (!missing.length)
            return ok(`Queued ${builds.length} builds.`, receipt);
        return fail(`Not confirmed: ${missing.map(build => `${build.platform} (${build.reason ?? "unexpected response"})`).join("; ")}.`, { ...receipt, partial_success: missing.length < builds.length });
    });
    server.registerTool("yaaif_mcp_source_release_preview", {
        description: "Show the desktop package version that a merged commit's finished builds would publish: tool key, version, settings, operating systems and archive digests. Returns release_hash for source_release_package.",
        annotations: { readOnlyHint: true },
        inputSchema: { ...releaseFields, expected_scope: reviewedScopeSchema.optional() },
    }, async ({ expected_scope, ...input }) => {
        try {
            const opts = await pinnedRequestOptions(ctx, expected_scope);
            const release = await review(input, opts);
            const scope = reviewedScope(opts.expectedContext);
            return ok(release.undecided.length
                ? `Review this release. ${release.undecided.join(", ")} has no default, so workers get it blank unless you pass settings.`
                : "Review this release before publishing it.", { ...describe(release), expected_scope: scope,
                next_calls: [clientToolCall(ctx.cfg.client.id, "yaaif_mcp_source_release_package", { ...input, release_hash: release.release_hash, confirm: true, expected_scope: scope })] });
        }
        catch (error) {
            return refused(error);
        }
    });
    server.registerTool("yaaif_mcp_source_release_package", {
        description: "Publish the reviewed desktop builds as one package version in the YAAIF Package Registry. Pass the same inputs and the release_hash from source_release_preview. Repeat the same call to finish an interrupted release. Installing on workers is a separate step.",
        inputSchema: { ...releaseFields, release_hash: digest, confirm: z.literal(true), expected_scope: reviewedScopeSchema },
    }, async ({ expected_scope, confirm, release_hash, ...input }) => {
        let opts;
        let release;
        try {
            opts = await pinnedRequestOptions(ctx, expected_scope);
            release = await review(input, opts);
        }
        catch (error) {
            return refused(error);
        }
        if (release.release_hash !== release_hash) {
            return fail("The builds or settings changed since the preview. Run source_release_preview again.", { ...describe(release), outcome: "not_dispatched" });
        }
        const { builds, launch } = release;
        const scope = reviewedScope(opts.expectedContext);
        const completed_steps = [];
        let packageId = release.existing?.id;
        const stopped = (failed_step, error) => {
            const rejected = error instanceof ApiHttpError && error.status < 500 && error.status !== 408;
            return fail(`The release stopped at ${failed_step}: ${String(error)}`, {
                package_id: packageId, version: launch.version, completed_steps, failed_step, outcome: rejected ? "rejected" : "unknown",
                ...(error instanceof ApiHttpError && error.code && { code: error.code }),
                next_calls: [clientToolCall(ctx.cfg.client.id, "yaaif_mcp_source_release_preview", { ...input, expected_scope: scope })],
            });
        };
        // Check every archive first, so a damaged one can't leave a half-published version.
        const archives = [];
        for (const run of builds) {
            try {
                const archive = Buffer.from(await ctx.api.apiBytes(`${buildPath(run.id)}/artifact`, maxArchive, opts));
                if (createHash("sha256").update(archive).digest("hex") !== run.artifact_sha256)
                    throw new Error("the archive does not match its recorded digest");
                archives.push(archive);
            }
            catch (error) {
                return refused(new ReleaseRefused(`The ${run.platform} archive could not be used: ${String(error)}. Build it again.`, { run_id: run.id }));
            }
        }
        let pack = release.existing;
        if (!pack) {
            try {
                pack = await ctx.api.apiJSON("POST", "/api/desktop/tool-packages", {
                    ...launch, enabled: true, auto_install: false, git_remote_url: builds[0].remote_url, git_commit_sha: builds[0].commit,
                }, { ...opts, retryStaleSocket: false });
                if (!pack.id)
                    throw new Error("the registry returned no package ID");
                packageId = pack.id;
                completed_steps.push("create_package");
            }
            catch (error) {
                return stopped("create_package", error);
            }
        }
        for (const [index, run] of builds.entries()) {
            if (pack.artifacts?.some(item => item.platform === run.platform))
                continue;
            try {
                // Each upload moves the revision, so read the one to write against.
                const current = await ctx.api.apiJSON("GET", `/api/desktop/tool-packages/${encodeURIComponent(packageId)}`, undefined, opts);
                if (!sameLaunch(current, launch, run.commit))
                    throw new Error("someone changed the package during the release");
                await writePackageArtifact(ctx.api, packageId, current.revision, launch.version, "absent", { platform: run.platform, archive_format: run.archive_format, entrypoint: run.entrypoint }, { filename: run.artifact_name, body: archives[index], contentType: "application/octet-stream" }, opts);
                completed_steps.push(`upload_${run.platform}`);
            }
            catch (error) {
                return stopped(`upload_${run.platform}`, error);
            }
        }
        return ok(completed_steps.length ? `Published ${launch.tool_key} ${launch.version}.` : `${launch.tool_key} ${launch.version} was already published from these builds.`, {
            package_id: packageId, tool_key: launch.tool_key, version: launch.version, commit: builds[0].commit,
            platforms: builds.map(run => run.platform), completed_steps, expected_scope: scope,
            next_calls: [clientToolCall(ctx.cfg.client.id, "yaaif_desktop_tool_package_get", { package_id: packageId, package_version: launch.version })],
        });
    });
}
