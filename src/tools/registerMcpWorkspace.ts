import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ApiContextChangedError, ApiHttpError } from "../client/http.js";
import { bundleCommits, readLocalCommits, recordPush, saveChange, savedChange } from "../lib/gitWorkspace.js";
import { pinnedRequestOptions, reviewedScope, reviewedScopeSchema, type Ctx } from "./ctx.js";
import { fail, ok } from "./helpers.js";
import { clientToolCall } from "./opencodeRouters.js";

const uuid = z.guid().transform(value => value.toLowerCase());
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const projectPath = (id: string) => `/api/mcp-sources/${id}`;
const gitTimeout = { timeoutMs: 190_000, retryStaleSocket: false };

type ProjectSettings = {
  project: { id: string; name: string; runtime: string; directory: string };
  settings: { base_branch: string; change_policy: string; provider: string };
};
type BundleChange = {
  branch: string; base_branch: string; change_id: string; expected_head: string; preview_hash: string; commit: string;
  commits: unknown[]; files: unknown[]; diff?: string; diff_truncated?: boolean;
  review_url?: string; review_state?: string; review_number?: number; review_error?: string;
};

const MAX_LISTED = 60;

const pushFields = {
  source_id: uuid.optional(),
  directory: z.string().optional().describe("The directory returned by source_checkout."),
  change_id: uuid.optional(),
  title: z.string().min(1).max(200).optional(),
  commit: sha.optional(),
  expected_head: z.union([sha, z.literal("")]).optional(),
  preview_hash: z.string().optional(),
  reviewed_branch: z.string().optional(),
  expected_scope: reviewedScopeSchema.optional(),
  confirm: z.literal(true).optional(),
};
const reviewedPush = z.object({
  source_id: uuid, directory: z.string().min(1), change_id: uuid, title: z.string().min(1).max(200), commit: sha,
  expected_head: z.union([sha, z.literal("")]), preview_hash: z.string().min(1), reviewed_branch: z.string().min(1),
  expected_scope: reviewedScopeSchema, confirm: z.literal(true),
});

const known = (base: string, source: string, change: string) => [`refs/remotes/origin/${base}`, `refs/remotes/origin/yaaif/${source}/${change}`];

/** Git work in the OpenCode workspace. The platform holds the Git credential. */
export function registerMcpWorkspaceTools(server: McpServer, ctx: Ctx): void {
  if (ctx.cfg.client.id !== "opencode") return;

  server.registerTool("yaaif_mcp_source_checkout", {
    description: "Clone a managed MCP source project into the OpenCode workspace, or pull its latest target branch. Works before the project has a deployed server. " +
      "Pass change_id to also fetch an open review branch. Returns the directory and project_directory to work in. Never returns the Git credential.",
    inputSchema: { source_id: uuid, change_id: uuid.optional() },
  }, async ({ source_id, change_id }) => {
    try {
      const result = await ctx.api.apiJSON<{ ok?: boolean; message?: string; directory?: string; project_directory?: string; review_branch?: string; new_project?: boolean }>(
        "POST", "/api/opencode/source-git", { source_id, change_id, action: "pull" }, gitTimeout);
      if (!result.ok) return fail(result.message || "The project could not be checked out.", { result });
      return ok(result.message || "Checked out the MCP source project.", { result, next_steps: [
        ...(result.new_project ? ["The project has no files yet. Use yaaif_deployments action scaffold with this project_directory to add a template."] : []),
        ...(result.review_branch ? [`Continue the review with: git merge --ff-only ${result.review_branch}`] : []),
        "Edit, test and commit in project_directory with normal git commands, then use source_push_preview.",
      ] });
    } catch (error) { return fail(String(error)); }
  });

  server.registerTool("yaaif_mcp_source_push_preview", {
    description: "Check local commits of a managed MCP project before pushing them. Sends commits, not file contents, and changes nothing. " +
      "Omit change_id to continue this branch's open review, or start a new one.",
    inputSchema: {
      source_id: uuid,
      directory: z.string().min(1).describe("The directory returned by source_checkout."),
      title: z.string().min(1).max(200).describe("One-line title for the review."),
      change_id: uuid.optional(),
      allow_uncommitted: z.boolean().optional().describe("Push the commits and leave other local edits behind."),
      expected_scope: reviewedScopeSchema.optional(),
    },
  }, async ({ source_id, directory, title, change_id, allow_uncommitted, expected_scope }) => {
    try {
      const local = await readLocalCommits(directory);
      if (local.uncommitted.length && !allow_uncommitted) {
        return fail("Some changes are not committed, so they would not be pushed. Commit them, or set allow_uncommitted to leave them behind.",
          { uncommitted: local.uncommitted.slice(0, 20), uncommitted_count: local.uncommitted.length });
      }
      const pinned = await pinnedRequestOptions(ctx, expected_scope);
      const scope = reviewedScope(pinned.expectedContext);
      const { settings } = await ctx.api.apiJSON<ProjectSettings>("GET", `${projectPath(source_id)}/settings`, undefined, pinned);
      let change = change_id ?? await openChange(source_id, await savedChange(local.root, local.branch), settings.change_policy, pinned);
      const bundle_base64 = await bundleCommits(local.root, known(settings.base_branch, source_id, change));
      const preview = await ctx.api.apiJSON<BundleChange>("POST", `${projectPath(source_id)}/bundle/preview`,
        { change_id: change, title, commit: local.commit, bundle_base64 }, { ...pinned, ...gitTimeout });
      change = preview.change_id;
      await saveChange(local.root, local.branch, change);
      // OpenCode cuts long results at the end. The diff is in the checkout, so
      // leave it out, and put the call to make first.
      const { diff: _diff, diff_truncated: _truncated, ...result } = preview;
      return ok("Checked the commits. Review them, then push with the call below.", {
        next_calls: [clientToolCall(ctx.cfg.client.id, "yaaif_mcp_source_push", {
          source_id, directory: local.root, change_id: change, title, commit: preview.commit, expected_head: preview.expected_head,
          preview_hash: preview.preview_hash, reviewed_branch: preview.branch, expected_scope: scope, confirm: true,
        })],
        expected_scope: scope,
        result: { ...result, commits: preview.commits.slice(-MAX_LISTED), commit_count: preview.commits.length,
          files: preview.files.slice(0, MAX_LISTED), file_count: preview.files.length },
        show_diff: `git -C ${JSON.stringify(local.root)} diff ${preview.expected_head || `origin/${preview.base_branch}`}...${preview.commit}`,
        ...(local.uncommitted.length && { left_uncommitted: local.uncommitted.slice(0, 20) }),
      });
    } catch (error) { return fail(String(error)); }
  });

  server.registerTool("yaaif_mcp_source_push", {
    description: "Push local commits. For a managed project, pass the exact call returned by source_push_preview; it pushes to a review branch and opens the review. " +
      "For a server with its own Git mapping, pass only server_id to push its current branch. Never returns the Git credential.",
    inputSchema: { server_id: z.string().optional(), ...pushFields },
  }, async ({ server_id, ...input }) => {
    if (server_id) {
      if (input.source_id) return fail("Pass server_id or the call from source_push_preview, not both.");
      try {
        const result = await ctx.api.apiJSON<{ message?: string }>("POST", "/api/opencode/source-git", { server_id, action: "push" });
        return ok(result.message || "Source git push finished.", { result });
      } catch (error) { return fail(String(error)); }
    }
    const reviewed = reviewedPush.safeParse(input);
    if (!reviewed.success) return fail("Run source_push_preview first, then pass the call it returns without changes.", { outcome: "not_dispatched", details: reviewed.error.issues });
    const { source_id, directory, change_id, title, commit, expected_head, preview_hash, reviewed_branch, expected_scope } = reviewed.data;
    let pinned: Awaited<ReturnType<typeof pinnedRequestOptions>>;
    let root: string;
    let branch: string;
    let bundle_base64: string;
    try {
      const local = await readLocalCommits(directory);
      if (local.commit !== commit) return fail("The checkout has moved to another commit since the preview. Run source_push_preview again.", { outcome: "not_dispatched", current_commit: local.commit });
      ({ root, branch } = local);
      pinned = await pinnedRequestOptions(ctx, expected_scope);
      const { settings } = await ctx.api.apiJSON<ProjectSettings>("GET", `${projectPath(source_id)}/settings`, undefined, pinned);
      bundle_base64 = await bundleCommits(root, known(settings.base_branch, source_id, change_id));
    } catch (error) { return fail(String(error), { outcome: "not_dispatched" }); }

    const isReview = reviewed_branch === `yaaif/${source_id}/${change_id}`;
    const receipt = { source_id, change_id, commit, expected_scope };
    const check = clientToolCall(ctx.cfg.client.id, "yaaif_mcp_source_read", { source_id, expected_scope, expected_commit: commit,
      expected_branch: reviewed_branch, ...(isReview ? { change_id, view: "review" } : { view: "history" }) });
    try {
      const result = await ctx.api.apiJSON<BundleChange>("POST", `${projectPath(source_id)}/bundle/push`,
        { change_id, title, commit, expected_head, preview_hash, bundle_base64 }, { ...pinned, ...gitTimeout });
      if (result.commit !== commit || result.branch !== reviewed_branch) {
        return fail("The response did not confirm the reviewed branch and commit.", { ...receipt, outcome: "unknown", next_calls: [check] });
      }
      // The push is confirmed; these only keep the local checkout tidy.
      await recordPush(root, result.branch, commit).catch(() => {});
      await saveChange(root, branch, change_id).catch(() => {});
      return ok("Pushed the reviewed commits.", {
        result: { ...result, diff: undefined, commits: undefined, files: undefined }, ...receipt,
        ...(result.review_error && { partial_success: true, completed_steps: ["push"], failed_step: "open_review", next_calls: [check] }),
        next_steps: [`Build and test this exact commit with source_rebuild_test${isReview ? ", passing the same change_id" : ""}.`],
      });
    } catch (error) {
      const rejected = error instanceof ApiHttpError && error.status < 500 && error.status !== 408;
      const outcome = error instanceof ApiContextChangedError ? "not_dispatched" : rejected ? "rejected" : "unknown";
      return fail(String(error), { ...receipt, outcome, ...(outcome === "unknown" && { next_calls: [check] }) });
    }
  });

  /** A merged or closed review cannot take more commits, so it needs a new change. */
  async function openChange(source: string, saved: string, policy: string, pinned: Awaited<ReturnType<typeof pinnedRequestOptions>>) {
    const parsed = uuid.safeParse(saved);
    if (!parsed.success) return randomUUID();
    if (policy !== "pull_request") return parsed.data;
    const { review } = await ctx.api.apiJSON<{ review?: { state?: string } }>("GET",
      `${projectPath(source)}?change_id=${parsed.data}&view=review`, undefined, pinned);
    return ["merged", "closed", "MERGED", "DECLINED", "SUPERSEDED"].includes(review?.state ?? "") ? randomUUID() : parsed.data;
  }
}
