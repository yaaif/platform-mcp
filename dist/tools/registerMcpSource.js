import { readSourcePackage, withSettings } from "../lib/sourcePackage.js";
import { registerMcpReleaseTools } from "./registerMcpRelease.js";
import { packageLaunchReview, writePackageArtifact, resolvePackage, PackageNotFound } from "../lib/packageRegistry.js";
import { registerCheckedTool } from "./toolRegistry.js";
import { clientToolCall } from "./opencodeRouters.js";
import { packageRunSummary, TOOL_INSTALL_DISPATCH_TYPE } from "../lib/toolPackageWorker.js";
import { ApiContextChangedError, ApiHttpError } from "../client/http.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { pinnedRequestOptions, reviewedScope, reviewedScopeSchema } from "./ctx.js";
import { fail, ok } from "./helpers.js";
const projectPath = (id) => `/api/mcp-sources/${encodeURIComponent(id)}`;
const buildPath = (id) => `/api/mcp-source-builds/${encodeURIComponent(id)}`;
const uuid = z.guid();
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const operationId = uuid.transform(value => value.toLowerCase());
const reviewNumber = z.number().int().positive().safe();
const promotionBinding = z.object({
    run_id: uuid, operation_id: uuid, deployment_id: uuid, commit: sha,
    deployment_name: z.string().optional(),
});
const changeFields = {
    source_id: uuid,
    change_id: uuid.describe("A new UUID for a change. Reuse it to update the same review branch."),
    expected_head: z.union([sha, z.literal("")]).describe("Head from source_read. Use the target head for a new review branch."),
    message: z.string().min(1),
    edits: z.array(z.object({
        path: z.string(),
        text: z.string().optional(),
        content_base64: z.string().optional(),
        delete: z.boolean().optional(),
        executable: z.boolean().optional(),
    }).refine((edit) => Number(edit.text !== undefined) + Number(edit.content_base64 !== undefined) + Number(edit.delete === true) === 1, "Specify exactly one of text, content_base64, or delete")).max(200).optional(),
    revert_sha: sha.optional(),
};
const untestedBuild = "This build did not run the project's tests. Tell the developer before merging or deploying. " +
    "To run them in every build, add a test stage to the Dockerfile and name it as test_target in yaaif-mcp-build.json.";
/** The platform sets the real limit (200 MB by default). This only bounds memory. */
export const maxArchive = 512 << 20;
const archiveTimeoutMs = 5 * 60_000;
/** Downloads a build's archive and checks it against the recorded digest. */
export async function buildArchive(api, run, opts) {
    const archive = await api.apiBytes(`${buildPath(run.id)}/artifact`, maxArchive, { ...opts, timeoutMs: archiveTimeoutMs });
    if (createHash("sha256").update(archive).digest("hex") !== run.artifact_sha256)
        throw new Error("the archive does not match its recorded digest");
    return archive;
}
const launchFields = {
    interpreter: z.string().optional(),
    command_args: z.array(z.string()).optional(),
};
const previewVersion = "0.0.0-preview";
// The registry trims each launch argument and discards empty ones on save.
function requestedLaunch(interpreter, args) {
    return {
        ...(interpreter !== undefined && { interpreter: interpreter.trim() }),
        ...(args !== undefined && { command_args: args.map(arg => arg.trim()).filter(Boolean) }),
    };
}
function reviewedArchive(run, launch) {
    return { tool_key: `mcp-preview-${run.id}`, version: previewVersion, git_commit_sha: run.commit,
        platform: run.platform, sha256: run.artifact_sha256, entrypoint: run.entrypoint, archive_format: run.archive_format, ...launch };
}
function registryArchive(pkg, platform) {
    const artifact = pkg.artifacts?.find(item => item.platform === platform);
    return { package_id: pkg.id, tool_key: pkg.tool_key, version: pkg.version, git_commit_sha: pkg.git_commit_sha,
        platform, archive_present: Boolean(artifact), sha256: artifact?.sha256 ?? null, entrypoint: artifact?.entrypoint ?? null, archive_format: artifact?.archive_format ?? null,
        interpreter: pkg.interpreter ?? "", command_args: pkg.command_args ?? [] };
}
function testArchiveState(reviewed, observed, expectedPackageId) {
    if (expectedPackageId && observed.package_id !== expectedPackageId)
        return "replaced";
    if (observed.tool_key !== reviewed.tool_key || observed.version !== reviewed.version || observed.git_commit_sha !== reviewed.git_commit_sha ||
        (reviewed.interpreter !== undefined && observed.interpreter !== reviewed.interpreter) ||
        (reviewed.command_args !== undefined && JSON.stringify(observed.command_args) !== JSON.stringify(reviewed.command_args)))
        return "mismatch";
    if (!observed.archive_present)
        return "awaiting_upload";
    return observed.sha256 === reviewed.sha256 && observed.entrypoint === reviewed.entrypoint &&
        observed.archive_format === reviewed.archive_format ? "matching" : "mismatch";
}
// Only these fields of the dispatch descriptor belong in a conflict receipt.
const dispatchArchive = z.object({
    package_id: z.string(), version: z.string(), platform: z.string(), sha256: z.string(),
    archive_format: z.string(), entrypoint: z.string(), interpreter: z.string(), command_args: z.array(z.string()).nullable(),
});
export function registerMcpSourceTools(server, ctx) {
    registerMcpReleaseTools(server, ctx);
    server.registerTool("yaaif_mcp_source_settings", {
        description: "Read the active tenant's managed MCP Git remote, change policy, and what can be built now (builds.ready, builds.compiled_platforms, or the reason and next step).",
        inputSchema: {},
    }, async () => request("GET", "/api/mcp-source-settings"));
    server.registerTool("yaaif_mcp_source_list", {
        description: "List tenant first-party MCP source projects.",
        inputSchema: {},
    }, async () => request("GET", "/api/mcp-sources"));
    server.registerTool("yaaif_mcp_source_create", {
        description: "Create a first-party MCP source project, or adopt an existing directory. Uses the tenant's shared repository unless repository asks for a new or existing separate one, which needs the source settings permission. Choose an operation UUID before submitting.",
        inputSchema: {
            name: z.string(),
            directory: z.string().optional(),
            runtime: z.enum(["http", "stdio"]),
            adopt: z.boolean().optional(),
            repository: z.object({
                mode: z.enum(["new", "existing"]),
                provider: z.enum(["github", "gitlab", "bitbucket", "generic"]).optional(),
                owner: z.string().optional().describe("For new: the organization, group or workspace."),
                name: z.string().optional().describe("For new: the repository name."),
                namespace_id: z.number().int().positive().optional().describe("For a new GitLab repository."),
                remote_url: z.string().optional().describe("For existing: the HTTPS URL, without credentials."),
                base_branch: z.string().optional(),
                change_policy: z.enum(["pull_request", "direct"]).optional(),
                credential_id: z.string().optional().describe("Git credential. Defaults to the tenant's when the host is the same."),
            }).strict().refine(repo => repo.mode === "new" ? repo.owner && repo.name : repo.remote_url, "Set owner and name for a new repository, or remote_url for an existing one").optional()
                .describe("Omit to use the shared repository. Without a directory, the project is the whole separate repository."),
            operation_id: operationId,
            expected_scope: reviewedScopeSchema,
        },
    }, async ({ expected_scope, ...args }) => writeWithRecovery(args.repository ? "/api/mcp-source-repositories" : "/api/mcp-sources", args, expected_scope, "yaaif_mcp_source_create_status", { operation_id: args.operation_id }, "Created a first-party MCP source project.", result => z.object({ id: uuid, name: z.literal(args.name), runtime: z.literal(args.runtime) }).safeParse(result).success));
    server.registerTool("yaaif_mcp_source_create_status", {
        description: "Find the original project for this creation operation, including an archived project.",
        annotations: { readOnlyHint: true },
        inputSchema: { operation_id: operationId, expected_scope: reviewedScopeSchema },
    }, async ({ operation_id, expected_scope }) => {
        try {
            const pinned = await pinnedRequestOptions(ctx, expected_scope);
            const result = await ctx.api.apiJSON("GET", `/api/mcp-source-creation-operations/${operation_id}`, undefined, pinned);
            if (result.operation_id !== operation_id)
                return fail("The project receipt belongs to another operation.");
            return ok("Read the source creation receipt.", { result, operation_id, creation_state: result.state,
                expected_scope: reviewedScope(pinned.expectedContext) });
        }
        catch (error) {
            return fail(String(error));
        }
    });
    server.registerTool("yaaif_mcp_source_archive", {
        description: "Archive a first-party source project while retaining its build history and Git repository.",
        inputSchema: { source_id: uuid, expected_scope: reviewedScopeSchema, confirm: z.literal(true) },
    }, async ({ source_id, expected_scope }) => request("POST", `${projectPath(source_id)}/archive`, {}, expected_scope));
    server.registerTool("yaaif_mcp_source_read", {
        description: "Read a first-party server's tree, file, history, or review status from the target branch or a managed review branch.",
        inputSchema: {
            source_id: uuid, change_id: uuid.optional(), revision: sha.optional(),
            view: z.enum(["files", "file", "history", "review"]).optional(), file: z.string().optional(),
            expected_scope: reviewedScopeSchema.optional(), expected_commit: sha.optional(), expected_branch: z.string().optional(),
        },
    }, async ({ source_id, expected_scope, expected_commit, expected_branch, ...input }) => {
        const query = new URLSearchParams();
        for (const [key, value] of Object.entries(input))
            if (value !== undefined)
                query.set(key, value);
        try {
            const pinned = await pinnedRequestOptions(ctx, expected_scope);
            const result = await ctx.api.apiJSON("GET", `${projectPath(source_id)}?${query}`, undefined, pinned);
            const observed = { result, expected_scope: reviewedScope(pinned.expectedContext) };
            if (!expected_commit)
                return ok("Read MCP source.", observed);
            let publication_state = "confirmed";
            if (expected_branch && result.branch !== expected_branch)
                publication_state = "branch_differs";
            else if (result.head !== expected_commit)
                publication_state = "head_differs";
            else if (input.view === "review" && (result.review?.head_commit !== expected_commit ||
                !["open", "merged"].includes(result.review.state ?? "")))
                publication_state = "review_unconfirmed";
            return ok("Read publication status.", { ...observed, expected_commit, expected_branch, publication_state });
        }
        catch (error) {
            return fail(String(error));
        }
    });
    server.registerTool("yaaif_mcp_source_preview", {
        description: "Preview a multi-file source change or revert. Returns a diff, prepared_at and preview_hash to use with push.",
        inputSchema: { ...changeFields, expected_scope: reviewedScopeSchema.optional() },
    }, async ({ expected_scope, ...args }) => change("preview", args, expected_scope));
    server.registerTool("yaaif_mcp_source_publish", {
        description: "Push the reviewed source changes using the tenant's pull request or direct commit policy. Reuse the exact preview inputs and confirmation fields.",
        inputSchema: { ...changeFields, prepared_at: z.string(), preview_hash: z.string(), confirm: z.literal(true),
            expected_scope: reviewedScopeSchema, expected_commit: sha, reviewed_branch: z.string().min(1) },
    }, async ({ confirm, expected_scope, expected_commit, reviewed_branch, ...args }) => change("push", args, expected_scope, { expected_commit, reviewed_branch }));
    server.registerTool("yaaif_mcp_source_rebuild_test", {
        description: "Queue YAAIF Rebuild & Test from an exact pushed commit. Supply change_id only for a review branch. HTTP rolls out a preview and stdio prepares a signed-registry package candidate.",
        inputSchema: {
            source_id: uuid, run_id: uuid.describe("UUID for this build. Reuse it when retrying this request."),
            commit: sha, change_id: uuid.optional(), container_port: z.number().int().min(1).max(65535).optional(),
            mcp_path: z.string().optional(), registry_credential_id: z.string().optional(), platform: z.enum(["windows", "macos", "linux"]).optional(),
            expected_scope: reviewedScopeSchema,
        },
    }, async ({ source_id, expected_scope, ...input }) => writeWithRecovery(`${projectPath(source_id)}/builds`, input, expected_scope, "yaaif_mcp_source_build_status", { run_id: input.run_id, expected_commit: input.commit, expected_source_id: source_id }, "Queued the reviewed source build.", result => z.object({ id: z.literal(input.run_id), source_id: z.literal(source_id), commit: z.literal(input.commit) }).safeParse(result).success));
    const mergeIdentity = { source_id: uuid, change_id: uuid, commit: sha, review_number: reviewNumber };
    server.registerTool("yaaif_mcp_source_merge", {
        description: "Merge the numbered GitHub pull request after testing its exact head commit. Supply the tested build run ID for stdio.",
        inputSchema: { ...mergeIdentity, run_id: uuid.optional(), confirm: z.literal(true), expected_scope: reviewedScopeSchema,
            worker_test: z.object({ worker_run_id: uuid, worker_id: z.string().trim().min(1), tool_name: z.string().trim().min(1).max(256),
                archive_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict().optional()
                .describe("For stdio, pass worker_receipt from the successful desktop mcp_tool_call."),
        },
    }, async ({ source_id, expected_scope, ...input }) => {
        // The deployment service checks the worker run under the caller's desktop RBAC.
        let headers;
        if (input.worker_test) {
            try {
                const request = await pinnedRequestOptions(ctx, expected_scope);
                const tenant_id = request.expectedContext.tenant;
                const grant = await ctx.api.apiJSON("POST", "/api/users/me/active-tenant", { tenant_id, remember: false }, { ...request, retryStaleSocket: false });
                if (grant.tenant_id !== tenant_id || !grant.tenant_context)
                    return fail("Worker evidence requires a grant for the reviewed tenant.", { outcome: "not_dispatched" });
                headers = { "X-YAAIF-Tenant-Context": grant.tenant_context };
            }
            catch (error) {
                return fail(String(error), { outcome: "not_dispatched" });
            }
        }
        return writeWithRecovery(`${projectPath(source_id)}/merge`, input, expected_scope, "yaaif_mcp_source_merge_status", { source_id, change_id: input.change_id, commit: input.commit, review_number: input.review_number }, "Merged the reviewed pull request.", result => z.object({ number: z.literal(input.review_number), head_commit: z.literal(input.commit),
            state: z.literal("merged"), merge_commit: sha }).safeParse(result).success, headers);
    });
    server.registerTool("yaaif_mcp_source_merge_status", {
        description: "Read the numbered pull request, merge commit and retained test evidence after an interrupted merge.",
        annotations: { readOnlyHint: true },
        inputSchema: { ...mergeIdentity, expected_scope: reviewedScopeSchema },
    }, async ({ source_id, expected_scope, ...identity }) => {
        try {
            const pinned = await pinnedRequestOptions(ctx, expected_scope);
            const query = new URLSearchParams({ ...identity, review_number: String(identity.review_number) });
            const result = await ctx.api.apiJSON("GET", `${projectPath(source_id)}/merge?${query}`, undefined, pinned);
            const receipt = { source_id, ...identity, expected_scope: reviewedScope(pinned.expectedContext), result };
            if (result.number !== identity.review_number || result.head_commit !== identity.commit) {
                return fail("GitHub returned a different pull request or tested head.", receipt);
            }
            const confirmed = result.state === "merged" && sha.safeParse(result.merge_commit).success;
            return ok("Read GitHub merge status.", { ...receipt, merge_state: confirmed ? "confirmed" : result.state === "open" ? "open" : "unconfirmed" });
        }
        catch (error) {
            return fail(String(error));
        }
    });
    server.registerTool("yaaif_mcp_source_builds", {
        description: "List build and preview history for a first-party MCP source project.",
        inputSchema: { source_id: uuid, expected_scope: reviewedScopeSchema.optional() },
    }, async ({ source_id, expected_scope }) => request("GET", `${projectPath(source_id)}/builds?view=summary`, undefined, expected_scope));
    server.registerTool("yaaif_mcp_source_build_logs", {
        description: "Read a bounded tail of the build-worker log for a source run.",
        annotations: { readOnlyHint: true },
        inputSchema: { run_id: uuid, tail_bytes: z.number().int().min(1).max(16384).optional(), expected_scope: reviewedScopeSchema },
    }, async ({ run_id, tail_bytes = 4096, expected_scope }) => request("GET", `${buildPath(run_id)}/logs?tail_bytes=${tail_bytes}`, undefined, expected_scope));
    function releaseStatusCall(deployment_id, commit, expected_scope, name, operation_id) {
        return clientToolCall(ctx.cfg.client.id, "yaaif_mcp_deployment_status", {
            deployment_id, expected_source_commit: commit, expected_scope, ...(name && { expected_deployment_name: name }),
            ...(operation_id && { attempt: { action: "deploy", operation_id } }),
        });
    }
    server.registerTool("yaaif_mcp_source_build_status", {
        description: "Read a build and preview. Supply the original promotion operation ID to recover its exact release and rollout check.",
        annotations: { readOnlyHint: true },
        inputSchema: { run_id: uuid, promotion_operation_id: operationId.optional(), expected_commit: sha.optional(), expected_source_id: uuid.optional(),
            expected_release_id: uuid.optional(), expected_release_name: z.string().trim().min(1).optional(), expected_scope: reviewedScopeSchema.optional() },
    }, async ({ run_id, promotion_operation_id, expected_commit, expected_source_id, expected_release_id, expected_release_name, expected_scope }) => {
        try {
            const request = await pinnedRequestOptions(ctx, expected_scope);
            const scope = reviewedScope(request.expectedContext);
            const query = new URLSearchParams({ view: "summary", ...(promotion_operation_id && { promotion_operation_id }) });
            const identity = { run_id, expected_scope: scope, ...(promotion_operation_id && { promotion_operation_id }) };
            let result;
            try {
                result = await ctx.api.apiJSON("GET", `${buildPath(run_id)}?${query}`, undefined, request);
            }
            catch (error) {
                if (error instanceof ApiHttpError && error.status === 404 && error.code === "source_build_not_found" && !promotion_operation_id) {
                    return ok("This build run has no saved receipt.", { ...identity, build_state: "not_recorded" });
                }
                throw error;
            }
            if (result.id !== run_id || (expected_commit && result.commit !== expected_commit) ||
                (expected_source_id && result.source_id !== expected_source_id))
                return fail("Build status returned a different run, source, or commit.");
            const { build_log, ...summary } = result;
            const logCall = result.has_build_log || build_log ? clientToolCall(ctx.cfg.client.id, "yaaif_mcp_source_build_logs", { run_id, expected_scope: scope }) : undefined;
            const receipt = { ...identity, result: summary, build_state: result.state, preview_deployment_id: result.deployment_id,
                ...(logCall && { logs_call: logCall }) };
            if (promotion_operation_id) {
                if (result.promotion === null)
                    return ok("This promotion has no saved receipt.", { ...receipt, promotion_state: "not_recorded" });
                const parsed = promotionBinding.safeParse(result.promotion);
                if (!parsed.success)
                    return fail("The promotion receipt was unavailable.", { ...receipt, promotion_state: "unknown" });
                const promotion = parsed.data;
                if (promotion.run_id !== run_id || promotion.operation_id !== promotion_operation_id || promotion.commit !== result.commit ||
                    promotion.deployment_id === result.deployment_id || (expected_release_id && promotion.deployment_id !== expected_release_id) ||
                    (expected_release_name && promotion.deployment_name !== expected_release_name)) {
                    return fail("The saved promotion differs from the requested build or target.", { ...receipt, promotion_state: "mismatch" });
                }
                return ok("Recovered the saved promotion. Check its exact rollout.", { ...receipt, promotion_state: "saved", promotion,
                    next_calls: [releaseStatusCall(promotion.deployment_id, promotion.commit, scope, promotion.deployment_name, promotion.operation_id)],
                });
            }
            const target = result.release_deployment_id;
            if (target && (target === result.deployment_id || (expected_release_id && target !== expected_release_id))) {
                return fail("The recorded promotion target differs from the requested release target.", receipt);
            }
            if (target && !sha.safeParse(result.commit).success)
                return fail("The recorded release commit is unavailable.", receipt);
            const untested = result.tests === "none" && result.state !== "failed";
            return ok(untested ? `Fetched source build status. ${untestedBuild}` : "Fetched source build status.", { ...receipt, release_deployment_id: target,
                next_calls: target ? [releaseStatusCall(target, result.commit, scope, expected_release_name)] : [],
            });
        }
        catch (error) {
            return fail(String(error));
        }
    });
    registerCheckedTool(server, "yaaif_mcp_source_deploy", {
        description: "Promote the reviewed HTTP build to a revision-guarded deployment or reserve a new target. Keep the operation UUID for recovery.",
        inputSchema: { run_id: uuid, operation_id: operationId, expected_commit: sha, deployment_id: uuid.optional(),
            deployment_name: z.string().trim().min(1).optional(), expected_definition_revision: z.iso.datetime({ offset: true }).optional(),
            confirm: z.literal(true), expected_scope: reviewedScopeSchema },
    }, ({ deployment_id, deployment_name, expected_definition_revision }) => Boolean(deployment_id) === Boolean(deployment_name)
        ? "Choose one deployment ID or a new deployment name." : Boolean(deployment_id) !== Boolean(expected_definition_revision)
        ? "Provide the reviewed definition revision when promoting to an existing deployment." : undefined, async ({ run_id, expected_scope, confirm, ...input }) => {
        let request;
        try {
            request = await pinnedRequestOptions(ctx, expected_scope);
        }
        catch (error) {
            return fail(String(error), { outcome: "not_dispatched" });
        }
        const { operation_id, expected_commit, deployment_id, deployment_name } = input;
        const scope = reviewedScope(request.expectedContext);
        const checkBuild = clientToolCall(ctx.cfg.client.id, "yaaif_mcp_source_build_status", {
            run_id, promotion_operation_id: operation_id, expected_commit, expected_scope: scope,
            ...(deployment_id && { expected_release_id: deployment_id }), ...(deployment_name && { expected_release_name: deployment_name }),
        });
        const receipt = { run_id, operation_id, expected_commit, expected_scope: scope, next_calls: [checkBuild] };
        try {
            const result = await ctx.api.apiJSON("POST", `${buildPath(run_id)}/release`, input, { ...request, retryStaleSocket: false });
            if (!result.id || !uuid.safeParse(result.id).success || (deployment_id && result.id !== deployment_id) ||
                (deployment_name && result.name !== deployment_name) || result.managed_source_commit !== expected_commit ||
                result.operation_attempt?.operation_id !== operation_id) {
                return fail("The release response could not confirm the reviewed promotion. Check the saved operation before retrying.", { ...receipt, outcome: "unknown" });
            }
            return ok("Saved the reviewed source promotion.", { ...receipt, result,
                next_calls: [releaseStatusCall(result.id, expected_commit, scope, deployment_name, operation_id)] });
        }
        catch (error) {
            const saved = error instanceof ApiHttpError ? error.release : undefined;
            if (saved && saved.run_id === run_id && saved.operation_id === operation_id && saved.commit === expected_commit &&
                (!deployment_id || deployment_id === saved.deployment_id)) {
                return fail("The release was saved. Check the exact rollout before taking further action.", {
                    ...receipt, code: "release_saved_apply_failed", partial_success: true, completed_steps: ["save_release"], failed_step: "apply", ...saved,
                    next_calls: [releaseStatusCall(saved.deployment_id, saved.commit, scope, deployment_name, operation_id)],
                });
            }
            return fail(String(error), { ...receipt, outcome: writeOutcome(error),
                ...(error instanceof ApiHttpError && error.code && { code: error.code }) });
        }
    });
    server.registerTool("yaaif_mcp_source_preview_remove", {
        description: "Remove a completed run's HTTP test preview.",
        inputSchema: { run_id: uuid, confirm: z.literal(true), expected_scope: reviewedScopeSchema.optional() },
    }, async ({ run_id, expected_scope }) => request("DELETE", `${buildPath(run_id)}/preview`, undefined, expected_scope));
    server.registerTool("yaaif_mcp_source_test_package_status", {
        description: "Compare a stdio test build with its current registry archive and requested launch settings.",
        annotations: { readOnlyHint: true },
        inputSchema: { run_id: uuid, ...launchFields, expected_scope: reviewedScopeSchema.optional(), expected_package_id: z.string().trim().min(1).optional(),
            expected_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional() },
    }, async ({ run_id, interpreter, command_args, expected_package_id, expected_sha256, expected_scope }) => {
        try {
            const opts = await pinnedRequestOptions(ctx, expected_scope);
            const run = await ctx.api.apiJSON("GET", buildPath(run_id), undefined, opts);
            if (run.id !== run_id || run.runtime !== "stdio" || run.state !== "artifact_ready")
                return fail("The stdio build archive is unavailable.");
            const reviewed = reviewedArchive(run, requestedLaunch(interpreter, command_args));
            if (expected_sha256 && reviewed.sha256 !== expected_sha256) {
                return ok("The build archive changed since the publication attempt.", { run_id, expected_sha256, reviewed, state: "build_changed" });
            }
            try {
                const pkg = await resolvePackage(ctx.api, reviewed.tool_key, reviewed.version, opts);
                const observed = registryArchive(pkg, run.platform);
                const state = testArchiveState(reviewed, observed, expected_package_id);
                return ok("Read the current test package.", { run_id, reviewed, observed, expected_package_id, state });
            }
            catch (error) {
                if (!(error instanceof PackageNotFound))
                    throw error;
                return ok("The reviewed package is absent from the registry.", { run_id, reviewed, observed: null, expected_package_id, state: "package_missing" });
            }
        }
        catch (error) {
            return fail(String(error));
        }
    });
    async function lookupTestInstall(worker_id, operation_id, opts) {
        const query = new URLSearchParams({ worker_id, operation_id, limit: "1", include_filter_options: "false", progress_view: "summary" });
        const history = await ctx.api.controlPlaneJSON("GET", `/api/desktop/runs?${query}`, undefined, opts);
        return history.items.find(row => row.worker_id === worker_id && row.payload?.operation_id === operation_id);
    }
    server.registerTool("yaaif_mcp_source_test_install_status", {
        description: "Look up the worker run for a stdio test install, even after the registry package changes.",
        annotations: { readOnlyHint: true },
        inputSchema: { run_id: uuid, worker_id: z.string().trim().min(1), operation_id: uuid.optional(),
            expected_package_id: z.string().trim().min(1).optional(), expected_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
            expected_worker_run_id: z.string().trim().min(1).optional(), expected_scope: reviewedScopeSchema.optional(),
        },
    }, async ({ run_id, worker_id, operation_id = run_id, expected_package_id, expected_sha256, expected_worker_run_id, expected_scope }) => {
        try {
            const opts = await pinnedRequestOptions(ctx, expected_scope);
            const scope = { run_id, worker_id, operation_id };
            let row;
            if (expected_worker_run_id) {
                try {
                    row = await ctx.api.controlPlaneJSON("GET", `/api/desktop/runs/${encodeURIComponent(expected_worker_run_id)}?progress_view=summary`, undefined, opts);
                }
                catch (error) {
                    if (!(error instanceof ApiHttpError && error.status === 404))
                        throw error;
                }
            }
            else {
                row = await lookupTestInstall(worker_id, operation_id, opts);
            }
            if (!row)
                return ok("No worker run was found for this operation.", { ...scope, found: false, state: "not_found" });
            if (row.worker_id !== worker_id || row.payload?.operation_id !== operation_id) {
                return fail("Worker run belongs to a different worker or operation.", { ...scope, state: "mismatch" });
            }
            const job = packageRunSummary(row);
            if (!job?.run_id || job.dispatch_type !== TOOL_INSTALL_DISPATCH_TYPE || job.tool_key !== `mcp-preview-${run_id}` || job.version !== previewVersion) {
                return fail("This operation belongs to a different worker dispatch.", { ...scope, code: "operation_conflict" });
            }
            const dispatchDigest = typeof row.payload?.sha256 === "string" && /^[a-f0-9]{64}$/.test(row.payload.sha256) ? row.payload.sha256 : undefined;
            const receipt = { ...scope, found: true, job, dispatch_sha256: dispatchDigest };
            if ((expected_worker_run_id && job.run_id !== expected_worker_run_id) ||
                (expected_package_id && job.package_id !== expected_package_id) ||
                (expected_sha256 && dispatchDigest && dispatchDigest !== expected_sha256)) {
                return fail("Worker dispatch differs from the reviewed test package.", { ...receipt, state: "mismatch" });
            }
            if (job.status === "canceled")
                return ok("The worker run was canceled.", { ...receipt, state: "canceled" });
            if (job.skipped || row.result?.reason === "already_installed")
                return ok("Worker skipped the test install.", { ...receipt, state: "skipped" });
            if (job.status === "completed") {
                const actualVersion = row.result?.version;
                if (typeof actualVersion === "string" && actualVersion !== previewVersion) {
                    return fail("Worker reported a different installed version.", { ...receipt, state: "mismatch" });
                }
                const state = expected_package_id && expected_sha256 && dispatchDigest && actualVersion === previewVersion ? "confirmed" : "unverified";
                return ok("Read the completed test install.", { ...receipt, state });
            }
            return ok("Read the worker test install status.", { ...receipt, state: job.status === "failed" ? "failed" : "pending" });
        }
        catch (error) {
            return fail(String(error));
        }
    });
    server.registerTool("yaaif_mcp_source_install_test", {
        description: "Publish the stdio build's verified archive through YAAIF Package Registry and install on one explicitly selected test worker. Carries the project's launch settings and .env.example defaults. Settings without a default must be passed in settings.",
        inputSchema: {
            run_id: uuid, worker_id: z.string().trim().min(1), ...launchFields, confirm: z.literal(true),
            settings: z.record(z.string(), z.string()).optional()
                .describe("Values for this test, such as TOOL_ALLOWED_ROOT. Use an empty string to leave a setting blank. Never pass a secret."),
            operation_id: uuid.optional().describe("Defaults to the build run ID. Pass the original ID explicitly for a recovery lookup before reading the build."),
            expected_package_id: z.string().trim().min(1).optional(),
            expected_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(), expected_scope: reviewedScopeSchema.optional(),
        },
    }, async ({ run_id, worker_id, interpreter, command_args, settings, operation_id: requestedOperation, expected_package_id, expected_sha256, expected_scope }) => {
        const operation_id = requestedOperation ?? run_id;
        const scope = { run_id, worker_id, operation_id };
        const launch = requestedLaunch(interpreter, command_args);
        try {
            const opts = await pinnedRequestOptions(ctx, expected_scope);
            const statusCall = (packageId, digest, workerRunId) => clientToolCall(ctx.cfg.client.id, "yaaif_mcp_source_test_install_status", {
                ...scope, expected_scope: reviewedScope(opts.expectedContext),
                expected_package_id: packageId, expected_sha256: digest,
                ...(workerRunId && { expected_worker_run_id: workerRunId }),
            });
            if (requestedOperation) {
                const previous = await lookupTestInstall(worker_id, operation_id, opts);
                if (previous) {
                    const job = packageRunSummary(previous);
                    const payload = previous.payload;
                    const digest = typeof payload?.sha256 === "string" && /^[a-f0-9]{64}$/.test(payload.sha256) ? payload.sha256 : undefined;
                    if (!job?.run_id || job.dispatch_type !== TOOL_INSTALL_DISPATCH_TYPE || job.tool_key !== `mcp-preview-${run_id}` ||
                        job.version !== previewVersion || !job.package_id || !digest ||
                        (expected_package_id && job.package_id !== expected_package_id) || (expected_sha256 && digest !== expected_sha256) ||
                        (launch.interpreter !== undefined && (payload?.interpreter ?? "") !== launch.interpreter) ||
                        (launch.command_args !== undefined && JSON.stringify(payload?.command_args ?? []) !== JSON.stringify(launch.command_args))) {
                        return fail("The existing worker operation differs from the reviewed test install.", { ...scope, code: "operation_conflict" });
                    }
                    return ok("Recovered the accepted test install.", {
                        ...scope, package_id: job.package_id, dispatch: { run_id: job.run_id, replayed: true },
                        next_calls: [statusCall(job.package_id, digest, job.run_id)],
                    });
                }
            }
            const run = await ctx.api.apiJSON("GET", buildPath(run_id), undefined, opts);
            if (run.id !== run_id || run.runtime !== "stdio" || run.state !== "artifact_ready") {
                return fail("Build the stdio source and wait for artifact_ready.");
            }
            if (expected_sha256 && run.artifact_sha256 !== expected_sha256) {
                return fail("The build archive changed since review.", { ...scope, code: "artifact_conflict" });
            }
            let archive;
            try {
                archive = await buildArchive(ctx.api, run, opts);
            }
            catch (error) {
                return fail(`The package archive could not be used: ${String(error)}`);
            }
            const reviewed = reviewedArchive(run, launch);
            const { tool_key: toolKey, version } = reviewed;
            const packageStatus = (packageId) => clientToolCall(ctx.cfg.client.id, "yaaif_mcp_source_test_package_status", {
                run_id, ...launch, expected_scope: reviewedScope(opts.expectedContext), expected_sha256: reviewed.sha256, ...(packageId && { expected_package_id: packageId }),
            });
            const publicationFailure = (failed_step, error, package_id) => {
                const rejected = error instanceof ApiHttpError && [400, 401, 403, 404, 409, 422].includes(error.status);
                return fail("Test package publication stopped. Check the registry before retrying.", {
                    run_id, ...(package_id && { package_id }), failed_step, outcome: rejected ? "rejected" : "unknown", reviewed,
                    ...(error instanceof ApiHttpError && error.code && { code: error.code }),
                    next_calls: [packageStatus(package_id)],
                });
            };
            const lookup = () => resolvePackage(ctx.api, toolKey, version, opts);
            let pack;
            try {
                pack = await lookup();
            }
            catch (error) {
                if (!(error instanceof PackageNotFound))
                    throw error;
                if (expected_package_id)
                    return publicationFailure("create_package", error, expected_package_id);
                // Builds saved without a source project cannot be read back.
                const source = run.source_id ? await readSourcePackage(ctx.api, run, opts) : undefined;
                const configured = withSettings(source?.env_template ?? {}, settings);
                if (configured.undecided.length) {
                    return fail(`This tool needs a value for ${configured.undecided.join(", ")} before the test install. Ask the user, then pass settings.`, {
                        ...scope, code: "settings_required", settings_required: configured.undecided, env_template: configured.env_template, outcome: "not_dispatched",
                    });
                }
                try {
                    pack = await ctx.api.apiJSON("POST", "/api/desktop/tool-packages", {
                        tool_key: toolKey, version, display_name: `MCP test ${run.commit.slice(0, 12)}`, enabled: true,
                        auto_install: false, interpreter: interpreter ?? source?.interpreter ?? "", command_args: command_args ?? source?.command_args ?? [],
                        env_template: configured.env_template,
                        ...(source && { capabilities: source.capabilities, timeout_seconds: source.timeout_seconds }),
                        git_remote_url: run.remote_url, git_commit_sha: run.commit,
                    }, { ...opts, retryStaleSocket: false });
                }
                catch (createError) {
                    if (!(createError instanceof ApiHttpError) || createError.status !== 409)
                        return publicationFailure("create_package", createError);
                    try {
                        pack = await lookup();
                    }
                    catch (lookupError) {
                        return publicationFailure("create_package", lookupError);
                    }
                }
            }
            const changedSettings = Object.keys(settings ?? {}).filter(key => (pack.env_template?.[key] ?? "") !== settings[key]);
            if (changedSettings.length) {
                return fail(`This build's test package was saved with other values for ${changedSettings.join(", ")}. Start a new build run to test different settings.`, {
                    ...scope, package_id: pack.id, code: "settings_conflict", saved_settings: pack.env_template ?? {}, outcome: "not_dispatched",
                });
            }
            const packageId = pack.id;
            if (!packageId)
                return publicationFailure("create_package", new Error("Registry response missing package ID."));
            const pkgPath = `/api/desktop/tool-packages/${encodeURIComponent(packageId)}`;
            const conflict = (observed) => fail("The test package changed. Review the registry entry before installing.", {
                code: "artifact_conflict", package_id: pack.id, run_id, platform: run.platform, expected_sha256: run.artifact_sha256,
                reviewed, observed, next_calls: [packageStatus(packageId)],
            });
            const inspect = (pkg) => testArchiveState(reviewed, registryArchive(pkg, run.platform), packageId);
            const state = inspect(pack);
            if (expected_package_id && expected_package_id !== packageId)
                return conflict(registryArchive(pack, run.platform));
            if (state !== "matching" && state !== "awaiting_upload")
                return conflict(registryArchive(pack, run.platform));
            if (state === "awaiting_upload") {
                try {
                    await writePackageArtifact(ctx.api, packageId, pack.revision, version, "absent", { platform: run.platform, archive_format: run.archive_format, entrypoint: run.entrypoint, arch: run.arch }, { filename: run.artifact_name, body: archive, contentType: "application/octet-stream" }, opts);
                }
                catch (error) {
                    if (!(error instanceof ApiHttpError) || error.status !== 409)
                        return publicationFailure("upload_artifact", error, packageId);
                    try {
                        const current = await ctx.api.apiJSON("GET", pkgPath, undefined, opts);
                        if (inspect(current) !== "matching")
                            return conflict(registryArchive(current, run.platform));
                    }
                    catch (lookupError) {
                        return publicationFailure("upload_artifact", lookupError, packageId);
                    }
                }
            }
            const launchReview = packageLaunchReview(pack);
            let dispatch;
            try {
                dispatch = await ctx.api.controlPlaneJSON("POST", `${pkgPath}/install-reviewed-operation`, {
                    ...launchReview, worker_id, operation_id, platform: run.platform, expected_sha256: run.artifact_sha256,
                    expected_entrypoint: run.entrypoint, expected_archive_format: run.archive_format, expected_version: version,
                }, { ...opts, retryStaleSocket: false });
                if (!dispatch?.run_id?.trim())
                    throw new Error("The control plane returned no worker run ID.");
            }
            catch (error) {
                if (error instanceof ApiHttpError && error.code === "artifact_conflict") {
                    const actual = dispatchArchive.safeParse(error.observedArtifact);
                    if (actual.success)
                        return conflict(actual.data);
                    // Older control planes return only the conflict code.
                    try {
                        return conflict(registryArchive(await ctx.api.apiJSON("GET", pkgPath, undefined, opts), run.platform));
                    }
                    catch {
                        return conflict(null);
                    }
                }
                const rejected = error instanceof ApiHttpError && [400, 401, 403, 404, 409, 422].includes(error.status);
                return fail("Check the worker run before retrying the test install.", {
                    ...scope, package_id: packageId, failed_step: "dispatch", outcome: rejected ? "rejected" : "unknown",
                    ...(error instanceof ApiHttpError && error.code && { code: error.code }),
                    next_calls: [statusCall(packageId, reviewed.sha256)],
                });
            }
            return ok(dispatch.replayed ? "Recovered the accepted test install." : "Queued the MCP test package on the selected worker.", { ...scope, package_id: pack.id, commit: run.commit, dispatch, next_calls: [statusCall(packageId, reviewed.sha256, dispatch.run_id)] });
        }
        catch (error) {
            return fail(String(error));
        }
    });
    function writeOutcome(error) {
        return error instanceof ApiContextChangedError ? "not_dispatched"
            : error instanceof ApiHttpError && error.status < 500 && error.status !== 408 ? "rejected" : "unknown";
    }
    async function writeWithRecovery(path, input, expected, statusTool, identity, message, matches, headers) {
        let pinned;
        try {
            pinned = await pinnedRequestOptions(ctx, expected);
        }
        catch (error) {
            return fail(String(error), { outcome: "not_dispatched" });
        }
        const scope = reviewedScope(pinned.expectedContext);
        const receipt = { ...identity, expected_scope: scope, next_calls: [clientToolCall(ctx.cfg.client.id, statusTool, { ...identity, expected_scope: scope })] };
        try {
            const result = await ctx.api.apiJSON("POST", path, input, { ...pinned, retryStaleSocket: false, ...(headers && { headers }) });
            if (!matches(result))
                return fail("The response could not confirm this request. Check its scoped receipt.", { ...receipt, outcome: "unknown" });
            return ok(message, { ...receipt, result });
        }
        catch (error) {
            return fail(String(error), { ...receipt, outcome: writeOutcome(error) });
        }
    }
    async function request(method, path, input, expected) {
        try {
            const pinned = await pinnedRequestOptions(ctx, expected);
            const result = await ctx.api.apiJSON(method, path, input, { ...pinned, retryStaleSocket: method === "GET" });
            return ok("MCP source operation completed.", { result, expected_scope: reviewedScope(pinned.expectedContext) });
        }
        catch (error) {
            return fail(String(error));
        }
    }
    async function change(action, args, expected, reviewed) {
        const { source_id, edits, change_id, ...input } = args;
        const body = {
            ...input,
            change_id,
            ...reviewed,
            edits: edits?.map((edit) => ({
                path: edit.path, executable: edit.executable,
                content_base64: edit.delete ? null : edit.content_base64 ?? Buffer.from(edit.text ?? "", "utf8").toString("base64"),
            })),
        };
        if (!reviewed)
            return request("POST", `${projectPath(source_id)}/${action}`, body, expected);
        let pinned;
        try {
            pinned = await pinnedRequestOptions(ctx, expected);
        }
        catch (error) {
            return fail(String(error), { outcome: "not_dispatched" });
        }
        const scope = reviewedScope(pinned.expectedContext);
        const reviewBranch = reviewed.reviewed_branch === `yaaif/${source_id}/${change_id}`;
        const check = clientToolCall(ctx.cfg.client.id, "yaaif_mcp_source_read", {
            source_id, expected_scope: scope, expected_commit: reviewed.expected_commit,
            expected_branch: reviewed.reviewed_branch,
            ...(reviewBranch ? { change_id, view: "review" } : { view: "history" }),
        });
        const receipt = { source_id, change_id, expected_scope: scope, expected_commit: reviewed.expected_commit, next_calls: [check] };
        try {
            const result = await ctx.api.apiJSON("POST", `${projectPath(source_id)}/push`, body, { ...pinned, retryStaleSocket: false });
            if (result.commit !== reviewed.expected_commit || result.branch !== reviewed.reviewed_branch) {
                return fail("The publication response did not confirm the reviewed branch and commit.", { ...receipt, outcome: "unknown" });
            }
            return ok("Pushed the reviewed source commit.", { result, ...receipt,
                ...(result.review_error && { partial_success: true, completed_steps: ["push"], failed_step: "open_review" }) });
        }
        catch (error) {
            const rejected = error instanceof ApiHttpError && error.status < 500 && error.status !== 408;
            const outcome = error instanceof ApiContextChangedError ? "not_dispatched" : rejected ? "rejected" : "unknown";
            return fail(String(error), { ...receipt, outcome });
        }
    }
}
