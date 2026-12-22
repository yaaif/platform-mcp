import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ApiHttpError } from "../client/http.js";
import { clientDescriptor } from "../config.js";
import { git } from "../lib/gitWorkspace.js";
import type { Ctx } from "./ctx.js";
import { registerMcpWorkspaceTools } from "./registerMcpWorkspace.js";

const source = "00000000-0000-4000-8000-000000000001";
const scope = { profile: "p", tenant: "tenant", origin: "https://api|https://agent" };
type Handler = (args: Record<string, unknown>) => Promise<CallToolResult>;
type Call = { method: string; path: string; body?: Record<string, unknown> };

async function workspace(t: TestContext, reply: (call: Call) => unknown) {
  const root = await mkdtemp(join(tmpdir(), "workspace-push-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const remote = join(root, "remote.git");
  const checkout = join(root, "checkout");
  await git(root, "init", "--quiet", "--bare", "--initial-branch=main", remote);
  await git(root, "clone", "--quiet", remote, checkout);
  await git(checkout, "config", "user.name", "Dev");
  await git(checkout, "config", "user.email", "dev@example.org");
  const commit = async (file: string, message: string) => {
    await writeFile(join(checkout, file), message);
    await git(checkout, "add", "-A");
    await git(checkout, "commit", "--quiet", "-m", message);
    return (await git(checkout, "rev-parse", "HEAD")).trim();
  };
  await commit("base.txt", "base");
  await git(checkout, "push", "--quiet", "origin", "HEAD:main");
  await git(checkout, "fetch", "--quiet", "origin");
  const calls: Call[] = [];
  const tools = new Map<string, Handler>();
  const context = { profile: "p", tenant: "tenant", origin: scope.origin, subject: "dev" };
  const ctx = {
    cfg: { client: clientDescriptor("opencode"), activeProfileId: "p", apiBaseUrl: "https://api", agentBaseUrl: "https://agent" },
    auth: { accessToken: async () => ({ session: { profile_id: "p", subject: context.subject, tenant_id: context.tenant, access_token: "x" } }) },
    api: { apiJSON: async (method: string, path: string, body?: Record<string, unknown>) => {
      const call = { method, path, body };
      calls.push(call);
      if (path.endsWith("/settings")) return { project: { id: source }, settings: { base_branch: "main", change_policy: "pull_request" } };
      return reply(call);
    } },
  } as unknown as Ctx;
  registerMcpWorkspaceTools({ registerTool: (name: string, _: unknown, handler: Handler) => tools.set(name, handler) } as unknown as McpServer, ctx);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await tools.get(name)!(args);
    return { error: result.isError === true, data: result.structuredContent as any };
  };
  return { checkout, remote, calls, commit, call };
}

const accept = ({ path, body }: Call) => path.includes("/bundle/")
  ? { branch: `yaaif/${source}/${body!.change_id}`, base_branch: "main", change_id: body!.change_id, expected_head: body!.expected_head ?? "",
      preview_hash: "h", commit: body!.commit, commits: [{ subject: "one" }], review_state: "open",
      files: Array.from({ length: 900 }, (_, i) => ({ path: `servers/orders/file-${i}.go`, status: "A" })), diff: "+line\n".repeat(50_000) }
  : { review: { state: "open" } };

test("previews and pushes the local commits as a Git bundle", async t => {
  const { checkout, calls, commit, call } = await workspace(t, accept);
  const first = await commit("one.txt", "one");
  const preview = await call("yaaif_mcp_source_push_preview", { source_id: source, directory: checkout, title: "Add one" });
  assert.equal(preview.error, false, JSON.stringify(preview.data));
  // OpenCode cuts long results, so a new project must not push the next call out of view.
  assert.ok(JSON.stringify(preview.data, null, 2).length < 20_000);
  assert.equal(Object.keys(preview.data)[0], "next_calls");
  assert.equal(preview.data.result.file_count, 900);
  assert.match(preview.data.show_diff, new RegExp(`diff origin/main\\.\\.\\.${first}$`));
  const next = preview.data.next_calls[0];
  assert.equal(next.name, "yaaif_mcp");
  assert.equal(next.arguments.action, "source_push");
  const bundle = join(checkout, ".git", "sent.bundle");
  await writeFile(bundle, Buffer.from(calls.at(-1)!.body!.bundle_base64 as string, "base64"));
  assert.match(await git(checkout, "bundle", "list-heads", bundle), new RegExp(`^${first} HEAD`));

  const pushed = await call("yaaif_mcp_source_push", next.arguments.arguments);
  assert.equal(pushed.error, false, JSON.stringify(pushed.data));
  assert.equal(calls.at(-1)!.path, `/api/mcp-sources/${source}/bundle/push`);
  const change = pushed.data.change_id;
  assert.equal((await git(checkout, "rev-parse", `origin/yaaif/${source}/${change}`)).trim(), first);

  // A retry after a lost response sends the same commits again.
  assert.equal((await call("yaaif_mcp_source_push", next.arguments.arguments)).error, false);

  // More work on the branch continues the same review.
  await commit("two.txt", "two");
  const second = await call("yaaif_mcp_source_push_preview", { source_id: source, directory: checkout, title: "Add two" });
  assert.equal(second.data.result.change_id, change);
  const stale = await call("yaaif_mcp_source_push", next.arguments.arguments);
  assert.equal(stale.data.outcome, "not_dispatched");
});

test("starts a new change after the review was merged", async t => {
  const { checkout, commit, call } = await workspace(t, input => input.path.includes("/bundle/") ? accept(input) : { review: { state: "merged" } });
  await commit("one.txt", "one");
  const first = await call("yaaif_mcp_source_push_preview", { source_id: source, directory: checkout, title: "One" });
  const second = await call("yaaif_mcp_source_push_preview", { source_id: source, directory: checkout, title: "One" });
  assert.notEqual(first.data.result.change_id, second.data.result.change_id);
});

test("explains uncommitted work, missing commits, refusals and lost responses", async t => {
  let failure: Error | undefined;
  const { checkout, commit, call, calls } = await workspace(t, input => { if (failure) throw failure; return accept(input); });
  const preview = () => call("yaaif_mcp_source_push_preview", { source_id: source, directory: checkout, title: "Work" });
  assert.match((await preview()).data.error, /no new commits/);
  await commit("one.txt", "one");
  await writeFile(join(checkout, "draft file.txt"), "draft");
  const dirty = await preview();
  assert.deepEqual(dirty.data.uncommitted, ["draft file.txt"]);
  const partial = await call("yaaif_mcp_source_push_preview", { source_id: source, directory: checkout, title: "Work", allow_uncommitted: true });
  assert.deepEqual(partial.data.left_uncommitted, ["draft file.txt"]);
  const push = partial.data.next_calls[0].arguments.arguments;
  failure = new ApiHttpError("the branch moved", 409);
  assert.equal((await call("yaaif_mcp_source_push", push)).data.outcome, "rejected");
  failure = new Error("socket closed");
  const lost = await call("yaaif_mcp_source_push", push);
  assert.equal(lost.data.outcome, "unknown");
  assert.equal(lost.data.next_calls[0].arguments.action, "source_read");
  const before = calls.length;
  assert.equal((await call("yaaif_mcp_source_push", { source_id: source })).error, true);
  assert.equal(calls.length, before);
  assert.match((await call("yaaif_mcp_source_push_preview", { source_id: source, directory: tmpdir(), title: "x" })).data.error, /not a Git checkout/);
});
