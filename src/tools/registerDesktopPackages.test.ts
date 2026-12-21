import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Ctx } from "./ctx.js";
import { ApiHttpError } from "../client/http.js";
import { registerDesktopPackageTools } from "./registerDesktopPackages.js";

type ToolResult = {
  isError?: boolean;
  content?: Array<{ text?: string }>;
  structuredContent?: Record<string, unknown>;
};

type RegisteredTool = {
  handler: (args: Record<string, unknown>) => Promise<ToolResult>;
};

function register(api: Ctx["api"]): Map<string, RegisteredTool> {
  const tools = new Map<string, RegisteredTool>();
  const server = {
    registerTool(name: string, _definition: unknown, handler: RegisteredTool["handler"]) {
      tools.set(name, { handler });
    },
  } as unknown as McpServer;
  registerDesktopPackageTools(server, { api, cfg: { client: { id: "cursor" } }, auth: { accessToken: async () => ({ session: { subject: "s", tenant_id: "t" } }) } } as Ctx);
  return tools;
}

test("inspect reports python command MCP without calling the API", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yaaif-pkg-inspect-"));
  writeFileSync(join(dir, "pyproject.toml"), 'name = "demo-mcp-service"\nversion = "1.2.3"\n');
  mkdirSync(join(dir, "src", "demo_mcp_service"), { recursive: true });
  writeFileSync(join(dir, "src", "demo_mcp_service", "main.py"), "print('ok')\n");

  const tools = register({
    apiJSON: async () => {
      throw new Error("api should not be called");
    },
  } as unknown as Ctx["api"]);

  const result = await tools.get("yaaif_desktop_tool_package_inspect")!.handler({ source_dir: dir, platform: "linux" });
  assert.equal(result.isError, undefined);
  const inspected = result.structuredContent?.inspected as { launch?: { tool_key?: string; version?: string } };
  assert.equal(inspected.launch?.tool_key, "demo.mcp");
  assert.equal(inspected.launch?.version, "1.2.3");
});

test("publish mode=add creates package then uploads artifact", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yaaif-pkg-pub-"));
  writeFileSync(join(dir, "stdio-server.js"), "#!/usr/bin/env node\n");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "dummy-mcp-service", version: "1.0.0" }));

  const calls: Array<{ method: string; path: string; body?: unknown; form?: boolean }> = [];
  const tools = register({
    apiJSON: async (method: string, path: string, body?: unknown) => {
      calls.push({ method, path, body });
      if (method === "GET" && path.startsWith("/api/desktop/tool-packages?")) {
        return { items: [] };
      }
      if (method === "POST" && path === "/api/desktop/tool-packages") {
        return { id: "pkg-1", revision:1, tool_key: "dummy.mcp", version: "1.0.0", ...(body as object) };
      }
      if (method === "GET" && path === "/api/desktop/tool-packages/pkg-1") {
        return { id: "pkg-1", revision:1, tool_key: "dummy.mcp", version: "1.0.0", artifacts: [{ platform: "linux" }] };
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
    apiForm: async (method: string, path: string, fields: Record<string, string>, file: { filename: string; body: Buffer }) => {
      calls.push({ method, path, body: fields, form: true });
      assert.equal(method, "PUT");
      assert.equal(path, "/api/desktop/tool-packages/pkg-1/revisions/1/artifacts/linux");
      assert.equal(fields.platform, "linux");
      assert.equal(fields.entrypoint, "stdio-server.js");
      assert.ok(file.body.length > 0);
      return { platform: "linux", entrypoint: fields.entrypoint, sha256: "abc" };
    },
  } as unknown as Ctx["api"]);

  const result = await tools.get("yaaif_desktop_tool_package_publish")!.handler({
    source_dir: dir,
    mode: "add",
    platform: "linux",
  });
  assert.equal(result.isError, undefined, result.content?.[0]?.text);
  assert.equal(result.structuredContent?.action, "created");
  assert.equal(calls.some((c) => c.form), true);
});

test("delete resolves tool_key then DELETEs by id", async () => {
  const tools = register({
    apiJSON: async (method: string, path: string) => {
      if (method === "GET" && path.includes("?q=")) {
        return { items: [{ id: "pkg-9", tool_key: "sap-gui.mcp" }] };
      }
      if (method === "GET" && path === "/api/desktop/tool-packages/pkg-9") {
        return { id: "pkg-9", revision: 3, tool_key: "sap-gui.mcp" };
      }
      if (method === "DELETE" && path === "/api/desktop/tool-packages/pkg-9/revisions/3") {
        return undefined;
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
  } as unknown as Ctx["api"]);

  const result = await tools.get("yaaif_desktop_tool_package_delete")!.handler({ package_id: "sap-gui.mcp" });
  assert.equal(result.isError, undefined, result.content?.[0]?.text);
  assert.equal(result.structuredContent?.deleted, true);
  assert.equal(result.structuredContent?.package_id, "pkg-9");
});

test("publish mode=add fails when tool_key already exists", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yaaif-pkg-dup-"));
  writeFileSync(join(dir, "stdio-server.js"), "ok\n");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "dummy-mcp-service", version: "1.0.0" }));

  const tools = register({
    apiJSON: async (method: string, path: string) => {
      if (method === "GET" && path.startsWith("/api/desktop/tool-packages?")) {
        return { items: [{ id: "pkg-1", tool_key: "dummy.mcp" }] };
      }
      if (method === "GET" && path === "/api/desktop/tool-packages/pkg-1") {
        return { id: "pkg-1", revision:1, tool_key: "dummy.mcp" };
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
  } as unknown as Ctx["api"]);

  const result = await tools.get("yaaif_desktop_tool_package_publish")!.handler({
    source_dir: dir,
    mode: "add",
    platform: "linux",
  });
  assert.equal(result.isError, true);
  assert.match(String(result.content?.[0]?.text ?? ""), /already exists/);
});

const operation_id = "b38efdf9-4227-465a-b120-7b2cdc6cbb93";
const launch = {env_template:{}, capabilities:["mcp"], timeout_seconds:60};
const reviewedLaunch = {expected_env_template:{}, expected_capabilities:["mcp"], expected_timeout_seconds:60};
const windowsArtifact = { platform: "windows", archive_format: "zip", entrypoint: "server.exe", sha256: "a".repeat(64) };

test("install queues control-plane install for each worker", async () => {
  const posted: Array<{ path: string; body: unknown }> = [];
  const tools = register({
    apiJSON: async (method: string, path: string) => {
      if (method === "GET" && path.includes("?q=")) return { items: [{ id: "pkg-1", tool_key: "sap-gui.mcp" }] };
      if (method === "GET" && path === "/api/desktop/tool-packages/pkg-1") {
        return { id: "pkg-1", tool_key: "sap-gui.mcp", version: "1.0.0", ...launch, artifacts: [windowsArtifact] };
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
    controlPlaneJSON: async (method: string, path: string, body?: unknown) => {
      posted.push({ path, body });
      assert.equal(method, "POST");
      return { run_id: "run-1", status: "queued", worker_id: (body as { worker_id: string }).worker_id };
    },
  } as unknown as Ctx["api"]);

  const result = await tools.get("yaaif_desktop_tool_package_upgrade")!.handler({
    package_id: "sap-gui.mcp",
    operation_id, worker_ids: ["w-a", "w-b"],
    platform: "windows",
  });
  assert.equal(result.isError, undefined, result.content?.[0]?.text);
  assert.equal(result.structuredContent?.action, "upgrade");
  assert.equal(posted.length, 2);
  assert.equal(posted[0]?.path, "/api/desktop/tool-packages/pkg-1/install-reviewed-operation");
  assert.deepEqual(posted[0]?.body, { operation_id,...reviewedLaunch, worker_id: "w-a", platform: "windows", expected_version: "1.0.0",
    expected_sha256: windowsArtifact.sha256, expected_archive_format: "zip", expected_entrypoint: "server.exe",
    expected_interpreter: "", expected_command_args: [] });
});

test("uninstall posts tool_key to control-plane remove", async () => {
  const posted: Array<{ path: string; body: unknown }> = [];
  const tools = register({
    apiJSON: async (method: string, path: string) => {
      if (method === "GET" && path === "/api/desktop/tool-packages/11111111-1111-1111-1111-111111111111") {
        return { id: "11111111-1111-1111-1111-111111111111", tool_key: "sap-gui.mcp", version: "1.0.0" };
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
    controlPlaneJSON: async (method: string, path: string, body?: unknown) => {
      posted.push({ path, body });
      return { run_id: "run-rm", status: "queued" };
    },
  } as unknown as Ctx["api"]);

  const result = await tools.get("yaaif_desktop_tool_package_uninstall")!.handler({
    package_id: "11111111-1111-1111-1111-111111111111",
    operation_id, worker_id: "w-1",
  });
  assert.equal(result.isError, undefined, result.content?.[0]?.text);
  assert.equal(posted[0]?.path, "/api/desktop/tool-packages/11111111-1111-1111-1111-111111111111/remove-reviewed-operation");
  assert.deepEqual(posted[0]?.body, { operation_id, worker_id: "w-1", reviewed_tool_key: "sap-gui.mcp", version: "1.0.0" });
});

test("worker_status summarizes install vs upgrade", async () => {
  const tools = register({
    apiJSON: async (method: string, path: string) => {
      if (method === "GET" && path === "/api/desktop/tool-packages/11111111-1111-1111-1111-111111111111") {
        return { id: "11111111-1111-1111-1111-111111111111", tool_key: "sap-gui.mcp", version: "1.1.0" };
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
    controlPlaneJSON: async (method: string, path: string) => {
      if (path.startsWith("/api/desktop/workers")) {
        return { items: [{ id: "w-1", platform: "windows", display_name: "Plant PC" }] };
      }
      if (path.includes("dispatch_type=tool_install")) {
        return {
          items: [{
            id: "run-1",
            worker_id: "w-1",
            status: "completed",
            created_at: "2026-01-01T00:00:00Z",
            payload: {
              dispatch_type: "tool_install",
              package_id: "11111111-1111-1111-1111-111111111111",
              tool_key: "sap-gui.mcp",
              version: "1.0.0",
            },
          }],
        };
      }
      if (path.includes("dispatch_type=tool_remove")) return { items: [] };
      throw new Error(`unexpected ${method} ${path}`);
    },
  } as unknown as Ctx["api"]);

  const result = await tools.get("yaaif_desktop_tool_package_worker_status")!.handler({
    package_id: "11111111-1111-1111-1111-111111111111",
    operation_id, worker_id: "w-1",
  });
  assert.equal(result.isError, undefined, result.content?.[0]?.text);
  const workers = result.structuredContent?.workers as Array<{ recommended_action?: string; update_available?: boolean }>;
  assert.equal(workers[0]?.recommended_action, "upgrade");
  assert.equal(workers[0]?.update_available, true);
});

test("package mutations reject a lone partial match and suggest its exact key", async () => {
  const calls: string[] = [];
  const tools = register({
    apiJSON: async (method: string, path: string) => {
      calls.push(method);
      assert.match(path, /\?q=reports&/);
      return { items: [{ id: "archive", tool_key: "reports-archive", version: "1" }] };
    },
    controlPlaneJSON: async () => { calls.push("dispatch"); },
  } as unknown as Ctx["api"]);
  for (const action of ["delete", "update", "install", "upgrade", "uninstall"]) {
    const result = await tools.get(`yaaif_desktop_tool_package_${action}`)!.handler({
      package_id: "reports", worker_id: "w1", display_name: "Reports",
    });
    assert.equal(result.isError, true);
    assert.match(String(result.structuredContent?.error), /No exact.*reports.*Search matches: reports-archive@1/);
  }
  assert.deepEqual(calls, Array(5).fill("GET"));
});

test("exact key collisions across pages require a version or UUID", async () => {
  const deleted: string[] = [];
  const v1 = { id: "r1", tool_key: "reports", version: "1" };
  const v2 = { id: "r2", revision: 4, tool_key: "reports", version: "2" };
  const tools = register({
    apiJSON: async (method: string, path: string) => {
      if (method === "DELETE") { deleted.push(path); return; }
      if (path.includes("offset=1")) return { items: [v2] };
      if (path.includes("?q=")) return { items: [v1], pagination: { has_more: true, next_offset: 1 } };
      assert.equal(path, "/api/desktop/tool-packages/r2");
      return v2;
    },
  } as unknown as Ctx["api"]);
  const del = tools.get("yaaif_desktop_tool_package_delete")!;
  const ambiguous = await del.handler({ package_id: "Reports" });
  assert.equal(ambiguous.isError, true);
  assert.match(String(ambiguous.structuredContent?.error), /reports@1.*reports@2.*package_version/);
  assert.deepEqual(deleted, []);
  assert.equal((await del.handler({ package_id: "Reports", package_version: "2" })).isError, undefined);
  assert.deepEqual(deleted, ["/api/desktop/tool-packages/r2/revisions/4"]);
});

test("publish upsert stops on a registry lookup failure", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yaaif-pkg-upsert-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "stdio-server.js"), "ok\n");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "reports", version: "1.0.0" }));
  const methods: string[] = [];
  const tools = register({
    apiJSON: async (method: string) => { methods.push(method); throw new Error("registry unavailable"); },
  } as unknown as Ctx["api"]);
  const result = await tools.get("yaaif_desktop_tool_package_publish")!.handler({ source_dir: dir, platform: "linux" });
  assert.match(String(result.structuredContent?.error), /registry unavailable/);
  assert.deepEqual(methods, ["GET"]);
});

test("uninstall stops if the requested worker key or registry version disagrees with the UUID", async () => {
  const uuid = "11111111-1111-1111-1111-111111111111";
  let dispatched = 0;
  const tools = register({
    apiJSON: async (method: string, path: string) => {
      assert.equal(method, "GET");
      assert.equal(path, `/api/desktop/tool-packages/${uuid}`);
      return { id: uuid, tool_key: "reports", version: "1" };
    },
    controlPlaneJSON: async () => { dispatched++; },
  } as unknown as Ctx["api"]);
  for (const selector of [{ tool_key: "reports-archive" }, { package_version: "2" }, { version: "2" }]) {
    const result = await tools.get("yaaif_desktop_tool_package_uninstall")!.handler({
      package_id: uuid, worker_id: "w1", ...selector,
    });
    assert.equal(result.isError, true);
  }
  assert.equal(dispatched, 0);
});

test("worker dispatch retains queued receipts and separates rejected, uncertain and unattempted workers", async () => {
  const package_id = "11111111-1111-1111-1111-111111111111";
  for (const action of ["install", "upgrade", "uninstall"]) {
    for (const status of [403, 503]) {
      const attempts: string[] = [];
      const tools = register({
        apiJSON: async () => ({ id: package_id, tool_key: "reports", version: "1", ...launch, artifacts: [windowsArtifact] }),
        controlPlaneJSON: async (_method: string, _path: string, body: { worker_id: string }) => {
          attempts.push(body.worker_id);
          if (body.worker_id === "B") throw new ApiHttpError("queue unavailable", status);
          return { run_id: "job-A" };
        },
      } as unknown as Ctx["api"]);
      const result = await tools.get(`yaaif_desktop_tool_package_${action}`)!.handler({ package_id, platform: "windows", worker_ids: ["A", "B", "C"] });
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent?.partial_success, true);
      assert.deepEqual(result.structuredContent?.jobs, [{ worker_id: "A", run_id: "job-A", result: { run_id: "job-A" } }]);
      assert.equal((result.structuredContent?.failed_worker as { outcome: string }).outcome, status === 403 ? "rejected" : "unknown");
      assert.deepEqual(result.structuredContent?.unattempted_worker_ids, ["C"]);
      assert.deepEqual(attempts, ["A", "B"]);
    }
  }
});

test("worker status accounts for every requested ID and reports truncated history as unknown", async () => {
  const package_id = "11111111-1111-1111-1111-111111111111";
  const tools = register({
    apiJSON: async () => ({ id: package_id, tool_key: "reports", version: "2" }),
    controlPlaneJSON: async (_method: string, path: string) => {
      const url = new URL(path, "https://fixture.invalid");
      if (url.pathname.endsWith("/workers")) {
        assert.equal(url.searchParams.get("ids"), "A,B,C");
        if (url.searchParams.has("offset")) return { items: [{ id: "B" }], pagination: { has_more: false } };
        return { items: [{ id: "A" }], pagination: { has_more: true, next_offset: 1 } };
      }
      const w = url.searchParams.get("worker_id");
      if (w === "B" || url.searchParams.get("dispatch_type") === "tool_remove") return { items: [], pagination: { has_more: false } };
      return { items: [{ id: "other", worker_id: w, payload: { tool_key: "other" } }], pagination: { has_more: true, next_offset: 1 } };
    },
  } as unknown as Ctx["api"]);
  const result = await tools.get("yaaif_desktop_tool_package_worker_status")!.handler({ package_id, worker_ids: ["A", "B", "C"], limit: 1 });
  const rows = result.structuredContent?.workers as Array<{ worker_id: string; installed: boolean | null; recommended_action: string; worker_status: string }>;
  assert.deepEqual(rows.map(w => [w.worker_id, w.installed, w.recommended_action, w.worker_status]), [
    ["A", null, "unknown", "found"], ["B", false, "install", "found"], ["C", null, "unknown", "not_found"],
  ]);
});

test("mixed-platform dispatch pins one registry snapshot and stops when the next archive changes", async () => {
  const id = "11111111-1111-1111-1111-111111111111";
  const linux = { ...windowsArtifact, platform: "linux", entrypoint: "server", sha256: "b".repeat(64) };
  let reads = 0;
  const posts: string[] = [];
  const tools = register({
    apiJSON: async () => {
      reads++;
      return { id, version: "2", tool_key: "reports", interpreter: "node", command_args: ["--stdio"], ...launch, artifacts: [windowsArtifact, linux] };
    },
    controlPlaneJSON: async (method, path, body, opts) => {
      assert.equal(opts?.expectedContext?.tenant, "t");
      if (method === "GET") {
        const worker = new URL(path, "https://fixture.invalid").searchParams.get("ids");
        return { items: [{ id: worker, platform: worker === "A" ? "win32" : "linux" }] };
      }
      const { worker_id, ...review } = body;
      posts.push(worker_id);
      const archive = worker_id === "A" ? windowsArtifact : linux;
      assert.equal(path, `/api/desktop/tool-packages/${id}/install-reviewed-operation`);
      assert.deepEqual(review, { operation_id,...reviewedLaunch, platform: archive.platform, expected_version: "2", expected_entrypoint: archive.entrypoint,
        expected_sha256: archive.sha256, expected_archive_format: "zip", expected_interpreter: "node", expected_command_args: ["--stdio"] });
      assert.equal(opts?.retryStaleSocket, false);
      if (worker_id === "B") throw new ApiHttpError("archive changed", 409, { error_code: "artifact_conflict" });
      return { run_id: "job-A" };
    },
  } as unknown as Ctx["api"]);
  const result = await tools.get("yaaif_desktop_tool_package_install")!.handler({ operation_id, package_id: id, worker_ids: ["A", "B", "C"] });
  assert.equal(result.isError, true);
  assert.equal(reads, 1);
  assert.deepEqual(posts, ["A", "B"]);
  assert.deepEqual(result.structuredContent?.jobs, [{ worker_id: "A", run_id: "job-A", result: { run_id: "job-A" } }]);
  assert.deepEqual(result.structuredContent?.unattempted_worker_ids, ["C"]);
  const expected_scope = {profile: "default", tenant: "t", origin: "undefined|undefined"};
  assert.deepEqual(result.structuredContent?.expected_scope, expected_scope);
  assert.deepEqual(result.structuredContent?.next_calls, [{ name: "yaaif_desktop_tool_package_run_history",
    arguments: { operation_id, worker_id: "B", package_id: id, dispatch_type: "tool_install", expected_scope } },
    { name: "yaaif_desktop_tool_package_get", arguments: { package_id: id, expected_scope } }]);
  assert.equal(result.structuredContent?.code, "artifact_conflict");
});

test("install stops before dispatch if the worker platform or reviewed archive cannot be resolved", async () => {
  const id = "11111111-1111-1111-1111-111111111111";
  for (const platform of ["", "mac_os", "gnu/linux"]) {
    const tools = register({
      apiJSON: async () => ({ id, version: "2", ...launch, artifacts: [windowsArtifact] }),
      controlPlaneJSON: async (method: string) => {
        assert.equal(method, "GET");
        return { items: [{ id: "A", platform }] };
      },
    } as unknown as Ctx["api"]);
    const result = await tools.get("yaaif_desktop_tool_package_install")!.handler({ package_id: id, worker_ids: ["A", "B"] });
    const failed = result.structuredContent?.failed_worker as { outcome: string; detail: string };
    assert.equal(failed.outcome, "not_dispatched");
    assert.match(failed.detail, platform ? /complete (macos|linux) archive/ : /Cannot determine the platform/);
    assert.deepEqual(result.structuredContent?.unattempted_worker_ids, ["B"]);
  }
});

test("desktop retry reuses the original platform for the uncertain worker and those not dispatched", async () => {
  const id = "11111111-1111-1111-1111-111111111111";
  const operation_id = "42beaa10-b452-466a-bb37-525af01b8578";
  const linux = {...windowsArtifact, platform: "linux", entrypoint: "server", sha256: "b".repeat(64)};
  const packageView = {id, version: "2", tool_key: "reports", interpreter: "node", command_args: [], ...launch, artifacts: [windowsArtifact, linux]};
  let retrying = false;
  const writes: [string, string, string][] = [];
  const tools = register({
    apiJSON: async () => packageView,
    controlPlaneJSON: async (method, path, body) => {
      if (method === "GET") {
        assert.equal(retrying, false, "a retry read current worker metadata");
        const worker = new URL(path, "https://fixture.invalid").searchParams.get("ids");
        return {items: [{id: worker, platform: worker === "A" ? "windows" : "linux"}]};
      }
      const {worker_id, platform, expected_sha256} = body;
      writes.push([worker_id, platform, expected_sha256]);
      if (worker_id === "B" && !retrying) throw new Error("response lost after acceptance");
      return {run_id: "job-" + worker_id, replayed: retrying && worker_id === "B"};
    },
  } as unknown as Ctx["api"]);
  const install = tools.get("yaaif_desktop_tool_package_install")!.handler;
  const stopped = await install({operation_id, package_id: id, worker_ids: ["A", "B", "C"], reviewed_package: packageView});
  assert.deepEqual(stopped.structuredContent?.worker_platforms, {A: "windows", B: "linux", C: "linux"});
  retrying = true;
  const retry = await install((stopped.structuredContent!.retry_dispatch as {arguments: Record<string, unknown>}).arguments);
  assert.equal(retry.isError, undefined);
  assert.deepEqual(writes, [["A", "windows", windowsArtifact.sha256], ["B", "linux", linux.sha256],
    ["B", "linux", linux.sha256], ["C", "linux", linux.sha256]]);
});
