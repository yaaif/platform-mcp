import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ApiHttpError } from "../client/http.js";
import { clientDescriptor } from "../config.js";
import type { Ctx } from "./ctx.js";
import { registerMcpSourceTools } from "./registerMcpSource.js";

const source_id = "00000000-0000-4000-8000-000000000001";
const linux = "00000000-0000-4000-8000-000000000002";
const windows = "00000000-0000-4000-8000-000000000003";
const commit = "a".repeat(40);
const expected_scope = { profile: "p", tenant: "tenant", origin: "https://api|https://agent" };
const sha256 = (value: Buffer) => createHash("sha256").update(value).digest("hex");
type Handler = (args: Record<string, unknown>) => Promise<CallToolResult>;

function registry() {
  const archives: Record<string, Buffer> = { [linux]: Buffer.from("linux program"), [windows]: Buffer.from("windows program") };
  const build = (id: string, platform: string) => ({ id, source_id, commit, platform, runtime: "stdio", state: "artifact_ready", remote_url: "https://git.example/repo.git",
    artifact_sha256: sha256(archives[id]), artifact_name: "mcp.zip", archive_format: "zip", entrypoint: `tool-${platform}`, arch: "arm64" } as Record<string, any>);
  const state = {
    builds: { [linux]: build(linux, "linux"), [windows]: build(windows, "windows") } as Record<string, Record<string, any>>, archives,
    files: {
      "yaaif-tool-package.json": JSON.stringify({ tool_key: "Orders.mcp", version: "1.2.0", capabilities: ["mcp"], timeout_seconds: 45 }),
      ".env.example": "# folder\nTOOL_ALLOWED_ROOT=\nTOOL_READ_ONLY=true\n",
    } as Record<string, string>,
    pack: undefined as Record<string, any> | undefined, writes: [] as string[], failUpload: "", installs: 0,
    refuseBuild: "", runs: new Map<string, Record<string, any>>(), context: { profile: "p", tenant: "tenant", origin: expected_scope.origin, subject: "dev" },
  };
  const tools = new Map<string, Handler>();
  const ctx = {
    cfg: { client: clientDescriptor("opencode"), activeProfileId: "p", apiBaseUrl: "https://api", agentBaseUrl: "https://agent" },
    auth: { accessToken: async () => ({ session: { profile_id: "p", subject: "dev", tenant_id: "tenant", access_token: "x" } }) },
    api: {
      apiJSON: async (method: string, path: string, body?: any) => {
        const url = new URL(path, "https://api");
        if (url.pathname.startsWith("/api/mcp-source-builds/")) return state.builds[url.pathname.split("/").at(-1)!];
        if (method === "POST" && url.pathname.endsWith("/builds")) {
          if (state.refuseBuild === body.platform) throw new ApiHttpError("No Windows build machine is online.", 400);
          state.runs.set(body.run_id, { id: body.run_id, commit: body.commit, state: "queued" });
          return state.runs.get(body.run_id);
        }
        if (url.pathname.startsWith("/api/mcp-sources/")) {
          assert.equal(url.searchParams.get("revision"), commit);
          const file = url.searchParams.get("file");
          return file ? { content_base64: Buffer.from(state.files[file]).toString("base64") } : { files: Object.keys(state.files).map(path => ({ path })) };
        }
        if (method === "POST") {
          state.pack = { ...body, id: source_id, revision: 1, artifacts: [] };
          state.writes.push("create");
          return state.pack;
        }
        if (url.searchParams.has("q")) return { items: state.pack ? [state.pack] : [] };
        return structuredClone(state.pack);
      },
      apiBytes: async (path: string) => state.archives[path.split("/")[3]],
      apiForm: async (_: string, path: string, fields: Record<string, string>, file: { body: Buffer }) => {
        assert.ok(path.includes(`/revisions/${state.pack!.revision}/`), "uploads use the current revision");
        if (state.failUpload === fields.platform) throw new ApiHttpError("storage is unavailable", 503);
        state.pack!.revision++;
        state.pack!.artifacts.push({ ...fields, sha256: sha256(file.body) });
        state.writes.push(fields.platform);
      },
      controlPlaneJSON: async (method: string) => {
        if (method === "GET") return { items: [] };
        state.installs++;
        return { run_id: "queued" };
      },
    },
  } as unknown as Ctx;
  registerMcpSourceTools({ registerTool: (name: string, _: unknown, handler: Handler) => tools.set(name, handler) } as unknown as McpServer, ctx);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await tools.get(`yaaif_mcp_source_${name}`)!(args);
    return { error: result.isError === true, data: result.structuredContent as any, text: JSON.stringify(result.content) };
  };
  const input = { source_id, run_ids: [windows, linux] };
  const publish = async (settings?: Record<string, string>) => {
    const preview = await call("release_preview", { ...input, settings });
    assert.equal(preview.error, false, preview.text);
    return call("release_package", { ...input, settings, release_hash: preview.data.release_hash, confirm: true, expected_scope });
  };
  return { state, call, input, publish };
}

test("a release publishes every operating system once with the project's settings", async () => {
  const { state, call, input, publish } = registry();
  const preview = await call("release_preview", input);
  assert.deepEqual(preview.data.settings_without_default, ["TOOL_ALLOWED_ROOT"]);
  assert.deepEqual(state.writes, []);
  const released = await publish({ TOOL_READ_ONLY: "false" });
  assert.equal(released.error, false, released.text);
  assert.deepEqual(state.writes, ["create", "linux", "windows"]);
  assert.deepEqual(state.pack!.artifacts.map((item: { arch: string }) => item.arch), ["arm64", "arm64"]);
  assert.equal(state.pack!.tool_key, "orders.mcp");
  assert.equal(state.pack!.version, "1.2.0");
  assert.equal(state.pack!.git_commit_sha, commit);
  assert.equal(state.pack!.timeout_seconds, 45);
  assert.deepEqual(state.pack!.env_template, { TOOL_ALLOWED_ROOT: "", TOOL_READ_ONLY: "false" });
  const again = await publish({ TOOL_READ_ONLY: "false" });
  assert.equal(again.error, false);
  assert.deepEqual(again.data.completed_steps, []);
  assert.equal(state.writes.length, 3);
});

test("an interrupted release resumes with the missing operating system", async () => {
  const { state, publish } = registry();
  state.failUpload = "windows";
  const stopped = await publish();
  assert.equal(stopped.error, true);
  assert.equal(stopped.data.failed_step, "upload_windows");
  assert.equal(stopped.data.outcome, "unknown");
  assert.deepEqual(stopped.data.completed_steps, ["create_package", "upload_linux"]);
  state.failUpload = "";
  const resumed = await publish();
  assert.equal(resumed.error, false, resumed.text);
  assert.deepEqual(state.writes, ["create", "linux", "windows"]);
});

test("releases are refused before anything is written", async () => {
  const cases: Array<[string, (state: ReturnType<typeof registry>["state"]) => void, RegExp]> = [
    ["review branch", state => { state.builds[linux].change_id = source_id; }, /Merge the review/],
    ["other commit", state => { state.builds[linux].commit = "b".repeat(40); }, /different commits/],
    ["unfinished", state => { state.builds[linux].state = "building"; }, /artifact_ready/],
    ["same system", state => { state.builds[linux].platform = "windows"; }, /one build per operating system/],
    ["other project", state => { state.builds[linux].source_id = windows; }, /another project/],
    ["server", state => { state.builds[linux].runtime = "http"; }, /source_deploy/],
    ["no manifest", state => { delete state.files["yaaif-tool-package.json"]; }, /no yaaif-tool-package.json/],
    ["bad manifest", state => { state.files["yaaif-tool-package.json"] = "{}"; }, /tool_key/],
    ["published", state => { state.pack = { id: source_id, tool_key: "orders.mcp", version: "1.2.0", git_commit_sha: "b".repeat(40), artifacts: [] }; }, /Raise the version/],
  ];
  for (const [name, arrange, message] of cases) {
    const { state, call, input } = registry();
    arrange(state);
    const result = await call("release_preview", input);
    assert.equal(result.error, true, name);
    assert.match(result.text, message, name);
    assert.deepEqual(state.writes, [], name);
  }
  const { state, call, input } = registry();
  const preview = await call("release_preview", input);
  const confirmed = { ...input, release_hash: preview.data.release_hash, confirm: true, expected_scope };
  assert.match((await call("release_package", { ...confirmed, settings: { TOOL_READ_ONLY: "false" } })).text, /changed since the preview/);
  state.archives[windows] = Buffer.from("tampered");
  assert.match((await call("release_package", confirmed)).text, /windows archive could not be used/);
  assert.deepEqual(state.writes, []);
});

test("building every system is repeatable and names the ones that were refused", async () => {
  const { state, call } = registry();
  state.refuseBuild = "windows";
  const args = { source_id, commit, group_id: linux, platforms: ["linux", "windows"], expected_scope };
  const first = await call("build_all", args);
  assert.equal(first.error, true);
  assert.equal(first.data.partial_success, true);
  assert.match(first.text, /No Windows build machine is online/);
  assert.equal(first.data.next_calls.length, 1);
  state.refuseBuild = "";
  const second = await call("build_all", args);
  assert.equal(second.error, false);
  assert.equal(second.data.builds[0].run_id, first.data.builds[0].run_id);
  assert.equal(state.runs.size, 2);
  for (const id of state.runs.keys()) assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("a test install asks for settings without a default and keeps what was chosen", async () => {
  const { state, call } = registry();
  const args = { run_id: linux, worker_id: "worker", confirm: true };
  const asked = await call("install_test", args);
  assert.equal(asked.error, true);
  assert.deepEqual(asked.data.settings_required, ["TOOL_ALLOWED_ROOT"]);
  assert.deepEqual(state.writes, []);
  const installed = await call("install_test", { ...args, settings: { TOOL_ALLOWED_ROOT: "/tmp/test" } });
  assert.equal(installed.error, false, installed.text);
  assert.deepEqual(state.pack!.env_template, { TOOL_ALLOWED_ROOT: "/tmp/test", TOOL_READ_ONLY: "true" });
  assert.equal(state.installs, 1);
  const changed = await call("install_test", { ...args, settings: { TOOL_ALLOWED_ROOT: "/other" } });
  assert.equal(changed.data.code, "settings_conflict");
  assert.equal(state.installs, 1);
});
