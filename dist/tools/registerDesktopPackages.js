import { packageLaunchReview, listPackages, resolvePackage, PackageNotFound, writePackageArtifact } from "../lib/packageRegistry.js";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { pinnedRequestOptions, reviewedScope, reviewedScopeSchema } from "./ctx.js";
import { ApiHttpError } from "../client/http.js";
import { registerCheckedTool } from "./toolRegistry.js";
import { clientToolCall } from "./opencodeRouters.js";
import { fail, ok } from "./helpers.js";
import { clampCatalogLimit, nextPageOffset } from "../lib/catalogLimits.js";
import { buildToolPackageArchive, inspectCommandMcpCodebase, normalizeToolPackagePlatform, } from "../lib/toolPackageInspect.js";
import { collectWorkerIds, summarizeWorkerPackage, packageRunSummary, TOOL_INSTALL_DISPATCH_TYPE, TOOL_INSTALL_SKILL_ID, TOOL_REMOVE_DISPATCH_TYPE, TOOL_REMOVE_SKILL_ID, } from "../lib/toolPackageWorker.js";
const packageSelector = {
    package_id: z.string().describe("Package UUID or exact tool_key."),
    package_version: z.string().trim().min(1).optional().describe("Existing registry version to select when an exact key has multiple versions."),
};
const registryRevision = z.number().int().positive().optional().describe("Revision from the reviewed registry package.");
const registryReview = {
    expected_revision: registryRevision,
    expected_package_id: z.guid().optional().describe("Reviewed UUID. Required with expected_revision when selecting by tool key."),
};
function validateRegistryReview(args) {
    if (args.expected_package_id && args.expected_revision === undefined)
        return "Pass expected_revision with expected_package_id.";
    if (args.expected_revision !== undefined && !args.expected_package_id && !z.guid().safeParse(args.package_id).success) {
        return "Select the reviewed UUID as package_id or pass expected_package_id with a tool key.";
    }
}
function revisionPath(pkg, selector, reviewed, reviewedId) {
    if (reviewed !== undefined && (reviewedId ?? selector).trim().toLowerCase() !== pkg.id?.toLowerCase()) {
        throw new ApiHttpError("Refresh the package and use its reviewed UUID and revision.", 409);
    }
    if (reviewed !== undefined && reviewed !== pkg.revision) {
        throw new ApiHttpError("Registry revision changed.", 409);
    }
    const revision = pkg.revision;
    if (!revision || !Number.isSafeInteger(revision) || revision < 1) {
        throw new Error("The registry did not return a package revision. Refresh before changing the package.");
    }
    return `/api/desktop/tool-packages/${encodeURIComponent(String(pkg.id))}/revisions/${revision}`;
}
function registryWriteFailure(ctx, error, id, version) {
    if (id && error instanceof ApiHttpError && error.status === 409) {
        return fail("Registry write conflicted. Refresh and review the package.", {
            code: "registry_conflict",
            next_calls: [clientToolCall(ctx.cfg.client.id, "yaaif_desktop_tool_package_get", { package_id: id, ...(version && { package_version: version }) })],
        });
    }
    return fail(String(error));
}
const reviewedPackage = z.object({
    tool_key: z.string().optional(),
    id: z.string().min(1),
    version: z.string().min(1),
    env_template: z.record(z.string(), z.string()).nullable(),
    capabilities: z.array(z.string()).nullable(),
    timeout_seconds: z.number().int().nonnegative(),
    interpreter: z.string(),
    command_args: z.array(z.string()).nullable(),
    artifacts: z.array(z.object({
        platform: z.string(), entrypoint: z.string(), archive_format: z.string(), sha256: z.string(),
    })).min(1),
}).describe("Pass the package returned by tool_package_get to pin a review made before this call.");
const installPlatform = z.enum(["windows", "macos", "linux"]);
const reviewedWorkerPlatforms = z.record(z.string(), installPlatform).optional().describe("Reuse the worker_platforms from the original batch with its reviewed package and operation ID.");
const inspectFields = {
    source_dir: z.string().describe("Absolute path to a command/stdio MCP codebase."),
    platform: z.enum(["windows", "macos", "linux"]).optional(),
    artifact_path: z.string().optional().describe("Optional prebuilt archive or executable (zip/tar.gz/exe/js)."),
    tool_key: z.string().optional(),
    version: z.string().optional(),
    display_name: z.string().optional(),
    description: z.string().optional(),
    interpreter: z.string().optional(),
    command_args: z.array(z.string()).optional(),
    env_template: z.record(z.string(), z.string()).optional(),
    capabilities: z.array(z.string()).optional(),
    timeout_seconds: z.number().optional(),
    entrypoint: z.string().optional(),
    git_remote_url: z.string().optional().describe("Optional remote git URL for this package version."),
    git_commit_sha: z.string().optional().describe("Optional git commit SHA for this package version."),
};
function inspectInputFromArgs(args) {
    return inspectCommandMcpCodebase(args);
}
function launchBody(inspected, enabled, provenance) {
    const body = {
        tool_key: inspected.launch.tool_key,
        version: inspected.launch.version,
        display_name: inspected.launch.display_name,
        description: inspected.launch.description,
        interpreter: inspected.launch.interpreter,
        command_args: inspected.launch.command_args,
        env_template: inspected.launch.env_template,
        capabilities: inspected.launch.capabilities,
        timeout_seconds: inspected.launch.timeout_seconds,
    };
    if (enabled !== undefined)
        body.enabled = enabled;
    const gitRemote = provenance?.git_remote_url?.trim() || inspected.launch.git_remote_url?.trim();
    const gitCommit = provenance?.git_commit_sha?.trim() || inspected.launch.git_commit_sha?.trim();
    if (gitRemote)
        body.git_remote_url = gitRemote;
    if (gitCommit)
        body.git_commit_sha = gitCommit;
    return body;
}
async function uploadArtifact(ctx, packageId, archive, previousSha256, version, revision, opts) {
    const artifact = await writePackageArtifact(ctx.api, packageId, revision, version, previousSha256, { platform: archive.platform, archive_format: archive.archive_format, entrypoint: archive.entrypoint }, { filename: archive.file_name, body: archive.buffer, contentType: archive.content_type }, opts);
    return { artifact, archive: { file_name: archive.file_name, size_bytes: archive.buffer.length, file_count: archive.file_count, platform: archive.platform, entrypoint: archive.entrypoint } };
}
async function reviewedInstallBody(ctx, pkg, workerId, selectedPlatform, request) {
    let platform = selectedPlatform;
    if (!platform) {
        const params = new URLSearchParams({ ids: workerId, limit: "1" });
        const page = await ctx.api.controlPlaneJSON("GET", `/api/desktop/workers?${params}`, undefined, request);
        platform = normalizeToolPackagePlatform(page.items?.find(worker => worker.id === workerId)?.platform);
        if (!platform)
            throw new Error(`Cannot determine the platform for worker ${workerId}.`);
    }
    const artifacts = pkg.artifacts?.filter(artifact => artifact.platform === platform) ?? [];
    const [artifact] = artifacts;
    if (artifacts.length !== 1 || !pkg.version || !artifact.entrypoint || !artifact.archive_format ||
        !/^[a-f0-9]{64}$/i.test(artifact.sha256 ?? "")) {
        throw new Error(`Review a complete ${platform} archive for package ${pkg.id} before installing.`);
    }
    return { ...packageLaunchReview(pkg), platform, expected_version: pkg.version, expected_sha256: artifact.sha256,
        expected_entrypoint: artifact.entrypoint, expected_archive_format: artifact.archive_format };
}
async function priorPackageOperation(ctx, workerId, operationId, request) {
    const query = new URLSearchParams({ worker_id: workerId, operation_id: operationId, limit: "1", include_filter_options: "false", progress_view: "summary" });
    const history = await ctx.api.controlPlaneJSON("GET", `/api/desktop/runs?${query}`, undefined, request);
    if (!Array.isArray(history?.items))
        throw new Error("Could not read the prior worker operation.");
    return history.items.find(row => row.worker_id === workerId && row.payload?.operation_id === operationId);
}
async function enqueueWorkerJobs(ctx, args, action) {
    const operation_id = args.operation_id ?? randomUUID();
    const workerIds = collectWorkerIds(args.worker_id, args.worker_ids);
    if (workerIds.length === 0)
        return fail("worker_id or worker_ids is required");
    const request = await pinnedRequestOptions(ctx, args.expected_scope);
    const expected_scope = reviewedScope(request.expectedContext);
    const review = args.reviewed_package;
    const removing = action === "uninstall";
    const selector = args.package_id.trim().toLowerCase();
    const uuid = z.guid().safeParse(selector).success;
    const pinnedReview = review && (selector === review.id.toLowerCase() || (!uuid && selector === review.tool_key?.toLowerCase()));
    const pinnedRemoval = removing && uuid && args.tool_key && args.version && args.operation_id;
    let current;
    if (pinnedReview) {
        current = review;
    }
    else if (pinnedRemoval) {
        current = { id: selector, version: args.version, tool_key: args.tool_key };
    }
    else {
        current = await resolvePackage(ctx.api, args.package_id, args.package_version ?? review?.version, request);
    }
    if ((review && (current.id !== review.id || current.version !== review.version)) ||
        (args.package_version && current.version !== args.package_version)) {
        return fail("The reviewed package ID and version must match the selected registry entry.");
    }
    if (args.worker_platforms && (!pinnedReview || !args.operation_id ||
        (args.platform && Object.values(args.worker_platforms).some(platform => platform !== args.platform)))) {
        return fail("Reuse the original operation ID, reviewed package, and worker platforms together.");
    }
    const toolKey = current.tool_key?.trim();
    const body = {};
    if (removing) {
        if (!toolKey)
            return fail("Selected package has no tool_key");
        if (args.tool_key !== undefined && args.tool_key.trim().toLowerCase() !== toolKey.toLowerCase()) {
            return fail(`tool_key must match the selected registry package (${toolKey})`);
        }
        // Older control planes reject this selector before queuing a broad removal.
        body.reviewed_tool_key = toolKey;
        const version = current.version?.trim();
        if (!version || (args.version !== undefined && args.version.trim() !== version)) {
            return fail("Uninstall requires the exact version of the selected registry package.");
        }
        body.version = version;
    }
    const path = `/api/desktop/tool-packages/${encodeURIComponent(String(current.id))}/${removing ? "remove-reviewed-operation" : "install-reviewed-operation"}`;
    const jobs = [];
    const selections = new Map();
    const preparationErrors = new Map();
    // Capture the platform for outstanding workers before dispatching the first job.
    // A reviewed choice goes straight to the operation endpoint, which checks accepted runs before reading the registry.
    if (!removing)
        for (const worker_id of workerIds) {
            try {
                const pinned = args.worker_platforms && Object.hasOwn(args.worker_platforms, worker_id) ? args.worker_platforms[worker_id] : undefined;
                let platform = pinned ?? args.platform;
                if (!platform && args.operation_id) {
                    const original = await priorPackageOperation(ctx, worker_id, operation_id, request);
                    if (original) {
                        const saved = packageRunSummary(original);
                        platform = normalizeToolPackagePlatform(saved?.platform);
                        if (!platform || saved?.dispatch_type !== TOOL_INSTALL_DISPATCH_TYPE || saved.package_id !== current.id || saved.version !== current.version) {
                            throw new ApiHttpError("Operation ID belongs to a different reviewed dispatch.", 409, { error_code: "operation_conflict" });
                        }
                    }
                }
                selections.set(worker_id, await reviewedInstallBody(ctx, review ?? current, worker_id, platform, request));
            }
            catch (error) {
                preparationErrors.set(worker_id, error);
            }
        }
    const worker_platforms = Object.fromEntries([...selections].map(([worker, selection]) => [worker, selection.platform]));
    let removalRegistryChecked = false;
    for (const [index, worker_id] of workerIds.entries()) {
        let attempted = false;
        try {
            if (pinnedRemoval && !removalRegistryChecked) {
                const prior = await priorPackageOperation(ctx, worker_id, operation_id, request);
                if (prior) {
                    const saved = packageRunSummary(prior);
                    if (!saved?.run_id || saved.dispatch_type !== TOOL_REMOVE_DISPATCH_TYPE || saved.package_id !== current.id ||
                        saved.tool_key !== toolKey || saved.version !== current.version) {
                        throw new ApiHttpError("Operation ID belongs to a different reviewed dispatch.", 409, { error_code: "operation_conflict" });
                    }
                    jobs.push({ worker_id, run_id: saved.run_id, result: { run_id: saved.run_id, status: saved.status, replayed: true } });
                    continue;
                }
                const pkg = await resolvePackage(ctx.api, args.package_id, current.version, request);
                if (pkg.tool_key?.toLowerCase() !== toolKey?.toLowerCase())
                    throw new Error("Reviewed uninstall tool key differs from registry.");
                removalRegistryChecked = true;
            }
            if (preparationErrors.has(worker_id))
                throw preparationErrors.get(worker_id);
            const selector = removing ? body : selections.get(worker_id);
            attempted = true;
            const result = await ctx.api.controlPlaneJSON("POST", path, { worker_id, operation_id, ...selector }, { ...request, retryStaleSocket: false });
            if (!result?.run_id?.trim())
                throw new Error("The control plane returned no run ID for this dispatch.");
            jobs.push({ worker_id, run_id: result.run_id, result });
        }
        catch (error) {
            const status = error instanceof ApiHttpError ? error.status : undefined;
            const rejected = status !== undefined && [400, 401, 403, 404, 409, 422].includes(status);
            const conflict = error instanceof ApiHttpError && error.code === "artifact_conflict";
            return fail(`Queued ${action} on ${jobs.length} of ${workerIds.length} workers. Dispatch stopped at ${worker_id}.`, {
                action, operation_id, expected_scope, package: current, jobs, partial_success: jobs.length > 0,
                ...(!removing && { worker_platforms }),
                ...(error instanceof ApiHttpError && (conflict || error.code === "operation_conflict") && { code: error.code }),
                failed_worker: { worker_id, outcome: !attempted ? "not_dispatched" : rejected ? "rejected" : "unknown", http_status: status, detail: String(error).slice(0, 300) },
                unattempted_worker_ids: workerIds.slice(index + 1),
                next_calls: [clientToolCall(ctx.cfg.client.id, "yaaif_desktop_tool_package_run_history", {
                        worker_id, operation_id, expected_scope, package_id: current.id, dispatch_type: removing ? TOOL_REMOVE_DISPATCH_TYPE : TOOL_INSTALL_DISPATCH_TYPE,
                    }), ...(conflict ? [clientToolCall(ctx.cfg.client.id, "yaaif_desktop_tool_package_get", { package_id: current.id, expected_scope })] : [])],
                ...(!conflict && !(error instanceof ApiHttpError && error.code === "operation_conflict") && { retry_dispatch: clientToolCall(ctx.cfg.client.id, `yaaif_desktop_tool_package_${action}`, {
                        operation_id, expected_scope, package_id: current.id, package_version: current.version,
                        worker_ids: workerIds.slice(index),
                        ...(removing ? { tool_key: toolKey, version: body.version } : { reviewed_package: current, worker_platforms, ...(args.platform && { platform: args.platform }) }),
                    }) }),
                hint: "Keep the queued run IDs. Check the failed worker's run history before retrying it. Resume only outstanding workers.",
            });
        }
    }
    const recovered = jobs.filter(job => job.result.replayed).length;
    const summary = recovered ? `Recovered ${recovered} accepted ${action} run(s) and queued ${jobs.length - recovered} new run(s).`
        : `Queued ${action} of ${toolKey || current.id} on ${jobs.length} worker(s).`;
    return ok(summary, { action, operation_id, expected_scope, package: current, jobs, ...(!removing && { worker_platforms }) });
}
async function desktopPages(ctx, path, params, maxRows, request) {
    const items = [];
    let offset = 0;
    try {
        while (items.length < maxRows) {
            const limit = Math.min(200, maxRows - items.length);
            params.set("limit", String(limit));
            if (offset)
                params.set("offset", String(offset));
            const page = await ctx.api.controlPlaneJSON("GET", `${path}?${params}`, undefined, request);
            if (!Array.isArray(page.items))
                throw new Error("Invalid desktop list response");
            items.push(...page.items.slice(0, limit));
            const next = nextPageOffset(page.pagination, offset, page.items.length, limit);
            if (next === null && page.items.length <= limit)
                return { items, incomplete: "" };
            if (next === null)
                break;
            offset = next;
        }
        return { items, incomplete: "Row limit reached" };
    }
    catch (error) {
        return { items, incomplete: String(error).slice(0, 300) };
    }
}
async function workerHistory(ctx, limit, request, workerId) {
    const load = (skill_id, dispatch_type) => {
        const params = new URLSearchParams({ skill_id, dispatch_type, include_filter_options: "false" });
        if (workerId)
            params.set("worker_id", workerId);
        return desktopPages(ctx, "/api/desktop/runs", params, limit, request);
    };
    const [install, remove] = await Promise.all([
        load(TOOL_INSTALL_SKILL_ID, TOOL_INSTALL_DISPATCH_TYPE),
        load(TOOL_REMOVE_SKILL_ID, TOOL_REMOVE_DISPATCH_TYPE),
    ]);
    return { runs: [...install.items, ...remove.items], incomplete: install.incomplete || remove.incomplete };
}
/**
 * Desktop Package Registry for command/stdio MCP servers (Admin UI Catalog → Desktop tools).
 * HTTP MCP servers still use yaaif_mcp_deployment_*.
 */
export function registerDesktopPackageTools(server, ctx) {
    server.registerTool("yaaif_desktop_tool_packages_list", {
        description: "List command-based MCP tool packages in the tenant Package Registry (api-server /api/desktop/tool-packages).",
        inputSchema: { q: z.string().optional(), limit: z.number().optional() },
    }, async ({ q, limit }) => {
        try {
            return ok("Listed desktop tool packages.", { result: await listPackages(ctx.api, q, limit) });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_desktop_tool_package_get", {
        description: "Get one desktop tool package by id (UUID) or tool_key (e.g. sap-gui.mcp).",
        inputSchema: { ...packageSelector, expected_scope: reviewedScopeSchema.optional() },
    }, async ({ package_id, package_version, expected_scope }) => {
        try {
            const request = await pinnedRequestOptions(ctx, expected_scope);
            return ok("Fetched desktop tool package.", {
                package: await resolvePackage(ctx.api, package_id, package_version, request), expected_scope: reviewedScope(request.expectedContext),
            });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_desktop_tool_package_inspect", {
        description: "Inspect a local command/stdio MCP codebase and propose Package Registry metadata + archive plan. Does not upload. Reads optional yaaif-tool-package.json.",
        inputSchema: inspectFields,
    }, async (args) => {
        try {
            const inspected = inspectInputFromArgs(args);
            return ok(`Inspected command MCP at ${inspected.source_dir}.`, { inspected });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    registerCheckedTool(server, "yaaif_desktop_tool_package_publish", {
        description: "Add or update a Package Registry entry from a local command/stdio MCP codebase: infer launch contract, zip source or wrap dist exe, create/update the package, upload the platform artifact. Use mode=add (fail if exists), update (fail if missing), or upsert (default).",
        inputSchema: {
            ...inspectFields,
            mode: z.enum(["add", "update", "upsert"]).optional(),
            ...packageSelector,
            package_id: packageSelector.package_id.optional(),
            ...registryReview,
            enabled: z.boolean().optional(),
            skip_artifact: z.boolean().optional().describe("Update metadata only; do not zip/upload an archive."),
        },
    }, validateRegistryReview, async (args) => {
        try {
            const request = await pinnedRequestOptions(ctx);
            const mode = args.mode || "upsert";
            const inspected = inspectInputFromArgs(args);
            if (!normalizeToolPackagePlatform(inspected.artifact.platform)) {
                return fail("platform must be windows, macos, or linux");
            }
            let existing = null;
            const selector = args.package_id ?? inspected.launch.tool_key;
            try {
                existing = await resolvePackage(ctx.api, selector, args.package_version, request);
            }
            catch (error) {
                const canCreate = args.package_id === undefined && args.package_version === undefined && mode !== "update";
                if (!(error instanceof PackageNotFound) || !canCreate)
                    throw error;
            }
            if ((args.expected_revision || args.expected_package_id) && !existing)
                return fail("The reviewed package no longer exists.");
            if (mode === "add" && existing?.id) {
                return fail(`package already exists for tool_key ${existing.tool_key} (${existing.id})`);
            }
            const archive = args.skip_artifact ? undefined : buildToolPackageArchive(inspected);
            let pkg;
            let action;
            if (existing?.id) {
                const body = launchBody(inspected, args.enabled);
                delete body.tool_key;
                try {
                    pkg = await ctx.api.apiJSON("PUT", revisionPath(existing, selector, args.expected_revision, args.expected_package_id), body, { ...request, retryStaleSocket: false });
                }
                catch (error) {
                    return registryWriteFailure(ctx, error, existing.id);
                }
                action = "updated";
            }
            else {
                pkg = await ctx.api.apiJSON("POST", "/api/desktop/tool-packages", launchBody(inspected, args.enabled), { ...request, retryStaleSocket: false });
                action = "created";
            }
            const packageId = String(pkg.id || existing?.id || "");
            const completed_steps = [action === "created" ? "create" : "update"];
            const version = pkg.version || inspected.launch.version;
            const savedSelector = { package_id: packageId || inspected.launch.tool_key, package_version: version };
            const refresh = clientToolCall(ctx.cfg.client.id, "yaaif_desktop_tool_package_get", savedSelector);
            const savedRevision = pkg.revision;
            const receipt = { action, expected_revision: savedRevision, package_id: packageId, package_version: version, completed_steps };
            if (!packageId) {
                return fail("Package metadata was saved without a returned UUID. Look up the registry entry before continuing.", {
                    ...receipt, failed_step: "resolve_package_id", next_calls: [refresh],
                });
            }
            let uploaded;
            if (archive) {
                if (!savedRevision || !Number.isSafeInteger(savedRevision) || savedRevision < 1) {
                    return fail("Metadata was saved without a valid registry revision. Review the package before uploading.", {
                        ...receipt, failed_step: "upload", next_calls: [refresh],
                    });
                }
                const previousSha256 = existing?.artifacts?.find(item => item.platform === archive.platform)?.sha256 ?? "absent";
                try {
                    uploaded = await uploadArtifact(ctx, packageId, archive, previousSha256, version, savedRevision, request);
                    completed_steps.push("upload");
                }
                catch (error) {
                    if (error instanceof ApiHttpError && error.status === 409) {
                        return fail("Package metadata was saved. Review the conflicting registry archive before publishing again.", {
                            ...receipt, code: "artifact_conflict", failed_step: "upload", next_calls: [refresh],
                        });
                    }
                    const expectedSha256 = createHash("sha256").update(archive.buffer).digest("hex");
                    const retry = clientToolCall(ctx.cfg.client.id, "yaaif_desktop_tool_package_upload_artifact", {
                        ...savedSelector, expected_revision: savedRevision, archive_format: archive.archive_format,
                        previous_sha256: previousSha256, source_dir: inspected.source_dir, artifact_path: inspected.artifact.wrap_file,
                        platform: archive.platform, entrypoint: archive.entrypoint,
                        expected_sha256: expectedSha256,
                    });
                    return fail("Package metadata was saved. Check the registry archive digest before resuming the upload.", {
                        ...receipt, failed_step: "upload", expected_sha256: expectedSha256, platform: archive.platform,
                        detail: String(error).slice(0, 300), next_calls: [refresh], resume_upload: retry,
                    });
                }
            }
            let refreshed;
            try {
                refreshed = await ctx.api.apiJSON("GET", `/api/desktop/tool-packages/${encodeURIComponent(packageId)}`, undefined, request);
                completed_steps.push("refresh");
            }
            catch (error) {
                return fail("Package writes completed. Retry the registry read.", {
                    ...receipt, failed_step: "refresh", upload: uploaded, detail: String(error).slice(0, 300), next_calls: [refresh],
                });
            }
            return ok(action === "created"
                ? `Created desktop tool package ${inspected.launch.tool_key}.`
                : `Updated desktop tool package ${inspected.launch.tool_key}.`, {
                ...receipt,
                package: refreshed,
                inspected,
                upload: uploaded,
                warnings: inspected.warnings,
            });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_desktop_tool_package_upload_artifact", {
        description: "Resume the archive upload from a publish receipt using its saved package UUID, revision, version and archive digest.",
        inputSchema: {
            package_id: z.guid(), package_version: z.string().min(1),
            source_dir: inspectFields.source_dir, artifact_path: inspectFields.artifact_path,
            platform: z.enum(["windows", "macos", "linux"]), entrypoint: z.string(),
            previous_sha256: z.union([z.literal("absent"), z.string().regex(/^[0-9a-f]{64}$/)]).optional()
                .describe("Digest of the previous registry archive, or absent for a first upload."),
            expected_revision: registryRevision,
            archive_format: z.string().min(1).optional(),
            expected_sha256: z.string().regex(/^[0-9a-f]{64}$/),
        },
    }, async ({ package_id, package_version, expected_sha256, previous_sha256, expected_revision, archive_format, ...input }) => {
        const conflict = () => fail("The package revision or archive no longer matches the receipt. Review the current package before publishing again.", {
            code: "artifact_conflict", package_id, package_version, expected_revision, platform: input.platform, previous_sha256,
            next_calls: [clientToolCall(ctx.cfg.client.id, "yaaif_desktop_tool_package_get", { package_id, package_version })],
        });
        try {
            const request = await pinnedRequestOptions(ctx);
            const pkg = await resolvePackage(ctx.api, package_id, package_version, request);
            const present = pkg.artifacts?.find(item => item.platform === input.platform);
            const sameRevision = pkg.revision === expected_revision;
            // A single revision advance proves delivery only if the archive changed to the reviewed digest.
            const delivered = expected_revision !== undefined && pkg.revision === expected_revision + 1 &&
                previous_sha256 !== undefined && previous_sha256 !== expected_sha256;
            if (present && present.entrypoint === input.entrypoint && present.sha256 === expected_sha256 &&
                (!archive_format || present.archive_format === archive_format) &&
                (expected_revision === undefined || sameRevision || delivered)) {
                return ok("The registry already contains this archive.", { package_id, package_version, already_uploaded: true, artifact: present });
            }
            if (!expected_revision || !sameRevision || !previous_sha256 || (present ? present.sha256 : "absent") !== previous_sha256)
                return conflict();
            const inspected = inspectInputFromArgs({ ...input, tool_key: pkg.tool_key, version: package_version });
            const archive = buildToolPackageArchive(inspected);
            if ((archive_format && archive.archive_format !== archive_format) || archive.entrypoint !== input.entrypoint || createHash("sha256").update(archive.buffer).digest("hex") !== expected_sha256) {
                return fail("The local archive differs from the publish receipt. Review the source before publishing it.");
            }
            let upload;
            try {
                upload = await uploadArtifact(ctx, package_id, archive, previous_sha256, package_version, expected_revision, request);
            }
            catch (error) {
                if (error instanceof ApiHttpError && error.status === 409)
                    return conflict();
                return fail("Check the registry archive digest before resuming the upload.", {
                    package_id, package_version, platform: input.platform, expected_sha256, detail: String(error).slice(0, 300),
                    next_calls: [clientToolCall(ctx.cfg.client.id, "yaaif_desktop_tool_package_get", { package_id, package_version })],
                });
            }
            return ok("Uploaded the package archive.", { package_id, package_version, already_uploaded: false, upload });
        }
        catch (error) {
            if (error instanceof ApiHttpError && error.status === 409)
                return conflict();
            return fail(String(error));
        }
    });
    registerCheckedTool(server, "yaaif_desktop_tool_package_update", {
        description: "Update Package Registry metadata for an existing command MCP package (no local codebase required). To refresh the archive from source, use yaaif_desktop_tool_package_publish mode=update.",
        inputSchema: {
            ...packageSelector,
            ...registryReview,
            version: z.string().optional(),
            display_name: z.string().optional(),
            description: z.string().optional(),
            interpreter: z.string().optional(),
            command_args: z.array(z.string()).optional(),
            env_template: z.record(z.string(), z.string()).optional(),
            capabilities: z.array(z.string()).optional(),
            timeout_seconds: z.number().optional(),
            enabled: z.boolean().optional(),
            git_remote_url: z.string().optional(),
            git_commit_sha: z.string().optional(),
        },
    }, validateRegistryReview, async (args) => {
        try {
            const request = await pinnedRequestOptions(ctx);
            const current = await resolvePackage(ctx.api, args.package_id, args.package_version, request);
            const body = {};
            if (args.version !== undefined)
                body.version = args.version;
            if (args.display_name !== undefined)
                body.display_name = args.display_name;
            if (args.description !== undefined)
                body.description = args.description;
            if (args.interpreter !== undefined)
                body.interpreter = args.interpreter;
            if (args.command_args !== undefined)
                body.command_args = args.command_args;
            if (args.env_template !== undefined)
                body.env_template = args.env_template;
            if (args.capabilities !== undefined)
                body.capabilities = args.capabilities;
            if (args.timeout_seconds !== undefined)
                body.timeout_seconds = args.timeout_seconds;
            if (args.enabled !== undefined)
                body.enabled = args.enabled;
            if (args.git_remote_url !== undefined)
                body.git_remote_url = args.git_remote_url;
            if (args.git_commit_sha !== undefined)
                body.git_commit_sha = args.git_commit_sha;
            if (Object.keys(body).length === 0)
                return fail("No fields to update");
            const pkg = await ctx.api.apiJSON("PUT", revisionPath(current, args.package_id, args.expected_revision, args.expected_package_id), body, { ...request, retryStaleSocket: false });
            return ok(`Updated desktop tool package ${current.tool_key || current.id}.`, { package: pkg });
        }
        catch (e) {
            return registryWriteFailure(ctx, e, args.package_id, args.package_version);
        }
    });
    registerCheckedTool(server, "yaaif_desktop_tool_package_delete", {
        description: "Remove a command-based MCP tool package (and its platform archives) from the Package Registry.",
        inputSchema: { ...packageSelector, ...registryReview },
    }, validateRegistryReview, async ({ package_id, package_version, expected_revision, expected_package_id }) => {
        try {
            const request = await pinnedRequestOptions(ctx);
            const current = await resolvePackage(ctx.api, package_id, package_version, request);
            await ctx.api.apiJSON("DELETE", revisionPath(current, package_id, expected_revision, expected_package_id), undefined, { ...request, retryStaleSocket: false });
            return ok(`Deleted desktop tool package ${current.tool_key || current.id}.`, {
                package_id: current.id,
                tool_key: current.tool_key,
                deleted: true,
            });
        }
        catch (e) {
            return registryWriteFailure(ctx, e, package_id, package_version);
        }
    });
    server.registerTool("yaaif_desktop_tool_package_install", {
        description: "Install the reviewed registry version, archive and launch settings on desktop workers. Omit platform to select the archive for each worker’s OS.",
        inputSchema: {
            ...packageSelector,
            expected_scope: reviewedScopeSchema.optional(),
            operation_id: z.guid().optional().describe("Reuse this batch UUID for retries of the same operation."),
            reviewed_package: reviewedPackage.optional(),
            worker_id: z.string().optional(),
            worker_ids: z.array(z.string()).optional(),
            platform: installPlatform.optional(), worker_platforms: reviewedWorkerPlatforms,
        },
    }, async (args) => {
        try {
            return await enqueueWorkerJobs(ctx, args, "install");
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_desktop_tool_package_upgrade", {
        description: "Upgrade a command MCP on desktop workers using the reviewed registry version, platform archive and launch settings.",
        inputSchema: {
            ...packageSelector,
            expected_scope: reviewedScopeSchema.optional(),
            operation_id: z.guid().optional().describe("Reuse this batch UUID for retries of the same operation."),
            reviewed_package: reviewedPackage.optional(),
            worker_id: z.string().optional(),
            worker_ids: z.array(z.string()).optional(),
            platform: installPlatform.optional(), worker_platforms: reviewedWorkerPlatforms,
        },
    }, async (args) => {
        try {
            return await enqueueWorkerJobs(ctx, args, "upgrade");
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_desktop_tool_package_uninstall", {
        description: "Remove the reviewed central package ID and version from the selected desktop workers. Local overrides and other package versions remain installed.",
        inputSchema: {
            ...packageSelector,
            expected_scope: reviewedScopeSchema.optional(),
            operation_id: z.guid().optional().describe("Reuse this batch UUID for retries of the same operation."),
            worker_id: z.string().optional(),
            worker_ids: z.array(z.string()).optional(),
            tool_key: z.string().optional().describe("If supplied, must match the selected registry key."),
            version: z.string().optional(),
        },
    }, async (args) => {
        try {
            return await enqueueWorkerJobs(ctx, args, "uninstall");
        }
        catch (e) {
            return fail(String(e));
        }
    });
    registerCheckedTool(server, "yaaif_desktop_tool_package_run_history", {
        description: "Read a desktop package install or uninstall run by ID, or page through a worker’s runs. Filter by exact package UUID or dispatch type.",
        annotations: { readOnlyHint: true },
        inputSchema: {
            operation_id: z.guid().optional(), expected_scope: reviewedScopeSchema.optional(),
            run_id: z.string().trim().min(1).optional(), worker_id: z.string().trim().min(1).optional(),
            package_id: z.string().trim().min(1).optional(), dispatch_type: z.enum(["tool_install", "tool_remove"]).optional(),
            limit: z.number().int().min(1).max(200).optional(), offset: z.number().int().min(0).max(100000).optional(),
        },
    }, args => {
        if (Boolean(args.run_id) === Boolean(args.worker_id))
            return "Supply one run_id or worker_id.";
        if (args.run_id && (args.limit !== undefined || args.offset !== undefined))
            return "Pagination requires worker_id.";
    }, async ({ run_id, worker_id, operation_id, package_id, dispatch_type, limit = 20, offset = 0, expected_scope }) => {
        try {
            const request = await pinnedRequestOptions(ctx, expected_scope);
            const matches = (row) => row && (!operation_id || row.operation_id === operation_id) && (!package_id || row.package_id === package_id) && (!dispatch_type || row.dispatch_type === dispatch_type);
            if (run_id) {
                const raw = await ctx.api.controlPlaneJSON("GET", `/api/desktop/runs/${encodeURIComponent(run_id)}?progress_view=summary`, undefined, request);
                const run = raw?.id === run_id ? packageRunSummary(raw) : undefined;
                if (!matches(run))
                    return fail("No matching desktop package run.");
                return ok("Fetched desktop package run.", { run });
            }
            const params = new URLSearchParams({ worker_id: worker_id, limit: String(limit), offset: String(offset),
                include_filter_options: "false", progress_view: "summary" });
            if (operation_id)
                params.set("operation_id", operation_id);
            if (dispatch_type)
                params.set("dispatch_type", dispatch_type);
            if (package_id)
                params.set("q", package_id);
            const page = await ctx.api.controlPlaneJSON("GET", `/api/desktop/runs?${params}`, undefined, request);
            if (!Array.isArray(page?.items))
                throw new Error("Invalid desktop run list.");
            const runs = page.items.filter(run => run.worker_id === worker_id).map(packageRunSummary).filter(matches);
            const next = nextPageOffset(page.pagination, offset, page.items.length, limit);
            return ok("Read desktop package run history.", { worker_id, runs, next_offset: next, has_more: next !== null });
        }
        catch (error) {
            return fail(String(error));
        }
    });
    server.registerTool("yaaif_desktop_tool_package_worker_status", {
        description: "Show install/upgrade/remove state of a Package Registry tool on desktop workers (from control-plane tool_install and tool_remove runs). Use before install or uninstall.",
        inputSchema: {
            ...packageSelector, expected_scope: reviewedScopeSchema.optional(),
            worker_id: z.string().optional(),
            worker_ids: z.array(z.string()).optional(),
            limit: z.number().optional().describe("Run history budget per operation type (1–200, default 100)."),
        },
    }, async (args) => {
        try {
            const request = await pinnedRequestOptions(ctx, args.expected_scope);
            const current = await resolvePackage(ctx.api, args.package_id, args.package_version, request);
            const packageId = String(current.id ?? "");
            const toolKey = String(current.tool_key ?? "");
            const requested = collectWorkerIds(args.worker_id, args.worker_ids);
            const params = new URLSearchParams();
            if (requested.length && requested.length <= 100)
                params.set("ids", requested.join(","));
            const directory = await desktopPages(ctx, "/api/desktop/workers", params, 10000, request);
            const workers = new Map(directory.items.map(w => [w.id, w]));
            const ids = requested.length ? requested : [...workers.keys()];
            const runLimit = clampCatalogLimit(args.limit, 100);
            const shared = !requested.length && ids.length ? await workerHistory(ctx, runLimit, request) : undefined;
            const statuses = [];
            for (const worker_id of ids) {
                const worker = workers.get(worker_id);
                if (!worker) {
                    statuses.push({
                        worker_id, worker_status: directory.incomplete ? "unknown" : "not_found",
                        installed: null, installed_version: "", installed_source: "unknown", installed_package_id: "", update_available: null, recommended_action: "unknown",
                    });
                    continue;
                }
                const history = shared ?? await workerHistory(ctx, runLimit, request, worker_id);
                const summary = summarizeWorkerPackage(worker_id, history.runs, packageId, toolKey, String(current.version ?? ""));
                statuses.push({
                    ...summary, worker_status: "found", history_complete: !history.incomplete,
                    ...(history.incomplete ? {
                        installed: null, installed_version: "", installed_source: "unknown", installed_package_id: "", update_available: null, recommended_action: "unknown",
                        latest_status: summary.latest_run_id ? summary.latest_status : "unknown", history_detail: history.incomplete,
                        next_calls: [clientToolCall(ctx.cfg.client.id, "yaaif_desktop_tool_package_run_history", {
                                worker_id, package_id: packageId, expected_scope: reviewedScope(request.expectedContext),
                            })],
                    } : {}),
                    platform: worker.platform ?? "", name: worker.display_name || worker.name || worker_id,
                    last_seen_at: worker.last_seen_at ?? "",
                });
            }
            const result = {
                package: { id: current.id, tool_key: current.tool_key, version: current.version },
                workers: statuses, worker_list_complete: !directory.incomplete,
                ...(directory.incomplete ? { worker_list_detail: directory.incomplete } : {}),
            };
            if (directory.incomplete && !workers.size)
                return fail("Unable to read the worker directory.", result);
            return ok(`Worker status for ${toolKey || packageId}.`, result);
        }
        catch (e) {
            return fail(String(e));
        }
    });
}
